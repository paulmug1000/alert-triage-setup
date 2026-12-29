// Extracted verbatim from components/portal/PortalOutgoingsView.jsx (main JSX surface, modals & styled-jsx).

import React from "react";
import AddContractorModal from "../AddContractorModal";
import AddExpenseModal from "../AddExpenseModal";
import ContractorCategoriesModal from "../../ContractorCategoriesModal";
import ContractorExpenseModal from "../ContractorExpenseModal";
import { ContractorPlaceholderReplaceModal, MakingUpCosAdminBar, VendorMismatchConfirmModal, normalizeMonthlyContractorsList } from "../../outgoings/ContractorsRoleExtensions";
import { CopyExpensesModal, EditExpenseCategoryModal, ExpensesEmptyFyQuickBanner, ExpensesPowerToolbarButtons } from "../../expenses/ExpensesRoleExtensions";
import DeepDivePopover from "../DeepDivePopover";
import FormulaOverrideConfirmModal from "../../FormulaOverrideConfirmModal";
import ImportExpensesSpreadsheetModal from "../../expenses/ImportExpensesSpreadsheetModal";
import OptionAJobAssignModal from "../../inbox/OptionAJobAssignModal";
import OutgoingsEditVendorModal from "../../OutgoingsEditVendorModal";
import ApPaymentRunSchedulePill from "../directCosts/ApPaymentRunSchedulePill";
import PmaQuickSumBar from "../../PmaQuickSumBar";
import PortalDirectCostDetailModal from "../PortalDirectCostDetailModal";
import PortalDirectCostsView from "../PortalDirectCostsView";
import { PortalHeaderMobileOverflow, PortalMobileDrawer } from "../PortalMobileDrawer";
import { PortalTableSkeleton } from "../../Skeleton";
import PulseNoteTrigger from "../PulseNoteTrigger";
import Spinner from "../../Spinner";
import UnassignedItemsModal from "../../inbox/UnassignedItemsModal";
import { createPortal } from "react-dom";
import { isContractorCategoryHeader } from "../../../utils/contractorCategoriesHelpers";
import { toast } from "../../../utils/toastManager";
import { getOutgoingItemKey } from "./outgoingsSharedHelpers";

