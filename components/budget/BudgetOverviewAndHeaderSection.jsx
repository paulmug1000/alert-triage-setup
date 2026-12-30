// Extracted verbatim from components/BudgetView.jsx (Action bar + FY Overview table).

import React from "react";
import BelowOperatingProfitToggle from "../portal/BelowOperatingProfitToggle";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "../portal/PulseCompareTrigger";
import EditClientSelector from "../EditClientSelector";
import { EditableBudgetCell, colIndexToLetter, parseNum } from "./BudgetEditableCells";
import { PerformanceExpandedRows, SubtleExpansionArrow } from "../portal/PerformanceExpandedRows";
import { PmaBudgetSkeleton } from "../Skeleton";
import PmaPortalVisibilityPill from "../PmaPortalVisibilityPill";
import { PortalHeaderMobileOverflow } from "../portal/PortalMobileDrawer";
import { formatCleanFyLabel } from "../../utils/budgetCalcHelper";
import { normalizeComparisonMetric } from "../../services/figureComparisonHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export function BudgetOverviewAndHeaderSection({ ctx }) {
  const {
    COMPOSITE_METRIC_KEYS,
    activeFyLabel,
    renderResponsiveFinLabel,
    activeFyLock,
    activeOverviewModel,
    allOutgoingsClients,
    budgetData,
    buildBudgetCellCompareSnapshot,
    buildBudgetSubCompareSnapshot,
    canManageBudget,
    canMoveNextFy,
    canMovePrevFy,
    canViewSalaries,
    compareApi,
    computedModel,
    currencySymbol,
    directCostsMode,
    effectiveClient,
    effectiveClientId,
    effectiveFyIdx,
    effectiveFyLabel,
    effectiveMonthHeaders,
    error,
    expandedRows,
    expandedSubNodes,
    expansionsEnabled,
    fillDragRef,
    fillDragState,
    formatMoney,
    formatPctDisplay,
    fyCols,
    fyConfigs,
    getBudgetRowExpNodes,
    getEditableOpts,
    getMarginColor,
    handleBackToClients,
    handleDownloadCSV,
    handleExpandedCellPopover,
    handleOpenNoteModal,
    handleOverviewCellClick,
    handleUnifiedRefresh,
    isActiveFyLocked,
    isAdmin,
    isAnyLoading,
    isIncomeMode,
    isPortal,
    isSysAdmin,
    lockActionBusy,
    managedClient,
    matrix,
    onSelectClient,
    onVisibilityChanged,
    overviewScrollRef,
    pageTitle,
    portalIsApproved,
    renderGovActionButtons,
    renderNotesTrigger,
    renderSaveStatusPill,
    selectedClient,
    selectedExpCell,
    selectedFyIdx,
    setBudgetData,
    setCachedClientData,
    setError,
    setExpandedRows,
    setExpandedSubNodes,
    setFillDragState,
    setLoading,
    setMobileManageBudgetOpen,
    setSelectedClient,
    setSelectedFyIdx,
    setShowBelowOpProfit,
    setSpreadModal,
    setUnlockModalOpen,
    showBelowOpProfit,
    spreadInitialRef,
    stepFy,
    tableRows,
    thousandsSeparator,
  } = ctx;
  return (
    <>
      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* ACTION BAR / TOP HEADER CARD                                          */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {isPortal ? (
        <div
          className="portal-page-header"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "0.25rem 0",
          }}
        >
          <div
            className="portal-title-row"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px 12px",
              width: "100%",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", minWidth: 0 }}>
              <h2
                style={{
                  fontSize: "1.4rem",
                  fontWeight: 700,
                  color: "#0047AB",
                  margin: 0,
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                {pageTitle}
              </h2>
              {canManageBudget && budgetData && (
                <span className="pma-desktop-only-header-btn" style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                  <PmaPortalVisibilityPill
                    clientId={effectiveClientId}
                    clientName={effectiveClient?.clientName || ""}
                    pageKey="budget"
                    pageLabel="Budget"
                    isVisibleInPortal={budgetData?.showBudgetInPortal}
                    canManage={canManageBudget}
                    onMadeVisible={() => {
                      setBudgetData((prev) => {
                        if (!prev) return prev;
                        const next = { ...prev, showBudgetInPortal: true };
                        if (effectiveClientId) setCachedClientData(effectiveClientId, "budget", next);
                        return next;
                      });
                      onVisibilityChanged?.(true);
                    }}
                  />
                </span>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              {renderSaveStatusPill()}
              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <PulseCompareTrigger variant="toolbar" />
              </span>
              {renderNotesTrigger()}
              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={handleUnifiedRefresh}
                disabled={isAnyLoading}
                title="Refresh budget data"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  padding: "6px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "9999px",
                }}
              >
                <svg
                  width="22"
                  height="22"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{
                    animation: isAnyLoading ? "spin 1s linear infinite" : "none",
                  }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>
              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <button
                  type="button"
                  onClick={handleDownloadCSV}
                  title="Download CSV"
                  style={{
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    padding: "6px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#0047AB",
                    borderRadius: "9999px",
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </span>
              <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
            </div>
          </div>

          {/* Row 2: FY Stepper, Status Pills & Governance Actions */}
          <div
            className="portal-subbar-row"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "8px 10px",
              width: "100%",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                <button
                  type="button"
                  onClick={() => stepFy(-1)}
                  disabled={!canMovePrevFy}
                  aria-label="Previous year"
                  title="Previous year"
                  style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMovePrevFy ? "#0047AB" : "#94a3b8", cursor: canMovePrevFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                </button>
                {canManageBudget && fyConfigs.length > 1 ? (
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.label || idx} value={idx}>
                        {formatCleanFyLabel(fy.label, `FY${idx + 1}`)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
                    {effectiveFyLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => stepFy(1)}
                  disabled={!canMoveNextFy}
                  aria-label="Next year"
                  title="Next year"
                  style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMoveNextFy ? "#0047AB" : "#94a3b8", cursor: canMoveNextFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                </button>
              </div>

              {!canManageBudget && portalIsApproved && (
                <span
                  title="Approved budget"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "3px 9px",
                    borderRadius: "999px",
                    background: "#ecfdf5",
                    border: "1px solid #a7f3d0",
                    color: "#065f46",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                  }}
                >
                  Approved
                </span>
              )}

              {canManageBudget && budgetData && (
                <>
                  <span
                    className="pma-desktop-only-header-btn"
                    style={{
                      fontSize: "var(--pma-text-sm, 12px)",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      padding: "3px 9px",
                      borderRadius: "12px",
                      fontWeight: 600,
                    }}
                  >
                    {isIncomeMode ? "Income mode" : "Revenue mode"}
                  </span>
                  {isActiveFyLocked && (
                    <span
                      title={
                        activeFyLock?.lockedAt
                          ? `Approved and locked on ${new Date(activeFyLock.lockedAt).toLocaleDateString("en-GB")}`
                          : "Approved and locked"
                      }
                      style={{
                        padding: "3px 9px",
                        borderRadius: "999px",
                        background: "#d1fae5",
                        border: "1px solid #6ee7b7",
                        color: "#065f46",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 700,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Approved &amp; locked</span>
                    </span>
                  )}
                </>
              )}
            </div>

            {canManageBudget && (
              <>
                <div className="budget-desktop-gov-actions" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  {renderGovActionButtons(false)}
                </div>
                <button
                  type="button"
                  className="budget-mobile-manage-btn"
                  onClick={() => setMobileManageBudgetOpen(true)}
                  style={{
                    alignItems: "center",
                    gap: "5px",
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <span>Manage budget</span>
                  {budgetData?.showBudgetInPortal === false && (
                    <span style={{ width: "7px", height: "7px", borderRadius: "999px", background: "#ea580c" }} aria-hidden="true" />
                  )}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div
          className="pma-host-header-card"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px 16px",
            marginBottom: "18px",
            background: "#ffffff",
            padding: "16px 20px",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", minWidth: 0 }}>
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
                  fontSize: "var(--pma-text-lg, 16px)",
                  color: "#475569",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "all 0.15s ease",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div style={{ minWidth: 0 }}>
              <h1
                style={{
                  margin: 0,
                  fontSize: "var(--pma-text-title, 20px)",
                  fontWeight: 700,
                  color: "#1e293b",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span>{pageTitle}</span>
                {selectedClient && budgetData && (
                  <>
                    <span
                      style={{
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 700,
                        color: "#0047AB",
                        background: "rgba(0, 71, 171, 0.08)",
                        padding: "2px 8px",
                        borderRadius: "4px",
                      }}
                    >
                      {activeFyLabel}
                    </span>
                    <span
                      className="pma-desktop-only-header-btn"
                      style={{
                        fontSize: "var(--pma-text-sm, 12px)",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontWeight: 600,
                      }}
                    >
                      {isIncomeMode ? "Income mode" : "Revenue mode"}
                    </span>
                    <span className="pma-desktop-only-header-btn" style={{ display: "inline-flex" }}>
                      <PmaPortalVisibilityPill
                        clientId={effectiveClientId}
                        clientName={effectiveClient?.clientName || ""}
                        pageKey="budget"
                        pageLabel="Budget"
                        isVisibleInPortal={budgetData?.showBudgetInPortal}
                        canManage={canManageBudget}
                        onMadeVisible={() => {
                          setBudgetData((prev) => {
                            if (!prev) return prev;
                            const next = { ...prev, showBudgetInPortal: true };
                            if (effectiveClientId) setCachedClientData(effectiveClientId, "budget", next);
                            return next;
                          });
                        }}
                      />
                    </span>
                  </>
                )}
              </h1>
              {selectedClient && (
                <div style={{ margin: "3px 0 0", fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#0047AB" }}>
                  {selectedClient.clientName}
                </div>
              )}
            </div>
          </div>

          {selectedClient && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
              {/* FY Navigator */}
              {fyConfigs.length > 0 && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                  <button
                    type="button"
                    onClick={() => stepFy(-1)}
                    disabled={!canMovePrevFy}
                    aria-label="Previous financial year"
                    title="Previous financial year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMovePrevFy ? "#0047AB" : "#94a3b8", cursor: canMovePrevFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  </button>
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.label || idx} value={idx}>
                        {formatCleanFyLabel(fy.label, `FY${idx + 1}`)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => stepFy(1)}
                    disabled={!canMoveNextFy}
                    aria-label="Next financial year"
                    title="Next financial year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMoveNextFy ? "#0047AB" : "#94a3b8", cursor: canMoveNextFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  </button>
                </div>
              )}

              <div className="budget-desktop-gov-actions" style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {isActiveFyLocked && (
                  <span
                    title={
                      activeFyLock?.lockedAt
                        ? `Approved and locked on ${new Date(activeFyLock.lockedAt).toLocaleDateString("en-GB")}`
                        : "Approved and locked"
                    }
                    style={{
                      padding: "4px 10px",
                      borderRadius: "999px",
                      background: "#d1fae5",
                      border: "1px solid #6ee7b7",
                      color: "#065f46",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      display: "inline-flex",
                      alignItems: "center",
                    }}
                  >
                    Approved &amp; locked
                  </span>
                )}
                {renderGovActionButtons(false)}
              </div>

              {canManageBudget && (
                <button
                  type="button"
                  className="budget-mobile-manage-btn"
                  onClick={() => setMobileManageBudgetOpen(true)}
                  style={{
                    alignItems: "center",
                    gap: "5px",
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <span>Manage</span>
                </button>
              )}

              {renderSaveStatusPill()}

              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <PulseCompareTrigger variant="toolbar" />
              </span>
              {renderNotesTrigger()}

              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={handleUnifiedRefresh}
                disabled={isAnyLoading}
                title={isSysAdmin ? "Refresh budget data from master sheet" : "Refresh budget data"}
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: isAnyLoading ? "not-allowed" : "pointer",
                  padding: "6px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "9999px",
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ animation: isAnyLoading ? "spin 1s linear infinite" : "none" }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>

              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <button
                  type="button"
                  onClick={handleDownloadCSV}
                  title="Export CSV"
                  style={{
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    padding: "6px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#0047AB",
                    borderRadius: "9999px",
                  }}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </span>

              <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
            </div>
          )}
        </div>
      )}

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED IN PMA) ── */}
      {!isPortal && !selectedClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setBudgetData(null);
            setError(null);
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and edit budget:"
        />
      )}

      {/* Notifications */}
      {canManageBudget && effectiveClient && error && (
        <div
          role="alert"
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-base, 13px)",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{isSysAdmin ? error : sanitizeSpreadsheetTerms(String(error))}</span>
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "var(--pma-text-md, 14px)" }}
          >
            ×
          </button>
        </div>
      )}

      {/* Main Loading Skeleton for Staff Editing Surface */}
      {canManageBudget && (effectiveClient || managedClient) && !budgetData && !error && (
        <PmaBudgetSkeleton />
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* 1. TOP FULL-YEAR BUDGET OVERVIEW TABLE                                */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {canManageBudget && effectiveClient && budgetData && computedModel && isActiveFyLocked && (
        <div
          style={{
            marginBottom: "14px",
            padding: "10px 14px",
            borderRadius: "8px",
            background: "#ecfdf5",
            border: "1px solid #a7f3d0",
            color: "#065f46",
            fontSize: "var(--pma-text-sm, 12.5px)",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <span>
            <strong>{activeFyLabel} budget is approved and locked.</strong> Figures, payroll rules, tax tables, and client assumptions are frozen against external updates.
          </span>
          <button
            type="button"
            disabled={lockActionBusy}
            onClick={() => setUnlockModalOpen(true)}
            style={{
              padding: "4px 10px",
              borderRadius: "5px",
              border: "1px solid #6ee7b7",
              background: "#ffffff",
              color: "#065f46",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Unlock to edit
          </button>
        </div>
      )}

      {effectiveClient && activeOverviewModel && (
        <div className="bud-ov-matrix-scope" style={{ position: "relative", width: "100%", marginBottom: canManageBudget ? "28px" : 0 }}>
          <div
            className="fy-table-scroll-wrapper"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              border: "1px solid #e2e8f0",
              overflow: "hidden",
              width: "100%",
            }}
          >
            {/* Table Header Bar with Instructions (staff editing mode only) */}
            {canManageBudget && (
              <div
                style={{
                  padding: "10px 16px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px 10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#1e293b" }}>
                    Full-year budget overview
                  </span>
                  <span className="budget-overview-edit-hint" style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                    · Showing {effectiveFyLabel} (months sync with all sections below)
                  </span>
                  {budgetData?.profitShareNone === false && Number(budgetData?.profitSharePct) > 0 && canViewSalaries && computedModel && (
                    <span
                      style={{
                        background: "#faf5ff",
                        border: "1px solid #e9d5ff",
                        color: "#7e22ce",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                      }}
                    >
                      Profit share: {Math.round(Number(budgetData.profitSharePct) * 1000) / 10}% ({formatMoney(computedModel.profitShareTotal)})
                    </span>
                  )}
                </div>
                <div className="budget-overview-edit-hint" style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                  <span
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      color: "#1d4ed8",
                      padding: "2px 8px",
                      borderRadius: "12px",
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    {isIncomeMode
                      ? (computedModel?.assumedDcActive ? "Confirmed gross revenue is editable" : "Confirmed income is editable")
                      : directCostsMode === "Pass-through" && !computedModel?.assumedDcActive
                        ? "Confirmed revenue and pass-through costs are editable"
                        : "Confirmed revenue is editable"}
                  </span>
                  <span>Click any highlighted figure to edit, or use spread</span>
                </div>
              </div>
            )}

            <div
              ref={overviewScrollRef}
              style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%", contain: "layout style" }}
            >
              <table
                className="fy-main-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  minWidth: "980px",
                  tableLayout: "fixed",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                    <th
                      className="fy-col-first"
                      style={{
                        padding: "6px 10px",
                        textAlign: "left",
                        fontWeight: 700,
                        width: canManageBudget ? "20%" : "19%",
                        position: "sticky",
                        left: 0,
                        background: "#0047AB",
                        zIndex: 3,
                        fontSize: "var(--pma-text-xs, 12px)",
                      }}
                    />
                    {effectiveMonthHeaders.map((mLabel, idx) => (
                      <th
                        key={idx}
                        className="fy-col-month"
                        style={{
                          padding: "6px 4px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          width: canManageBudget ? "6.0%" : "6.1%",
                          background: "#0047AB",
                        }}
                      >
                        {mLabel}
                      </th>
                    ))}
                    <th
                      className="fy-col-total"
                      style={{
                        padding: "6px 10px",
                        textAlign: "right",
                        fontWeight: 800,
                        fontSize: "var(--pma-text-xs, 12px)",
                        width: canManageBudget ? "8.0%" : "7.8%",
                        background: "#0047AB",
                        borderLeft: "1px solid #cbd5e1",
                      }}
                    >
                      Total
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {tableRows.map((r, rIdx) => {
                    if (r.type === "spacer") {
                      return (
                        <tr key={rIdx} style={{ height: `${r.height}px`, lineHeight: 0 }}>
                          <td
                            style={{
                              padding: 0,
                              background: "#ffffff",
                              position: "sticky",
                              left: 0,
                              zIndex: 2,
                              border: "none",
                            }}
                          />
                          {Array.from({ length: 12 }).map((_, cIdx) => (
                            <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                          ))}
                          <td
                            style={{
                              padding: 0,
                              background: "rgba(0, 71, 171, 0.04)",
                              border: "none",
                              borderLeft: "1px solid #cbd5e1",
                            }}
                          />
                        </tr>
                      );
                    }

                    if (r.type === "section") {
                      return (
                        <tr key={rIdx} style={{ height: "26px", borderBottom: "1px solid #f1f5f9" }}>
                          <td
                            style={{
                              padding: "5px 10px",
                              textAlign: "left",
                              fontWeight: 700,
                              fontSize: "var(--pma-text-xs, 11px)",
                              textTransform: "uppercase",
                              letterSpacing: "0.6px",
                              color: "#0047AB",
                              position: "sticky",
                              left: 0,
                              background: "#ffffff",
                              zIndex: 2,
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                          >
                            {renderResponsiveFinLabel(r.label)}
                          </td>
                          {Array.from({ length: 12 }).map((_, cIdx) => (
                            <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                          ))}
                          <td
                            style={{
                              padding: 0,
                              background: "rgba(0, 71, 171, 0.04)",
                              border: "none",
                              borderLeft: "1px solid #cbd5e1",
                            }}
                          />
                        </tr>
                      );
                    }

                    // Data Row
                    const isBigTotal = r.isBigTotal;
                    const rowBg = r.bg;
                    const rowColor = r.color;
                    const isBold = r.isBold;
                    const isMargin = r.isMargin;
                    const rowHeight = isBigTotal ? "32px" : isMargin ? "21px" : "25px";
                    const fontSize = isBigTotal ? "13px" : isMargin ? "11px" : "11.5px";
                    const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";
                    const canExpand = Boolean(
                      expansionsEnabled &&
                        r.ddType &&
                        r.ddType !== "corpTax" &&
                        !r.isRedacted &&
                        activeOverviewModel?.breakdown
                    );
                    const expKey = r.ddType || String(rIdx);
                    const isRowExpanded = Boolean(canExpand && expandedRows[expKey]);
                    const toggleBudgetRow = () => {
                      if (!canExpand) return;
                      setExpandedRows((prev) => ({ ...prev, [expKey]: !prev[expKey] }));
                    };
                    const expNodes = isRowExpanded ? getBudgetRowExpNodes(r) : [];
                    const isCompareActive = Boolean(compareApi?.isCompareMode);

                    return (
                      <React.Fragment key={rIdx}>
                        <tr
                          style={{
                            height: rowHeight,
                            background: isBigTotal ? rowBg : r.isEditable ? "#fdfefe" : "#ffffff",
                            borderBottom,
                            fontWeight: isBold ? 700 : 400,
                          }}
                        >
                          {/* Metric Label Column */}
                          <td
                            onClick={canExpand ? toggleBudgetRow : undefined}
                            style={{
                              padding: isMargin ? "2px 10px" : "4.5px 10px",
                              paddingLeft: isMargin ? "20px" : isBigTotal ? "10px" : "16px",
                              textAlign: "left",
                              color: isBigTotal ? "#ffffff" : rowColor,
                              fontWeight: isBold ? 700 : 400,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize,
                              position: "sticky",
                              left: 0,
                              background: isBigTotal ? rowBg : r.isEditable ? "#f8faff" : "#ffffff",
                              borderLeft: isMargin && r.accentBar ? `4px solid ${r.accentBar}` : "none",
                              zIndex: 2,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              cursor: canExpand ? "pointer" : "default",
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                            title={r.label}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                              <span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                                {canExpand && (
                                  <SubtleExpansionArrow
                                    isExpanded={isRowExpanded}
                                    onToggle={toggleBudgetRow}
                                    isMajor={Boolean(isBigTotal)}
                                    label={r.label}
                                  />
                                )}
                                {renderResponsiveFinLabel(r.label)}
                              </span>
                              {isAdmin && r.isEditable && (
                                <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexShrink: 0 }}>
                                  <span
                                    className="budget-editable-pill"
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 700,
                                      background: "#dbeafe",
                                      color: "#1e40af",
                                      padding: "1px 6px",
                                      borderRadius: "4px",
                                    }}
                                    title={isSysAdmin ? "This row is editable cell-by-cell or via spread" : "This row is editable month-by-month or via spread"}
                                  >
                                    Editable
                                  </span>
                                  <button
                                    type="button"
                                    className="budget-spread-pill-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const initTotal = r.data[12] ? String(r.data[12]) : "";
                                      spreadInitialRef.current = initTotal;
                                      setSpreadModal({
                                        isOpen: true,
                                        mode: "budget_row",
                                        sheetRow: r.sheetRow,
                                        label: r.label,
                                        annualTotal: initTotal,
                                        spreadType: "even",
                                        firstMonthAmount: "",
                                      });
                                    }}
                                    style={{
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 600,
                                      color: "#1d4ed8",
                                      background: "#eff6ff",
                                      border: "1px solid #bfdbfe",
                                      borderRadius: "4px",
                                      padding: "2px 6px",
                                      cursor: "pointer",
                                    }}
                                    title="Spread an annual amount evenly across all 12 months"
                                  >
                                    Spread
                                  </button>
                                </div>
                              )}
                            </div>
                          </td>

                          {/* 12 Month Values */}
                          {Array.from({ length: 12 }).map((_, mIdx) => {
                            const val = r.data[mIdx];
                            const displayVal = r.isRedacted
                              ? "—"
                              : r.isCurrency
                                ? formatMoney(val)
                                : formatPctDisplay(val);
                            const monthLabel = effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                            const cIdx = fyCols[mIdx];
                            const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                            const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                            const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                            const isClickable = Boolean(
                              (r.ddType || isComposite) &&
                                !r.isRedacted &&
                                (!isStaffType || canViewSalaries) &&
                                (r.ddType === "corpTax" || Math.abs(Number(val) || 0) >= 0.001)
                            );
                            const cellSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, mIdx, monthLabel) : null;
                            const selOrder = cellSnap ? compareApi?.getSelectionOrder(cellSnap.id) || 0 : 0;
                            const canCompare = Boolean(isCompareActive && cellSnap);
                            const compareStyle = getCompareCellOverlayStyle({
                              isSelected: selOrder > 0,
                              isMajor: Boolean(isBigTotal),
                              isCompareMode: isCompareActive,
                              isSelectable: Boolean(cellSnap),
                            });

                            if (isBigTotal) {
                              return (
                                <td
                                  key={mIdx}
                                  data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                  data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                                  data-sum-unit={r.isCurrency ? undefined : "percent"}
                                  data-sum-decimals={r.isCurrency ? undefined : "1"}
                                  onMouseDown={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  }}
                                  onClick={(e) => handleOverviewCellClick(e, r, val, mIdx, monthLabel, compareApi)}
                                  style={{
                                    padding: "4.5px 4px",
                                    textAlign: "right",
                                    color: "#ffffff",
                                    fontSize: "var(--pma-text-sm, 13px)",
                                    fontWeight: 700,
                                    whiteSpace: "nowrap",
                                    fontVariantNumeric: "tabular-nums",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !isCompareActive ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                    textUnderlineOffset: "2px",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={true} />
                                  {displayVal}
                                </td>
                              );
                            }

                            if (isMargin) {
                              if (r.isRedacted) {
                                return (
                                  <td
                                    key={mIdx}
                                    style={{
                                      padding: "1px 4px",
                                      background: "#ffffff",
                                      textAlign: "right",
                                      color: "#94a3b8",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      height: "21px",
                                    }}
                                  >
                                    —
                                  </td>
                                );
                              }
                              const threshBg = getMarginColor(r.label, val);
                              return (
                                <td
                                  key={mIdx}
                                  data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                  data-sum-value={(val || 0) * 100}
                                  data-sum-unit="percent"
                                  data-sum-decimals="1"
                                  onMouseDown={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  }}
                                  onClick={(e) => {
                                    if (cellSnap && compareApi?.shouldInterceptCellClick?.(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(cellSnap);
                                    }
                                  }}
                                  style={{
                                    padding: "1px 2px",
                                    background: "#ffffff",
                                    textAlign: "right",
                                    height: "21px",
                                    cursor: canCompare ? "pointer" : "default",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 3px",
                                      borderRadius: "4px",
                                      background: threshBg || "transparent",
                                      color: "#0047AB",
                                      border: threshBg ? "1.5px solid #ffffff" : "none",
                                      fontStyle: "italic",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {displayVal}
                                  </div>
                                </td>
                              );
                            }

                            // Editable month cell for Row 5 or Row 13 (unless compare mode is active)
                            if (r.isEditable && r.sheetRow && !isCompareActive) {
                              const opts = getEditableOpts(r.sheetRow, cIdx, val);
                              const cellNote = matrix[r.sheetRow - 1]?.[cIdx]?.note || "";
                              const isOvFillTarget = Boolean(
                                fillDragState?.section === "overview" &&
                                  fillDragState.startRow === r.sheetRow &&
                                  mIdx >= Math.min(fillDragState.startMIdx, fillDragState.targetMIdx) &&
                                  mIdx <= Math.max(fillDragState.startMIdx, fillDragState.targetMIdx)
                              );
                              return (
                                <EditableBudgetCell
                                  key={mIdx}
                                  value={val}
                                  displayValue={displayVal}
                                  editableOpts={opts}
                                  isHighlighted={true}
                                  isSelected={
                                    (selectedExpCell?.budgetItemUuid && r?.id
                                      ? selectedExpCell.budgetItemUuid === r.id
                                      : r?.sheetRow != null && selectedExpCell?.sheetRow === r.sheetRow) &&
                                    selectedExpCell?.colIdx === cIdx
                                  }
                                  isInFillRange={isOvFillTarget}
                                  align="right"
                                  note={cellNote}
                                  dragCellProps={{
                                    "data-budget-drag-section": "overview",
                                    "data-budget-row": r.sheetRow,
                                    "data-budget-col": cIdx,
                                    "data-budget-midx": mIdx,
                                  }}
                                  onMouseEnterCell={() => {
                                    if (!fillDragRef.current || fillDragRef.current.section !== "overview") return;
                                    const updated = { ...fillDragRef.current, targetRow: r.sheetRow, targetCol: cIdx, targetMIdx: mIdx };
                                    fillDragRef.current = updated;
                                    setFillDragState(updated);
                                  }}
                                  fillHandleProps={
                                    isAdmin && !opts?.isEditing
                                      ? {
                                          onMouseDown: (e) => {
                                            e.stopPropagation();
                                            e.preventDefault();
                                            const drag = {
                                              section: "overview",
                                              startRow: r.sheetRow,
                                              startCol: cIdx,
                                              startMIdx: mIdx,
                                              targetRow: r.sheetRow,
                                              targetCol: cIdx,
                                              targetMIdx: mIdx,
                                              value: parseNum(val),
                                            };
                                            fillDragRef.current = drag;
                                            setFillDragState(drag);
                                          },
                                        }
                                      : null
                                  }
                                  sumProps={{
                                    "data-sum-key": `bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`,
                                    "data-sum-value": val,
                                  }}
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      r.sheetRow,
                                      cIdx,
                                      isSysAdmin ? `Cell note: ${r.label}` : `Note: ${r.label}`,
                                      isSysAdmin
                                        ? `${monthLabel} (Row ${r.sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                        : monthLabel
                                    )
                                  }
                                />
                              );
                            }

                            // Read-only / compare-active cell
                            return (
                              <td
                                key={mIdx}
                                onMouseDown={(e) => {
                                  if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                }}
                                onClick={(e) => handleOverviewCellClick(e, r, val, mIdx, monthLabel, compareApi)}
                                data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                                data-sum-unit={r.isCurrency ? undefined : "percent"}
                                data-sum-decimals={r.isCurrency ? undefined : "1"}
                                style={{
                                  padding: "4.5px 4px",
                                  textAlign: "right",
                                  color: rowColor,
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  cursor: isClickable || canCompare ? "pointer" : "default",
                                  textDecoration: isClickable && !isCompareActive ? "underline dashed #94a3b8 1px" : "none",
                                  textUnderlineOffset: "2px",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  transition: "background-color 0.15s ease",
                                  ...compareStyle,
                                }}
                                onMouseEnter={(e) => {
                                  if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  if (isClickable || canCompare) e.currentTarget.style.filter = "brightness(0.92)";
                                }}
                                onMouseLeave={(e) => {
                                  if (isClickable || canCompare) e.currentTarget.style.filter = "none";
                                }}
                              >
                                <CompareSelectionBadge order={selOrder} isMajor={false} />
                                {displayVal}
                              </td>
                            );
                          })}

                          {/* 13th Column: FY Total */}
                          {(() => {
                            const totalVal = r.data[12];
                            const totalColBg = "rgba(0, 71, 171, 0.04)";
                            const totalPeriodLabel = `${effectiveFyLabel} total`;
                            const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                            const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                            const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                            const isTotalClickable = Boolean(
                              (r.ddType || isComposite) &&
                                !r.isRedacted &&
                                (!isStaffType || canViewSalaries) &&
                                (r.ddType === "corpTax" || Math.abs(Number(totalVal) || 0) >= 0.001)
                            );
                            const totalSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, -1, totalPeriodLabel) : null;
                            const totalSelOrder = totalSnap ? compareApi?.getSelectionOrder(totalSnap.id) || 0 : 0;
                            const canCompareTotal = Boolean(isCompareActive && totalSnap);
                            const totalCompareStyle = getCompareCellOverlayStyle({
                              isSelected: totalSelOrder > 0,
                              isMajor: Boolean(isBigTotal),
                              isCompareMode: isCompareActive,
                              isSelectable: Boolean(totalSnap),
                            });

                            if (isMargin) {
                              if (r.isRedacted) {
                                return (
                                  <td
                                    style={{
                                      padding: "1px 6px",
                                      background: totalColBg,
                                      borderLeft: "1px solid #cbd5e1",
                                      textAlign: "right",
                                      color: "#94a3b8",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      height: "21px",
                                    }}
                                  >
                                    —
                                  </td>
                                );
                              }
                              const threshBg = getMarginColor(r.label, totalVal);
                              return (
                                <td
                                  data-sum-key={`bud_pl_tot:${effectiveFyIdx}:${rIdx}`}
                                  data-sum-value={(totalVal || 0) * 100}
                                  data-sum-unit="percent"
                                  data-sum-decimals="1"
                                  onMouseDown={(e) => {
                                    if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                                  }}
                                  onClick={(e) => {
                                    if (totalSnap && compareApi?.shouldInterceptCellClick?.(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(totalSnap);
                                    }
                                  }}
                                  style={{
                                    padding: "1px 2px",
                                    background: totalColBg,
                                    borderLeft: "1px solid #cbd5e1",
                                    textAlign: "right",
                                    height: "21px",
                                    cursor: canCompareTotal ? "pointer" : "default",
                                    ...totalCompareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 6px",
                                      borderRadius: "4px",
                                      background: threshBg || "transparent",
                                      color: "#0047AB",
                                      border: threshBg ? `1.5px solid ${totalColBg}` : "none",
                                      fontStyle: "italic",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {formatPctDisplay(totalVal)}
                                  </div>
                                </td>
                              );
                            }

                            return (
                              <td
                                onMouseDown={(e) => {
                                  if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                                }}
                                onClick={(e) => handleOverviewCellClick(e, r, totalVal, -1, totalPeriodLabel, compareApi)}
                                data-sum-key={`bud_pl_tot:${effectiveFyIdx}:${rIdx}`}
                                data-sum-value={r.isCurrency ? totalVal : (totalVal || 0) * 100}
                                data-sum-unit={r.isCurrency ? undefined : "percent"}
                                data-sum-decimals={r.isCurrency ? undefined : "1"}
                                style={{
                                  padding: "4.5px 10px",
                                  textAlign: "right",
                                  fontWeight: isBigTotal ? 800 : isBold ? 700 : 600,
                                  fontSize: isBigTotal ? "13px" : "11.5px",
                                  color: isBigTotal ? "#ffffff" : "#0047AB",
                                  background: isBigTotal ? "transparent" : totalColBg,
                                  borderLeft: "1px solid #cbd5e1",
                                  cursor: isTotalClickable || canCompareTotal ? "pointer" : "default",
                                  textDecoration: isTotalClickable && !isCompareActive
                                    ? isBigTotal
                                      ? "underline dashed rgba(255,255,255,0.6) 1px"
                                      : "underline dashed #0047AB 1px"
                                    : "none",
                                  textUnderlineOffset: "2px",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  transition: "background-color 0.15s ease",
                                  ...totalCompareStyle,
                                }}
                                onMouseEnter={(e) => {
                                  if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                                  if (isTotalClickable || canCompareTotal) e.currentTarget.style.filter = "brightness(0.92)";
                                }}
                                onMouseLeave={(e) => {
                                  if (isTotalClickable || canCompareTotal) e.currentTarget.style.filter = "none";
                                }}
                              >
                                <CompareSelectionBadge order={totalSelOrder} isMajor={Boolean(isBigTotal)} />
                                {r.isRedacted ? "—" : r.isCurrency ? formatMoney(totalVal) : formatPctDisplay(totalVal)}
                              </td>
                            );
                          })()}
                        </tr>
                        {isRowExpanded && (
                          <PerformanceExpandedRows
                            nodes={expNodes}
                            openMap={expandedSubNodes}
                            onToggleNode={(nKey) =>
                              setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))
                            }
                            monthStatuses={[]}
                            colCount={12}
                            hasTotalCol={true}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                            isLoading={Boolean(isAnyLoading && !activeOverviewModel?.breakdown)}
                            compareApi={compareApi}
                            disableJobLinks={true}
                            buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                              const pLbl =
                                mIdx === -1
                                  ? `${effectiveFyLabel} total`
                                  : effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                              return buildBudgetSubCompareSnapshot(r.label, node, mIdx, rawVal, pLbl);
                            }}
                            onCellPopoverClick={(e, node, mIdx, rawVal) => {
                              const pLbl =
                                mIdx === -1
                                  ? `${effectiveFyLabel} total`
                                  : effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                              handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                            }}
                          />
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <BelowOperatingProfitToggle
              expanded={showBelowOpProfit}
              onToggle={() => setShowBelowOpProfit((prev) => !prev)}
            />
          </div>
        </div>
      )}
    </>
  );
}
