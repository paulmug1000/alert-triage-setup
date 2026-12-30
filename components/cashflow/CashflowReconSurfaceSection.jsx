// Extracted verbatim from components/CashflowReconTab.jsx (main JSX surface & styled-jsx).

import React from "react";
import BankReconDetailModal, { BankReconStatusBadge, formatReconDate, formatReconMoney } from "../BankReconDetailModal";
import CashForecastAccuracyDrawer from "../cash/CashForecastAccuracyDrawer";
import EditClientSelector from "../EditClientSelector";
import SalariesBreakdownDrawer from "../SalariesBreakdownDrawer";
import Spinner from "../Spinner";
import TaxTransferBreakdownDrawer from "../TaxTransferBreakdownDrawer";
import UnmappedPlCategoriesBanner from "../UnmappedPlCategoriesBanner";
import { computeSplitTaxTransferAllocation } from "../../utils/cashflowHorizonAndBasisHelper";
import { formatTaxTotalTooltip } from "../../utils/cashflowComparisonHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { parseMoney } from "../../utils/formatMoney";
import { DARK_GREEN, RESOLVED_GREEN, formatGBP, formatSignedGBP, getReconRowKey, getReconTargetAdjRowKey, parseAmount } from "../CashflowReconTab";
import CashflowWorkbenchView from "../CashflowWorkbenchView";