export function OutgoingsSurfaceAndModals({ ctx }) {
  const {
    activeFyStartYm,
    activePopover,
    addContractorDefaultCategory,
    addContractorSeed,
    allCategoriesCollapsed,
    allDirectCostsById,
    availableContractorMonthsForModal,
    budgetError,
    budgetExpensesData,
    budgetLoading,
    bulkCopySaving,
    canManageContractors,
    canManageExpenses,
    canManageMakingUpCos,
    canSelfManageAccounting,
    category,
    checkPlaceholderAndExecutePlacement,
    clientId,
    clientName,
    contractorGrouping,
    contractorModalConfig,
    contractorReplacePrompt,
    controlledSelectedYear,
    copyModalState,
    currencySymbol,
    deliveryExpenses,
    directCostsData,
    directCostsError,
    directCostsJobsById,
    editRedoStack,
    editUndoStack,
    editingContractor,
    editingExpenseCategory,
    effectiveContractorsSubMode,
    effectiveExpensesPayload,
    embedded,
    executeBudgetCopyWithNewCategories,
    executeBulkCopyBatch,
    executePlacementWithMode,
    expensesKpis,
    extraMobileManageItems,
    formatGBP,
    formulaOverridePrompt,
    fyLabels,
    hasCash = true,
    handleBatchEditRedo,
    handleBatchEditUndo,
    handleCancelEdit,
    handleContractorCreated,
    handleDirectRedo,
    handleDirectUndo,
    handleDownloadCSV,
    handleExpenseCreated,
    handleMoveContractorBillMonth,
    handleReturnContractorBillToInbox,
    handleSaveData,
    handleSetPortalFyVisibility,
    hasJobBasedContractors,
    ignoredContractorBills,
    importSpreadsheetOpen,
    inlineContractorEditRef,
    isAdmin,
    isContractorsStackedEligible,
    isEditing,
    isLoading,
    isMobileMatrixSurface,
    isModalOverlay,
    isPlacingBill,
    isReadOnly,
    isSaving,
    isStandaloneMobileSurface,
    isSysAdmin,
    isWaitingForInitialDirectCostsCheck,
    itemsList,
    jobAssignModalState,
    jobCsvExportRef,
    loadBudgetExpensesForCopy,
    loadPmaExpenses,
    loadingDirectCosts,
    makingUpCosRow,
    maxOutgoingsYear,
    mobileCols,
    mobileManageOpen,
    monthHeaders,
    monthlyKpis,
    nonDeliveryExpenses,
    onNavigateToJob,
    onRefresh,
    onRefreshDirectCosts,
    onToggleCollapse,
    openAllNotes,
    openCopyModalWithOverrides,
    optimisticFyVis,
    outgoingsData,
    pageTitle,
    pendingDirectSavesCount,
    pmaHeaderActionsEl,
    prevYearActiveCandidates,
    quickSumScopeRef,
    redoStack,
    renderAddContractorButton,
    renderContractorsSwitcher,
    renderDirectCostsSwitcherSlot,
    renderFySelector,
    renderShowUnusedPill,
    renderTableSection,
    rowEntityType,
    sectionTitle,
    selectedYear,
    setActiveCell,
    setActivePopover,
    setAddContractorDefaultCategory,
    setAddContractorSeed,
    setContractorModalConfig,
    setContractorReplacePrompt,
    setCopiedCell,
    setCopyModalState,
    setDragRange,
    setEditingContractor,
    setEditingExpenseCategory,
    setFormulaOverridePrompt,
    setImportSpreadsheetOpen,
    setInlineContractorEdit,
    setIsEditing,
    setJobAssignModalState,
    setLocalContractorUpdates,
    setMobileManageOpen,
    setOptimisticAllocs,
    setOptimisticBlocks,
    setSelectedContractorBillKeys,
    setSelectedYear,
    setShowAddContractorModal,
    setShowAddExpenseModal,
    setShowCategoriesModal,
    setShowUnusedItems,
    setTrayDetailItemId,
    setUnassignedContractorModalOpen,
    setUnassignedContractorModalTab,
    setVendorMismatchPrompt,
    shouldRenderQuickSumBar,
    showAddContractorModal,
    showAddExpenseModal,
    showCategoriesModal,
    showContractorsSwitcher,
    showKpis,
    showMonthlyContractorsSection,
    showQuickSumBar,
    showUnusedItems,
    surface,
    thousandsSeparator,
    toggleAllCategories,
    togglingVisKey,
    trayDetailItem,
    unassignedContractorBills,
    unassignedContractorModalOpen,
    unassignedContractorModalTab,
    undoStack,
    unusedMasterItems,
    user,
    vendorMismatchPrompt,
    visibleItemsList,
    waitingForInitialDirectCostsCheck,
  } = ctx;
  return (

    <div
      ref={quickSumScopeRef}
      className={isMobileMatrixSurface ? "is-portal-outgoings" : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
        ...(isMobileMatrixSurface
          ? {
              "--out-sticky-w": `${mobileCols.stickyW || 140}px`,
              "--out-month-w": `${mobileCols.monthColW || 74}px`,
              "--out-total-w": `${mobileCols.totalColW || 74}px`,
              "--out-month-count": Math.max(1, (monthHeaders || []).length || 12),
            }
          : {}),
      }}
    >
      {/* Deep Dive Popover for Expenses (only when not in edit mode) */}
      {category === "expenses" && !isEditing && (
        <DeepDivePopover
          isOpen={Boolean(activePopover?.isOpen)}
          targetRect={activePopover?.targetRect}
          title={activePopover?.title}
          period={activePopover?.period}
          total={activePopover?.total}
          items={activePopover?.items || []}
          sections={activePopover?.sections}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onClose={() => setActivePopover(null)}
          isLoading={Boolean(isLoading || activePopover?.isLoading)}
          noteTarget={activePopover?.noteTarget || null}
        />
      )}

      {/* Action Bar */}
      {(() => {
        if (isModalOverlay) return null;
        const toolbarControlsJsx = (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {!isReadOnly && showMonthlyContractorsSection && pendingDirectSavesCount > 0 && (
              <span
                style={{
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  color: "#0047AB",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "999px",
                  padding: "3px 9px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                <Spinner size={11} color="#0047AB" />
                <span>Saving...</span>
              </span>
            )}

            {!isReadOnly && showMonthlyContractorsSection && (
              isEditing ? (editUndoStack.length > 0 || editRedoStack.length > 0) : (undoStack.length > 0 || redoStack.length > 0)
            ) && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <button
                  type="button"
                  onClick={isEditing ? handleBatchEditUndo : handleDirectUndo}
                  disabled={isEditing ? editUndoStack.length === 0 : undoStack.length === 0}
                  title="Undo (Ctrl+Z)"
                  aria-label="Undo"
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: (isEditing ? editUndoStack.length === 0 : undoStack.length === 0) ? "#94a3b8" : "#334155",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: (isEditing ? editUndoStack.length === 0 : undoStack.length === 0) ? "default" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7v6h6" />
                    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
                  </svg>
                  <span>Undo</span>
                </button>
                <button
                  type="button"
                  onClick={isEditing ? handleBatchEditRedo : handleDirectRedo}
                  disabled={isEditing ? editRedoStack.length === 0 : redoStack.length === 0}
                  title="Redo (Ctrl+Y)"
                  aria-label="Redo"
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: (isEditing ? editRedoStack.length === 0 : redoStack.length === 0) ? "#94a3b8" : "#334155",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: (isEditing ? editRedoStack.length === 0 : redoStack.length === 0) ? "default" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 7v6h-6" />
                    <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13" />
                  </svg>
                  <span>Redo</span>
                </button>
              </div>
            )}
            {isEditing && (
              <>
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  disabled={isSaving}
                  style={{
                    background: "#f1f5f9",
                    border: "1px solid #cbd5e1",
                    color: "#475569",
                    padding: "5px 12px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={() => handleSaveData(false)}
                  disabled={isSaving}
                  style={{
                    background: "#16a34a",
                    border: "none",
                    color: "#ffffff",
                    padding: "5px 16px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    cursor: isSaving ? "wait" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {isSaving ? <Spinner size={14} color="#ffffff" /> : <span>✓</span>}
                  <span>{isSaving ? "Saving..." : "Save"}</span>
                </button>
              </>
            )}

            <PulseNoteTrigger
              variant="toolbar"
              title={
                category === "contractors"
                  ? effectiveContractorsSubMode === "jobs"
                    ? "Job-based contractor notes"
                    : "Monthly contractor notes"
                  : category === "dividends"
                    ? "Dividend notes"
                    : "Expense notes"
              }
              onClick={() =>
                openAllNotes({
                  entityType:
                    category === "contractors" && effectiveContractorsSubMode === "jobs"
                      ? "job_expense"
                      : rowEntityType,
                })
              }
            />

            {!embedded && (
              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={() => {
                  if (category === "contractors" && effectiveContractorsSubMode === "jobs") {
                    onRefreshDirectCosts?.();
                  } else {
                    onRefresh?.();
                    if (isContractorsStackedEligible) onRefreshDirectCosts?.();
                  }
                }}
                disabled={isLoading || isSaving || loadingDirectCosts}
                title="Refresh data"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  padding: "6px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "50%",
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
                    animation: (isLoading || loadingDirectCosts) ? "spin 1s linear infinite" : "none",
                  }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>
            )}

            {hasCash && showMonthlyContractorsSection && category === "contractors" && (
              <ApPaymentRunSchedulePill
                clientId={clientId || ""}
                clientName={clientName || ""}
                apPaymentRunConfig={outgoingsData?.apPaymentRunConfig || directCostsData?.apPaymentRunConfig}
                canEdit={Boolean(!isReadOnly && canManageContractors)}
                onMutated={onRefresh}
              />
            )}

            {(showMonthlyContractorsSection || (category === "contractors" && effectiveContractorsSubMode === "jobs" && hasJobBasedContractors)) && (
              <>
                <span className={isStandaloneMobileSurface ? "portal-desktop-header-utility" : undefined} style={{ display: "inline-flex" }}>
                  <button
                    type="button"
                    onClick={() => {
                      if (category === "contractors" && effectiveContractorsSubMode === "jobs") {
                        jobCsvExportRef.current?.download?.();
                      } else {
                        handleDownloadCSV();
                      }
                    }}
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
                      borderRadius: "50%",
                    }}
                  >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                      <polyline points="7 10 12 15 17 10" />
                      <line x1="12" y1="15" x2="12" y2="3" />
                    </svg>
                  </button>
                </span>
                {isStandaloneMobileSurface && (
                  <PortalHeaderMobileOverflow
                    onDownloadCsv={() => {
                      if (category === "contractors" && effectiveContractorsSubMode === "jobs") {
                        jobCsvExportRef.current?.download?.();
                      } else {
                        handleDownloadCSV();
                      }
                    }}
                  />
                )}
              </>
            )}

            {embedded && typeof onToggleCollapse === "function" && !isEditing && (
              <button
                type="button"
                onClick={onToggleCollapse}
                style={{
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  color: "#475569",
                  padding: "4px 10px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  fontFamily: "inherit",
                }}
              >
                <span>Hide</span>
                <span aria-hidden="true" style={{ fontSize: "var(--pma-text-2xs, 10px)" }}>▴</span>
              </button>
            )}
          </div>
        );

        if (!embedded && pmaHeaderActionsEl) {
          return createPortal(toolbarControlsJsx, pmaHeaderActionsEl);
        }

        return (
      <div
        className="portal-page-header"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          padding: embedded ? "0.25rem 0 0" : "0.25rem 0",
          ...(embedded ? { borderTop: "1px solid #e2e8f0", paddingTop: "1rem" } : {}),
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
          {embedded ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                {sectionTitle || pageTitle}
              </h3>
              {controlledSelectedYear === null || controlledSelectedYear === undefined ? (
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedYear((prev) => Math.max(1, prev - 1));
                      setIsEditing(false);
                      setActiveCell(null);
                      setCopiedCell(null);
                      setDragRange(null);
                      inlineContractorEditRef.current = null;
                      setInlineContractorEdit(null);
                    }}
                    disabled={selectedYear <= 1}
                    aria-label="Previous year"
                    title="Previous year"
                    style={{ width: "24px", height: "24px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear > 1 ? "#0047AB" : "#94a3b8", cursor: selectedYear > 1 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  </button>
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
                    {fyLabels[selectedYear]}
                  </span>
                  <button
                    type="button"
                    onClick={() => {
                      setSelectedYear((prev) => Math.min(maxOutgoingsYear, prev + 1));
                      setIsEditing(false);
                      setActiveCell(null);
                      setCopiedCell(null);
                      setDragRange(null);
                      inlineContractorEditRef.current = null;
                      setInlineContractorEdit(null);
                    }}
                    disabled={selectedYear >= maxOutgoingsYear}
                    aria-label="Next year"
                    title="Next year"
                    style={{ width: "24px", height: "24px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear < maxOutgoingsYear ? "#0047AB" : "#94a3b8", cursor: selectedYear < maxOutgoingsYear ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  </button>
                </div>
              ) : null}
            </div>
          ) : surface === "pma" ? (
            <div />
          ) : (
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              {pageTitle}
            </h2>
          )}

          {/* Controls */}
          {toolbarControlsJsx}
        </div>
      </div>
        );
      })()}

      {/* Main Table(s) */}
      <div style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>

        <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%" }}>
          {category === "expenses" ? (
            <>
              {showKpis && (
                <>
                  {expensesKpis && (
                <div
                  className="portal-kpi-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                    gap: "12px",
                  }}
                >
                  {/* Card 1: Overheads this month */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        Overheads this month
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                        {expensesKpis.thisMonth.label || "Current month"}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {formatGBP(expensesKpis.thisMonth.netAmount)}
                      <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {expensesKpis.thisMonth.inWindow ? (
                        <>
                          {expensesKpis.thisMonth.activeCount}{" "}
                          {expensesKpis.thisMonth.activeCount === 1 ? "category" : "categories"} ·{" "}
                          {expensesKpis.thisMonth.isReconciled ? "Actual (reconciled)" : "Forecast"}
                        </>
                      ) : (
                        "Outside schedule window"
                      )}
                    </div>
                  </div>

                  {/* Card 2: Next month overheads */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        Next month overheads
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                        {expensesKpis.nextMonth.label || "Next month"}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {formatGBP(expensesKpis.nextMonth.netAmount)}
                      <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {expensesKpis.nextMonth.inWindow ? (
                        <>
                          {expensesKpis.nextMonth.activeCount}{" "}
                          {expensesKpis.nextMonth.activeCount === 1 ? "category" : "categories"} ·{" "}
                          {formatGBP(expensesKpis.nextMonth.grossAmount)} incl. VAT
                        </>
                      ) : (
                        "Outside schedule window"
                      )}
                    </div>
                  </div>

                  {/* Card 3: Selected FY overheads */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        Selected FY overheads
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
                        {expensesKpis.selectedFy.fyLabel}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {formatGBP(expensesKpis.selectedFy.netAmount)}
                      <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div
                      title={`${formatGBP(expensesKpis.selectedFy.actualsNet)} actuals · ${formatGBP(expensesKpis.selectedFy.forecastNet)} forecast remaining`}
                      style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                    >
                      Avg {formatGBP(expensesKpis.selectedFy.avgMonthlyNet)} / month ·{" "}
                      {formatGBP(expensesKpis.selectedFy.grossAmount)} incl. VAT
                    </div>
                  </div>

                  {/* Card 4: Largest overhead category */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        Largest overhead category
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                        {expensesKpis.largestCategory.fyLabel}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {formatGBP(expensesKpis.largestCategory.netAmount)}
                      {expensesKpis.largestCategory.hasData && (
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          {expensesKpis.largestCategory.sharePct}% of overheads
                        </span>
                      )}
                    </div>
                    <div
                      title={
                        expensesKpis.largestCategory.hasData
                          ? `${expensesKpis.largestCategory.name} · Avg ${formatGBP(expensesKpis.largestCategory.avgMonthlyNet)} / month · ${expensesKpis.largestCategory.activeCategoryCount} active`
                          : undefined
                      }
                      style={{
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: 600,
                        color: expensesKpis.largestCategory.hasData ? "#0f172a" : "#64748b",
                        lineHeight: "16px",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {expensesKpis.largestCategory.hasData
                        ? expensesKpis.largestCategory.name
                        : "No overheads recorded"}
                    </div>
                  </div>
                </div>
                  )}
                </>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
                {/* Row directly above expenses table: FY selector (left) & actions + Show unused (right) */}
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
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {renderFySelector()}
                  </div>

                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {!isReadOnly && (
                      <div className="outgoings-desktop-actions" style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <ExpensesPowerToolbarButtons
                          canManageExpenses={canManageExpenses}
                          isSaving={isSaving || bulkCopySaving}
                          onOpenCopyModal={() => openCopyModalWithOverrides()}
                          onOpenImportModal={() => {
                            loadPmaExpenses(false);
                            setImportSpreadsheetOpen(true);
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => setShowAddExpenseModal(true)}
                          disabled={isSaving}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "6px",
                            background: "#ffffff",
                            border: "1px solid #0047AB",
                            color: "#0047AB",
                            padding: "5px 12px",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: 600,
                            cursor: isSaving ? "not-allowed" : "pointer",
                            boxShadow: "0 1px 2px rgba(0, 71, 171, 0.08)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span style={{ fontSize: "var(--pma-text-lg, 15px)", lineHeight: "1", fontWeight: 700 }}>+</span>
                          <span>Add new expense category</span>
                        </button>
                      </div>
                    )}
                    {renderShowUnusedPill()}
                    {isStandaloneMobileSurface && (!isReadOnly || (Array.isArray(extraMobileManageItems) && extraMobileManageItems.length > 0)) && (
                      <div className="outgoings-mobile-actions">
                        {canManageExpenses ? (
                          <button
                            type="button"
                            onClick={() => setMobileManageOpen(true)}
                            disabled={isSaving || bulkCopySaving}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              color: "#334155",
                              padding: "5px 11px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>Manage</span>
                          </button>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setShowAddExpenseModal(true)}
                            disabled={isSaving}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              background: "#0047AB",
                              border: "none",
                              color: "#ffffff",
                              padding: "5px 11px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 700,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>+ Add</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                </div>

                {canManageExpenses && effectiveExpensesPayload && (
                  <ExpensesEmptyFyQuickBanner
                    canManageExpenses={canManageExpenses}
                    expensesData={effectiveExpensesPayload}
                    budgetExpensesData={budgetExpensesData}
                    selectedFyIdx={Math.max(0, selectedYear - 1)}
                    clientId={clientId}
                    clientName={clientName}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    optimisticFyVis={optimisticFyVis}
                    togglingVisKey={togglingVisKey}
                    saving={isSaving || bulkCopySaving}
                    onSetFyVisibility={(itemsToPin, vis) => {
                      const mapped = (itemsToPin || []).map((it) => ({
                        outgoingItemUuid: it.outgoingItemUuid || null,
                        name: it.category || it.name || "",
                      }));
                      return handleSetPortalFyVisibility(mapped, vis);
                    }}
                    onOpenCopyModal={(overrides) => openCopyModalWithOverrides(overrides)}
                    onExecuteBulkCopy={(plan, label, fyIdx) => executeBulkCopyBatch(plan, label, fyIdx)}
                    onOpenImportModal={() => {
                      loadPmaExpenses(false);
                      setImportSpreadsheetOpen(true);
                    }}
                  />
                )}
                {visibleItemsList.length === 0 && deliveryExpenses.length === 0 && nonDeliveryExpenses.length === 0 && unusedMasterItems.length > 0 && !showUnusedItems && (
                  <div
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "10px",
                      padding: "12px 16px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "10px",
                    }}
                  >
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e3a8a" }}>
                      No active expenses in {fyLabels[selectedYear] || "this financial year"} yet.
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {!isReadOnly && prevYearActiveCandidates.length > 0 && (
                        <button
                          type="button"
                          disabled={Boolean(togglingVisKey)}
                          onClick={() => handleSetPortalFyVisibility(prevYearActiveCandidates, "pinned")}
                          style={{
                            padding: "6px 12px",
                            background: "#0047AB",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: togglingVisKey ? "wait" : "pointer",
                          }}
                        >
                          Bring over active expenses from {fyLabels[selectedYear - 1]} ({prevYearActiveCandidates.length})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setShowUnusedItems(true)}
                        style={{
                          padding: "6px 12px",
                          background: "#ffffff",
                          color: "#334155",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Show unused ({unusedMasterItems.length})
                      </button>
                      {!isReadOnly && (
                        <button
                          type="button"
                          onClick={() => setShowAddExpenseModal(true)}
                          style={{
                            padding: "6px 12px",
                            background: "#ffffff",
                            color: "#0047AB",
                            border: "1px solid #93c5fd",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          + Add new expense category
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
                <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%" }}>
                  {/* Delivery expenses table */}
                  {renderTableSection(deliveryExpenses, "Delivery expenses", true, false)}

                  {/* Non-delivery expenses table */}
                  {renderTableSection(nonDeliveryExpenses, "Non-delivery expenses", true, false)}
                </div>
              </div>
            </>
          ) : category === "contractors" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%" }}>
              {canManageContractors && (
                <UnassignedItemsModal
                  isOpen={unassignedContractorModalOpen}
                  domain="contractors"
                  items={unassignedContractorBills}
                  ignoredItems={directCostsData?.ignoredItems || []}
                  initialTab={unassignedContractorModalTab}
                  jobsById={directCostsJobsById}
                  allItemsById={allDirectCostsById}
                  monthlyContractors={normalizeMonthlyContractorsList(
                    directCostsData?.monthlyContractors || itemsList.filter((c) => !isContractorCategoryHeader(c)),
                    outgoingsData,
                    thousandsSeparator
                  )}
                  availableContractorMonths={directCostsData?.availableContractorMonths || availableContractorMonthsForModal}
                  crmTool={directCostsData?.crmTool || "None"}
                  crmDrives={directCostsData?.crmDrives || "NA"}
                  clientId={clientId}
                  clientName={clientName}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingDirectCosts}
                  isSysAdmin={isSysAdmin}
                  onClose={() => setUnassignedContractorModalOpen(false)}
                  onOpenItemDetails={(bill) => setTrayDetailItemId(bill.id)}
                  onMutated={async () => {
                    await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
                  }}
                />
              )}
            {effectiveContractorsSubMode === "jobs" ? (
              waitingForInitialDirectCostsCheck && !directCostsData ? (
                <PortalTableSkeleton title="Job-based contractors" columns={8} embedded={embedded || surface === "pma"} />
              ) : (
                <PortalDirectCostsView
                  mode="contractors"
                  hasCash={hasCash}
                  isStackedBelowMonthly={false}
                  hideHeaderActions={true}
                  hideTitleBar={true}
                  hideEmbeddedInboxTray={true}
                  preserveContractorsModeParam={showContractorsSwitcher}
                  switcherSlot={renderDirectCostsSwitcherSlot()}
                  rightActionsSlot={!isReadOnly ? renderAddContractorButton() : null}
                  hasModeSwitcher={showContractorsSwitcher}
                  onMobileAddAction={
                    !isReadOnly
                      ? {
                          label: "+ Add",
                          onClick: () => {
                            setAddContractorDefaultCategory("");
                            setShowAddContractorModal(true);
                          },
                        }
                      : null
                  }
                  externalUnassignedAction={
                    canManageContractors && unassignedContractorBills.length > 0
                      ? {
                          count: unassignedContractorBills.length,
                          onOpen: () => {
                            setUnassignedContractorModalTab("unassigned");
                            setUnassignedContractorModalOpen(true);
                          },
                        }
                      : null
                  }
                  externalIgnoredAction={
                    canManageContractors && ignoredContractorBills.length > 0
                      ? {
                          count: ignoredContractorBills.length,
                          onOpen: () => {
                            setUnassignedContractorModalTab("ignored");
                            setUnassignedContractorModalOpen(true);
                          },
                        }
                      : null
                  }
                  csvExportRef={jobCsvExportRef}
                  clientName={clientName}
                  clientId={clientId}
                  data={directCostsData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingDirectCosts}
                  error={directCostsError}
                  onRefresh={() => onRefreshDirectCosts?.()}
                  onRefreshKeyData={() => onRefresh?.()}
                  onNavigateToJob={onNavigateToJob}
                  isReadOnly={isReadOnly}
                  isAdmin={isAdmin}
                  canSelfManageAccounting={canSelfManageAccounting}
                  user={user}
                  syncUrl={surface === "portal"}
                  useViewportTop={surface === "pma"}
                  viewInJobsLabel="Open job →"
                  showKpis={showKpis}
                />
              )
            ) : showMonthlyContractorsSection ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
                {showKpis && monthlyKpis && (
                  <div
                    className="portal-kpi-grid"
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                      gap: "12px",
                    }}
                  >
                    {/* Card 1: Costs this month */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          Costs this month
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                          {monthlyKpis.thisMonth.label || "Current month"}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {formatGBP(monthlyKpis.thisMonth.netAmount)}
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div
                        title={
                          monthlyKpis.thisMonth.inWindow
                            ? `${formatGBP(monthlyKpis.thisMonth.billedNet)} billed · ${formatGBP(monthlyKpis.thisMonth.placeholderNet)} placeholder · ${formatGBP(monthlyKpis.thisMonth.grossAmount)} incl. VAT`
                            : undefined
                        }
                        style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        {monthlyKpis.thisMonth.inWindow ? (
                          <>
                            {monthlyKpis.thisMonth.activeCount}{" "}
                            {monthlyKpis.thisMonth.activeCount === 1 ? "contractor" : "contractors"} ·{" "}
                            {formatGBP(monthlyKpis.thisMonth.grossAmount)} incl. VAT
                          </>
                        ) : (
                          "Outside schedule window"
                        )}
                      </div>
                    </div>

                    {/* Card 2: Next month forecast */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          Next month forecast
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                          {monthlyKpis.nextMonth.label || "Next month"}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {formatGBP(monthlyKpis.nextMonth.netAmount)}
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {monthlyKpis.nextMonth.inWindow ? (
                          <>
                            {monthlyKpis.nextMonth.activeCount}{" "}
                            {monthlyKpis.nextMonth.activeCount === 1 ? "contractor" : "contractors"} ·{" "}
                            {formatGBP(monthlyKpis.nextMonth.grossAmount)} incl. VAT
                          </>
                        ) : (
                          "Outside schedule window"
                        )}
                      </div>
                    </div>

                    {/* Card 3: Selected FY total */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          Selected FY total
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
                          {monthlyKpis.selectedFy.fyLabel}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {formatGBP(monthlyKpis.selectedFy.netAmount)}
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div
                        title={`${formatGBP(monthlyKpis.selectedFy.actualsNet)} actuals · ${formatGBP(monthlyKpis.selectedFy.forecastNet)} forecast remaining`}
                        style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        Avg {formatGBP(monthlyKpis.selectedFy.avgMonthlyNet)} / month ·{" "}
                        {formatGBP(monthlyKpis.selectedFy.grossAmount)} incl. VAT
                      </div>
                    </div>

                    {/* Card 4: Delivery vs non-delivery */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                        minWidth: 0,
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                          Delivery vs non-delivery
                        </span>
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                          {monthlyKpis.deliverySplit.fyLabel}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                        {formatGBP(monthlyKpis.deliverySplit.deliveryNet)}
                        <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          delivery ({monthlyKpis.deliverySplit.deliverySharePct}%)
                        </span>
                      </div>
                      <div
                        title={`${monthlyKpis.deliverySplit.deliveryCount} delivery · ${monthlyKpis.deliverySplit.nonDeliveryCount} non-delivery`}
                        style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
                      >
                        {formatGBP(monthlyKpis.deliverySplit.nonDeliveryNet)} non-delivery
                      </div>
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
                  {showContractorsSwitcher && (
                    <div
                      className="portal-contractors-switcher-row"
                      style={{ display: "flex", alignItems: "center", width: "100%" }}
                    >
                      {renderContractorsSwitcher()}
                    </div>
                  )}
                  {/* Row directly above contractors table: FY (left) & actions + Show unused + collapse (right) */}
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
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {renderFySelector()}
                    </div>

                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {!isReadOnly && (
                        <div className="outgoings-desktop-actions" style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          {renderAddContractorButton()}
                          <button
                            type="button"
                            onClick={() => setShowCategoriesModal(true)}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              color: "#334155",
                              padding: "5px 12px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 600,
                              cursor: "pointer",
                              boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>Manage categories</span>
                          </button>
                        </div>
                      )}
                      {renderShowUnusedPill()}
                      {contractorGrouping?.hasCategories && (
                        <button
                          type="button"
                          className="outgoings-desktop-actions"
                          onClick={toggleAllCategories}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "6px",
                            background: "#f8fafc",
                            border: "1px solid #cbd5e1",
                            color: "#475569",
                            padding: "5px 10px",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>{allCategoriesCollapsed ? "Expand all categories" : "Collapse all categories"}</span>
                        </button>
                      )}
                      {isStandaloneMobileSurface && (!isReadOnly || contractorGrouping?.hasCategories || (canManageContractors && ignoredContractorBills.length > 0) || (Array.isArray(extraMobileManageItems) && extraMobileManageItems.length > 0)) && (
                        <div className="outgoings-mobile-actions">
                          <button
                            type="button"
                            onClick={() => setMobileManageOpen(true)}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "4px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              color: "#334155",
                              padding: "5px 11px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>Manage</span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>

                  {canManageExpenses && effectiveExpensesPayload && (
                  <ExpensesEmptyFyQuickBanner
                    canManageExpenses={canManageExpenses}
                    expensesData={effectiveExpensesPayload}
                    budgetExpensesData={budgetExpensesData}
                    selectedFyIdx={Math.max(0, selectedYear - 1)}
                    clientId={clientId}
                    clientName={clientName}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    optimisticFyVis={optimisticFyVis}
                    togglingVisKey={togglingVisKey}
                    saving={isSaving || bulkCopySaving}
                    onSetFyVisibility={(itemsToPin, vis) => {
                      const mapped = (itemsToPin || []).map((it) => ({
                        outgoingItemUuid: it.outgoingItemUuid || null,
                        name: it.category || it.name || "",
                      }));
                      return handleSetPortalFyVisibility(mapped, vis);
                    }}
                    onOpenCopyModal={(overrides) => openCopyModalWithOverrides(overrides)}
                    onExecuteBulkCopy={(plan, label, fyIdx) => executeBulkCopyBatch(plan, label, fyIdx)}
                    onOpenImportModal={() => {
                      loadPmaExpenses(false);
                      setImportSpreadsheetOpen(true);
                    }}
                  />
                )}
                {visibleItemsList.length === 0 && deliveryExpenses.length === 0 && nonDeliveryExpenses.length === 0 && unusedMasterItems.length > 0 && !showUnusedItems && (
                    <div
                      style={{
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        borderRadius: "10px",
                        padding: "12px 16px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "10px",
                      }}
                    >
                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e3a8a" }}>
                        No active contractors in {fyLabels[selectedYear] || "this financial year"} yet.
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        {!isReadOnly && prevYearActiveCandidates.length > 0 && (
                          <button
                            type="button"
                            disabled={Boolean(togglingVisKey)}
                            onClick={() => handleSetPortalFyVisibility(prevYearActiveCandidates, "pinned")}
                            style={{
                              padding: "6px 12px",
                              background: "#0047AB",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: togglingVisKey ? "wait" : "pointer",
                            }}
                          >
                            Bring over active contractors from {fyLabels[selectedYear - 1]} ({prevYearActiveCandidates.length})
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowUnusedItems(true)}
                          style={{
                            padding: "6px 12px",
                            background: "#ffffff",
                            color: "#334155",
                            border: "1px solid #cbd5e1",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Show unused ({unusedMasterItems.length})
                        </button>
                        {!isReadOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              setAddContractorDefaultCategory("");
                              setShowAddContractorModal(true);
                            }}
                            style={{
                              padding: "6px 12px",
                              background: "#ffffff",
                              color: "#0047AB",
                              border: "1px solid #93c5fd",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            + Add new contractor
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
                  {renderTableSection(visibleItemsList, "Contractors", true, false)}
                  {canManageMakingUpCos && !(makingUpCosRow?.targetPct > 0) && (
                    <MakingUpCosAdminBar
                      clientId={clientId}
                      clientName={clientName}
                      targetPct={makingUpCosRow?.targetPctLabel || "0%"}
                      isSysAdmin={isSysAdmin}
                      onUpdated={() => onRefresh?.()}
                    />
                  )}
                </div>
              </div>
            ) : isWaitingForInitialDirectCostsCheck ? (
              <PortalTableSkeleton title="Contractors" columns={7} embedded={embedded || surface === "pma"} />
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem" }}>
                {showContractorsSwitcher && (
                  <div className="portal-contractors-switcher-row" style={{ display: "flex", alignItems: "center", width: "100%" }}>
                    {renderContractorsSwitcher()}
                  </div>
                )}
                {canManageMakingUpCos && !(makingUpCosRow?.targetPct > 0) && (
                  <MakingUpCosAdminBar
                    clientId={clientId}
                    clientName={clientName}
                    targetPct={makingUpCosRow?.targetPctLabel || "0%"}
                    isSysAdmin={isSysAdmin}
                    onUpdated={() => onRefresh?.()}
                  />
                )}
              <div
                style={{
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "2.25rem 1.5rem",
                  textAlign: "center",
                  color: "#64748b",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "12px",
                }}
              >
                <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 600, color: "#334155" }}>
                  No contractors recorded yet.
                </div>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddContractorDefaultCategory("");
                      setShowAddContractorModal(true);
                    }}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      background: "#0047AB",
                      border: "none",
                      color: "#ffffff",
                      padding: "7px 14px",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <span>+</span>
                    <span>Add new contractor</span>
                  </button>
                )}
              </div>
              </div>
            )}
            </div>
          ) : (
            // Dividends
            <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
              {!embedded && (
                <div
                  className="portal-subbar-row"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "8px 10px",
                    width: "100%",
                  }}
                >
                  {renderFySelector()}
                </div>
              )}
              <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
              {renderTableSection(itemsList, "Dividends", false, true)}
            </div>
          )}
        </div>
      </div>

      {/* Add Contractor Modal */}
      {showAddContractorModal && !isReadOnly && (
        <AddContractorModal
          clientId={clientId}
          clientName={clientName}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          defaultCategoryName={addContractorDefaultCategory}
          fyStartYm={activeFyStartYm}
          fyLabel={fyLabels[selectedYear] || ""}
          unusedItems={unusedMasterItems}
          initialName={addContractorSeed?.name || ""}
          initialVat={addContractorSeed?.vat || ""}
          onClose={() => {
            setShowAddContractorModal(false);
            setAddContractorDefaultCategory("");
            setAddContractorSeed(null);
          }}
          onSuccess={(newItem) => {
            setAddContractorSeed(null);
            handleContractorCreated(newItem);
          }}
        />
      )}

      {/* Manage Contractor Categories Modal */}
      {showCategoriesModal && !isReadOnly && (
        <ContractorCategoriesModal
          isOpen={showCategoriesModal}
          surface={surface || "portal"}
          clientId={clientId}
          clientName={clientName}
          fyStartYm={activeFyStartYm}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          contractors={itemsList}
          user={user}
          onClose={() => setShowCategoriesModal(false)}
          onChanged={() => {
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {/* Add Expense Modal */}
      {showAddExpenseModal && !isReadOnly && (
        <AddExpenseModal
          clientId={clientId}
          clientName={clientName}
          fyStartYm={activeFyStartYm}
          fyLabel={fyLabels[selectedYear] || ""}
          unusedItems={unusedMasterItems}
          hasCash={hasCash}
          onClose={() => setShowAddExpenseModal(false)}
          onSuccess={handleExpenseCreated}
        />
      )}

      {/* Contractor Expense Modal */}
      {contractorModalConfig && (
        <ContractorExpenseModal
          isOpen={true}
          item={contractorModalConfig.item}
          contractor={contractorModalConfig.contractor}
          periodYm={contractorModalConfig.periodYm}
          monthLabel={contractorModalConfig.monthLabel}
          allBlocks={contractorModalConfig.allBlocks}
          clientId={clientId}
          clientName={clientName}
          hasCash={hasCash}
          isReadOnly={isReadOnly}
          isMonthLocked={Boolean(contractorModalConfig.isMonthLocked)}
          canManageBills={canManageContractors}
          availableMonths={availableContractorMonthsForModal}
          jobsList={
            Array.isArray(directCostsJobsById ? Object.values(directCostsJobsById) : null) &&
            Object.values(directCostsJobsById).length > 0
              ? Object.values(directCostsJobsById)
              : undefined
          }
          onReturnToInbox={canManageContractors ? handleReturnContractorBillToInbox : null}
          onMoveMonth={canManageContractors ? handleMoveContractorBillMonth : null}
          onTimingMutated={async () => {
            await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
          }}
          thousandsSeparator={thousandsSeparator}
          currencySymbol={currencySymbol}
          onClose={() => setContractorModalConfig(null)}
          onSaveSuccess={(updatedBlocks) => {
            const { contractor, selectedYear: sYr, mIdx } = contractorModalConfig;
            if (contractor) {
              const contractorKey = getOutgoingItemKey(contractor);
              setOptimisticBlocks((prev) => ({
                ...prev,
                [sYr]: {
                  ...(prev[sYr] || {}),
                  [contractorKey]: {
                    ...(prev[sYr]?.[contractorKey] || {}),
                    [mIdx]: updatedBlocks,
                  },
                },
              }));

              const newTotal = updatedBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
              const formattedVal = formatGBP(newTotal);

              setOptimisticAllocs((prev) => {
                const yrAllocs = prev[sYr] || {};
                const curRowAllocs = [...(yrAllocs[contractorKey] || contractor.allocations?.[sYr] || contractor.monthlyAllocations || [])];
                curRowAllocs[mIdx] = formattedVal;
                return {
                  ...prev,
                  [sYr]: {
                    ...yrAllocs,
                    [contractorKey]: curRowAllocs,
                  },
                };
              });
            }
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {canManageContractors && category === "contractors" && jobAssignModalState?.items?.length > 0 && (
        <OptionAJobAssignModal
          isOpen={true}
          itemType="directCost"
          items={jobAssignModalState.items}
          jobsById={directCostsJobsById}
          allItemsById={allDirectCostsById}
          preselectedJob={jobAssignModalState.initialTargetJob || null}
          crmTool={directCostsData?.crmTool || "None"}
          crmDrives={directCostsData?.crmDrives || "NA"}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSysAdmin={isSysAdmin}
          onClose={() => setJobAssignModalState(null)}
          onAssigned={async () => {
            const assignedIds = (jobAssignModalState.items || []).map((it) => it.id).filter(Boolean);
            setSelectedContractorBillKeys((prev) => {
              const next = new Set(prev);
              for (const id of assignedIds) next.delete(id);
              return next;
            });
            setJobAssignModalState(null);
            await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
          }}
          onMutated={async () => {
            await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
          }}
        />
      )}

      {canManageContractors && category === "contractors" && trayDetailItem && (
        <PortalDirectCostDetailModal
          isOpen={true}
          item={trayDetailItem}
          allItemsById={allDirectCostsById}
          jobsById={directCostsJobsById}
          monthlyContractors={normalizeMonthlyContractorsList(
            directCostsData?.monthlyContractors || itemsList.filter((c) => !isContractorCategoryHeader(c)),
            outgoingsData,
            thousandsSeparator
          )}
          availableContractorMonths={directCostsData?.availableContractorMonths || availableContractorMonthsForModal}
          directCostsMode={directCostsData?.directCostsMode || "Contractors"}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasAccountingIntegration={Boolean(directCostsData?.hasAccountingIntegration)}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          canAssign={canManageContractors}
          isSysAdmin={isSysAdmin}
          hasCash={hasCash}
          onClose={() => setTrayDetailItemId(null)}
          onSelectItem={(sib) => setTrayDetailItemId(sib.id)}
          viewInJobsLabel="Open job →"
          onViewInJobs={
            onNavigateToJob
              ? (attJob) => {
                setTrayDetailItemId(null);
                onNavigateToJob(attJob.displayJobName || attJob.jobName || attJob.client || "", attJob);
              }
              : undefined
          }
          onMutated={async () => {
            await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
          }}
        />
      )}

      <VendorMismatchConfirmModal
        prompt={vendorMismatchPrompt}
        saving={isPlacingBill}
        onCancel={() => setVendorMismatchPrompt(null)}
        onConfirm={() => {
          if (!vendorMismatchPrompt) return;
          const ctx = vendorMismatchPrompt;
          setVendorMismatchPrompt(null);
          checkPlaceholderAndExecutePlacement(ctx);
        }}
      />

      <ContractorPlaceholderReplaceModal
        prompt={contractorReplacePrompt}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        saving={isPlacingBill}
        onCancel={() => setContractorReplacePrompt(null)}
        onSelectMode={(mode) => {
          if (!contractorReplacePrompt) return { success: false, error: "Placeholder prompt closed." };
          return executePlacementWithMode({ ...contractorReplacePrompt, mode, showLoadingToast: false });
        }}
      />

      {editingContractor && !isReadOnly && (
        <OutgoingsEditVendorModal
          contractor={editingContractor}
          outgoingItemUuid={editingContractor.outgoingItemUuid || null}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          outgoingsClient={{
            clientId,
            clientName,
          }}
          surface={surface || "portal"}
          currencySymbol={currencySymbol}
          showCommitments={category === "contractors"}
          isReadOnly={isReadOnly}
          user={user}
          onClose={() => setEditingContractor(null)}
          onUpdated={(updated) => {
            if (updated) {
              const updKey = getOutgoingItemKey(updated) || getOutgoingItemKey(editingContractor);
              if (updKey) {
                setLocalContractorUpdates((prev) => ({
                  ...prev,
                  [updKey]: updated,
                }));
              }
            }
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {!embedded && shouldRenderQuickSumBar && (
        <PmaQuickSumBar
          scopeRef={quickSumScopeRef}
          resetKey={`${clientId || ""}_${category}_${selectedYear}_${isEditing}_${effectiveContractorsSubMode}`}
        />
      )}
      {embedded && shouldRenderQuickSumBar && showQuickSumBar === true && (
        <PmaQuickSumBar
          scopeRef={quickSumScopeRef}
          resetKey={`${clientId || ""}_${category}_${selectedYear}_${isEditing}_${effectiveContractorsSubMode}`}
        />
      )}

      {editingExpenseCategory && !isReadOnly && (
        <EditExpenseCategoryModal
          isOpen={true}
          item={editingExpenseCategory}
          clientId={clientId}
          clientName={clientName}
          fyStartYm={activeFyStartYm}
          hasCash={hasCash}
          isSysAdmin={isSysAdmin}
          onClose={() => setEditingExpenseCategory(null)}
          onSaved={(updated) => {
            if (updated) {
              const updKey = getOutgoingItemKey(updated) || getOutgoingItemKey(editingExpenseCategory);
              if (updKey) {
                setLocalContractorUpdates((prev) => ({
                  ...prev,
                  [updKey]: {
                    ...(prev[updKey] || {}),
                    name: updated.name,
                    vatFlag: updated.vat,
                    vat: updated.vat,
                    deliveryPct: updated.deliveryPct,
                    isDelivery: updated.isDelivery,
                    cashScheduleMode: updated.cashScheduleMode,
                    cashScheduleConfig: updated.cashScheduleConfig,
                    effectiveVatRate: updated.effectiveVatRate,
                  },
                }));
              }
            }
            if (canManageExpenses) loadPmaExpenses(true);
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {canManageExpenses && category === "expenses" && (
        <>
          <CopyExpensesModal
            isOpen={Boolean(copyModalState.isOpen)}
            initialOverrides={copyModalState.initialOverrides}
            expensesData={effectiveExpensesPayload}
            budgetExpensesData={budgetExpensesData}
            budgetLoading={budgetLoading}
            budgetError={budgetError}
            onLoadBudgetExpenses={loadBudgetExpensesForCopy}
            selectedFyIdx={Math.max(0, selectedYear - 1)}
            currencySymbol={currencySymbol}
            isSysAdmin={isSysAdmin}
            saving={bulkCopySaving}
            onClose={() => setCopyModalState({ isOpen: false, initialOverrides: null })}
            onExecuteBulkCopy={executeBulkCopyBatch}
            onExecuteBudgetCopyWithNewCategories={executeBudgetCopyWithNewCategories}
          />

          <ImportExpensesSpreadsheetModal
            isOpen={Boolean(importSpreadsheetOpen)}
            onClose={() => setImportSpreadsheetOpen(false)}
            selectedClient={{ clientId, clientName }}
            clientId={clientId}
            selectedFyIdx={Math.max(0, selectedYear - 1)}
            activeFyLabel={fyLabels[selectedYear] || ""}
            fyMonthCols={effectiveExpensesPayload?.fyConfigs?.[Math.max(0, selectedYear - 1)]?.monthCols || []}
            existingExpenses={(effectiveExpensesPayload?.expenses || []).filter((e) => e.isPopulated && !e.isSystemRow)}
            formatMoney={(n) => formatGBP(n)}
            isSysAdmin={isSysAdmin}
            onImported={(impData) => {
              const sum = impData?.importSummary || {};
              const parts = [];
              if (sum.updatedCategories > 0) parts.push(`${sum.updatedCategories} updated`);
              if (sum.createdCategories > 0) parts.push(`${sum.createdCategories} new ${sum.createdCategories === 1 ? "category" : "categories"}`);
              if (sum.metadataUpdated > 0) parts.push(`${sum.metadataUpdated} VAT/delivery updated`);
              if (sum.clearedUnlisted > 0) parts.push(`${sum.clearedUnlisted} unlisted zeroed`);
              const detailText = parts.length > 0 ? parts.join(", ") : "expenses saved";
              toast.success(`Imported into ${fyLabels[selectedYear] || "selected financial year"}: ${detailText}.`, { duration: 3600 });
              loadPmaExpenses(true);
              if (onRefresh) onRefresh();
            }}
          />
        </>
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={isSaving || bulkCopySaving}
        onCancel={() => {
          const cancelFn = formulaOverridePrompt?.onCancelAction;
          setFormulaOverridePrompt(null);
          if (typeof cancelFn === "function") cancelFn();
        }}
        onConfirm={() => {
          const confirmFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof confirmFn === "function") confirmFn();
        }}
      />

      <style jsx global>{`
        body.pma-quick-sum-dragging,
        body.pma-quick-sum-dragging * {
          user-select: none !important;
          -webkit-user-select: none !important;
        }
        td[data-pma-sum-selected="true"] {
          background-image: linear-gradient(rgba(37, 99, 235, 0.16), rgba(37, 99, 235, 0.16)) !important;
          box-shadow: inset 0 0 0 1.5px #2563eb !important;
        }
      `}</style>

      <PortalMobileDrawer
        isOpen={isStandaloneMobileSurface && mobileManageOpen}
        onClose={() => setMobileManageOpen(false)}
        title={category === "contractors" ? "Manage contractors" : "Manage expenses"}
        footer={
          <button
            type="button"
            onClick={() => setMobileManageOpen(false)}
            style={{
              marginLeft: "auto",
              padding: "8px 20px",
              borderRadius: "6px",
              border: "none",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 700,
              cursor: "pointer",
            }}
          >
            Done
          </button>
        }
      >
        {category === "expenses" ? (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageOpen(false);
                  setShowAddExpenseModal(true);
                }}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #0047AB",
                  background: "#eff6ff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                + Add new expense category
              </button>
            )}
            {canManageExpenses && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    openCopyModalWithOverrides();
                  }}
                  style={{
                    width: "100%",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 600,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  Copy expenses
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    loadPmaExpenses(false);
                    setImportSpreadsheetOpen(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 600,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  Import expenses
                </button>
              </>
            )}
            {Array.isArray(extraMobileManageItems) && extraMobileManageItems.filter(Boolean).map((mi) => (
              <button
                key={mi.key || mi.label}
                type="button"
                onClick={() => {
                  setMobileManageOpen(false);
                  mi.onClick?.();
                }}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  textAlign: "left",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "8px",
                }}
              >
                <span>{mi.label}</span>
                {mi.badge ? (
                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, padding: "1px 7px", borderRadius: "999px", background: mi.badgeBg || "#e2e8f0", color: mi.badgeColor || "#334155" }}>
                    {mi.badge}
                  </span>
                ) : null}
              </button>
            ))}
          </div>
        ) : (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {!isReadOnly && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    setAddContractorDefaultCategory("");
                    setShowAddContractorModal(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid #0047AB",
                    background: "#eff6ff",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 700,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  + Add new contractor
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    setShowCategoriesModal(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "10px 12px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 600,
                    textAlign: "left",
                    cursor: "pointer",
                  }}
                >
                  Manage categories
                </button>
              </>
            )}
            {contractorGrouping?.hasCategories && (
              <button
                type="button"
                onClick={() => {
                  toggleAllCategories();
                  setMobileManageOpen(false);
                }}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                {allCategoriesCollapsed ? "Expand all categories" : "Collapse all categories"}
              </button>
            )}
            {canManageContractors && ignoredContractorBills.length > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageOpen(false);
                  setUnassignedContractorModalTab("ignored");
                  setUnassignedContractorModalOpen(true);
                }}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                {`Ignored bills (${ignoredContractorBills.length})`}
              </button>
            )}
          </div>
        )}
      </PortalMobileDrawer>

      <style jsx>{`
        .portal-table-scroll-hint,
        .outgoings-mobile-actions {
          display: none;
        }
        @media (max-width: 768px) {
          .portal-table-scroll-hint {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: -6px;
          }
          .is-portal-outgoings .portal-table-scroll-hint,
          .is-portal-outgoings :global(.portal-table-scroll-hint) {
            display: none !important;
          }
          .is-portal-outgoings :global(.outgoings-desktop-actions),
          .is-portal-outgoings :global(.contractors-ignored-pill-desktop) {
            display: none !important;
          }
          .is-portal-outgoings :global(.outgoings-mobile-actions) {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }
          .is-portal-outgoings :global(.portal-subbar-row) {
            flex-wrap: nowrap !important;
            gap: 8px !important;
          }
          .is-portal-outgoings :global(.fy-table-scroll-wrapper) {
            position: relative;
          }
          .is-portal-outgoings :global(.fy-table-scroll-wrapper::after) {
            content: "";
            position: absolute;
            top: 0;
            right: 0;
            bottom: 0;
            width: 18px;
            pointer-events: none;
            background: linear-gradient(to left, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0));
            z-index: 7;
          }
          .is-portal-outgoings :global(.portal-kpi-grid) {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .is-portal-outgoings :global(.portal-kpi-card) {
            min-height: auto !important;
            padding: 9px 11px !important;
          }
          .is-portal-outgoings :global(.portal-kpi-value) {
            font-size: 1.18rem !important;
          }
        }
        @media (max-width: 640px) {
          .is-portal-outgoings :global(.portal-title-row h2) {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .is-portal-outgoings :global(.portal-contractors-switcher) {
            max-width: 100% !important;
            width: 100% !important;
          }
          .is-portal-outgoings :global(.portal-contractors-switcher button) {
            flex: 1 1 0 !important;
            padding: 6px 8px !important;
            font-size: 12px !important;
          }
          .is-portal-outgoings :global(.outgoings-matrix-table) {
            width: calc(var(--out-sticky-w, 140px) + var(--out-month-count, 12) * var(--out-month-w, 74px) + var(--out-total-w, 74px)) !important;
            min-width: calc(var(--out-sticky-w, 140px) + var(--out-month-count, 12) * var(--out-month-w, 74px) + var(--out-total-w, 74px)) !important;
            max-width: calc(var(--out-sticky-w, 140px) + var(--out-month-count, 12) * var(--out-month-w, 74px) + var(--out-total-w, 74px)) !important;
          }
          .is-portal-outgoings :global(.outgoings-sticky-col),
          .is-portal-outgoings :global(.outgoings-matrix-table tr > th:first-child),
          .is-portal-outgoings :global(.outgoings-matrix-table tr > td:first-child) {
            width: var(--out-sticky-w, 140px) !important;
            min-width: var(--out-sticky-w, 140px) !important;
            max-width: var(--out-sticky-w, 140px) !important;
            white-space: normal !important;
            padding: 6px 6px !important;
            font-size: 11px !important;
            line-height: 1.25 !important;
          }
          .is-portal-outgoings :global(.contractor-cat-inline-add-btn) {
            display: none !important;
          }
          .is-portal-outgoings :global(.contractor-cat-title) {
            white-space: normal !important;
            word-break: normal !important;
            overflow-wrap: break-word !important;
            line-height: 1.25 !important;
          }
          .is-portal-outgoings :global(.outgoings-item-row-inner) {
            padding-left: 2px !important;
            gap: 4px !important;
            align-items: flex-start !important;
          }
          .is-portal-outgoings :global(.outgoings-item-row-inner > button) {
            margin-top: 1px !important;
            padding: 2px 2px !important;
            flex-shrink: 0 !important;
          }
          .is-portal-outgoings :global(.outgoings-item-name) {
            flex: 1 1 auto !important;
            min-width: 0 !important;
            white-space: normal !important;
            word-break: normal !important;
            overflow-wrap: break-word !important;
            text-decoration: none !important;
            line-height: 1.25 !important;
            display: -webkit-box !important;
            -webkit-line-clamp: 2 !important;
            -webkit-box-orient: vertical !important;
            overflow: hidden !important;
          }
          .is-portal-outgoings :global(.outgoings-month-col),
          .is-portal-outgoings :global(.outgoings-matrix-table tr > td:not(:first-child):not(:last-child):not(.outgoings-pct-col)) {
            width: var(--out-month-w, 74px) !important;
            min-width: var(--out-month-w, 74px) !important;
            max-width: var(--out-month-w, 74px) !important;
          }
          .is-portal-outgoings :global(.outgoings-pct-col) {
            width: 62px !important;
            min-width: 62px !important;
            max-width: 62px !important;
          }
          .is-portal-outgoings :global(.outgoings-total-col),
          .is-portal-outgoings :global(.outgoings-matrix-table tr > th:last-child),
          .is-portal-outgoings :global(.outgoings-matrix-table tr > td:last-child) {
            width: var(--out-total-w, 74px) !important;
            min-width: var(--out-total-w, 74px) !important;
            max-width: var(--out-total-w, 74px) !important;
          }
          .is-portal-outgoings :global([data-testid^="portal-contractor-grip-"]),
          .is-portal-outgoings :global([data-testid^="portal-category-grip-"]),
          .is-portal-outgoings :global(.outgoings-note-empty) {
            display: none !important;
          }
        }
        @media (max-width: 479px) {
          .is-portal-outgoings :global(.portal-kpi-grid) {
            grid-template-columns: 1fr !important;
          }
          .is-portal-outgoings :global(.portal-contractors-switcher) {
            width: 100% !important;
          }
          .is-portal-outgoings :global(.portal-contractors-switcher button) {
            flex: 1 1 0 !important;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) {
          .is-portal-outgoings :global(.fy-table-scroll-wrapper) {
            margin: 0 !important;
            width: 100% !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .is-portal-outgoings :global(.fy-table-scroll-wrapper) {
            margin: 0 !important;
            width: 100% !important;
          }
        }
      `}</style>
    </div>
  
  );
}