export function CashflowReconSurfaceSection({ ctx }) {
  const {
    allOutgoingsClients,
    applyingRecon,
    applyingReconRow,
    applyingSalariesNote,
    bankReconLoading,
    bankReconModalOpen,
    bankReconStatus,
    colPositions,
    combinedTransferTxVal,
    currentClientInfo,
    editGeneralNote,
    editPulseNote,
    editValue,
    editingCell,
    effectiveMonthKey,
    effectiveReconActuals,
    effectiveTaxBreakdown,
    eomMonthKey,
    error,
    executeApplyReconFormula,
    executeMatchAllActuals,
    forecastAccuracyOpen,
    generalNoteDraft,
    generateSuggestedNotesForRow,
    getCategoryTxAmount,
    gridTemplateColumns,
    groupedElements,
    handleApplySalariesNote,
    handleApplyVarianceNote,
    handleBackToClients,
    handleLiveSignedActualsChange,
    handleOpenNote,
    handleOpenOffsetModal,
    handleRefreshOffsetSuggestedNotes,
    handleSaveEdit,
    handleSaveNote,
    handleSaveOffset,
    handleSaveSplitTransferRecon,
    handleShiftMonth,
    handleStartEdit,
    handleToggleReconciledComplete,
    handleToggleResolved,
    handleUseCombinedTransferRecon,
    handleUseReconFigures,
    isAdmin,
    isCombinedTransferMode,
    isLinkedTaskDone,
    isMatrixModalOpen,
    isReadOnly,
    isReconUsedForRow,
    isReconUsedForTransfer,
    isRefreshing,
    linkedTask,
    loadBankReconStatus,
    loadData,
    loading,
    managedClient,
    matchingActuals,
    nextCol,
    noteModal,
    offsetModal,
    onTaskMarkedDone,
    outgoingsSyncProgress,
    overwriteModal,
    pulseNoteDraft,
    quarantinedCategories,
    reconData,
    reconTargetMonthKey,
    renderNoteButton,
    resolvingCellKey,
    salariesDrawerOpen,
    savingEdit,
    savingNote,
    savingOffset,
    savingTransferSplit,
    selectedClient,
    setBankReconModalOpen,
    setEditGeneralNote,
    setEditPulseNote,
    setEditValue,
    setEditingCell,
    setForecastAccuracyOpen,
    setGeneralNoteDraft,
    setIsMatrixModalOpen,
    setLiveSettlementVariances,
    setLiveTaxBreakdown,
    setLiveUnreconItems,
    setNoteModal,
    setOffsetModal,
    setOutgoingsSyncProgress,
    setOverwriteModal,
    setPulseNoteDraft,
    setReconData,
    setSalariesDrawerOpen,
    setSelectedClient,
    setShowEomCompleteWarnModal,
    setShowMatchConfirm,
    setStaffBreakdownOpen,
    setSuccessMsg,
    setTaxDrawerOpen,
    setTaxTxnsListOpen,
    setTransferSplitModal,
    setWorkbenchActions,
    showEomCompleteWarnModal,
    showMatchConfirm,
    spacerAfterTarget,
    spacerBeforeTarget,
    staffBreakdownOpen,
    targetCol,
    taxDrawerOpen,
    taxTxnsListOpen,
    totalColPosition,
    transferSplitModal,
    txColPosition,
    updatingReconStatus,
    workbenchActions,
  } = ctx;
  return (

    <div style={{ width: "100%", maxWidth: "100%" }}>
      {/* Top Header Card */}
      {/* Header card with title & client switcher */}
      <div style={{
        background: "#ffffff",
        border: "1px solid #e2e8f0",
        borderRadius: "8px",
        padding: "16px 20px",
        marginBottom: "16px",
        boxShadow: "0 1px 3px rgba(0,0,0,0.06)"
      }}>
        {/* Title row */}
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={handleBackToClients}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "all 0.15s ease",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f1f5f9";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                  e.currentTarget.style.color = "#475569";
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                <span>Cashflow recon</span>
              </h1>
              {selectedClient ? (
                <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                  {selectedClient}
                </div>
              ) : (
                <p style={{ margin: "4px 0 0", fontSize: "13px", color: "#64748b" }}>
                  Select a client to reconcile cashflow
                </p>
              )}
            </div>
          </div>

          {selectedClient && (
            <button
              type="button"
              onClick={() => loadData(selectedClient, { silent: Boolean(reconData) })}
              disabled={loading || isRefreshing}
              title="Refresh cashflow and transaction data"
              style={{
                padding: "6px 12px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                color: "#334155",
                fontSize: "12px",
                fontWeight: 600,
                cursor: (loading || isRefreshing) ? "default" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                transition: "all 0.15s ease",
                opacity: (loading || isRefreshing) ? 0.75 : 1
              }}
              onMouseEnter={(e) => {
                if (!loading && !isRefreshing) {
                  e.currentTarget.style.backgroundColor = "#f8fafc";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "#ffffff";
                e.currentTarget.style.borderColor = "#cbd5e1";
                e.currentTarget.style.color = "#334155";
              }}
            >
              {(loading || isRefreshing) ? (
                <Spinner size={12} />
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="23 4 23 10 17 10" />
                  <polyline points="1 20 1 14 7 14" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              )}
              <span>{(loading || isRefreshing) ? "Refreshing..." : "Refresh"}</span>
            </button>
          )}
        </div>

        {/* Selected Client Toolbar & Month Controls */}
        {selectedClient && (
          <div style={{
            marginTop: "14px",
            paddingTop: "14px",
            borderTop: "1px solid #f1f5f9",
            display: "flex",
            flexDirection: "column",
            gap: "12px"
          }}>
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "12px" }}>
              {/* Left: Month pill + Month arrows */}
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                {/* Target Month pill */}
                {reconData?.targetMonthLabel && (
                  <span style={{
                    fontSize: "15px",
                    fontWeight: "700",
                    background: "#f1f5f9",
                    color: "#1e293b",
                    border: "1px solid #e2e8f0",
                    padding: "4px 12px",
                    borderRadius: "8px"
                  }}>
                    {reconData.targetMonthLabel}
                  </span>
                )}

                {/* Month selector arrows (without Reset button) */}
                <div style={{ display: "flex", alignItems: "center", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", padding: "2px 4px", gap: "2px" }}>
                  <button
                    onClick={() => handleShiftMonth(-1)}
                    title="Previous month"
                    style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    ◀
                  </button>
                  <button
                    onClick={() => handleShiftMonth(1)}
                    title="Next month"
                    style={{ padding: "4px 8px", background: "none", border: "none", cursor: "pointer", fontSize: "13px", color: "#475569" }}
                  >
                    ▶
                  </button>
                </div>
              </div>

              {/* Right: Reconciled & ready toggle, EoM task complete, Sheet links, and Action buttons underneath */}
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "8px" }}>
                {/* Top row: Reconciled & ready + EoM complete + sheet links */}
                <div style={{ display: "flex", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                  {reconData && (
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <label style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          cursor: updatingReconStatus ? "wait" : "pointer",
                          userSelect: "none",
                          padding: "5px 10px",
                          borderRadius: "6px",
                          background: reconData?.isReconciledComplete
                            ? (quarantinedCategories.length > 0 ? "#fffbeb" : "#f0fdf4")
                            : "#f8fafc",
                          border: `1px solid ${reconData?.isReconciledComplete
                            ? (quarantinedCategories.length > 0 ? "#f59e0b" : "#86efac")
                            : "#cbd5e1"}`
                        }}>
                          <input
                            type="checkbox"
                            checked={Boolean(reconData?.isReconciledComplete)}
                            disabled={isReadOnly || updatingReconStatus}
                            onChange={handleToggleReconciledComplete}
                            style={{
                              width: "14px",
                              height: "14px",
                              cursor: isReadOnly ? "not-allowed" : "pointer",
                              accentColor: reconData?.isReconciledComplete && quarantinedCategories.length > 0 ? "#d97706" : "#15803d"
                            }}
                          />
                          <span style={{
                            fontSize: "12px",
                            fontWeight: "600",
                            color: reconData?.isReconciledComplete
                              ? (quarantinedCategories.length > 0 ? "#92400e" : "#15803d")
                              : "#475569"
                          }}>
                            Reconciled & ready for automated P&L updates
                          </span>
                          {updatingReconStatus && <Spinner size={11} />}
                        </label>
                        {reconData?.isReconciledComplete && quarantinedCategories.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              const el = typeof document !== "undefined" ? document.getElementById("cashflow-unmapped-categories-banner") : null;
                              el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
                            }}
                            style={{
                              padding: "4px 9px",
                              borderRadius: "999px",
                              background: "#fef3c7",
                              border: "1px solid #f59e0b",
                              color: "#92400e",
                              fontSize: "11px",
                              fontWeight: "700",
                              cursor: "pointer",
                              whiteSpace: "nowrap"
                            }}
                            title="Jump to held accounting categories awaiting mapping"
                          >
                            Pending category mapping ({quarantinedCategories.length})
                          </button>
                        )}
                      </div>
                      {/* Visual Progress Bar & Status for Outgoings P&L sync */}
                      {outgoingsSyncProgress.active && (
                        <div style={{
                          width: "100%",
                          minWidth: "240px",
                          marginTop: "5px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "4px",
                          background: outgoingsSyncProgress.stage === "warning" ? "#fffbeb" : "#ffffff",
                          border: `1px solid ${outgoingsSyncProgress.stage === "warning" ? "#f59e0b" : "#e2e8f0"}`,
                          borderRadius: "6px",
                          padding: "6px 8px",
                          boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)"
                        }}>
                          {/* Track & Filling Bar */}
                          <div style={{
                            width: "100%",
                            height: "6px",
                            background: "#e2e8f0",
                            borderRadius: "4px",
                            overflow: "hidden"
                          }}>
                            <div style={{
                              width: `${outgoingsSyncProgress.percent}%`,
                              height: "100%",
                              background: outgoingsSyncProgress.stage === "error"
                                ? "#ef4444"
                                : outgoingsSyncProgress.stage === "warning"
                                  ? "#d97706"
                                  : outgoingsSyncProgress.stage === "done"
                                    ? "#16a34a"
                                    : "linear-gradient(90deg, #0284c7 0%, #38bdf8 100%)",
                              transition: "width 0.4s ease, background 0.3s ease",
                              borderRadius: "4px"
                            }} />
                          </div>

                          {/* Stage Message & Live Percentage */}
                          <div style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            fontSize: "11px",
                            fontWeight: "500",
                            color: outgoingsSyncProgress.stage === "error"
                              ? "#dc2626"
                              : outgoingsSyncProgress.stage === "warning"
                                ? "#92400e"
                                : outgoingsSyncProgress.stage === "done"
                                  ? "#15803d"
                                  : "#475569"
                          }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                              {(outgoingsSyncProgress.stage === "saving" || outgoingsSyncProgress.stage === "syncing") && <Spinner size={10} />}
                              <span>{outgoingsSyncProgress.message}</span>
                            </span>
                            {outgoingsSyncProgress.stage !== "done" && outgoingsSyncProgress.stage !== "error" && outgoingsSyncProgress.stage !== "warning" && (
                              <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: "700", fontSize: "10.5px", color: "#0284c7" }}>
                                {outgoingsSyncProgress.percent}%
                              </span>
                            )}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {linkedTask && onTaskMarkedDone && (
                    <button
                      disabled={isReadOnly}
                      onClick={() => {
                        if (isReadOnly) return;
                        if (!isLinkedTaskDone && quarantinedCategories.length > 0) {
                          setShowEomCompleteWarnModal(true);
                          return;
                        }
                        onTaskMarkedDone(selectedClient, linkedTask.taskId);
                      }}
                      style={{
                        padding: "6px 12px",
                        background: isLinkedTaskDone
                          ? "#f0fdf4"
                          : (quarantinedCategories.length > 0 ? "#fffbeb" : "#f1f5f9"),
                        border: isLinkedTaskDone
                          ? "1px solid #86efac"
                          : (quarantinedCategories.length > 0 ? "1px solid #f59e0b" : "1px solid #cbd5e1"),
                        color: isLinkedTaskDone
                          ? "#166534"
                          : (quarantinedCategories.length > 0 ? "#92400e" : "#475569"),
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: isReadOnly ? "not-allowed" : "pointer",
                        opacity: isReadOnly ? 0.6 : 1
                      }}
                    >
                      {isLinkedTaskDone ? "✓ EoM task marked complete" : "Mark EoM task complete"}
                    </button>
                  )}
                </div>

                {/* Sub-row directly underneath: Check for updated transactions + Add unreconciled items + Restart month */}
                {workbenchActions && (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", justifyContent: "flex-end" }}>
                    <button
                      type="button"
                      onClick={() => !isReadOnly && workbenchActions.onUpdateBankTransactions()}
                      disabled={isReadOnly || workbenchActions.disabled}
                      title={isReadOnly ? "Read-only session" : "Check accounting bank feeds for new, updated, or deleted transactions"}
                      style={{
                        padding: "5px 10px",
                        background: "#f8fafc",
                        color: isReadOnly ? "#94a3b8" : "#0369a1",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: (isReadOnly || workbenchActions.disabled) ? "not-allowed" : "pointer",
                        opacity: isReadOnly ? 0.6 : 1,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      {workbenchActions.updatingTxns ? <Spinner size={11} /> : null}
                      <span>Check for updated transactions</span>
                    </button>

                    {workbenchActions.canAddUnreconciled && (
                      <button
                        type="button"
                        onClick={() => !isReadOnly && workbenchActions.onAddUnreconciled()}
                        disabled={isReadOnly || workbenchActions.disabled}
                        title={isReadOnly ? "Read-only session" : "Upload or paste unreconciled statement lines for a cash or non-cash account"}
                        style={{
                          padding: "5px 10px",
                          background: "#f8fafc",
                          color: isReadOnly ? "#94a3b8" : "#0369a1",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "11.5px",
                          fontWeight: "600",
                          cursor: (isReadOnly || workbenchActions.disabled) ? "not-allowed" : "pointer",
                          opacity: isReadOnly ? 0.6 : 1,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                          transition: "all 0.15s ease"
                        }}
                      >
                        Add unreconciled items
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => setForecastAccuracyOpen(true)}
                      title="Compare start-of-month forecast, pre-recon baseline, and actual bank figures"
                      style={{
                        padding: "5px 10px",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        border: "1px solid #bfdbfe",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      Forecast accuracy
                    </button>

                    <button
                      type="button"
                      onClick={() => !isReadOnly && workbenchActions.onRestartMonth()}
                      disabled={isReadOnly || workbenchActions.disabled}
                      title={isReadOnly ? "Read-only session" : "Clear all transaction and unreconciled data and restart guided setup"}
                      style={{
                        padding: "5px 10px",
                        background: "#f8fafc",
                        color: isReadOnly ? "#94a3b8" : "#0369a1",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "11.5px",
                        fontWeight: "600",
                        cursor: (isReadOnly || workbenchActions.disabled) ? "not-allowed" : "pointer",
                        opacity: isReadOnly ? 0.6 : 1,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "all 0.15s ease"
                      }}
                    >
                      Restart month
                    </button>
                  </div>
                )}
              </div>
            </div>
          </div>
        )}
      </div>

      {/* Messages / Alerts */}
      {error && (
        <div style={{ padding: "10px 14px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#b91c1c", fontSize: "13px", marginBottom: "14px" }}>
          {isAdmin ? error : sanitizeSpreadsheetTerms(error)}
        </div>
      )}
      {reconData && quarantinedCategories.length > 0 && (
        <UnmappedPlCategoriesBanner
          bannerId="cashflow-unmapped-categories-banner"
          categories={quarantinedCategories}
          clientName={selectedClient}
          clientId={currentClientInfo?.clientId || ""}
          targetMonthLabel={reconData?.targetMonthLabel || ""}
          highlightedMonthKeys={reconData?.targetMonthKey ? [reconData.targetMonthKey] : []}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          onCategoryClassified={async ({ categoryName }) => {
            const wasLast = quarantinedCategories.length <= 1;
            setSuccessMsg(`Mapped "${categoryName}" and synced P&L actuals.`);
            if (wasLast) {
              setOutgoingsSyncProgress((prev) =>
                prev.active && prev.stage === "warning"
                  ? { active: true, percent: 100, stage: "done", message: "All categories mapped — P&L actuals up to date" }
                  : prev
              );
              setTimeout(() => {
                setOutgoingsSyncProgress((prev) =>
                  prev.stage === "done" ? { active: false, percent: 0, stage: "", message: "" } : prev
                );
              }, 8000);
            }
            await loadData(selectedClient, { silent: true });
          }}
        />
      )}

      {reconData && !isReadOnly && (bankReconLoading || bankReconStatus) && (() => {
        const st = bankReconStatus?.reconStatus || bankReconStatus?.status || "loading";
        const isRecon = st === "reconciled";
        const isUnrecon = st === "unreconciled";
        const bannerBg = isRecon ? "#f0fdf4" : isUnrecon ? "#fffbeb" : "#f8fafc";
        const bannerBorder = isRecon ? "#bbf7d0" : isUnrecon ? "#fde68a" : "#e2e8f0";
        const sym = bankReconStatus?.currencySymbol || "£";
        const tool = bankReconStatus?.accountingTool || "None";
        const unreconLedgerCount = Number(bankReconStatus?.unreconciledCount || 0);
        const ledgerToolLabel = tool && tool !== "None" ? `${tool} ledger` : "ledger";
        const summaryParts = [];
        if (bankReconStatus && st !== "no_integration" && st !== "error") {
          if (bankReconStatus.hasPulseClosingBalance) {
            summaryParts.push(
              bankReconStatus.hasBankVsLedgerDiff
                ? `Bank ${formatReconMoney(bankReconStatus.pulseClosingTotal, sym)} vs ${ledgerToolLabel} ${formatReconMoney(bankReconStatus.ledgerTotal, sym)}`
                : `Bank matches ${ledgerToolLabel} (${formatReconMoney(bankReconStatus.pulseClosingTotal, sym)})`
            );
          } else {
            summaryParts.push("Closing bank balance not entered");
          }
          if (unreconLedgerCount > 0) {
            summaryParts.push(
              `${unreconLedgerCount} unreconciled ${ledgerToolLabel} item${unreconLedgerCount === 1 ? "" : "s"} (${formatReconMoney(bankReconStatus.unreconciledAbsTotal || 0, sym)})`
            );
          } else if (!bankReconStatus.hasPulseClosingBalance) {
            summaryParts.push(`No unreconciled ${ledgerToolLabel} items`);
          }
          summaryParts.push(
            bankReconStatus.lockDate ? `Locked to ${formatReconDate(bankReconStatus.lockDate)}` : "Not locked"
          );
          if (tool === "QuickBooks" && bankReconStatus.qbBreakdown) {
            summaryParts.push(
              `${bankReconStatus.qbBreakdown.clearedCount} cleared · ${bankReconStatus.qbBreakdown.reconciledCount} reconciled`
            );
          }
        }

        return (
          <div
            style={{
              marginBottom: "14px",
              padding: "10px 14px",
              borderRadius: "10px",
              background: bannerBg,
              border: `1px solid ${bannerBorder}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "12px",
              flexWrap: "wrap",
              fontSize: "12px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <span style={{ fontWeight: 700, color: "#0f172a" }}>
                {reconData?.targetMonthLabel || reconTargetMonthKey} bank reconciliation
              </span>
              <BankReconStatusBadge
                result={bankReconStatus}
                loading={bankReconLoading && !bankReconStatus}
                onClick={bankReconStatus ? () => setBankReconModalOpen(true) : null}
              />
              {tool !== "None" && (
                <span style={{ padding: "1px 7px", borderRadius: "6px", background: "#ffffff", border: "1px solid #cbd5e1", color: "#334155", fontSize: "11px", fontWeight: 600 }}>
                  {tool}
                </span>
              )}
              {bankReconStatus && st !== "no_integration" && st !== "error" && summaryParts.length > 0 && (
                <span style={{ color: "#475569", display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  {summaryParts.map((part, idx) => (
                    <React.Fragment key={idx}>
                      {idx > 0 && <span>·</span>}
                      <span>{part}</span>
                    </React.Fragment>
                  ))}
                </span>
              )}
              {bankReconStatus && (st === "no_integration" || st === "error") && bankReconStatus.note && (
                <span style={{ color: st === "error" ? "#b91c1c" : "#64748b" }}>
                  {isAdmin ? bankReconStatus.note : sanitizeSpreadsheetTerms(bankReconStatus.note)}
                </span>
              )}
            </div>

            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              {bankReconStatus && (
                <button
                  type="button"
                  onClick={() => setBankReconModalOpen(true)}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  View details
                </button>
              )}
              <button
                type="button"
                disabled={bankReconLoading}
                onClick={() => loadBankReconStatus({ forceRefresh: true })}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#1d4ed8",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: bankReconLoading ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                {bankReconLoading && <Spinner size={11} color="#1d4ed8" />}
                <span>{bankReconLoading ? "Checking..." : "Refresh"}</span>
              </button>
            </div>
          </div>
        );
      })()}

      {/* Main Content Area */}
      {!selectedClient ? (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const name = c.clientName || c.name || c;
            setSelectedClient(name);
          }}
          loading={loading}
          title="Select a client to reconcile cashflow:"
        />
      ) : loading ? (
        <div style={{ textAlign: "center", padding: "80px 20px", background: "#ffffff", borderRadius: "12px", border: "1px solid #e2e8f0" }}>
          <Spinner size={32} />
          <p style={{ fontSize: "14px", fontWeight: "600", color: "#1e293b", marginTop: "14px", marginBottom: "4px" }}>
            Loading cashflow recon data...
          </p>
          <p style={{ fontSize: "12px", color: "#64748b", margin: 0 }}>
            Retrieving figures for the selected month.
          </p>
        </div>
      ) : !reconData ? (
        error ? (
          <div style={{ textAlign: "center", padding: "56px 20px", background: "#fef2f2", borderRadius: "12px", border: "1px solid #fecaca", color: "#991b1b" }}>
            <p style={{ fontSize: "14px", fontWeight: "700", margin: "0 0 6px 0" }}>
              Unable to load cashflow reconciliation data
            </p>
            <p style={{ fontSize: "13px", margin: "0 0 14px 0" }}>
              {isAdmin ? error : sanitizeSpreadsheetTerms(error)}
            </p>
            <button
              type="button"
              onClick={() => loadData(selectedClient)}
              style={{ padding: "7px 16px", background: "#dc2626", color: "#ffffff", border: "none", borderRadius: "6px", fontSize: "13px", fontWeight: "600", cursor: "pointer" }}
            >
              Try again
            </button>
          </div>
        ) : (
          <div style={{ textAlign: "center", padding: "80px 20px", background: "#ffffff", borderRadius: "12px", border: "1px solid #e2e8f0" }}>
            <Spinner size={32} />
            <p style={{ fontSize: "14px", fontWeight: "600", color: "#1e293b", marginTop: "14px", marginBottom: "4px" }}>
              Loading cashflow recon data...
            </p>
            <p style={{ fontSize: "12px", color: "#64748b", margin: 0 }}>
              Retrieving figures for the selected month.
            </p>
          </div>
        )
      ) : (
        <>
          <CashflowWorkbenchView
            key={selectedClient || "none"}
            reconData={reconData}
            selectedClient={selectedClient}
            clientInfo={currentClientInfo}
            eomMonthKey={eomMonthKey}
            effectiveMonthKey={effectiveMonthKey}
            onRefresh={() => loadData(selectedClient, { silent: Boolean(reconData) })}
            onTabCreated={(tab) => {
              setReconData(prev => prev ? ({ ...prev, hasTargetTab: true, reconError: null }) : prev);
              loadData(selectedClient, { silent: Boolean(reconData) });
            }}
            isAdmin={isAdmin}
            isReadOnly={isReadOnly}
            groupedElements={groupedElements}
            targetCol={targetCol}
            nextCol={nextCol}
            isCombinedTransferMode={isCombinedTransferMode}
            combinedTransferTxVal={combinedTransferTxVal}
            getCategoryTxAmount={getCategoryTxAmount}
            isReconUsedForRow={isReconUsedForRow}
            isReconUsedForTransfer={isReconUsedForTransfer}
            onUseReconFigures={handleUseReconFigures}
            onUseCombinedTransferRecon={handleUseCombinedTransferRecon}
            onStartEdit={handleStartEdit}
            onToggleResolved={handleToggleResolved}
            onOpenNote={handleOpenNote}
            onOpenOffsetModal={handleOpenOffsetModal}
            onRequestMatchAll={() => setShowMatchConfirm(true)}
            onSwitchToMatrix={() => setIsMatrixModalOpen(true)}
            onRegisterActions={setWorkbenchActions}
            onLiveSignedActualsChange={handleLiveSignedActualsChange}
            onLiveUnreconItemsChange={setLiveUnreconItems}
            onLiveSettlementVariancesChange={setLiveSettlementVariances}
            onLiveTaxBreakdownChange={setLiveTaxBreakdown}
            onApplyVarianceNote={handleApplyVarianceNote}
            applyingRecon={applyingRecon}
            applyingReconRow={applyingReconRow}
            resolvingCellKey={resolvingCellKey}
            matchingActuals={matchingActuals}
            isRefreshing={Boolean(loading || isRefreshing)}
          />

          {/* 3-Month Rolling Cashflow Modal */}
          {isMatrixModalOpen && (
            <div
              onClick={() => setIsMatrixModalOpen(false)}
              style={{
                position: "fixed",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                background: "rgba(15, 23, 42, 0.55)",
                backdropFilter: "blur(2px)",
                zIndex: 1005,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "12px",
                  width: "96vw",
                  maxWidth: "1320px",
                  maxHeight: "min(92vh, 100%)",
                  display: "flex",
                  flexDirection: "column",
                  boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
                  border: "1px solid #cbd5e1",
                  overflow: "hidden"
                }}
              >
                {/* Modal Header */}
                <div style={{
                  padding: "14px 20px",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  background: "#f8fafc"
                }}>
                  <div>
                    <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                      3-month rolling cashflow
                    </h3>
                    <p style={{ margin: "2px 0 0", fontSize: "12px", color: "#64748b" }}>
                      {selectedClient} — {reconData?.targetMonthLabel || "Target month"}
                    </p>
                  </div>
                  <button
                    type="button"
                    onClick={() => setIsMatrixModalOpen(false)}
                    title="Close 3-month view"
                    style={{
                      background: "none",
                      border: "none",
                      fontSize: "20px",
                      lineHeight: "1",
                      cursor: "pointer",
                      color: "#64748b",
                      padding: "4px 8px",
                      borderRadius: "6px"
                    }}
                  >
                    ✕
                  </button>
                </div>

                {/* Modal Body */}
                <div style={{
                  flex: 1,
                  overflowY: "auto",
                  overflowX: "auto",
                  padding: "20px"
                }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: "12px", width: "fit-content", minWidth: "100%" }}>
                    {/* Cashflow Finalisation Toolbar: Match Actuals + Legend */}
                    <div style={{
                      padding: "10px 16px",
                      background: "#ffffff",
                      borderRadius: "10px",
                      border: "1px solid #cbd5e1",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "10px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                    }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                        <button
                          onClick={() => setShowMatchConfirm(true)}
                          disabled={isReadOnly || matchingActuals || !effectiveReconActuals}
                          title="Applies reconciliation figures to adjustments and marks all target month items resolved"
                          style={{
                            padding: "7px 16px",
                            background: isReadOnly ? "#94a3b8" : "#15803d",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: "700",
                            cursor: isReadOnly || matchingActuals || !effectiveReconActuals ? "not-allowed" : "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            boxShadow: "0 1px 2px rgba(0,0,0,0.06)"
                          }}
                        >
                          {matchingActuals ? <Spinner size={12} /> : null} Match actuals
                        </button>
                        <span style={{ fontSize: "12px", color: "#64748b" }}>
                          Applies bank recon figures and resolves all target month cash items
                        </span>
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "12px", fontSize: "11px", color: "#64748b", flexWrap: "wrap" }}>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#dcfce7", border: "1px solid #86efac", borderRadius: "2px", display: "inline-block" }}></span>
                          Matched transaction
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#fee2e2", border: "1px solid #fca5a5", borderRadius: "2px", display: "inline-block" }}></span>
                          Variance
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: RESOLVED_GREEN, border: "1px solid #86efac", borderRadius: "2px", display: "inline-block" }}></span>
                          Resolved actual
                        </span>
                        <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          <span style={{ width: "10px", height: "10px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "2px", display: "inline-block" }}></span>
                          Editable adjustment
                        </span>
                      </div>
                    </div>

                    {/* Overhauled Modern Cashflow Finalisation: Grouped Category Cards with Dedicated Total Column */}
                    <div style={{ width: "fit-content", maxWidth: "100%" }}>
                      <div style={{ overflowX: "auto", paddingBottom: "12px" }}>
                        <div style={{ minWidth: "972px", width: "fit-content" }}>
                          {/* 1. Header Bar: Segmented with clear blank space around Target Month */}
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: gridTemplateColumns,
                            alignItems: "stretch",
                            background: "transparent",
                            color: "#ffffff",
                            fontSize: "12px",
                            fontWeight: "700",
                            marginBottom: "10px"
                          }}>
                            <div style={{
                              padding: "10px 14px",
                              gridColumn: "1",
                              background: DARK_GREEN,
                              borderTopLeftRadius: "10px",
                              borderBottomLeftRadius: "10px",
                              display: "flex",
                              alignItems: "center"
                            }}>
                              Cash movement
                            </div>

                            {reconData.selectedCols.map((col, cIndex) => {
                              const isTarget = col.type === "target";
                              const gridCol = colPositions[cIndex];
                              const isPrev = cIndex === 0 || col.type === "prev";
                              const isLast = cIndex === reconData.selectedCols.length - 1;

                              return (
                                <React.Fragment key={col.colIdx}>
                                  <div
                                    style={{
                                      gridColumn: `${gridCol}`,
                                      padding: "10px 10px",
                                      textAlign: "right",
                                      background: isTarget ? "#15803d" : DARK_GREEN,
                                      borderTopLeftRadius: isTarget ? "10px" : (!isPrev && !isTarget ? "10px" : "0"),
                                      borderBottomLeftRadius: isTarget ? "10px" : (!isPrev && !isTarget ? "10px" : "0"),
                                      borderTopRightRadius: isPrev && !isTarget ? "10px" : (isLast ? "10px" : "0"),
                                      borderBottomRightRadius: isPrev && !isTarget ? "10px" : (isLast ? "10px" : "0"),
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "flex-end",
                                      gap: "6px"
                                    }}
                                  >
                                    <span>{col.label}</span>
                                  </div>

                                  {isTarget && (
                                    <>
                                      <div
                                        style={{
                                          gridColumn: `${totalColPosition}`,
                                          padding: "10px 10px",
                                          textAlign: "center",
                                          background: "#15803d",
                                          borderLeft: "1px solid rgba(255, 255, 255, 0.2)",
                                          fontWeight: "700",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "center"
                                        }}
                                      >
                                        Pulse total
                                      </div>
                                      <div
                                        style={{
                                          gridColumn: `${txColPosition}`,
                                          padding: "10px 10px",
                                          textAlign: "center",
                                          background: "#15803d",
                                          borderLeft: "1px solid rgba(255, 255, 255, 0.2)",
                                          borderTopRightRadius: "10px",
                                          borderBottomRightRadius: "10px",
                                          fontWeight: "700",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "center"
                                        }}
                                      >
                                        Transactions total
                                      </div>
                                    </>
                                  )}
                                </React.Fragment>
                              );
                            })}
                          </div>

                          {/* 2. Operational Movement Cards (with 8px gap between categories) */}
                          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                            {groupedElements.filter(e => !e.isSummary).map((elem) => {
                              if (elem.type === "compound_transfer") {
                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: gridTemplateColumns,
                                      gridTemplateRows: taxDrawerOpen ? "auto auto auto auto auto" : "auto auto auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #bae6fd",
                                      borderLeft: "4px solid #0284c7",
                                      borderRadius: "10px",
                                      boxShadow: "0 1px 3px rgba(2, 132, 199, 0.08)",
                                      overflow: "hidden",
                                      transition: "box-shadow 0.15s, border-color 0.15s"
                                    }}
                                  >
                                    {/* Spacers before/after Target Month */}
                                    {spacerBeforeTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerBeforeTarget}`,
                                          gridRow: "1 / span 4",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}
                                    {spacerAfterTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerAfterTarget}`,
                                          gridRow: "1 / span 4",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}

                                    {/* Row 1 Title: Corporation tax */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "1",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        flexDirection: "column",
                                        justifyContent: "center",
                                        gap: "4px"
                                      }}
                                    >
                                      <span>{elem.corpTitle || "Corporation tax"}</span>
                                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                                        <span style={{
                                          fontSize: "9px",
                                          fontWeight: "700",
                                          color: "#0369a1",
                                          background: "#e0f2fe",
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          width: "fit-content"
                                        }}>
                                          Transfers mode
                                        </span>
                                        <button
                                          type="button"
                                          onClick={() => setTaxDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 7px",
                                            background: taxDrawerOpen ? "#e0f2fe" : "#f1f5f9",
                                            color: taxDrawerOpen ? "#0369a1" : "#475569",
                                            border: `1px solid ${taxDrawerOpen ? "#7dd3fc" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={taxDrawerOpen ? "Hide tax transactions breakdown" : "Show tax transactions breakdown (Transfer, Corporation tax, VAT)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "9px" }}>{taxDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      </div>
                                    </div>

                                    {/* Row 2 Title: Corp tax adjustment */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "2",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc",
                                        borderBottom: "1px solid #e2e8f0"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Row 3 Title: VAT */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "3",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        alignItems: "center"
                                      }}
                                    >
                                      <span>{elem.vatTitle || "VAT"}</span>
                                    </div>

                                    {/* Row 4 Title: VAT adjustment */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "4",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Month Columns across all 4 rows */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const corpBaseCell = elem.corpBaseRow.cells[cIndex];
                                      const corpAdjCell = elem.corpAdjRow?.cells[cIndex];
                                      const vatBaseCell = elem.vatBaseRow.cells[cIndex];
                                      const vatAdjCell = elem.vatAdjRow?.cells[cIndex];

                                      const corpBaseVal = (corpBaseCell?.numVal !== undefined && corpBaseCell?.numVal !== null) ? corpBaseCell.numVal : parseAmount(corpBaseCell?.v);
                                      const corpAdjVal = (corpAdjCell?.numVal !== undefined && corpAdjCell?.numVal !== null) ? corpAdjCell.numVal : parseAmount(corpAdjCell?.v);
                                      const vatBaseVal = (vatBaseCell?.numVal !== undefined && vatBaseCell?.numVal !== null) ? vatBaseCell.numVal : parseAmount(vatBaseCell?.v);
                                      const vatAdjVal = (vatAdjCell?.numVal !== undefined && vatAdjCell?.numVal !== null) ? vatAdjCell.numVal : parseAmount(vatAdjCell?.v);

                                      const corpTotal = corpBaseVal + corpAdjVal;
                                      const vatTotal = vatBaseVal + vatAdjVal;
                                      const combinedTotalVal = corpTotal + vatTotal;
                                      const combinedTotalFmt = formatGBP(combinedTotalVal);

                                      const corpBg = corpBaseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");
                                      const vatBg = vatBaseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");

                                      return (
                                        <React.Fragment key={col.colIdx}>
                                          {/* Row 1: Corp tax base */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "1",
                                              padding: "8px 10px",
                                              background: corpBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.corpBaseRow, corpBaseCell)}
                                                  <button
                                                    onClick={() => !isReadOnly && handleToggleResolved(corpBaseCell, getReconRowKey(elem.corpBaseRow))}
                                                    disabled={isReadOnly || resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}`}
                                                    title={isReadOnly ? "Read-only session" : (corpBaseCell?.isResolved ? "Un-mark resolved" : "Mark resolved")}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: corpBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: corpBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: corpBaseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: isReadOnly ? "not-allowed" : (resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}` ? "wait" : "pointer"),
                                                      opacity: isReadOnly ? 0.6 : 1,
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.corpBaseRow)}_${corpBaseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {corpBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontWeight: "700", fontVariantNumeric: "tabular-nums", color: "#0f172a", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {corpBaseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.corpBaseRow, corpBaseCell)}
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontVariantNumeric: "tabular-nums", color: "#334155", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {corpBaseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 2: Corp tax adjustment */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "2",
                                              padding: "5px 10px 6px",
                                              background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                              borderBottom: "1px solid #e2e8f0",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.corpAdjRow, corpAdjCell)}
                                                  {nextCol && (
                                                    <button
                                                      type="button"
                                                      disabled={isReadOnly}
                                                      onClick={() => !isReadOnly && handleOpenOffsetModal({
                                                        baseRow: elem.corpBaseRow,
                                                        adjRow: elem.corpAdjRow,
                                                        title: "Corporation tax transfer",
                                                        mappedItemType: "corporation_tax"
                                                      })}
                                                      title={isReadOnly ? "Read-only session" : `Offset corporation tax transfer in ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #cbd5e1",
                                                        background: "#ffffff",
                                                        color: "#475569",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: isReadOnly ? "not-allowed" : "pointer",
                                                        opacity: isReadOnly ? 0.6 : 1
                                                      }}
                                                    >
                                                      ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                    </button>
                                                  )}
                                                </div>
                                                <span
                                                  onClick={() => !isReadOnly && handleStartEdit(elem.corpAdjRow, corpAdjCell)}
                                                  title={isReadOnly ? "Read-only session" : "Click to edit corporation tax adjustment"}
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: isReadOnly ? "default" : "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {corpAdjCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.corpAdjRow, corpAdjCell)}
                                                <span
                                                  onClick={() => !isReadOnly && handleStartEdit(elem.corpAdjRow, corpAdjCell)}
                                                  title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: isReadOnly ? "default" : "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {corpAdjCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 3: VAT base */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "3",
                                              padding: "8px 10px",
                                              background: vatBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.vatBaseRow, vatBaseCell)}
                                                  <button
                                                    onClick={() => !isReadOnly && handleToggleResolved(vatBaseCell, getReconRowKey(elem.vatBaseRow))}
                                                    disabled={isReadOnly || resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}`}
                                                    title={isReadOnly ? "Read-only session" : (vatBaseCell?.isResolved ? "Un-mark resolved" : "Mark resolved")}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: vatBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: vatBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: vatBaseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: isReadOnly ? "not-allowed" : (resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}` ? "wait" : "pointer"),
                                                      opacity: isReadOnly ? 0.6 : 1,
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.vatBaseRow)}_${vatBaseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {vatBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontWeight: "700", fontVariantNumeric: "tabular-nums", color: "#0f172a", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {vatBaseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.vatBaseRow, vatBaseCell)}
                                                <span style={{ display: "inline-block", minWidth: "80px", textAlign: "right", padding: "3px 8px", fontVariantNumeric: "tabular-nums", color: "#334155", fontSize: "12px", whiteSpace: "nowrap" }}>
                                                  {vatBaseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Row 4: VAT adjustment (with Combined Transfer Recon button) */}
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "4",
                                              padding: "5px 10px 6px",
                                              background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.vatAdjRow, vatAdjCell)}
                                                  {(() => {
                                                    const isReconUsed = isReconUsedForTransfer(elem);
                                                    const vatAdjKey = getReconRowKey(elem.vatAdjRow);
                                                    const isThisRowApplying = applyingRecon && (applyingReconRow === vatAdjKey || applyingReconRow === elem.vatAdjRow?.sheetRow);
                                                    return (
                                                      <button
                                                        type="button"
                                                        onClick={() => !isReadOnly && handleUseCombinedTransferRecon(elem, col)}
                                                        disabled={isReadOnly || applyingRecon}
                                                        title={isReadOnly ? "Read-only session" : (isReconUsed ? "Tax transfer reconciliation applied — click to adjust split" : "Split and reconcile combined Corporation tax & VAT against bank transfer total")}
                                                        style={{
                                                          padding: "2px 7px",
                                                          borderRadius: "4px",
                                                          border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                                          background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                                          color: isReconUsed ? "#166534" : "#1d4ed8",
                                                          fontSize: "9px",
                                                          fontWeight: "700",
                                                          textTransform: "uppercase",
                                                          cursor: (isReadOnly || applyingRecon) ? "not-allowed" : "pointer",
                                                          opacity: isReadOnly ? 0.6 : (isThisRowApplying ? 0.7 : 1),
                                                          flexShrink: 0,
                                                          display: "inline-flex",
                                                          alignItems: "center",
                                                          gap: "4px"
                                                        }}
                                                      >
                                                        {isThisRowApplying ? <Spinner size={9} /> : null}
                                                        {isReconUsed ? "Split" : "Recon / split"}
                                                      </button>
                                                    );
                                                  })()}
                                                  {nextCol && Math.abs(combinedTransferTxVal || 0) < 0.01 && Math.abs(corpTotal + vatTotal) >= 0.05 && (
                                                    <button
                                                      type="button"
                                                      disabled={isReadOnly}
                                                      onClick={() => !isReadOnly && handleUseCombinedTransferRecon(elem, col, { defaultMissed: true })}
                                                      title={isReadOnly ? "Read-only session" : `Defer missed ${col.label} VAT and corporation tax transfers separately to ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #fde68a",
                                                        background: "#fffbeb",
                                                        color: "#92400e",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: isReadOnly ? "not-allowed" : "pointer",
                                                        opacity: isReadOnly ? 0.6 : 1
                                                      }}
                                                    >
                                                      Missed transfer
                                                    </button>
                                                  )}
                                                  {nextCol && (
                                                    <button
                                                      type="button"
                                                      disabled={isReadOnly}
                                                      onClick={() => !isReadOnly && handleOpenOffsetModal({
                                                        baseRow: elem.vatBaseRow,
                                                        adjRow: elem.vatAdjRow,
                                                        title: "VAT transfer",
                                                        mappedItemType: "vat"
                                                      })}
                                                      title={isReadOnly ? "Read-only session" : `Offset VAT transfer in ${nextCol.label}`}
                                                      style={{
                                                        padding: "2px 6px",
                                                        borderRadius: "4px",
                                                        border: "1px solid #cbd5e1",
                                                        background: "#ffffff",
                                                        color: "#475569",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        cursor: isReadOnly ? "not-allowed" : "pointer",
                                                        opacity: isReadOnly ? 0.6 : 1
                                                      }}
                                                    >
                                                      ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                    </button>
                                                  )}
                                                </div>
                                                <span
                                                  onClick={() => !isReadOnly && handleStartEdit(elem.vatAdjRow, vatAdjCell)}
                                                  title={isReadOnly ? "Read-only session" : "Click to edit VAT / transfer adjustment"}
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: isReadOnly ? "default" : "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {vatAdjCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.vatAdjRow, vatAdjCell)}
                                                <span
                                                  onClick={() => !isReadOnly && handleStartEdit(elem.vatAdjRow, vatAdjCell)}
                                                  title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    cursor: isReadOnly ? "default" : "pointer",
                                                    fontVariantNumeric: "tabular-nums",
                                                    fontSize: "11px",
                                                    color: "#334155",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                    boxSizing: "border-box"
                                                  }}
                                                >
                                                  {vatAdjCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Spanning Pulse Total Column (All 4 rows) */}
                                          {isTargetCol && (
                                            <div
                                              style={{
                                                gridColumn: `${totalColPosition}`,
                                                gridRow: "1 / span 4",
                                                padding: "8px 10px",
                                                background: "#f0f9ff",
                                                borderLeft: "1px solid #bae6fd",
                                                borderRight: "1px solid #bae6fd",
                                                display: "flex",
                                                flexDirection: "column",
                                                alignItems: "center",
                                                justifyContent: "center",
                                                gap: "3px"
                                              }}
                                            >
                                              <span style={{ fontSize: "10px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                                Corp: {formatGBP(corpTotal)}
                                              </span>
                                              <span style={{ fontSize: "10px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                                VAT: {formatGBP(vatTotal)}
                                              </span>
                                              <div style={{ width: "80%", height: "1px", background: "#bae6fd", margin: "2px 0" }} />
                                              <span
                                                style={{
                                                  fontSize: "12px",
                                                  fontWeight: "700",
                                                  fontVariantNumeric: "tabular-nums",
                                                  color: "#0f172a"
                                                }}
                                                title={`Combined Corporation tax (${formatGBP(corpTotal)}) + VAT (${formatGBP(vatTotal)}) = ${combinedTotalFmt}`}
                                              >
                                                {combinedTotalFmt}
                                              </span>
                                            </div>
                                          )}

                                          {/* Spanning Transactions Total (Transfer) Column (All 4 rows) */}
                                          {isTargetCol && (() => {
                                            const txVal = combinedTransferTxVal;
                                            const isAvailable = txVal !== null && txVal !== undefined;
                                            const isMatch = isAvailable && Math.abs(combinedTotalVal - txVal) < 0.05;
                                            return (
                                              <div
                                                style={{
                                                  gridColumn: `${txColPosition}`,
                                                  gridRow: "1 / span 4",
                                                  padding: "8px 10px",
                                                  background: "#f0f9ff",
                                                  borderRight: "1px solid #bae6fd",
                                                  display: "flex",
                                                  flexDirection: "column",
                                                  alignItems: "center",
                                                  justifyContent: "center",
                                                  gap: "4px"
                                                }}
                                              >
                                                <span style={{ fontSize: "9px", fontWeight: "700", color: "#0369a1", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                                  Tax total
                                                </span>
                                                {isAvailable ? (
                                                  <button
                                                    type="button"
                                                    onClick={() => setTaxDrawerOpen(prev => !prev)}
                                                    style={{
                                                      padding: "4px 10px",
                                                      borderRadius: "14px",
                                                      fontSize: "11px",
                                                      fontWeight: "700",
                                                      fontVariantNumeric: "tabular-nums",
                                                      background: isMatch ? "#dcfce7" : "#fee2e2",
                                                      color: isMatch ? "#166534" : "#991b1b",
                                                      border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                                      display: "inline-block",
                                                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                      cursor: "pointer"
                                                    }}
                                                    title={formatTaxTotalTooltip({ taxBreakdown: effectiveTaxBreakdown, txVal, combinedTotalVal, isMatch })}
                                                  >
                                                    {formatGBP(txVal)}
                                                  </button>
                                                ) : (
                                                  <span style={{ color: "#94a3b8", fontSize: "12px" }}>—</span>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </React.Fragment>
                                      );
                                    })}

                                    {taxDrawerOpen && effectiveTaxBreakdown && (
                                      <TaxTransferBreakdownDrawer
                                        taxBreakdown={effectiveTaxBreakdown}
                                        onClose={() => setTaxDrawerOpen(false)}
                                        txnsListOpen={taxTxnsListOpen}
                                        onToggleTxnsList={() => setTaxTxnsListOpen(prev => !prev)}
                                        gridRow="5"
                                        compact={false}
                                        currencySymbol={bankReconStatus?.currencySymbol || "£"}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              if (elem.type === "compound") {
                                const modalTargetCIdx = (reconData?.selectedCols || []).findIndex(c => c.type === "target");
                                const modalTargetBaseCell = modalTargetCIdx >= 0 ? elem.baseRow?.cells?.[modalTargetCIdx] : null;
                                const modalTargetAdjCell = modalTargetCIdx >= 0 ? elem.adjRow?.cells?.[modalTargetCIdx] : null;
                                const modalTargetBaseVal = (modalTargetBaseCell?.numVal !== undefined && modalTargetBaseCell?.numVal !== null) ? modalTargetBaseCell.numVal : parseAmount(modalTargetBaseCell?.v);
                                const modalTargetAdjVal = (modalTargetAdjCell?.numVal !== undefined && modalTargetAdjCell?.numVal !== null) ? modalTargetAdjCell.numVal : parseAmount(modalTargetAdjCell?.v);
                                const modalTargetTotalVal = modalTargetBaseVal + modalTargetAdjVal;
                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: gridTemplateColumns,
                                      gridTemplateRows: elem.mappedItemType === "salaries" && salariesDrawerOpen ? "auto auto auto" : "auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "10px",
                                      boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
                                      overflow: "hidden",
                                      transition: "box-shadow 0.15s, border-color 0.15s"
                                    }}
                                    onMouseEnter={(e) => {
                                      e.currentTarget.style.borderColor = "#cbd5e1";
                                      e.currentTarget.style.boxShadow = "0 3px 6px -1px rgba(15, 23, 42, 0.07)";
                                    }}
                                    onMouseLeave={(e) => {
                                      e.currentTarget.style.borderColor = "#e2e8f0";
                                      e.currentTarget.style.boxShadow = "0 1px 2px rgba(15, 23, 42, 0.04)";
                                    }}
                                  >
                                    {/* Row 1: Forecast Category Title */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "1",
                                        padding: "8px 14px",
                                        fontWeight: "700",
                                        fontSize: "13px",
                                        color: "#0f172a",
                                        borderBottom: "1px dashed #f1f5f9",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: "6px",
                                        flexWrap: "wrap"
                                      }}
                                    >
                                      <span>{elem.title}</span>
                                      {(elem.mappedItemType === "vat" || elem.mappedItemType === "corporation_tax" || elem.mappedItemType === "tax_transfer") && (() => {
                                        const taxMeta = reconData?.taxBillsForMonth || {};
                                        const matchingBills = elem.mappedItemType === "vat"
                                          ? (taxMeta.vat || [])
                                          : elem.mappedItemType === "corporation_tax"
                                            ? (taxMeta.corpTax || [])
                                            : [...(taxMeta.vat || []), ...(taxMeta.corpTax || [])];
                                        if (!matchingBills.length) return null;
                                        return (
                                          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                            {matchingBills.map((tb) => {
                                              const badgeLabel = tb.cashflowMode === "transfers_rebalance"
                                                ? "Tax pot rebalance"
                                                : tb.isSplit
                                                  ? `Instalment ${tb.instalmentIndex} of ${tb.instalmentCount}`
                                                  : "Confirmed bill";
                                              const typeTxt = tb.taxType === "vat" ? "VAT" : "Corporation tax";
                                              const tip = `${typeTxt} (${tb.periodLabel || tb.periodKey}): ${formatGBP(tb.amount)}`;
                                              return (
                                                <span
                                                  key={`${tb.billId}_${tb.instalmentIndex}`}
                                                  title={tip}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#eff6ff",
                                                    color: "#1d4ed8",
                                                    border: "1px solid #bfdbfe",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  {badgeLabel}
                                                </span>
                                              );
                                            })}
                                          </span>
                                        );
                                      })()}
                                      {elem.mappedItemType === "salaries" && Math.abs(Number(reconData?.salariesProfitShare?.forecastAmount) || 0) >= 0.01 && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(true)}
                                          title="Includes forecast profit share payment — click to inspect breakdown"
                                          style={{
                                            padding: "2px 7px",
                                            background: "#eef2ff",
                                            color: "#3730a3",
                                            border: "1px solid #c7d2fe",
                                            borderRadius: "4px",
                                            fontSize: "10px",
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
                                            padding: "2px 7px",
                                            background: "#ecfdf5",
                                            color: "#065f46",
                                            border: "1px solid #a7f3d0",
                                            borderRadius: "4px",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {reconData.salariesProfitShare.sourceFyLabel || "Profit share"} settled via payroll
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 7px",
                                            background: salariesDrawerOpen ? "#eff6ff" : "#f1f5f9",
                                            color: salariesDrawerOpen ? "#1d4ed8" : "#475569",
                                            border: `1px solid ${salariesDrawerOpen ? "#93c5fd" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={salariesDrawerOpen ? "Hide salaries element breakdown" : "Show salaries element breakdown (Wages, PAYE/HMRC, Pension, Profit share)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "9px" }}>{salariesDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      )}
                                    </div>

                                    {/* Spacers before/after Target Month */}
                                    {spacerBeforeTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerBeforeTarget}`,
                                          gridRow: "1 / span 2",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}
                                    {spacerAfterTarget && (
                                      <div
                                        style={{
                                          gridColumn: `${spacerAfterTarget}`,
                                          gridRow: "1 / span 2",
                                          background: "#f8fafc",
                                          borderLeft: "1px solid #e2e8f0",
                                          borderRight: "1px solid #e2e8f0"
                                        }}
                                      />
                                    )}

                                    {/* Row 1: Forecast Month Columns */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const baseCell = elem.baseRow.cells[cIndex];
                                      const adjCell = elem.adjRow?.cells[cIndex];
                                      const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
                                      const adjVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null) ? adjCell.numVal : parseAmount(adjCell?.v);
                                      const totalVal = baseVal + adjVal;
                                      const totalFmt = formatGBP(totalVal);
                                      let cellBg = baseCell?.isResolved ? RESOLVED_GREEN : (isTargetCol ? "#f8fafc" : "#ffffff");

                                      return (
                                        <React.Fragment key={col.colIdx}>
                                          <div
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              gridRow: "1",
                                              padding: "8px 10px",
                                              background: cellBg,
                                              borderBottom: "1px dashed #f1f5f9",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: isTargetCol ? "space-between" : "flex-end",
                                              gap: "6px"
                                            }}
                                          >
                                            {isTargetCol ? (
                                              <>
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                  {renderNoteButton(elem.baseRow, baseCell)}
                                                  <button
                                                    onClick={() => !isReadOnly && handleToggleResolved(baseCell, getReconRowKey(elem.baseRow))}
                                                    disabled={isReadOnly || resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}`}
                                                    title={isReadOnly ? "Read-only session" : (baseCell?.isResolved ? "Un-mark resolved" : "Mark resolved")}
                                                    style={{
                                                      padding: "2px 7px",
                                                      borderRadius: "4px",
                                                      border: baseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                                      background: baseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                                      color: baseCell?.isResolved ? "#166534" : "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      textTransform: "uppercase",
                                                      cursor: isReadOnly ? "not-allowed" : (resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}` ? "wait" : "pointer"),
                                                      opacity: isReadOnly ? 0.6 : 1,
                                                      flexShrink: 0,
                                                      display: "inline-flex",
                                                      alignItems: "center",
                                                      gap: "4px"
                                                    }}
                                                  >
                                                    {resolvingCellKey === `${getReconRowKey(elem.baseRow)}_${baseCell?.colIdx}` ? <Spinner size={9} /> : null}
                                                    {baseCell?.isResolved ? "Resolved" : "Resolve"}
                                                  </button>
                                                </div>
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontWeight: "700",
                                                    fontVariantNumeric: "tabular-nums",
                                                    color: "#0f172a",
                                                    fontSize: "12px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {baseCell?.v || "£0.00"}
                                                </span>
                                              </>
                                            ) : (
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.baseRow, baseCell)}
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontVariantNumeric: "tabular-nums",
                                                    color: "#334155",
                                                    fontSize: "12px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {baseCell?.v || "£0.00"}
                                                </span>
                                              </div>
                                            )}
                                          </div>

                                          {/* Spanning Net Total Column (Unshaded) */}
                                          {isTargetCol && (
                                            <div
                                              style={{
                                                gridColumn: `${totalColPosition}`,
                                                gridRow: "1 / span 2",
                                                padding: "6px 10px",
                                                background: "#f8fafc",
                                                borderLeft: "1px solid #e2e8f0",
                                                borderRight: "1px solid #e2e8f0",
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "center"
                                              }}
                                            >
                                              <span
                                                data-sum-currency="£"
                                                data-sum-thousands=","
                                                data-sum-decimals="2"
                                                data-sum-key={`recon_3m:${elem.id}:pulse_total`}
                                                data-sum-value={totalVal}
                                                style={{
                                                  fontSize: "12px",
                                                  fontWeight: "700",
                                                  fontVariantNumeric: "tabular-nums",
                                                  color: "#0f172a",
                                                  display: "inline-block"
                                                }}
                                                title={`Forecast: ${baseCell?.v || "£0.00"} + Adjustment: ${adjCell?.v || "£0.00"} = Net: ${totalFmt}`}
                                              >
                                                {totalFmt}
                                              </span>
                                            </div>
                                          )}

                                          {/* Spanning Transaction Amount Column */}
                                          {isTargetCol && (() => {
                                            const txVal = getCategoryTxAmount(elem.mappedItemType, elem.title);
                                            const isAvailable = txVal !== null && txVal !== undefined;
                                            const isMatch = isAvailable && Math.abs(totalVal - txVal) < 0.05;
                                            return (
                                              <div
                                                style={{
                                                  gridColumn: `${txColPosition}`,
                                                  gridRow: "1 / span 2",
                                                  padding: "6px 10px",
                                                  background: "#f8fafc",
                                                  borderRight: "1px solid #e2e8f0",
                                                  display: "flex",
                                                  alignItems: "center",
                                                  justifyContent: "center"
                                                }}
                                              >
                                                {isAvailable ? (
                                                  <span
                                                    data-sum-currency="£"
                                                    data-sum-thousands=","
                                                    data-sum-decimals="2"
                                                    data-sum-key={`recon_3m:${elem.id}:tx_total`}
                                                    data-sum-value={txVal}
                                                    style={{
                                                      padding: "4px 10px",
                                                      borderRadius: "14px",
                                                      fontSize: "11px",
                                                      fontWeight: "700",
                                                      fontVariantNumeric: "tabular-nums",
                                                      background: isMatch ? "#dcfce7" : "#fee2e2",
                                                      color: isMatch ? "#166534" : "#991b1b",
                                                      border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                                      display: "inline-block",
                                                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                                    }}
                                                    title={isMatch
                                                      ? `Matches Total (Net): ${formatGBP(txVal)}`
                                                      : `Mismatch: Transaction amount ${formatGBP(txVal)} vs Total (Net) ${formatGBP(totalVal)} (Diff: ${formatGBP(txVal - totalVal)})`
                                                    }
                                                  >
                                                    {formatGBP(txVal)}
                                                  </span>
                                                ) : (
                                                  <span style={{ color: "#94a3b8", fontSize: "12px" }}>—</span>
                                                )}
                                              </div>
                                            );
                                          })()}
                                        </React.Fragment>
                                      );
                                    })}

                                    {/* Row 2: Adjustment Label */}
                                    <div
                                      style={{
                                        gridColumn: "1",
                                        gridRow: "2",
                                        padding: "6px 14px 7px 24px",
                                        color: "#64748b",
                                        fontStyle: "italic",
                                        fontSize: "11px",
                                        display: "flex",
                                        alignItems: "center",
                                        background: "#fafbfc"
                                      }}
                                    >
                                      <span>↳ Adjustment</span>
                                    </div>

                                    {/* Row 2: Adjustment Month Columns */}
                                    {reconData.selectedCols.map((col, cIndex) => {
                                      const isTargetCol = col.type === "target";
                                      const gridCol = colPositions[cIndex];
                                      const adjCell = elem.adjRow?.cells[cIndex];

                                      return (
                                        <div
                                          key={`adj_${col.colIdx}`}
                                          style={{
                                            gridColumn: `${gridCol}`,
                                            gridRow: "2",
                                            padding: "5px 10px 6px",
                                            background: isTargetCol ? "#f8fafc" : "#fafbfc",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: isTargetCol ? "space-between" : "flex-end",
                                            gap: "6px"
                                          }}
                                        >
                                          {isTargetCol ? (
                                            <>
                                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
                                                {renderNoteButton(elem.adjRow, adjCell, col)}
                                                {(() => {
                                                  const isReconUsed = isReconUsedForRow(elem.baseRow);
                                                  const adjKey = getReconRowKey(elem.adjRow);
                                                  const targetAdjKey = getReconTargetAdjRowKey(elem.baseRow);
                                                  const isThisRowApplying = applyingRecon && (
                                                    applyingReconRow === adjKey ||
                                                    applyingReconRow === targetAdjKey ||
                                                    applyingReconRow === elem.adjRow?.sheetRow ||
                                                    applyingReconRow === elem.baseRow?.targetAdjustmentRow
                                                  );
                                                  return (
                                                    <button
                                                      onClick={() => !isReadOnly && handleUseReconFigures(elem.baseRow, elem.baseRow.cells[cIndex])}
                                                      disabled={isReadOnly || applyingRecon}
                                                      title={isReadOnly ? "Read-only session" : (isReconUsed ? "Recon actual figure is currently applied" : `Apply recon actual for ${elem.title}`)}
                                                      style={{
                                                        padding: "2px 7px",
                                                        borderRadius: "4px",
                                                        border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                                        background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                                        color: isReconUsed ? "#166534" : "#1d4ed8",
                                                        fontSize: "9px",
                                                        fontWeight: "700",
                                                        textTransform: "uppercase",
                                                        cursor: (isReadOnly || applyingRecon) ? "not-allowed" : "pointer",
                                                        opacity: isReadOnly ? 0.6 : (isThisRowApplying ? 0.7 : 1),
                                                        flexShrink: 0,
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        gap: "4px"
                                                      }}
                                                    >
                                                      {isThisRowApplying ? <Spinner size={9} /> : null}
                                                      Recon
                                                    </button>
                                                  );
                                                })()}
                                                {nextCol && (
                                                  <button
                                                    type="button"
                                                    disabled={isReadOnly}
                                                    onClick={() => !isReadOnly && handleOpenOffsetModal({
                                                      baseRow: elem.baseRow,
                                                      adjRow: elem.adjRow,
                                                      title: elem.title,
                                                      mappedItemType: elem.mappedItemType
                                                    })}
                                                    title={isReadOnly ? "Read-only session" : `Offset in ${nextCol.label}`}
                                                    style={{
                                                      padding: "2px 6px",
                                                      borderRadius: "4px",
                                                      border: "1px solid #cbd5e1",
                                                      background: "#ffffff",
                                                      color: "#475569",
                                                      fontSize: "9px",
                                                      fontWeight: "700",
                                                      cursor: isReadOnly ? "not-allowed" : "pointer",
                                                      opacity: isReadOnly ? 0.6 : 1
                                                    }}
                                                  >
                                                    ⇄ {(nextCol.label || "Next").split(" ")[0]}
                                                  </button>
                                                )}
                                              </div>

                                              {/* Thin Grey Input Box for Adjustment */}
                                              <span
                                                onClick={() => !isReadOnly && handleStartEdit(elem.adjRow, adjCell)}
                                                title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                                style={{
                                                  display: "inline-block",
                                                  minWidth: "80px",
                                                  textAlign: "right",
                                                  padding: "3px 8px",
                                                  background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                  border: "1px solid #cbd5e1",
                                                  borderRadius: "4px",
                                                  cursor: isReadOnly ? "default" : "pointer",
                                                  fontVariantNumeric: "tabular-nums",
                                                  fontSize: "11px",
                                                  color: "#334155",
                                                  fontWeight: "600",
                                                  boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                  whiteSpace: "nowrap",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                {adjCell?.v || "£0.00"}
                                              </span>
                                            </>
                                          ) : (
                                            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
                                              {renderNoteButton(elem.adjRow, adjCell, col)}
                                              <span
                                                onClick={() => !isReadOnly && handleStartEdit(elem.adjRow, adjCell)}
                                                title={isReadOnly ? "Read-only session" : "Click to edit adjustment"}
                                                style={{
                                                  display: "inline-block",
                                                  minWidth: "80px",
                                                  textAlign: "right",
                                                  padding: "3px 8px",
                                                  background: isReadOnly ? "#f8fafc" : "#ffffff",
                                                  border: "1px solid #cbd5e1",
                                                  borderRadius: "4px",
                                                  cursor: isReadOnly ? "default" : "pointer",
                                                  fontVariantNumeric: "tabular-nums",
                                                  fontSize: "11px",
                                                  color: "#334155",
                                                  fontWeight: "600",
                                                  whiteSpace: "nowrap",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                {adjCell?.v || "£0.00"}
                                              </span>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })}

                                    {/* Expandable Salaries Breakdown Drawer */}
                                    {elem.mappedItemType === "salaries" && salariesDrawerOpen && (
                                      <SalariesBreakdownDrawer
                                        cashflowComparisons={reconData?.cashflowComparisons || []}
                                        salariesProfitShare={reconData?.salariesProfitShare || null}
                                        salariesBaseVal={modalTargetBaseVal}
                                        salariesAdjVal={modalTargetAdjVal}
                                        salariesPulseTotalVal={modalTargetTotalVal}
                                        staffPayrollBreakdown={reconData?.staffPayrollBreakdown || []}
                                        generatedSalariesNote={reconData?.generatedSalariesNote || ""}
                                        isLoading={Boolean(loading || isRefreshing)}
                                        isReadOnly={isReadOnly}
                                        staffBreakdownOpen={staffBreakdownOpen}
                                        onToggleStaffBreakdown={() => setStaffBreakdownOpen(prev => !prev)}
                                        onClose={() => setSalariesDrawerOpen(false)}
                                        onApplySalariesNote={handleApplySalariesNote}
                                        applyingSalariesNote={applyingSalariesNote}
                                        compact={false}
                                        showSumAttrs={true}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              // Single operational card
                              const row = elem.row;
                              return (
                                <div
                                  key={elem.id}
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: gridTemplateColumns,
                                    alignItems: "center",
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "10px",
                                    boxShadow: "0 1px 2px rgba(15, 23, 42, 0.04)",
                                    overflow: "hidden"
                                  }}
                                >
                                  {/* Spacers before/after Target Month */}
                                  {spacerBeforeTarget && (
                                    <div
                                      style={{
                                        gridColumn: `${spacerBeforeTarget}`,
                                        background: "#f8fafc",
                                        borderLeft: "1px solid #e2e8f0",
                                        borderRight: "1px solid #e2e8f0",
                                        alignSelf: "stretch"
                                      }}
                                    />
                                  )}
                                  {spacerAfterTarget && (
                                    <div
                                      style={{
                                        gridColumn: `${spacerAfterTarget}`,
                                        background: "#f8fafc",
                                        borderLeft: "1px solid #e2e8f0",
                                        borderRight: "1px solid #e2e8f0",
                                        alignSelf: "stretch"
                                      }}
                                    />
                                  )}
                                  <div style={{ gridColumn: "1", padding: "8px 14px", fontWeight: "600", fontSize: "12px", color: "#1e293b" }}>
                                    {elem.title}
                                  </div>
                                  {row.cells.map((cell, cIndex) => {
                                    const isTargetCol = reconData.selectedCols[cIndex]?.type === "target";
                                    const gridCol = colPositions[cIndex];
                                    if (isTargetCol) {
                                      return (
                                        <div
                                          key={cell.colIdx}
                                          style={{
                                            gridColumn: `${gridCol} / ${gridCol + 3}`,
                                            padding: "8px 10px",
                                            textAlign: "right",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "flex-end",
                                            gap: "6px"
                                          }}
                                        >
                                          {renderNoteButton(row, cell)}
                                          <span
                                            style={{
                                              display: "inline-block",
                                              minWidth: "80px",
                                              textAlign: "right",
                                              padding: "3px 8px",
                                              border: "1px solid transparent",
                                              boxSizing: "border-box",
                                              fontVariantNumeric: "tabular-nums",
                                              fontSize: "12px",
                                              color: "#334155",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {cell.v || ""}
                                          </span>
                                        </div>
                                      );
                                    }
                                    return (
                                      <div
                                        key={cell.colIdx}
                                        style={{
                                          gridColumn: `${gridCol}`,
                                          padding: "8px 10px",
                                          textAlign: "right",
                                          display: "flex",
                                          alignItems: "center",
                                          justifyContent: "flex-end",
                                          gap: "6px"
                                        }}
                                      >
                                        {renderNoteButton(row, cell)}
                                        <span
                                          style={{
                                            display: "inline-block",
                                            minWidth: "80px",
                                            textAlign: "right",
                                            padding: "3px 8px",
                                            border: "1px solid transparent",
                                            boxSizing: "border-box",
                                            fontVariantNumeric: "tabular-nums",
                                            fontSize: "12px",
                                            color: "#334155",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {cell.v || ""}
                                        </span>
                                      </div>
                                    );
                                  })}
                                </div>
                              );
                            })}
                          </div>

                          {/* 3. Section Separator for Reconciliation & Cash Balance */}
                          {groupedElements.some(e => e.isSummary) && (
                            <>
                              <div style={{
                                display: "flex",
                                alignItems: "center",
                                gap: "12px",
                                marginTop: "16px",
                                marginBottom: "10px",
                                padding: "0 4px"
                              }}>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                                <span style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                                  Reconciliation & cash balance
                                </span>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                              </div>

                              {/* 4. Summary & Balance Cards */}
                              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                                {groupedElements.filter(e => e.isSummary).map((elem) => {
                                  const row = elem.row;
                                  const isDiff = elem.isDifference;
                                  const isActualClosing = elem.title.toLowerCase().includes("actual closing balance");
                                  const isClosing = elem.title.toLowerCase().includes("closing balance");
                                  const isOpening = elem.title.toLowerCase().includes("opening balance");
                                  const isNet = elem.title.toLowerCase().includes("net cash movement");

                                  let cardBg = "#ffffff";
                                  let cardBorder = "1px solid #e2e8f0";
                                  const targetCell = row.cells.find((_, cIdx) => reconData.selectedCols[cIdx]?.type === "target");
                                  const hasTargetVal = targetCell?.v !== undefined && targetCell?.v !== null && String(targetCell.v).trim() !== "";
                                  const valNum = parseAmount(targetCell?.v);
                                  const isTargetInBalance = isDiff && hasTargetVal && Math.abs(valNum) < 0.005;
                                  const isTargetMissingActual = isDiff && !hasTargetVal;

                                  if (isDiff) {
                                    if (isTargetInBalance) {
                                      cardBg = "#f0fdf4";
                                      cardBorder = "1px solid #86efac";
                                    } else if (isTargetMissingActual) {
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
                                  } else if (isOpening) {
                                    cardBg = "#fafbfc";
                                    cardBorder = "1px solid #e2e8f0";
                                  }

                                  const targetDiffColor = isTargetInBalance ? "#166534" : (isTargetMissingActual ? "#92400e" : "#991b1b");

                                  return (
                                    <div
                                      key={elem.id}
                                      style={{
                                        display: "grid",
                                        gridTemplateColumns: gridTemplateColumns,
                                        alignItems: "center",
                                        background: cardBg,
                                        border: cardBorder,
                                        borderRadius: "10px",
                                        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.03)",
                                        overflow: "hidden"
                                      }}
                                    >
                                      {/* Spacers before/after Target Month */}
                                      {spacerBeforeTarget && (
                                        <div
                                          style={{
                                            gridColumn: `${spacerBeforeTarget}`,
                                            background: "#f8fafc",
                                            borderLeft: "1px solid #e2e8f0",
                                            borderRight: "1px solid #e2e8f0",
                                            alignSelf: "stretch"
                                          }}
                                        />
                                      )}
                                      {spacerAfterTarget && (
                                        <div
                                          style={{
                                            gridColumn: `${spacerAfterTarget}`,
                                            background: "#f8fafc",
                                            borderLeft: "1px solid #e2e8f0",
                                            borderRight: "1px solid #e2e8f0",
                                            alignSelf: "stretch"
                                          }}
                                        />
                                      )}
                                      {/* Title */}
                                      <div
                                        style={{
                                          gridColumn: "1",
                                          padding: "9px 14px",
                                          fontWeight: elem.isSummary ? "700" : "500",
                                          fontSize: "12px",
                                          color: isDiff ? targetDiffColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                          display: "flex",
                                          alignItems: "center",
                                          gap: "8px"
                                        }}
                                      >
                                        <span>{elem.title}</span>
                                      {(elem.mappedItemType === "vat" || elem.mappedItemType === "corporation_tax" || elem.mappedItemType === "tax_transfer") && (() => {
                                        const taxMeta = reconData?.taxBillsForMonth || {};
                                        const matchingBills = elem.mappedItemType === "vat"
                                          ? (taxMeta.vat || [])
                                          : elem.mappedItemType === "corporation_tax"
                                            ? (taxMeta.corpTax || [])
                                            : [...(taxMeta.vat || []), ...(taxMeta.corpTax || [])];
                                        if (!matchingBills.length) return null;
                                        return (
                                          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                            {matchingBills.map((tb) => {
                                              const badgeLabel = tb.cashflowMode === "transfers_rebalance"
                                                ? "Tax pot rebalance"
                                                : tb.isSplit
                                                  ? `Instalment ${tb.instalmentIndex} of ${tb.instalmentCount}`
                                                  : "Confirmed bill";
                                              const typeTxt = tb.taxType === "vat" ? "VAT" : "Corporation tax";
                                              const tip = `${typeTxt} (${tb.periodLabel || tb.periodKey}): ${formatGBP(tb.amount)}`;
                                              return (
                                                <span
                                                  key={`${tb.billId}_${tb.instalmentIndex}`}
                                                  title={tip}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#eff6ff",
                                                    color: "#1d4ed8",
                                                    border: "1px solid #bfdbfe",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "600",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  {badgeLabel}
                                                </span>
                                              );
                                            })}
                                          </span>
                                        );
                                      })()}
                                        {isTargetInBalance && (
                                          <span style={{
                                            fontSize: "9px",
                                            padding: "1px 6px",
                                            background: "#dcfce7",
                                            color: "#166534",
                                            borderRadius: "4px",
                                            fontWeight: "800",
                                            textTransform: "uppercase"
                                          }}>
                                            In balance ✓
                                          </span>
                                        )}
                                        {isTargetMissingActual && (
                                          <span style={{
                                            fontSize: "9px",
                                            padding: "1px 6px",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            borderRadius: "4px",
                                            fontWeight: "700"
                                          }}>
                                            Actual balance missing
                                          </span>
                                        )}
                                      </div>

                                      {/* Month Columns */}
                                      {row.cells.map((cell, cIndex) => {
                                        const isTargetCol = reconData.selectedCols[cIndex]?.type === "target";
                                        const gridCol = colPositions[cIndex];
                                        const hasCellVal = cell?.v !== undefined && cell?.v !== null && String(cell.v).trim() !== "";
                                        const cellValNum = parseAmount(cell.v);
                                        const cellInBalance = isDiff && hasCellVal && Math.abs(cellValNum) < 0.005;
                                        const cellMissingActual = isDiff && !hasCellVal;
                                        const cellColor = isDiff
                                          ? (cellInBalance ? "#166534" : (cellMissingActual ? (isTargetCol ? "#92400e" : "#94a3b8") : "#991b1b"))
                                          : (isClosing || isNet ? "#1e40af" : "#1e293b");

                                        if (isTargetCol) {
                                          return (
                                            <div
                                              key={cell.colIdx}
                                              style={{
                                                gridColumn: `${gridCol} / ${gridCol + 3}`,
                                                padding: "9px 10px",
                                                textAlign: "right",
                                                display: "flex",
                                                alignItems: "center",
                                                justifyContent: "flex-end",
                                                gap: "8px",
                                                fontWeight: elem.isSummary ? "700" : "500",
                                                fontSize: "12px",
                                                color: cellColor
                                              }}
                                            >
                                              {renderNoteButton(row, cell)}
                                              {isActualClosing && !hasCellVal ? (
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    color: "#94a3b8",
                                                    fontWeight: "500",
                                                    fontStyle: "italic",
                                                    fontSize: "11px",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  Not entered
                                                </span>
                                              ) : (
                                                <span
                                                  style={{
                                                    display: "inline-block",
                                                    minWidth: "80px",
                                                    textAlign: "right",
                                                    padding: "3px 8px",
                                                    border: "1px solid transparent",
                                                    boxSizing: "border-box",
                                                    fontVariantNumeric: "tabular-nums",
                                                    whiteSpace: "nowrap"
                                                  }}
                                                >
                                                  {cellInBalance ? "✓ £0.00" : (cellMissingActual ? "—" : (cell.v || ""))}
                                                </span>
                                              )}
                                            </div>
                                          );
                                        }

                                        return (
                                          <div
                                            key={cell.colIdx}
                                            style={{
                                              gridColumn: `${gridCol}`,
                                              padding: "9px 10px",
                                              textAlign: "right",
                                              display: "flex",
                                              alignItems: "center",
                                              justifyContent: "flex-end",
                                              gap: "6px",
                                              fontWeight: elem.isSummary ? "700" : "500",
                                              fontSize: "12px",
                                              color: cellColor
                                            }}
                                          >
                                            {renderNoteButton(row, cell)}
                                            <span
                                              style={{
                                                display: "inline-block",
                                                minWidth: "80px",
                                                textAlign: "right",
                                                padding: "3px 8px",
                                                border: "1px solid transparent",
                                                boxSizing: "border-box",
                                                fontVariantNumeric: "tabular-nums",
                                                whiteSpace: "nowrap",
                                                ...(isActualClosing && !hasCellVal ? { color: "#94a3b8", fontWeight: "500" } : {})
                                              }}
                                            >
                                              {cellInBalance ? "✓ £0.00" : (cellMissingActual ? "—" : (isActualClosing && !hasCellVal ? "—" : (cell.v || "")))}
                                            </span>
                                          </div>
                                        );
                                      })}
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      {/* Edit Adjustment Modal */}
      {editingCell && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1010,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "460px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)"
          }}>
            <h4 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Edit adjustment: {editingCell.label}
            </h4>
            <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
              {isAdmin && editingCell.colLetter && editingCell.sheetRow != null && <>Cell: <strong>Cash!{editingCell.colLetter}{editingCell.sheetRow}</strong> • </>}Current: {editingCell.currentValue || "0"}
            </p>

            <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#475569", marginBottom: "6px" }}>
              {isAdmin ? "New value or formula (e.g. 500, -250, or =26850-C6)" : "New adjustment value (e.g. 500 or -250)"}
            </label>
            <input
              type="text"
              value={editValue}
              onChange={e => setEditValue(e.target.value)}
              placeholder={isAdmin ? "Enter number or formula..." : "Enter adjustment amount..."}
              autoFocus
              onKeyDown={e => {
                if (e.key === "Enter") handleSaveEdit();
              }}
              style={{
                width: "100%",
                padding: "8px 12px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-input, 13px)",
                boxSizing: "border-box",
                marginBottom: "14px"
              }}
            />

            <div style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px",
              marginBottom: "16px"
            }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#334155" }}>
                  Adjustment notes (optional)
                </span>
                <button
                  type="button"
                  onClick={() => {
                    const parsedVal = parseMoney(editValue) || parseAmount(editingCell.currentValue);
                    const suggested = generateSuggestedNotesForRow({
                      rowLabel: editingCell.label,
                      mappedItemType: editingCell.mappedItemType,
                      targetMonthLabel: editingCell.colLabel,
                      targetAdjVal: parsedVal,
                      nextOffsetVal: null
                    });
                    setEditGeneralNote(suggested.targetGeneral);
                    setEditPulseNote(suggested.targetPulse);
                  }}
                  style={{
                    padding: "2px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0284c7",
                    fontSize: "10.5px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  ↻ Suggest notes
                </button>
              </div>

              <div style={{ marginBottom: "10px" }}>
                <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#334155", marginBottom: "3px" }}>
                  Internal note <span style={{ fontWeight: "400", color: "#64748b" }}>(not shown to client in Pulse)</span>
                </label>
                <textarea
                  value={editGeneralNote}
                  onChange={e => setEditGeneralNote(e.target.value)}
                  placeholder="Internal note for managers..."
                  rows={2}
                  style={{
                    width: "100%",
                    padding: "6px 10px",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12px",
                    boxSizing: "border-box",
                    fontFamily: "inherit"
                  }}
                />
              </div>

              <div>
                <label style={{ display: "block", fontSize: "11px", fontWeight: "700", color: "#0047AB", marginBottom: "3px" }}>
                  Client-facing Pulse note <span style={{ fontWeight: "400", color: "#64748b" }}>(shown in Pulse breakdowns)</span>
                </label>
                <textarea
                  value={editPulseNote}
                  onChange={e => setEditPulseNote(e.target.value)}
                  placeholder="Client-facing explanation for this adjustment..."
                  rows={2}
                  style={{
                    width: "100%",
                    padding: "6px 10px",
                    border: "1px solid #93c5fd",
                    borderRadius: "6px",
                    fontSize: "12px",
                    boxSizing: "border-box",
                    fontFamily: "inherit",
                    background: "#f0f7ff"
                  }}
                />
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setEditingCell(null)}
                disabled={savingEdit}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleSaveEdit}
                disabled={savingEdit}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0284c7",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: savingEdit ? "default" : "pointer",
                  opacity: savingEdit ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {savingEdit ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save adjustment"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Overwrite Confirmation Modal for Recon Formula */}
      {overwriteModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.5)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1010,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "480px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "10px" }}>
              <span style={{ fontSize: "16px", fontWeight: 700 }}>!</span>
              <h4 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#991b1b" }}>
                Confirm overwrite of existing adjustment
              </h4>
            </div>

            <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#334155", lineHeight: "1.4" }}>
              The target adjustment {isAdmin ? <>cell <strong>Cash!{overwriteModal.colLetter}{overwriteModal.targetRow}</strong> ({overwriteModal.adjRowLabel})</> : <>line <strong>{overwriteModal.adjRowLabel}</strong></>} currently contains a pre-existing value:
            </p>

            {isAdmin && overwriteModal.currentFormula ? (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", marginBottom: "14px" }}>
                <div style={{ fontSize: "12px", color: "#7f1d1d", marginBottom: "4px" }}>
                  Current formula: <code style={{ background: "#ffffff", padding: "2px 6px", borderRadius: "4px", border: "1px solid #fca5a5", fontSize: "12px", fontWeight: "700", color: "#991b1b" }}>{overwriteModal.currentFormula}</code>
                </div>
                <div style={{ fontSize: "12px", color: "#7f1d1d" }}>
                  Evaluates to: <strong>{overwriteModal.currentValue || "£0.00"}</strong>
                </div>
              </div>
            ) : (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "13px", color: "#991b1b", fontWeight: "600", marginBottom: "14px" }}>
                Current value: {overwriteModal.currentValue || "£0.00"}
              </div>
            )}

            {isAdmin && (
              <p style={{ margin: "0 0 14px", fontSize: "13px", color: "#334155" }}>
                Applying this recon figure will overwrite it with formula:
                <br />
                <code style={{ display: "block", marginTop: "4px", padding: "6px 8px", background: "#f1f5f9", borderRadius: "4px", fontSize: "13px", color: "#0f172a" }}>
                  {overwriteModal.formula}
                </code>
              </p>
            )}

            {overwriteModal.suggestedNote && (
              <label style={{
                display: "flex",
                alignItems: "flex-start",
                gap: "8px",
                padding: "10px 12px",
                background: "#fffbeb",
                border: "1px solid #fde68a",
                borderRadius: "6px",
                marginBottom: "14px",
                cursor: "pointer",
                fontSize: "12px",
                color: "#92400e"
              }}>
                <input
                  type="checkbox"
                  checked={Boolean(overwriteModal.applySuggestedNote)}
                  onChange={(e) => setOverwriteModal(prev => prev ? ({ ...prev, applySuggestedNote: e.target.checked }) : prev)}
                  style={{ marginTop: "2px" }}
                />
                <span>
                  <strong style={{ display: "block" }}>Also update note with FX / settlement variance breakdown</strong>
                  <span style={{ display: "block", fontSize: "11px", color: "#b45309", marginTop: "2px", lineHeight: "1.35" }}>
                    Explains settled FX/settlement differences on this adjustment without carrying them into next month.
                  </span>
                </span>
              </label>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setOverwriteModal(null)}
                disabled={applyingRecon}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={() => executeApplyReconFormula(
                  overwriteModal.targetRow,
                  overwriteModal.colLetter,
                  overwriteModal.formula,
                  overwriteModal.applySuggestedNote ? overwriteModal.suggestedNote : undefined,
                  overwriteModal.colIdx,
                  overwriteModal.targetRowKey,
                  overwriteModal.formulaSpec
                )}
                disabled={applyingRecon}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: applyingRecon ? "default" : "pointer",
                  opacity: applyingRecon ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {applyingRecon ? <><Spinner size={12} color="#fff" /> Applying...</> : (isAdmin ? "Overwrite & apply formula" : "Overwrite & apply")}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Match Actuals Confirmation Modal */}
      {showMatchConfirm && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1010,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "24px",
            width: "100%",
            maxWidth: "500px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
          }}>
            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "12px" }}>
              
              <h4 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#0f172a" }}>
                Match all actuals for {reconData?.targetMonthLabel || "target month"}
              </h4>
            </div>

            <p style={{ margin: "0 0 12px", fontSize: "13px", color: "#334155", lineHeight: "1.5" }}>
              This action will automatically apply the {isAdmin ? "reconciliation actual formulas" : "reconciliation actuals"} to all {isAdmin ? "adjustment rows" : "adjustment lines"} and mark all cashflow lines as <strong>resolved</strong> for <strong>{reconData?.targetMonthLabel || "target month"}</strong>{isAdmin ? ` (${targetCol?.colLetter})` : ""}:
            </p>

            <div style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "12px 14px",
              marginBottom: "16px",
              fontSize: "12px",
              color: "#334155"
            }}>
              <ul style={{ margin: 0, paddingLeft: "18px", display: "grid", gridTemplateColumns: "1fr 1fr", gap: "4px" }}>
                <li>Confirmed cash incoming (to Incoming cash adj)</li>
                <li>Salaries outgoing</li>
                <li>Dividends as salary</li>
                <li>Contractors</li>
                <li>Direct costs</li>
                <li>Other expenses</li>
                {isCombinedTransferMode ? (
                  <li style={{ gridColumn: "1 / span 2", fontWeight: "600", color: "#0369a1" }}>
                    Tax transfers (Corporation tax & VAT combined via Transfer total)
                  </li>
                ) : (
                  <>
                    <li>Corporation tax</li>
                    <li>VAT</li>
                  </>
                )}
                <li>Non-operating income</li>
                <li>Non-operating expenses</li>
                <li>Other cash movements</li>
              </ul>
            </div>

            <p style={{ margin: "0 0 18px", fontSize: "12px", color: "#64748b", fontStyle: "italic" }}>
              {isAdmin
                ? "Any pre-existing adjustment formulas or manual overrides for this month will be updated with the calculated variance formulas."
                : "Any pre-existing adjustments or manual overrides for this month will be updated with the reconciled figures."}
            </p>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setShowMatchConfirm(false)}
                disabled={matchingActuals}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={executeMatchAllActuals}
                disabled={matchingActuals}
                style={{
                  padding: "7px 18px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#15803d",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: matchingActuals ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {matchingActuals ? <Spinner size={14} /> : null}
                {matchingActuals ? "Applying actuals..." : "Match all actuals"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Note Edit Modal */}
      {noteModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.45)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 1010,
          padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            padding: "20px 24px",
            width: "100%",
            maxWidth: "460px",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1)"
          }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", marginBottom: "6px" }}>
              <h4 style={{ margin: 0, fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                {isAdmin ? "Edit cell note" : "Edit note"}: {noteModal.label}
              </h4>
              <button
                type="button"
                onClick={() => {
                  const suggested = generateSuggestedNotesForRow({
                    rowLabel: noteModal.parentLabel || noteModal.label,
                    mappedItemType: noteModal.mappedItemType,
                    targetMonthLabel: noteModal.colLabel,
                    targetAdjVal: noteModal.cellVal || 0,
                    nextOffsetVal: null
                  });
                  setGeneralNoteDraft(suggested.targetGeneral);
                  setPulseNoteDraft(suggested.targetPulse);
                }}
                style={{
                  padding: "3px 9px",
                  borderRadius: "4px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#0284c7",
                  fontSize: "11px",
                  fontWeight: "600",
                  cursor: "pointer",
                  whiteSpace: "nowrap"
                }}
              >
                ↻ Suggest notes
              </button>
            </div>
            {isAdmin && (
              <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
                {noteModal.colLetter && noteModal.sheetRow != null && <>Cell: <strong>Cash!{noteModal.colLetter}{noteModal.sheetRow}</strong></>}
              </p>
            )}

            <div style={{ marginBottom: "14px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#334155", marginBottom: "4px" }}>
                Internal note <span style={{ fontWeight: "400", color: "#64748b", fontSize: "11px" }}>(internal only, not shown in Pulse)</span>
              </label>
              <textarea
                value={generalNoteDraft}
                onChange={e => setGeneralNoteDraft(e.target.value)}
                placeholder="Enter internal notes, audit memos, or reconciliation comments..."
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: "13px",
                  boxSizing: "border-box",
                  fontFamily: "inherit"
                }}
              />
            </div>

            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#0047AB", marginBottom: "4px" }}>
                Client-facing Pulse note <span style={{ fontWeight: "400", color: "#64748b", fontSize: "11px" }}>(shown in Pulse breakdowns)</span>
              </label>
              <textarea
                value={pulseNoteDraft}
                onChange={e => setPulseNoteDraft(e.target.value)}
                placeholder="e.g. Partial payment of invoice 1045 made in September, remainder to be paid in October"
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 12px",
                  border: "1px solid #93c5fd",
                  borderRadius: "6px",
                  fontSize: "13px",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  background: "#f0f7ff"
                }}
              />
              <p style={{ margin: "4px 0 0", fontSize: "11px", color: "#64748b" }}>
                {isAdmin
                  ? <>Saved with <code>[Note: ...]</code> wrapper for display in Pulse popovers and monthly breakdown pages.</>
                  : "Displayed to the client in Pulse cashflow popovers and monthly breakdown pages."}
              </p>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                onClick={() => setNoteModal(null)}
                disabled={savingNote}
                style={{
                  padding: "6px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Cancel
              </button>
              <button
                onClick={handleSaveNote}
                disabled={savingNote}
                style={{
                  padding: "6px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0284c7",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: savingNote ? "default" : "pointer",
                  opacity: savingNote ? 0.7 : 1,
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px"
                }}
              >
                {savingNote ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save note"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Offset in Next Month Modal */}
      {offsetModal && targetCol && nextCol && (() => {
        const effectiveTargetAdj = offsetModal.applyTargetRecon ? offsetModal.reconAdjVal : offsetModal.currentTargetAdjVal;
        const linkedOffsetVal = -effectiveTargetAdj;
        const permanentFxImpact = offsetModal.hasSettlementVariance ? (offsetModal.permanentFxImpact || 0) : 0;
        const reversibleTargetAdj = Number((effectiveTargetAdj - permanentFxImpact).toFixed(2));
        const timingOnlyOffsetVal = Math.abs(reversibleTargetAdj) < 0.05 ? 0 : Number((-reversibleTargetAdj).toFixed(2));
        const customOffsetVal = parseMoney(offsetModal.customAmount) || 0;
        const activeNextOffsetVal = offsetModal.offsetMode === "linked" ? linkedOffsetVal : customOffsetVal;
        const nextShortLabel = (nextCol.label || "next month").split(" ")[0];

        return (
          <div style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(15, 23, 42, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1015,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box"
          }}>
            <div style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "20px 24px",
              width: "100%",
              maxWidth: "580px",
              maxHeight: "min(90vh, 100%)",
              overflowY: "auto",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)"
            }}>
              <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "10px", marginBottom: "10px" }}>
                <div>
                  <h4 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                    Offset in {nextCol.label}: {offsetModal.title}
                  </h4>
                  <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                    Carry over or reverse {targetCol.label} timing variances in {nextCol.label} with client-facing and internal notes.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setOffsetModal(null)}
                  disabled={savingOffset}
                  style={{
                    background: "transparent",
                    border: "none",
                    fontSize: "16px",
                    color: "#64748b",
                    cursor: "pointer",
                    padding: "2px 6px"
                  }}
                >
                  ✕
                </button>
              </div>

              {/* Existing separate forecast adjustments notice */}
              {offsetModal.otherNextAdjustmentsCount > 0 && (
                <div style={{
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "8px",
                  padding: "8px 12px",
                  marginBottom: "12px",
                  fontSize: "12px",
                  color: "#1e3a8a"
                }}>
                  {nextCol.label} also has {formatGBP(offsetModal.otherNextAdjustmentsTotal)} in separate forecast adjustments that will remain untouched.
                </div>
              )}

              {/* Target Month Summary Box */}
              <div style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "10px 12px",
                marginBottom: "12px",
                fontSize: "12px"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                  <div>
                    <span style={{ color: "#64748b" }}>{targetCol.label} forecast: </span>
                    <strong style={{ color: "#0f172a" }}>{formatGBP(offsetModal.baseVal)}</strong>
                    {offsetModal.txVal !== null && offsetModal.txVal !== undefined && (
                      <>
                        <span style={{ color: "#94a3b8", margin: "0 6px" }}>•</span>
                        <span style={{ color: "#64748b" }}>Transactions total: </span>
                        <strong style={{ color: "#0f172a" }}>{formatGBP(offsetModal.txVal)}</strong>
                      </>
                    )}
                  </div>
                  <div>
                    <span style={{ color: "#64748b" }}>{targetCol.label} adjustment: </span>
                    <strong style={{ color: "#0284c7" }}>{formatGBP(effectiveTargetAdj)}</strong>
                  </div>
                </div>

                {!offsetModal.isReconAlreadyUsed && offsetModal.hasUnreconciledVariance && offsetModal.reconFormula && (
                  <label style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "7px",
                    marginTop: "8px",
                    paddingTop: "8px",
                    borderTop: "1px dashed #cbd5e1",
                    cursor: "pointer",
                    fontSize: "12px",
                    color: "#1e293b",
                    fontWeight: "600"
                  }}>
                    <input
                      type="checkbox"
                      checked={Boolean(offsetModal.applyTargetRecon)}
                      onChange={(e) => {
                        const checked = e.target.checked;
                        const nextTargetAdj = checked ? offsetModal.reconAdjVal : offsetModal.currentTargetAdjVal;
                        const nextReversible = Number((nextTargetAdj - permanentFxImpact).toFixed(2));
                        const nextTimingOnly = Math.abs(nextReversible) < 0.05 ? 0 : Number((-nextReversible).toFixed(2));
                        const nextDefaultCustom = offsetModal.hasSettlementVariance
                          ? nextTimingOnly
                          : Number((-nextTargetAdj).toFixed(2));
                        const nextState = {
                          ...offsetModal,
                          applyTargetRecon: checked,
                          customAmount: (offsetModal.offsetMode === "linked" || offsetModal.hasSettlementVariance) ? String(nextDefaultCustom) : offsetModal.customAmount
                        };
                        setOffsetModal(nextState);
                        handleRefreshOffsetSuggestedNotes(nextState);
                      }}
                    />
                    <span>
                      Also apply {targetCol.label} reconciliation adjustment ({formatGBP(offsetModal.reconAdjVal)})
                    </span>
                  </label>
                )}
              </div>

              {offsetModal.hasSettlementVariance && (
                <div style={{
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  borderRadius: "8px",
                  padding: "10px 12px",
                  marginBottom: "14px",
                  fontSize: "12px",
                  color: "#78350f",
                  lineHeight: "1.45"
                }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", marginBottom: "4px", flexWrap: "wrap" }}>
                    <strong style={{ color: "#92400e" }}>
                      Permanent FX / settlement variance detected ({formatSignedGBP(permanentFxImpact)})
                    </strong>
                    <span style={{ fontSize: "11px", fontWeight: "700", color: "#b45309" }}>
                      Suggested {nextCol.label} timing offset: {formatGBP(timingOnlyOffsetVal)}
                    </span>
                  </div>
                  {offsetModal.varianceItems?.length > 0 && (
                    <ul style={{ margin: "4px 0 6px", paddingLeft: "18px", fontSize: "11px", color: "#92400e" }}>
                      {offsetModal.varianceItems.slice(0, 3).map((it, vIdx) => (
                        <li key={vIdx}>
                          <strong>{it.clientOrPayee}</strong>{it.ref ? ` (ref ${it.ref})` : ""}: {formatGBP(it.bankAmt)} bank vs {formatGBP(it.pulseAmt)} in Pulse ({formatSignedGBP(it.cashImpact)})
                        </li>
                      ))}
                      {offsetModal.varianceItems.length > 3 && (
                        <li>+ {offsetModal.varianceItems.length - 3} more settled item(s)</li>
                      )}
                    </ul>
                  )}
                  <div style={{ fontSize: "11.5px" }}>
                    Settled FX and fee differences are permanent and absorbed in {targetCol.label} — they are excluded from the suggested {nextCol.label} offset.
                  </div>
                  {offsetModal.offsetMode === "linked" && (
                    <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px dashed #fcd34d", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "11.5px", fontWeight: "600", color: "#991b1b" }}>
                        Full linked offset would incorrectly reverse {formatSignedGBP(permanentFxImpact)} into {nextCol.label}.
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          const nextState = {
                            ...offsetModal,
                            offsetMode: "custom",
                            customAmount: String(timingOnlyOffsetVal)
                          };
                          setOffsetModal(nextState);
                          handleRefreshOffsetSuggestedNotes(nextState);
                        }}
                        style={{
                          padding: "4px 9px",
                          borderRadius: "5px",
                          border: "1px solid #f59e0b",
                          background: "#fef3c7",
                          color: "#92400e",
                          fontSize: "11px",
                          fontWeight: "700",
                          cursor: "pointer"
                        }}
                      >
                        Use timing-only offset ({formatGBP(timingOnlyOffsetVal)})
                      </button>
                    </div>
                  )}
                </div>
              )}

              {/* Next Month Offset Mode Selector */}
              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: "700", color: "#334155", marginBottom: "6px" }}>
                  {nextCol.label} offset method
                </label>

                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {/* Option 1: Linked 100% Auto-Reversing Offset */}
                  <label
                    onClick={() => {
                      const nextState = { ...offsetModal, offsetMode: "linked" };
                      setOffsetModal(nextState);
                    }}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "9px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: offsetModal.offsetMode === "linked" ? "1.5px solid #4f46e5" : "1px solid #cbd5e1",
                      background: offsetModal.offsetMode === "linked" ? "#eef2ff" : "#ffffff",
                      cursor: "pointer"
                    }}
                  >
                    <input
                      type="radio"
                      name="offsetMode"
                      checked={offsetModal.offsetMode === "linked"}
                      onChange={() => {
                        const nextState = { ...offsetModal, offsetMode: "linked" };
                        setOffsetModal(nextState);
                      }}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#1e293b" }}>
                          Full linked offset (auto-reversing)
                        </span>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#4338ca" }}>
                          {formatGBP(linkedOffsetVal)}
                        </span>
                      </div>
                      <p style={{ margin: "3px 0 0", fontSize: "11.5px", color: "#475569", lineHeight: "1.4" }}>
                        Automatically reverses the {targetCol.label} adjustment in {nextCol.label}. If {targetCol.label} changes or an unreconciled payment is later matched in Xero/QuickBooks, {nextCol.label} automatically updates.
                        {isAdmin && (
                          <span style={{ marginLeft: "6px", padding: "1px 5px", background: "#e0e7ff", color: "#3730a3", borderRadius: "4px", fontFamily: "monospace", fontSize: "10.5px", fontWeight: "700" }}>
                            =-{targetCol.colLetter}{offsetModal.adjSheetRow}
                          </span>
                        )}
                      </p>
                    </div>
                  </label>

                  {/* Option 2: Partial / Custom Carry-Over Amount */}
                  <div
                    onClick={() => {
                      if (offsetModal.offsetMode !== "custom") {
                        setOffsetModal(prev => prev ? ({ ...prev, offsetMode: "custom" }) : prev);
                      }
                    }}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: "9px",
                      padding: "10px 12px",
                      borderRadius: "8px",
                      border: offsetModal.offsetMode === "custom" ? "1.5px solid #4f46e5" : "1px solid #cbd5e1",
                      background: offsetModal.offsetMode === "custom" ? "#eef2ff" : "#ffffff",
                      cursor: "pointer"
                    }}
                  >
                    <input
                      type="radio"
                      name="offsetMode"
                      checked={offsetModal.offsetMode === "custom"}
                      onChange={() => setOffsetModal(prev => prev ? ({ ...prev, offsetMode: "custom" }) : prev)}
                      style={{ marginTop: "3px" }}
                    />
                    <div style={{ flex: 1 }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#1e293b" }}>
                          Partial or custom carry-over amount
                        </span>
                        <span style={{ fontSize: "12.5px", fontWeight: "700", color: "#4338ca" }}>
                          {formatGBP(customOffsetVal)}
                        </span>
                      </div>
                      <p style={{ margin: "3px 0 8px", fontSize: "11.5px", color: "#475569", lineHeight: "1.4" }}>
                        Specify the exact amount deferred into {nextCol.label} (e.g. partial salary, contractor, or cost deferral).
                      </p>

                      {offsetModal.offsetMode === "custom" && (
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }} onClick={e => e.stopPropagation()}>
                          <input
                            type="text"
                            value={offsetModal.customAmount}
                            onChange={e => setOffsetModal(prev => prev ? ({ ...prev, customAmount: e.target.value }) : prev)}
                            placeholder="e.g. -4000"
                            style={{
                              width: "140px",
                              padding: "6px 10px",
                              border: "1px solid #94a3b8",
                              borderRadius: "6px",
                              fontSize: "13px",
                              fontWeight: "600",
                              background: "#ffffff"
                            }}
                          />
                          {offsetModal.hasSettlementVariance && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextState = { ...offsetModal, customAmount: String(timingOnlyOffsetVal) };
                                setOffsetModal(nextState);
                                handleRefreshOffsetSuggestedNotes(nextState);
                              }}
                              style={{
                                padding: "4px 8px",
                                borderRadius: "4px",
                                border: "1px solid #f59e0b",
                                background: "#fffbeb",
                                color: "#92400e",
                                fontSize: "11px",
                                fontWeight: "700",
                                cursor: "pointer"
                              }}
                            >
                              Excl. FX/fees ({formatGBP(timingOnlyOffsetVal)})
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => setOffsetModal(prev => prev ? ({ ...prev, customAmount: String(Number(linkedOffsetVal.toFixed(2))) }) : prev)}
                            style={{
                              padding: "4px 8px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            100% ({formatGBP(linkedOffsetVal)})
                          </button>
                          <button
                            type="button"
                            onClick={() => setOffsetModal(prev => prev ? ({ ...prev, customAmount: String(Number((linkedOffsetVal * 0.5).toFixed(2))) }) : prev)}
                            style={{
                              padding: "4px 8px",
                              borderRadius: "4px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            50% ({formatGBP(linkedOffsetVal * 0.5)})
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              </div>

              {/* Suggested Notes for Both Months */}
              <div style={{
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px",
                marginBottom: "16px"
              }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "10px" }}>
                  <span style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a" }}>
                    Suggested notes for {targetCol.label} and {nextCol.label}
                  </span>
                  <button
                    type="button"
                    onClick={() => handleRefreshOffsetSuggestedNotes()}
                    style={{
                      padding: "3px 9px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0284c7",
                      fontSize: "11px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    ↻ Refresh suggested notes
                  </button>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                  {/* Target Month Notes */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "9px" }}>
                    <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#15803d", marginBottom: "6px" }}>
                      {targetCol.label} ({formatGBP(effectiveTargetAdj)})
                    </div>
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#475569", marginBottom: "2px" }}>
                      Internal note
                    </label>
                    <textarea
                      value={offsetModal.targetGeneralNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, targetGeneralNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        marginBottom: "6px"
                      }}
                    />
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#0047AB", marginBottom: "2px" }}>
                      Client-facing Pulse note
                    </label>
                    <textarea
                      value={offsetModal.targetPulseNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, targetPulseNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #93c5fd",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        background: "#f0f7ff"
                      }}
                    />
                  </div>

                  {/* Next Month Notes */}
                  <div style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "9px" }}>
                    <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#4338ca", marginBottom: "6px" }}>
                      {nextCol.label} ({formatGBP(activeNextOffsetVal)})
                    </div>
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#475569", marginBottom: "2px" }}>
                      Internal note
                    </label>
                    <textarea
                      value={offsetModal.nextGeneralNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, nextGeneralNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        marginBottom: "6px"
                      }}
                    />
                    <label style={{ display: "block", fontSize: "10.5px", fontWeight: "700", color: "#0047AB", marginBottom: "2px" }}>
                      Client-facing Pulse note
                    </label>
                    <textarea
                      value={offsetModal.nextPulseNote}
                      onChange={e => setOffsetModal(prev => prev ? ({ ...prev, nextPulseNote: e.target.value }) : prev)}
                      rows={2}
                      style={{
                        width: "100%",
                        padding: "5px 7px",
                        border: "1px solid #93c5fd",
                        borderRadius: "4px",
                        fontSize: "11.5px",
                        boxSizing: "border-box",
                        fontFamily: "inherit",
                        background: "#f0f7ff"
                      }}
                    />
                  </div>
                </div>
              </div>

              {/* Actions */}
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <div>
                  {offsetModal.hasExistingNextOffset && (
                    <button
                      type="button"
                      onClick={() => handleSaveOffset(true)}
                      disabled={savingOffset}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #fecaca",
                        background: "#fef2f2",
                        color: "#b91c1c",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: savingOffset ? "default" : "pointer"
                      }}
                    >
                      Clear {nextShortLabel} offset
                    </button>
                  )}
                </div>

                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    onClick={() => setOffsetModal(null)}
                    disabled={savingOffset}
                    style={{
                      padding: "6px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#475569",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: "pointer"
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSaveOffset(false)}
                    disabled={savingOffset}
                    style={{
                      padding: "6px 18px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#4f46e5",
                      color: "#ffffff",
                      fontSize: "13px",
                      fontWeight: "600",
                      cursor: savingOffset ? "default" : "pointer",
                      opacity: savingOffset ? 0.7 : 1,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px"
                    }}
                  >
                    {savingOffset ? <><Spinner size={12} color="#fff" /> Saving...</> : `Apply ${nextShortLabel} offset & notes`}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* EoM task complete warning modal when unmapped accounting categories are held */}
      {showEomCompleteWarnModal && linkedTask && onTaskMarkedDone && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10000,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              maxWidth: "480px",
              width: "100%",
              padding: "20px 22px",
              boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
              border: "1px solid #f59e0b",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "16px", fontWeight: "700", color: "#92400e" }}>
              Unmapped accounting {quarantinedCategories.length === 1 ? "category" : "categories"} still held
            </h3>
            <p style={{ margin: "0 0 12px 0", fontSize: "13px", lineHeight: "1.5", color: "#334155" }}>
              {quarantinedCategories.length === 1
                ? "1 accounting category is still awaiting mapping and its costs are excluded from P&L actuals:"
                : `${quarantinedCategories.length} accounting categories are still awaiting mapping and their costs are excluded from P&L actuals:`}
            </p>
            <ul style={{ margin: "0 0 16px 0", paddingLeft: "18px", fontSize: "12.5px", color: "#1e293b", maxHeight: "180px", overflowY: "auto" }}>
              {quarantinedCategories.map((cat) => (
                <li key={cat.categoryName} style={{ marginBottom: "4px" }}>
                  <strong>{cat.cleanName || cat.categoryName}</strong>
                  {cat.hasTargetMonthAmount
                    ? ` — ${formatGBP(cat.targetMonthAmount)} held in ${reconData?.targetMonthLabel || "this month"}`
                    : (cat.monthlyAmounts?.length > 0
                      ? ` — held in other months`
                      : "")}
                </li>
              ))}
            </ul>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => {
                  setShowEomCompleteWarnModal(false);
                  const el = typeof document !== "undefined" ? document.getElementById("cashflow-unmapped-categories-banner") : null;
                  el?.scrollIntoView?.({ behavior: "smooth", block: "nearest" });
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #d97706",
                  background: "#fffbeb",
                  color: "#92400e",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Go back and map categories
              </button>
              <button
                type="button"
                onClick={() => {
                  setShowEomCompleteWarnModal(false);
                  onTaskMarkedDone(selectedClient, linkedTask.taskId);
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#0f172a",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Mark EoM task complete anyway
              </button>
            </div>
          </div>
        </div>
      )}
      {transferSplitModal && (() => {
        const m = transferSplitModal;
        const split = computeSplitTaxTransferAllocation({
          transferActual: m.transferActual,
          corpCurrentTotal: m.corpBaseVal,
          vatCurrentTotal: m.vatBaseVal,
          mode: m.mode,
          customCorpActual: m.customCorpActual,
          customVatActual: m.customVatActual,
        });
        const corpCarry = m.corpCarryOverOverride !== "" && Number.isFinite(Number(m.corpCarryOverOverride))
          ? Number(m.corpCarryOverOverride)
          : split.corpSuggestedCarryOver;
        const vatCarry = m.vatCarryOverOverride !== "" && Number.isFinite(Number(m.vatCarryOverOverride))
          ? Number(m.vatCarryOverOverride)
          : split.vatSuggestedCarryOver;
        const tLbl = m.targetCol?.label || "Target month";
        const nLbl = nextCol?.label || "Next month";
        const setMode = (nextMode) => {
          const ns = computeSplitTaxTransferAllocation({
            transferActual: m.transferActual,
            corpCurrentTotal: m.corpBaseVal,
            vatCurrentTotal: m.vatBaseVal,
            mode: nextMode,
          });
          setTransferSplitModal((prev) => prev ? ({
            ...prev,
            mode: nextMode,
            customCorpActual: String(ns.corpActual),
            customVatActual: String(ns.vatActual),
            corpCarryOverOverride: "",
            vatCarryOverOverride: "",
            ...(nextMode === "missed" ? {
              deferToNextMonth: Boolean(nextCol),
              corpTargetNote: `${tLbl} corporation tax transfer not made.`,
              vatTargetNote: `${tLbl} VAT transfer not made.`,
              corpNextNote: `Make-up transfer for ${tLbl} corporation tax.`,
              vatNextNote: `Make-up transfer for ${tLbl} VAT.`,
            } : {}),
          }) : prev);
        };
        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Split tax transfer reconciliation"
            onClick={(e) => {
              if (e.target === e.currentTarget && !savingTransferSplit) setTransferSplitModal(null);
            }}
            style={{
              position: "fixed",
              inset: 0,
              zIndex: 10020,
              background: "rgba(15, 23, 42, 0.5)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
            }}
          >
            <div style={{ width: "100%", maxWidth: "660px", maxHeight: "min(90vh, 100%)", overflowY: "auto", background: "#ffffff", borderRadius: "12px", boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)", border: "1px solid #cbd5e1" }}>
              <div style={{ padding: "14px 18px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <div style={{ fontSize: "15px", fontWeight: 700, color: "#0f172a" }}>Split tax transfer reconciliation — {tLbl}</div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "2px" }}>
                    Allocate the combined bank transfer across corporation tax and VAT separately.
                  </div>
                </div>
                <button type="button" onClick={() => !savingTransferSplit && setTransferSplitModal(null)} style={{ border: "none", background: "transparent", fontSize: "18px", color: "#64748b", cursor: "pointer" }}>×</button>
              </div>
              <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: "14px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(4, 1fr)", gap: "8px", fontSize: "12px" }}>
                  <div style={{ padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                    <div style={{ color: "#64748b", fontSize: "11px" }}>Corp tax forecast</div>
                    <div style={{ fontWeight: 700, color: "#0f172a" }}>{formatGBP(m.corpBaseVal)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
                    <div style={{ color: "#64748b", fontSize: "11px" }}>VAT forecast</div>
                    <div style={{ fontWeight: 700, color: "#0f172a" }}>{formatGBP(m.vatBaseVal)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px" }}>
                    <div style={{ color: "#1d4ed8", fontSize: "11px" }}>Bank transfer actual</div>
                    <div style={{ fontWeight: 700, color: "#1e3a8a" }}>{formatGBP(m.transferActual)}</div>
                  </div>
                  <div style={{ padding: "8px 10px", background: Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#ecfdf5" : "#fef2f2", border: `1px solid ${Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#a7f3d0" : "#fecaca"}`, borderRadius: "8px" }}>
                    <div style={{ color: "#475569", fontSize: "11px" }}>Total variance</div>
                    <div style={{ fontWeight: 700, color: Math.abs(m.transferActual - split.combinedModelled) < 0.05 ? "#047857" : "#b91c1c" }}>{formatGBP(m.transferActual - split.combinedModelled)}</div>
                  </div>
                </div>

                <div>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Allocation method</div>
                  <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                    {[
                      { id: "missed", label: "Missed transfer (£0 paid — defer both)" },
                      { id: "corp_first", label: "Match corporation tax first, remainder to VAT" },
                      { id: "proportional", label: "Proportional split" },
                      { id: "custom", label: "Custom split" },
                    ].map((opt) => (
                      <button
                        key={opt.id}
                        type="button"
                        onClick={() => setMode(opt.id)}
                        style={{
                          padding: "6px 10px",
                          fontSize: "11.5px",
                          fontWeight: m.mode === opt.id ? 700 : 500,
                          borderRadius: "6px",
                          border: m.mode === opt.id ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                          background: m.mode === opt.id ? "#eff6ff" : "#ffffff",
                          color: m.mode === opt.id ? "#0047AB" : "#334155",
                          cursor: "pointer",
                        }}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                  <div style={{ padding: "10px 12px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc" }}>
                    <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>Corporation tax</div>
                    <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Allocated actual</label>
                    <input
                      type="number"
                      step="0.01"
                      disabled={m.mode !== "custom"}
                      value={m.mode === "custom" ? m.customCorpActual : String(split.corpActual)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const n = parseFloat(raw);
                        setTransferSplitModal((prev) => prev ? ({
                          ...prev,
                          customCorpActual: raw,
                          customVatActual: Number.isFinite(n) ? String(Math.round((prev.transferActual - n) * 100) / 100) : prev.customVatActual,
                        }) : prev);
                      }}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: m.mode === "custom" ? "#ffffff" : "#f1f5f9" }}
                    />
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "6px" }}>
                      {tLbl} offset: <strong style={{ color: "#0f172a" }}>{formatGBP(split.corpVarianceDelta)}</strong>
                    </div>
                    {m.deferToNextMonth && nextCol && (
                      <div style={{ marginTop: "6px" }}>
                        <label style={{ display: "block", fontSize: "11px", color: "#4338ca", marginBottom: "2px" }}>{nLbl} make-up offset</label>
                        <input
                          type="number"
                          step="0.01"
                          value={m.corpCarryOverOverride !== "" ? m.corpCarryOverOverride : String(split.corpSuggestedCarryOver)}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpCarryOverOverride: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "12px", background: "#eef2ff" }}
                        />
                      </div>
                    )}
                  </div>

                  <div style={{ padding: "10px 12px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#f8fafc" }}>
                    <div style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a", marginBottom: "6px" }}>VAT</div>
                    <label style={{ display: "block", fontSize: "11px", color: "#475569", marginBottom: "2px" }}>Allocated actual</label>
                    <input
                      type="number"
                      step="0.01"
                      disabled={m.mode !== "custom"}
                      value={m.mode === "custom" ? m.customVatActual : String(split.vatActual)}
                      onChange={(e) => {
                        const raw = e.target.value;
                        const n = parseFloat(raw);
                        setTransferSplitModal((prev) => prev ? ({
                          ...prev,
                          customVatActual: raw,
                          customCorpActual: Number.isFinite(n) ? String(Math.round((prev.transferActual - n) * 100) / 100) : prev.customCorpActual,
                        }) : prev);
                      }}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "12.5px", background: m.mode === "custom" ? "#ffffff" : "#f1f5f9" }}
                    />
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "6px" }}>
                      {tLbl} offset: <strong style={{ color: "#0f172a" }}>{formatGBP(split.vatVarianceDelta)}</strong>
                    </div>
                    {m.deferToNextMonth && nextCol && (
                      <div style={{ marginTop: "6px" }}>
                        <label style={{ display: "block", fontSize: "11px", color: "#4338ca", marginBottom: "2px" }}>{nLbl} make-up offset</label>
                        <input
                          type="number"
                          step="0.01"
                          value={m.vatCarryOverOverride !== "" ? m.vatCarryOverOverride : String(split.vatSuggestedCarryOver)}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatCarryOverOverride: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "12px", background: "#eef2ff" }}
                        />
                      </div>
                    )}
                  </div>
                </div>

                {nextCol && (
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", fontWeight: 600, color: "#1e293b", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(m.deferToNextMonth)}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, deferToNextMonth: e.target.checked }) : prev)}
                    />
                    <span>Carry differences over to {nLbl} as separate VAT and corporation tax offsets</span>
                  </label>
                )}

                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px", fontSize: "11.5px" }}>
                  <div>
                    <label style={{ display: "block", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>Corporation tax note ({tLbl})</label>
                    <input
                      type="text"
                      value={m.corpTargetNote}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpTargetNote: e.target.value }) : prev)}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "11.5px" }}
                    />
                  </div>
                  <div>
                    <label style={{ display: "block", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>VAT note ({tLbl})</label>
                    <input
                      type="text"
                      value={m.vatTargetNote}
                      onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatTargetNote: e.target.value }) : prev)}
                      style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "11.5px" }}
                    />
                  </div>
                  {m.deferToNextMonth && nextCol && (
                    <>
                      <div>
                        <label style={{ display: "block", fontWeight: 600, color: "#4338ca", marginBottom: "3px" }}>Corporation tax make-up note ({nLbl})</label>
                        <input
                          type="text"
                          value={m.corpNextNote}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, corpNextNote: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "11.5px" }}
                        />
                      </div>
                      <div>
                        <label style={{ display: "block", fontWeight: 600, color: "#4338ca", marginBottom: "3px" }}>VAT make-up note ({nLbl})</label>
                        <input
                          type="text"
                          value={m.vatNextNote}
                          onChange={(e) => setTransferSplitModal((prev) => prev ? ({ ...prev, vatNextNote: e.target.value }) : prev)}
                          style={{ width: "100%", boxSizing: "border-box", padding: "6px 8px", borderRadius: "6px", border: "1px solid #c7d2fe", fontSize: "11.5px" }}
                        />
                      </div>
                    </>
                  )}
                </div>

                {Math.abs(split.unallocatedDiff) >= 0.01 && (
                  <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", fontSize: "12px", color: "#92400e" }}>
                    Warning: allocated actuals differ from bank transfer total by {formatGBP(split.unallocatedDiff)}.
                  </div>
                )}

                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                  <div style={{ fontSize: "11.5px", color: "#64748b" }}>
                    {m.deferToNextMonth && nextCol
                      ? `${nLbl} carry-overs: Corp tax ${formatGBP(corpCarry)} · VAT ${formatGBP(vatCarry)}`
                      : `Allocated total: ${formatGBP(split.allocatedTotal)}`}
                  </div>
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      type="button"
                      disabled={savingTransferSplit}
                      onClick={() => setTransferSplitModal(null)}
                      style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#475569", fontSize: "12.5px", fontWeight: 600, cursor: "pointer" }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={savingTransferSplit}
                      onClick={handleSaveSplitTransferRecon}
                      style={{ padding: "7px 16px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "12.5px", fontWeight: 600, cursor: savingTransferSplit ? "wait" : "pointer" }}
                    >
                      {savingTransferSplit ? "Applying..." : m.deferToNextMonth && nextCol ? "Apply split & defer" : "Apply split reconciliation"}
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </div>
        );
      })()}
      <BankReconDetailModal
        isOpen={bankReconModalOpen}
        onClose={() => setBankReconModalOpen(false)}
        clientName={selectedClient}
        monthKey={reconTargetMonthKey}
        result={bankReconStatus}
        loading={bankReconLoading}
        onRefresh={() => loadBankReconStatus({ forceRefresh: true })}
      />
      <CashForecastAccuracyDrawer
        isOpen={forecastAccuracyOpen}
        onClose={() => setForecastAccuracyOpen(false)}
        clientId={currentClientInfo?.clientId || ""}
        clientName={selectedClient}
        periodYm={reconData?.targetMonthKey || reconTargetMonthKey || ""}
        periodLabel={reconData?.targetMonthLabel || ""}
        isAdmin={isAdmin}
        isReadOnly={isReadOnly}
      />
    </div>
  
  );
}
