// Extracted verbatim from components/portal/PortalJobsView.jsx (main surface, modals & styled-jsx).

import React from "react";
import { CrmRowStatusPills } from "../../jobs/JobsRoleExtensions";
import CrmSyncBadge, { CrmSyncIcon } from "../../CrmSyncBadge";
import DateInput from "../../DateInput";
import DeferredSearchInput from "../../DeferredSearchInput";
import { HighlightText } from "../../jobsViewHelpers";
import PortalJobEditModal from "../PortalJobEditModal";
import { PortalMobileDrawer } from "../PortalMobileDrawer";
import PulseNoteTrigger from "../PulseNoteTrigger";
import Spinner from "../../Spinner";
import { buildJobNoteKey, buildJobNoteLabel } from "../../../utils/pulseNotesKeys";
import { createPortal } from "react-dom";
import { formatLikelihood, isCrmDeal, isNoEndDateSentinel, resolveJobAddedBadgeInfo } from "../../../utils/helpers";
import { getPortalJobNestedMatchSummary, isJobRetainerRecord } from "../../../utils/portalInvoicesHelpers";
import { normalizeOverrideProjectCode } from "../../../utils/crmSyncPermissions";
import { parseMoney } from "../../../services/deepDiveHelper";
import { JOBS_PERIOD_OPTIONS } from "../PortalJobsView";
import { JobPushedDateRange, JobPushedDateText } from "../../PushedDateIndicator";
import { formatClientNameDisplay } from "../../../utils/noClientNameHelpers";

export function PortalJobsSurfaceSection({ ctx }) {
  const {
    activeMobileJobsFilterCount,
    addExpense,
    addInvoice,
    adminDeleteCrmOverride,
    bookingOptions,
    setBookingOptions,
    deleteBookingCorrection,
    setDeleteBookingCorrection,
    applyDuplicateJob,
    applyRechargedSmartAllocation,
    applyRenewalJob,
    assignModalType,
    buildPortalCommissionDealTarget,
    bulkMoveSearch,
    bulkMoveTargetJobKey,
    canManageAdvanced,
    canShowCrmSync,
    candidateTargetJobs,
    captureTopVisibleJobAnchor,
    clientId,
    clientName,
    clientPlaceholderDefaults,
    combinedRenderItems,
    commissionsData,
    commissionsEnabled,
    commissionsModalDeal,
    completionByJob,
    computeJobCostingTotals,
    contractorDayRate,
    crmDisplayName,
    crmDrives,
    crmElapsedSec,
    crmLockedTooltip,
    crmOverridesByCode,
    crmSyncState,
    crmTool,
    crmUnlockNote,
    crmUnlockPrompt,
    crmWarningPrompt,
    currencySymbol,
    currentPage,
    customFrom,
    customModalHeading,
    customTo,
    data,
    dcUi = { showJobDirectCosts: true, jobDirectCostsLabel: "Direct costs", jobDirectCostsLower: "direct costs", hasBoth: false },
    deleteJobPrompt,
    deletePromptExpense,
    deletePromptInvoice,
    displayedFilteredJobs,
    editingJob,
    editingJobChildMatches,
    editingJobCostMatchInfo,
    editingJobInvoiceMatchInfo,
    editingJobOverride,
    embedded,
    enableSplit,
    evenSplit,
    existingClientsList,
    existingVarConvertEligibility,
    extLinkModalTarget,
    externalSheetLinkingEnabled,
    invoiceNumberFormatting,
    filterType,
    filteredJobs,
    formatDateDMmmYy,
    formatGBP,
    formatKpiMoney,
    formatSummaryNum,
    formulaOverridePrompt,
    formulaOverrideSaving,
    closedMonthChoicePrompt,
    closedMonthChoiceSaving,
    setClosedMonthChoicePrompt,
    setClosedMonthChoiceSaving,
    getDealAgreements,
    getDealCommissionSummary,
    getEntitySummary,
    getFieldInputStyle,
    getFieldLockTitle,
    getParentSummary,
    getPortalRowKey,
    getViewInJobsHref,
    handleConfirmJob,
    handleDeleteJob,
    handleDuplicateJobClick,
    handleMoveExpenseToTarget,
    handleMoveInvoiceToTarget,
    handleOpenAddJob,
    handleOpenEditJob,
    handleRenewalJobClick,
    handleSaveJob,
    handleSplitFixedRetainer,
    handleStartCrmSync,
    handleUnassignExpense,
    handleUnconfirmJob,
    hasAccounting,
    hasAnyNonEmptyExpenses,
    hasAnyNonEmptyInvoices,
    hasEditingJobChanges,
    hasNonEmptyExpenseItem,
    hasNonEmptyInvoiceItem,
    hasRealOrManualExpenses,
    hasRealOrManualInvoices,
    headerLeftExtra,
    hiddenCompletedCount,
    isClientJobCosting,
    isConfirming,
    isConvertingExistingToVar,
    isCrmModalUnlocked,
    isDeleting,
    isEditFieldLocked,
    isEditingCrmDeal,
    isEditingCrmPipelineDeal,
    isMovingExpense,
    isMovingInvoice,
    isPassThroughMode,
    isPersistedEditingJob,
    isPortalAutoExpenseItem,
    isPortalAutoInvoiceItem,
    isPortalJobsSurface,
    isReadOnly,
    isRechargedActiveForJob,
    isSaving,
    isSeniorRestricted,
    isSplitError,
    isSplitSectionVisible,
    isSysAdmin,
    isTableScrollEnabled,
    jobModalBodyRef,
    jobTypeFilter,
    jobsKpis,
    leadSourceOptions,
    lockedMonthsRef,
    lockedSum,
    mobileFiltersOpen,
    mobileViewport,
    modalOnly,
    modalZIndex,
    monthStartAnchorIdx,
    moveJobSearch,
    movingPromptExpense,
    movingPromptInvoice,
    newJobFromInvoice,
    normalizeAmount,
    onCommissionsChanged,
    onNavigateToDirectCost,
    onNavigateToInvoice,
    onRefresh,
    onViewInJobs,
    onlyLeftToInvoice,
    openNotes,
    outsideFilterSummaryText,
    outsideScrollbarWidth,
    overAllocationWarnings,
    parseDate,
    pendingPreserveAnchorRef,
    periodPreset,
    pipelineCustomExpensesMode,
    pipelineCustomInvoicesMode,
    pipelineExpensesExpanded,
    pipelineInvoicesExpanded,
    pmaHeaderActionsEl,
    prefetchedCatalogByType,
    productLineOptions,
    reloadCommissions,
    remaining,
    removeExpense,
    removeInvoice,
    renderToolbarUtilityControls,
    requestCloseEditingModal,
    resetPipelineSectionStates,
    resolveDefaultExpenseVatForJob,
    resolveVarTargetMonthMeta,
    retainerMetaByJob,
    retainerSubCounts,
    retainerSubFilter,
    saveError,
    searchTerm,
    sendDatesTarget,
    setAdminDeleteCrmOverride,
    setAssignModalType,
    setBulkMoveSearch,
    setBulkMoveTargetJobKey,
    setCommissionsData,
    setCommissionsModalDeal,
    setCrmSyncState,
    setCrmUnlockNote,
    setCrmUnlockPrompt,
    setCrmWarningPrompt,
    setCurrentPage,
    setCustomFrom,
    setCustomModalHeading,
    setCustomTo,
    setDeleteJobPrompt,
    setDeletePromptExpense,
    setDeletePromptInvoice,
    setEditingJob,
    setEnableSplit,
    setExtLinkModalTarget,
    setFilterType,
    setFormulaOverridePrompt,
    setFormulaOverrideSaving,
    setIsCrmModalUnlocked,
    setJobTypeFilter,
    setLockedMonths,
    setMobileFiltersOpen,
    setMoveJobSearch,
    setMovingPromptExpense,
    setMovingPromptInvoice,
    setNewJobFromInvoice,
    setOnlyLeftToInvoice,
    setPeriodPreset,
    setPipelineCustomExpensesMode,
    setPipelineCustomInvoicesMode,
    setPipelineExpensesExpanded,
    setPipelineInvoicesExpanded,
    setPrefetchedCatalogByType,
    setRetainerSubFilter,
    setSaveError,
    setSearchTerm,
    setSendDatesTarget,
    setShowCompletedJobs,
    setShowVarMonthlyForecasts,
    setShowVarRechargedCol,
    setShowZeroPercentJobs,
    setSortBy,
    setSortByRelevance,
    setSplitError,
    setSplitMonth,
    setSplitNewAmount,
    setSplitPanelOpen,
    setSplitScope,
    setVarItemMonthFilter,
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
    setVisibleRowLimit,
    sheetBridgeMode,
    showCompletedJobs,
    showKpis,
    showVarMonthlyForecasts,
    showVarRechargedCol,
    showZeroPercentJobs,
    sortBy,
    sortByRelevance,
    splitDateError,
    splitError,
    splitErrorText,
    splitMonth,
    splitMonths,
    splitNewAmount,
    splitPanelOpen,
    splitSaving,
    splitScope,
    standardChargeOutRate,
    surface,
    syncEditingJobBaselineRef,
    tableMaxHeightStyle,
    tableScrollRef,
    thousandsSeparator,
    todayYmd,
    togglePortalSort,
    toggleRechargedExpenses,
    toolbarUtilityControls,
    totRev,
    totalPages,
    unlockedCount,
    updateExpense,
    updateInvoice,
    updateJobCostingField,
    user,
    validLocked,
    varForecastScrollRef,
    varItemMonthFilter,
    viewingExpenseDetails,
    viewingInvoiceDetails,
    visibleJobCounts,
    visibleRowLimit,
  } = ctx;
  return (

    <div
      className={isPortalJobsSurface ? "is-portal-jobs" : undefined}
      style={modalOnly ? { display: "contents" } : { display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}
    >
      {!modalOnly && (
        <>
      {pmaHeaderActionsEl && toolbarUtilityControls
        ? createPortal(toolbarUtilityControls, pmaHeaderActionsEl)
        : null}
      {/* Action Bar */}
      {!embedded && !pmaHeaderActionsEl && (
      <div
        className="portal-action-bar"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "1rem",
          padding: "0.25rem 0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Jobs
          </h2>
          {headerLeftExtra}
        </div>

        {toolbarUtilityControls}
      </div>
      )}

      {/* 4 Bounded Summary KPI Cards (aligned with Invoices) */}
      {showKpis && (
      <div
        className="portal-kpi-grid"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
        }}
      >
        {/* Card 1: Active confirmed jobs (live today) */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setFilterType((prev) => (prev === "confirmed" ? "all" : "confirmed"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "confirmed" ? "#f0f7ff" : "#ffffff",
            border: filterType === "confirmed" ? "1px solid #0047AB" : "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "10px 14px",
            boxSizing: "border-box",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "2px",
            minWidth: 0,
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {jobsKpis.activeConfirmed.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              {jobsKpis.activeConfirmed.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {formatKpiMoney(jobsKpis.activeConfirmed.revenue)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {jobsKpis.activeConfirmed.count} {jobsKpis.activeConfirmed.count === 1 ? "job" : "jobs"} ·{" "}
            {jobsKpis.activeConfirmed.projectCount} {jobsKpis.activeConfirmed.projectCount === 1 ? "project" : "projects"},{" "}
            {jobsKpis.activeConfirmed.retainerCount} {jobsKpis.activeConfirmed.retainerCount === 1 ? "retainer" : "retainers"}
          </div>
        </button>

        {/* Card 2: Starting this month / in period */}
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
              {jobsKpis.startingPeriod.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              {jobsKpis.startingPeriod.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {formatKpiMoney(jobsKpis.startingPeriod.confirmedRevenue)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {jobsKpis.startingPeriod.confirmedCount} confirmed {jobsKpis.startingPeriod.confirmedCount === 1 ? "job" : "jobs"}
            {jobsKpis.startingPeriod.pipelineCount > 0 && (
              <>
                {" · "}+ {jobsKpis.startingPeriod.pipelineCount} pipeline ({formatKpiMoney(jobsKpis.startingPeriod.pipelineWeightedRevenue)})
              </>
            )}
          </div>
        </div>


        {/* Card 3: Open pipeline */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setFilterType((prev) => {
              const next = prev === "pipeline" ? "all" : "pipeline";
              if (next === "pipeline") setOnlyLeftToInvoice(false);
              return next;
            });
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "pipeline" ? "#f0f7ff" : "#ffffff",
            border: filterType === "pipeline" ? "1px solid #0047AB" : "1px solid #e2e8f0",
            borderRadius: "10px",
            padding: "10px 14px",
            boxSizing: "border-box",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "2px",
            minWidth: 0,
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {jobsKpis.openPipeline.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
              {jobsKpis.openPipeline.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {formatKpiMoney(jobsKpis.openPipeline.weightedRevenue)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {jobsKpis.openPipeline.count} {jobsKpis.openPipeline.count === 1 ? "deal" : "deals"} ·{" "}
            {formatKpiMoney(jobsKpis.openPipeline.unweightedRevenue)} unweighted
          </div>
        </button>

        {/* Card 4: Left to invoice */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setOnlyLeftToInvoice((prev) => {
              const next = !prev;
              if (next && (filterType === "pipeline" || filterType === "stale_pipeline")) {
                setFilterType("all");
              }
              return next;
            });
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: onlyLeftToInvoice ? "#fffbeb" : "#ffffff",
            border: onlyLeftToInvoice
              ? "1px solid #d97706"
              : (jobsKpis.leftToInvoice.endedToInvoiceCount + jobsKpis.leftToInvoice.endedAwaitingPaymentCount > 0
                ? "1px solid #fde68a"
                : "1px solid #e2e8f0"),
            borderRadius: "10px",
            padding: "10px 14px",
            boxSizing: "border-box",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            display: "flex",
            flexDirection: "column",
            gap: "2px",
            minWidth: 0,
            cursor: "pointer",
            fontFamily: "inherit",
          }}
        >
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", width: "100%", lineHeight: "16px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {jobsKpis.leftToInvoice.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: onlyLeftToInvoice ? "#b45309" : "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              {onlyLeftToInvoice ? "Filtered" : jobsKpis.leftToInvoice.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {formatKpiMoney(jobsKpis.leftToInvoice.amount)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {jobsKpis.leftToInvoice.endedToInvoiceCount + jobsKpis.leftToInvoice.endedAwaitingPaymentCount > 0
              ? `${jobsKpis.leftToInvoice.endedToInvoiceCount} ended to invoice · ${jobsKpis.leftToInvoice.endedAwaitingPaymentCount} awaiting payment`
              : `${jobsKpis.leftToInvoice.unbilledJobCount} ${jobsKpis.leftToInvoice.unbilledJobCount === 1 ? "job" : "jobs"} remaining`}
          </div>
        </button>
      </div>
      )}

      {/* Time period selector bar */}
      <div className="portal-jobs-period-outer" style={{ display: "flex", alignItems: "center", justifyContent: embedded ? "space-between" : "flex-start", flexWrap: "wrap", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
        <div
          className="portal-jobs-period-bar"
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "10px",
            flexWrap: "wrap",
            background: "#ffffff",
            border: "1.5px solid #cbd5e1",
            borderLeft: "4px solid #0047AB",
            borderRadius: "8px",
            padding: "8px 14px",
            boxShadow: "0 1px 3px rgba(15, 23, 42, 0.06)",
          }}
        >
          <svg
            width="17"
            height="17"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#0047AB"
            strokeWidth="2.1"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
            <line x1="16" y1="2" x2="16" y2="6" />
            <line x1="8" y1="2" x2="8" y2="6" />
            <line x1="3" y1="10" x2="21" y2="10" />
          </svg>
          <label
            htmlFor="portal-jobs-period"
            style={{ fontSize: "14.5px", fontWeight: 700, color: "#0f172a" }}
          >
            Time period:
          </label>
          <select
            id="portal-jobs-period"
            value={periodPreset}
            onChange={(e) => {
              setPeriodPreset(e.target.value);
              setCurrentPage(1);
            }}
            style={{
              padding: "6px 12px",
              borderRadius: "6px",
              border: "1px solid #93c5fd",
              fontSize: "14.5px",
              fontWeight: 700,
              background: "#f8fbff",
              color: "#0047AB",
              cursor: "pointer",
            }}
          >
            {JOBS_PERIOD_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>

          {periodPreset === "custom" && (
            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
              <DateInput
                value={customFrom}
                outputFormat="iso"
                onChange={(e) => {
                  setCustomFrom(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label="From date"
                style={{ padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13.5px)" }}
              />
              <span style={{ fontSize: "var(--pma-text-base, 13.5px)", color: "#64748b", fontWeight: 600 }}>to</span>
              <DateInput
                value={customTo}
                outputFormat="iso"
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label="To date"
                style={{ padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13.5px)" }}
              />
            </div>
          )}
        </div>
        {embedded && headerLeftExtra}
        </div>
        {embedded && !pmaHeaderActionsEl && renderToolbarUtilityControls()}
      </div>

      {/* Filter Bar (Additive Status & Type pill groups) */}
      <div
        className="portal-filter-container"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px",
          background: "#ffffff",
          padding: "0.75rem 1rem",
          borderRadius: "8px",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "12px", flexWrap: "wrap", width: "100%" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {/* Status filter group */}
          <div className="portal-filter-group" style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#64748b", marginRight: "2px" }}>
              Status:
            </span>
            {[
              { id: "all", label: `All (${visibleJobCounts.statusAll})` },
              { id: "confirmed", label: `Confirmed (${visibleJobCounts.confirmed})` },
              { id: "pipeline", label: `Pipeline (${visibleJobCounts.pipeline})` },
              ...((visibleJobCounts.stalePipeline > 0 || filterType === "stale_pipeline")
                ? [{ id: "stale_pipeline", label: `Stale pipeline (${visibleJobCounts.stalePipeline})` }]
                : []),
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  if (tab.id === "pipeline" || tab.id === "stale_pipeline") {
                    setOnlyLeftToInvoice(false);
                  }
                  setFilterType(tab.id);
                  setCurrentPage(1);
                }}
                style={{
                  padding: "3px 10px",
                  borderRadius: "14px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  border:
                    filterType === tab.id
                      ? `1px solid ${tab.id === "stale_pipeline" ? "#d97706" : "#0047AB"}`
                      : `1px solid ${tab.id === "stale_pipeline" ? "#fde68a" : "#e2e8f0"}`,
                  background:
                    filterType === tab.id
                      ? (tab.id === "stale_pipeline" ? "#d97706" : "#0047AB")
                      : (tab.id === "stale_pipeline" ? "#fffbeb" : "#f8fafc"),
                  color:
                    filterType === tab.id
                      ? "#ffffff"
                      : (tab.id === "stale_pipeline" ? "#b45309" : "#475569"),
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>

          <span className="portal-filter-group-divider" style={{ width: "1px", height: "20px", background: "#e2e8f0" }} />

          {/* Job type filter group */}
          <div className="portal-filter-group portal-jobs-type-group" style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#64748b", marginRight: "2px" }}>
              Type:
            </span>
            {[
              { id: "all", label: `All (${visibleJobCounts.typeAll})` },
              { id: "project", label: `Projects (${visibleJobCounts.project})` },
              { id: "retainer", label: `Retainers (${visibleJobCounts.retainer})` },
            ].map((tab) => (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setJobTypeFilter(tab.id);
                  if (tab.id !== "retainer") setRetainerSubFilter("all");
                  setCurrentPage(1);
                }}
                style={{
                  padding: "3px 10px",
                  borderRadius: "14px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  border: jobTypeFilter === tab.id ? "1px solid #0047AB" : "1px solid #e2e8f0",
                  background: jobTypeFilter === tab.id ? "#0047AB" : "#f8fafc",
                  color: jobTypeFilter === tab.id ? "#ffffff" : "#475569",
                }}
              >
                {tab.label}
              </button>
            ))}
          </div>
          </div>

          {((canShowCrmSync && (crmSyncState.running || !isReadOnly)) || !isReadOnly) && (
            <div className="portal-jobs-filter-actions" style={{ marginLeft: "auto", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {canShowCrmSync && crmSyncState.running && (
                <div
                  role="status"
                  aria-live="polite"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "8px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    color: "#1e40af",
                    borderRadius: "6px",
                    padding: "6px 12px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                  }}
                >
                  <Spinner size={13} color="#0047AB" style={{ marginRight: 0 }} />
                  <span>{crmSyncState.stageMessage || `Syncing with ${crmDisplayName}…`}</span>
                  {crmElapsedSec >= 4 && (
                    <span style={{ color: "#3b82f6", fontWeight: 700 }}>{crmElapsedSec}s</span>
                  )}
                </div>
              )}

              {canShowCrmSync && !crmSyncState.running && !isReadOnly && (() => {
                const showCrmSyncSuccess = Boolean(crmSyncState.feedback && crmSyncState.feedback.type !== "error");
                return (
                  <button
                    type="button"
                    disabled={showCrmSyncSuccess}
                    onClick={showCrmSyncSuccess ? undefined : handleStartCrmSync}
                    title={
                      showCrmSyncSuccess
                        ? (crmSyncState.feedback.text || `Synced with ${crmDisplayName}`)
                        : `Fetch the latest pipeline updates from ${crmDisplayName}`
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      background: showCrmSyncSuccess ? "#f0fdf4" : "#ffffff",
                      color: showCrmSyncSuccess ? "#166534" : "#0047AB",
                      border: showCrmSyncSuccess ? "1px solid #86efac" : "1px solid #cbd5e1",
                      borderRadius: "6px",
                      padding: "6px 12px",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      cursor: showCrmSyncSuccess ? "default" : "pointer",
                      transition: "background-color 0.2s ease, border-color 0.2s ease, color 0.2s ease",
                    }}
                  >
                    {showCrmSyncSuccess ? (
                      <>
                        <svg
                          width="14"
                          height="14"
                          viewBox="0 0 24 24"
                          fill="none"
                          stroke="#166534"
                          strokeWidth="2.6"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          aria-hidden="true"
                        >
                          <polyline points="20 6 9 17 4 12" />
                        </svg>
                        <span>Success</span>
                      </>
                    ) : (
                      <>
                        <CrmSyncIcon size={14} color="#0047AB" />
                        <span>Sync with {crmDisplayName}</span>
                      </>
                    )}
                  </button>
                );
              })()}

              {!isReadOnly && (
                <button
                  type="button"
                  onClick={handleOpenAddJob}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "#0047AB",
                    color: "#ffffff",
                    border: "none",
                    borderRadius: "6px",
                    padding: "6px 14px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 700,
                    cursor: "pointer",
                  }}
                >
                  <span>+</span>
                  <span>Add job</span>
                </button>
              )}
            </div>
          )}
        </div>

        {jobTypeFilter === "retainer" && (
          <div
            className="portal-filter-group portal-retainer-subfilters"
            style={{
              display: "flex",
              alignItems: "center",
              gap: "6px",
              flexWrap: "wrap",
              paddingTop: "8px",
              marginTop: "4px",
              borderTop: "1px solid #f1f5f9",
            }}
          >
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#64748b", marginRight: "2px" }}>
              Retainers:
            </span>
            {[
              { id: "all", label: `All (${retainerSubCounts.all})` },
              { id: "fixed", label: `Fixed (${retainerSubCounts.fixed})` },
              { id: "variable", label: `Variable (${retainerSubCounts.variable})` },
              { id: "no_end_date", label: `No end date (${retainerSubCounts.no_end_date})` },
              { id: "ending_soon", label: `Ending soon (${retainerSubCounts.ending_soon})` },
              { id: "no_renewal", label: `No renewal (${retainerSubCounts.no_renewal})` },
              { id: "needs_attention", label: `Needs attention (${retainerSubCounts.needs_attention})` },
            ].map((tab) => {
              const isActive = retainerSubFilter === tab.id;
              const isWarn = tab.id === "needs_attention" || tab.id === "ending_soon";
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => {
                    setRetainerSubFilter(tab.id);
                    setCurrentPage(1);
                  }}
                  style={{
                    padding: "2px 9px",
                    borderRadius: "14px",
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    border: isActive
                      ? `1px solid ${isWarn ? "#d97706" : "#0047AB"}`
                      : `1px solid ${isWarn ? "#fde68a" : "#e2e8f0"}`,
                    background: isActive
                      ? (isWarn ? "#d97706" : "#0047AB")
                      : (isWarn ? "#fffbeb" : "#f8fafc"),
                    color: isActive
                      ? "#ffffff"
                      : (isWarn ? "#b45309" : "#475569"),
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        )}

      </div>

      {crmSyncState.feedback?.type === "error" && !crmSyncState.running && (
        <div
          role="alert"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            padding: "8px 12px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-sm, 12.5px)",
            fontWeight: 600,
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#991b1b",
          }}
        >
          <span>{crmSyncState.feedback.text}</span>
          <button
            type="button"
            onClick={() => setCrmSyncState((prev) => ({ ...prev, feedback: null }))}
            aria-label="Dismiss message"
            style={{
              background: "transparent",
              border: "none",
              color: "inherit",
              cursor: "pointer",
              fontSize: "var(--pma-text-lg, 15px)",
              lineHeight: 1,
              padding: "0 4px",
              opacity: 0.75,
            }}
          >
            ×
          </button>
        </div>
      )}

      {/* Main Jobs Table (Fitting desktop width) */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          overflow: "visible",
          width: "100%",
        }}
      >
        {/* Search bar + visibility toggles directly above table */}
        <div
          className="portal-jobs-search-bar"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            padding: "0.65rem 1rem",
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
            borderRadius: "7px 7px 0 0",
          }}
        >
          <div className="portal-jobs-search-input-wrap" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", flex: "1 1 320px", minWidth: "240px" }}>
            <DeferredSearchInput
              type="text"
              placeholder="Search jobs by client, job name, project code, invoice, or direct cost..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setCurrentPage(1);
              }}
              showClearButton
              spinnerColor="#0047AB"
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                width: "100%",
                maxWidth: "460px",
              }}
            />
            {isPortalJobsSurface && (
              <div className="portal-jobs-mobile-bar-btns">
                <button
                  type="button"
                  onClick={() => setMobileFiltersOpen(true)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "6px 10px",
                    borderRadius: "6px",
                    border: `1px solid ${activeMobileJobsFilterCount > 0 ? "#0047AB" : "#cbd5e1"}`,
                    background: activeMobileJobsFilterCount > 0 ? "#eff6ff" : "#ffffff",
                    color: activeMobileJobsFilterCount > 0 ? "#0047AB" : "#334155",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    fontFamily: "inherit",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="4" y1="6" x2="20" y2="6" />
                    <line x1="7" y1="12" x2="17" y2="12" />
                    <line x1="10" y1="18" x2="14" y2="18" />
                  </svg>
                  <span>Filters</span>
                  {activeMobileJobsFilterCount > 0 && (
                    <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#0047AB", color: "#ffffff", borderRadius: "999px", padding: "0 5px", lineHeight: "16px" }}>
                      {activeMobileJobsFilterCount}
                    </span>
                  )}
                </button>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={handleOpenAddJob}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "6px 11px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      fontFamily: "inherit",
                    }}
                  >
                    <span>+ Add</span>
                  </button>
                )}
              </div>
            )}
            {searchTerm.trim() && (
              <button
                type="button"
                onClick={() => {
                  setSortByRelevance((prev) => !prev);
                  setCurrentPage(1);
                }}
                title={sortByRelevance ? "Sorted by best search match first; click to use column sort" : "Click to sort best search matches first"}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: `1px solid ${sortByRelevance ? "#93c5fd" : "#cbd5e1"}`,
                  background: sortByRelevance ? "#eff6ff" : "#ffffff",
                  color: sortByRelevance ? "#0047AB" : "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {sortByRelevance ? "Sorted by relevance" : "Sort by relevance"}
              </button>
            )}
          </div>

          <div className="portal-mobile-sort-row">
            <label
              htmlFor="portal-jobs-mobile-sort"
              style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap" }}
            >
              Sort by
            </label>
            <select
              id="portal-jobs-mobile-sort"
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value);
                setCurrentPage(1);
              }}
              style={{
                flex: 1,
                minWidth: 0,
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#0f172a",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                fontFamily: "inherit",
              }}
            >
              <option value="startDateAsc">Start date (oldest first)</option>
              <option value="startDateDesc">Start date (newest first)</option>
              <option value="endDateDesc">End date (latest first)</option>
              <option value="endDateAsc">End date (earliest first)</option>
              <option value="revDesc">Revenue (highest first)</option>
              <option value="revAsc">Revenue (lowest first)</option>
              {dcUi.showJobDirectCosts && <option value="costsDesc">{dcUi.jobDirectCostsLabel} (highest first)</option>}
              <option value="clientAsc">Client (A–Z)</option>
              <option value="jobNameAsc">Job name (A–Z)</option>
              <option value="statusAsc">Status</option>
              <option value="likelihoodDesc">Likelihood (highest first)</option>
              <option value="dateConfDesc">Date added (newest first)</option>
            </select>
          </div>

          <div className="portal-search-sort" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: showCompletedJobs ? 600 : 500,
                color: showCompletedJobs ? "#0047AB" : "#475569",
                cursor: "pointer",
                userSelect: "none",
                whiteSpace: "nowrap",
                padding: "4px 8px",
                borderRadius: "6px",
                background: showCompletedJobs ? "#eff6ff" : "#ffffff",
                border: `1px solid ${showCompletedJobs ? "#93c5fd" : "#cbd5e1"}`,
              }}
              title="Include confirmed jobs that are past their end date, fully invoiced, and fully paid"
            >
              <input
                type="checkbox"
                checked={showCompletedJobs}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked) {
                    captureTopVisibleJobAnchor();
                  } else {
                    pendingPreserveAnchorRef.current = null;
                  }
                  setShowCompletedJobs(checked);
                  setCurrentPage(1);
                }}
                style={{
                  cursor: "pointer",
                  accentColor: "#0047AB",
                  width: "13px",
                  height: "13px",
                  flexShrink: 0,
                  margin: 0,
                }}
              />
              <span>Show completed jobs</span>
            </label>

            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: onlyLeftToInvoice ? 600 : 500,
                color: onlyLeftToInvoice ? "#92400e" : "#475569",
                cursor: "pointer",
                userSelect: "none",
                whiteSpace: "nowrap",
                padding: "4px 8px",
                borderRadius: "6px",
                background: onlyLeftToInvoice ? "#fffbeb" : "#ffffff",
                border: `1px solid ${onlyLeftToInvoice ? "#fcd34d" : "#cbd5e1"}`,
              }}
              title="Show only confirmed jobs with an amount left to invoice"
            >
              <input
                type="checkbox"
                checked={onlyLeftToInvoice}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked && (filterType === "pipeline" || filterType === "stale_pipeline")) {
                    setFilterType("all");
                  }
                  setOnlyLeftToInvoice(checked);
                  setCurrentPage(1);
                }}
                style={{
                  cursor: "pointer",
                  accentColor: "#d97706",
                  width: "13px",
                  height: "13px",
                  flexShrink: 0,
                  margin: 0,
                }}
              />
              <span>Show left to invoice only ({visibleJobCounts.leftToInvoice})</span>
            </label>

            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: showZeroPercentJobs ? 600 : 500,
                color: showZeroPercentJobs ? "#0047AB" : "#475569",
                cursor: "pointer",
                userSelect: "none",
                whiteSpace: "nowrap",
                padding: "4px 8px",
                borderRadius: "6px",
                background: showZeroPercentJobs ? "#eff6ff" : "#ffffff",
                border: `1px solid ${showZeroPercentJobs ? "#93c5fd" : "#cbd5e1"}`,
              }}
              title="Include pipeline jobs with 0% likelihood in the list"
            >
              <input
                type="checkbox"
                checked={showZeroPercentJobs}
                onChange={(e) => {
                  setShowZeroPercentJobs(e.target.checked);
                  setCurrentPage(1);
                }}
                style={{
                  cursor: "pointer",
                  accentColor: "#0047AB",
                  width: "13px",
                  height: "13px",
                  flexShrink: 0,
                  margin: 0,
                }}
              />
              <span>Show 0% jobs</span>
            </label>
          </div>
        </div>

        <div
          ref={tableScrollRef}
          className={`portal-jobs-table-scroll pulse-outside-table-scroll${isTableScrollEnabled ? " is-scroll-enabled" : ""}`}
          style={{
            overflowX: "auto",
            overflowY: isTableScrollEnabled ? "auto" : undefined,
            maxHeight: isTableScrollEnabled ? tableMaxHeightStyle : undefined,
            width:
              isTableScrollEnabled && outsideScrollbarWidth > 0
                ? `calc(100% + ${outsideScrollbarWidth}px)`
                : "100%",
            marginRight:
              isTableScrollEnabled && outsideScrollbarWidth > 0
                ? `-${outsideScrollbarWidth}px`
                : undefined,
            background: "transparent",
            borderBottomLeftRadius: "7px",
            borderBottomRightRadius: isTableScrollEnabled ? 0 : "7px",
            WebkitOverflowScrolling: "touch",
          }}
        >
          <table
            className="portal-data-table portal-desktop-table"
            style={{
              width: "100%",
              minWidth: "1160px",
              borderCollapse: "separate",
              borderSpacing: 0,
              background: "#ffffff",
              fontSize: "var(--pma-text-base, 13.5px)",
              tableLayout: "fixed",
            }}
          >
            <thead style={{ background: "#0047AB" }}>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                {[
                  { base: "status", label: "Status", width: "10%", align: "left", defaultDir: "asc", pad: "10px 8px" },
                  { base: "client", label: "Client", width: dcUi.showJobDirectCosts ? "13%" : "17%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "jobName", label: "Job name", width: dcUi.showJobDirectCosts ? "16%" : "21%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "type", label: "Type", width: "9.5%", align: "center", defaultDir: "asc", pad: "10px 6px" },
                  { base: "rev", label: "Revenue", width: "13.5%", align: "right", defaultDir: "desc", pad: "10px 8px" },
                  ...(dcUi.showJobDirectCosts ? [{ base: "costs", label: dcUi.jobDirectCostsLabel, width: "9%", align: "right", defaultDir: "desc", pad: "10px 8px" }] : []),
                  { base: "startDate", label: "Start date", width: "7.5%", align: "center", defaultDir: "asc", pad: "10px 6px" },
                  { base: "endDate", label: "End date", width: "8.5%", align: "center", defaultDir: "desc", pad: "10px 6px" },
                  { base: "likelihood", label: "Likelihood", width: "7%", align: "center", defaultDir: "desc", pad: "10px 4px" },
                  {
                    base: "dateConf",
                    label: "Date added",
                    width: "6%",
                    align: "center",
                    defaultDir: "desc",
                    pad: "10px 4px",
                    wrapHeader: true,
                    title: "Sort by date added (date confirmed for confirmed jobs, date added for pipeline jobs)",
                  },
                ].map((col) => {
                  const isAsc = sortBy === `${col.base}Asc`;
                  const isDesc = sortBy === `${col.base}Desc`;
                  const isActive = isAsc || isDesc;
                  const indicator = isAsc ? "▲" : isDesc ? "▼" : "⇅";
                  return (
                    <th
                      key={col.base}
                      onClick={() => togglePortalSort(col.base, col.defaultDir)}
                      aria-sort={isAsc ? "ascending" : isDesc ? "descending" : "none"}
                      title={col.title || `Sort by ${col.label.toLowerCase()}`}
                      style={{
                        padding: col.pad,
                        textAlign: col.align,
                        fontWeight: 700,
                        width: col.width,
                        fontSize: "var(--pma-text-sm, 12.8px)",
                        background: "#0047AB",
                        position: "sticky",
                        top: 0,
                        zIndex: 4,
                        whiteSpace: col.wrapHeader ? "normal" : "nowrap",
                        lineHeight: col.wrapHeader ? "1.15" : undefined,
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: col.align === "right" ? "flex-end" : col.align === "center" ? "center" : "flex-start",
                          gap: "4px",
                        }}
                      >
                        <span>{col.label}</span>
                        <span style={{ fontSize: "var(--pma-text-2xs, 10px)", opacity: isActive ? 1 : 0.45 }}>{indicator}</span>
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody>
              {combinedRenderItems.length === 0 ? (
                <tr>
                  <td colSpan={dcUi.showJobDirectCosts ? 10 : 9} style={{ padding: "3rem", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                    <div>No jobs match your search or filter criteria.</div>
                    {((!showCompletedJobs && hiddenCompletedCount > 0) || periodPreset !== "all" || onlyLeftToInvoice || filterType !== "all" || jobTypeFilter !== "all") && (
                      <div style={{ marginTop: "10px", display: "inline-flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                        {(onlyLeftToInvoice || filterType !== "all" || jobTypeFilter !== "all") && (
                          <button
                            type="button"
                            onClick={() => {
                              setFilterType("all");
                              setJobTypeFilter("all");
                              setOnlyLeftToInvoice(false);
                              setCurrentPage(1);
                            }}
                            style={{
                              padding: "5px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Show all jobs
                          </button>
                        )}
                        {!showCompletedJobs && hiddenCompletedCount > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setShowCompletedJobs(true);
                              setCurrentPage(1);
                            }}
                            style={{
                              padding: "5px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Show completed jobs ({hiddenCompletedCount})
                          </button>
                        )}
                        {periodPreset !== "all" && (
                          <button
                            type="button"
                            onClick={() => {
                              setPeriodPreset("all");
                              setFilterType("all");
                              setJobTypeFilter("all");
                              setSearchTerm("");
                              setCurrentPage(1);
                            }}
                            style={{
                              padding: "5px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-sm, 12.5px)",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            Show all time
                          </button>
                        )}
                      </div>
                    )}
                  </td>
                </tr>
              ) : (
                combinedRenderItems.map((item, renderIdx) => {
                  if (item.kind === "divider") {
                    const dividerText =
                      filteredJobs.length > 0
                        ? `Outside current filters (${item.outsideCount})${outsideFilterSummaryText ? ` · ${outsideFilterSummaryText}` : ""}`
                        : `No matches in current filters — showing ${item.outsideCount} ${item.outsideCount === 1 ? "match" : "matches"} outside current filters${outsideFilterSummaryText ? ` (${outsideFilterSummaryText})` : ""}`;
                    return (
                      <tr
                        key="search-outside-divider"
                        data-search-outside-divider="true"
                        style={{
                          background: "#f1f5f9",
                          borderTop: filteredJobs.length > 0 ? "2px solid #cbd5e1" : "none",
                          borderBottom: "1px solid #cbd5e1",
                        }}
                      >
                        <td
                          colSpan={dcUi.showJobDirectCosts ? 10 : 9}
                          style={{
                            padding: "6px 14px",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            fontWeight: 600,
                            color: "#475569",
                          }}
                        >
                          {dividerText}
                        </td>
                      </tr>
                    );
                  }

                  const { job, isOutsideFilter, outsideReasons, zebraIdx, globalIdx } = item;
                  const idx = zebraIdx;
                  const isConfirmed = job.type === "Confirmed";
                  const isJobFromCrm = isCrmDeal(job, crmTool, crmDrives);
                  const addedBadgeInfo = resolveJobAddedBadgeInfo(job, {
                    isCrmDeal: isJobFromCrm,
                    crmDisplayName,
                    formatDate: (v) => (isNoEndDateSentinel(v) ? "—" : formatDateDMmmYy(v)),
                  });
                  const jobComp = completionByJob.get(job);
                  const trimmedSearchQuery = searchTerm.trim();
                  const rowNoteKey = trimmedSearchQuery ? buildJobNoteKey(job) : "";
                  const rowExtraNoteText = trimmedSearchQuery
                    ? `${getEntitySummary(rowNoteKey)?.latestSnippet || ""} ${getParentSummary(rowNoteKey)?.latestSnippet || ""}`.trim()
                    : "";
                  const nestedMatchSummary = trimmedSearchQuery
                    ? getPortalJobNestedMatchSummary(job, trimmedSearchQuery, {
                        maxItems: 2,
                        formatAmount: formatGBP,
                        extraNoteText: rowExtraNoteText,
                        invoiceNumberFormatting,
                      })
                    : null;
                  const scrollAnchorKey = getPortalRowKey(job, globalIdx);
                  const baseRowBg = isOutsideFilter ? "#f8fafc" : (zebraIdx % 2 === 0 ? "#ffffff" : "#fbfcfe");
                  const extraOutsideTags = isOutsideFilter
                    ? outsideReasons.filter((r) => !(r === "completed jobs" && jobComp?.isCompleted)).slice(0, 2)
                    : [];

                  return (
                    <tr
                      key={job.id || scrollAnchorKey || renderIdx}
                      data-scroll-anchor-key={scrollAnchorKey}
                      data-month-start-anchor={!isOutsideFilter && zebraIdx === monthStartAnchorIdx ? "true" : undefined}
                      className={isOutsideFilter ? "pulse-note-row search-outside-filter-row" : "pulse-note-row"}
                      title={isOutsideFilter && outsideReasons.length > 0 ? `Outside current filters: ${outsideReasons.join(", ")}` : undefined}
                      onClick={(e) => handleOpenEditJob(job, e)}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        cursor: "pointer",
                        background: baseRowBg,
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = "rgba(0, 71, 171, 0.04)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = baseRowBg;
                      }}
                    >
                      {/* Status */}
                      <td style={{ padding: "10px 8px", overflow: "hidden", verticalAlign: "middle" }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                          <div className="portal-job-status-cell" style={{ display: "inline-flex", alignItems: "center", gap: "5px", maxWidth: "100%", whiteSpace: "nowrap" }}>
                            <span
                              className="portal-job-status-pill"
                              style={{
                                padding: "2px 7px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 700,
                                background: isConfirmed ? "#dcfce7" : "#e0f2fe",
                                color: isConfirmed ? "#166534" : "#0369a1",
                                flexShrink: 0,
                              }}
                            >
                              {job.type}
                            </span>
                            {isJobFromCrm && <CrmSyncBadge crmDisplayName={crmDisplayName} size={18} iconSize={10} />}
                            {(() => {
                              const rowCodeNorm = normalizeOverrideProjectCode(job.projectCode || "");
                              const rowOverride = isJobFromCrm && rowCodeNorm ? crmOverridesByCode?.[rowCodeNorm] : null;
                              if (!rowOverride) return null;
                              if (canManageAdvanced) {
                                return <CrmRowStatusPills canManageAdvanced={canManageAdvanced} override={rowOverride} />;
                              }
                              return (
                                <span
                                  title={`Updated manually — awaiting ${crmDisplayName} update`}
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "10px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#fffbeb",
                                    color: "#b45309",
                                    border: "1px solid #fde68a",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Updated manually — awaiting {crmDisplayName} update
                                </span>
                              );
                            })()}
                            {Boolean(
                              job.externalSheetLinks?.revenue?.linked ||
                              job.externalSheetLinks?.directCosts?.linked ||
                              (job.isVariableRetainerSeries && (job.varSeriesMonths || []).some((m) => m.externalSheetLinks?.revenue?.linked || m.externalSheetLinks?.directCosts?.linked))
                            ) && (
                              <span
                                title="Synced with linked source"
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  width: "18px",
                                  height: "18px",
                                  borderRadius: "999px",
                                  background: "#e0f2fe",
                                  border: "1px solid #bae6fd",
                                  flexShrink: 0,
                                }}
                              >
                                <CrmSyncIcon size={10} color="#0369a1" strokeWidth={2.2} />
                              </span>
                            )}
                          </div>
                          {addedBadgeInfo.isNew && (
                            <div
                              title={addedBadgeInfo.tooltip}
                              style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap", maxWidth: "100%" }}
                            >
                              <span
                                style={{
                                  display: "inline-block",
                                  padding: "1px 5px",
                                  borderRadius: "8px",
                                  fontSize: "var(--pma-text-2xs, 9.5px)",
                                  fontWeight: 700,
                                  letterSpacing: "0.02em",
                                  background: "#eef2ff",
                                  color: "#4338ca",
                                  border: "1px solid #c7d2fe",
                                  lineHeight: "1.2",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                New
                              </span>
                              {addedBadgeInfo.sourceLabel && (
                                <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", fontWeight: 500, lineHeight: "1.2", whiteSpace: "nowrap" }}>
                                  {addedBadgeInfo.sourceLabel}
                                </span>
                              )}
                            </div>
                          )}
                          {jobComp?.isCompleted && (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#f1f5f9",
                                color: "#475569",
                                border: "1px solid #cbd5e1",
                                lineHeight: "1.2",
                                whiteSpace: "nowrap",
                              }}
                              title="End date passed, fully invoiced, and fully paid"
                            >
                              Completed
                            </span>
                          )}
                          {jobComp?.incompleteReason === "toInvoice" && (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#fffbeb",
                                color: "#b45309",
                                border: "1px solid #fde68a",
                                lineHeight: "1.2",
                                whiteSpace: "nowrap",
                              }}
                              title="End date has passed with revenue still to invoice"
                            >
                              To invoice
                            </span>
                          )}
                          {jobComp?.incompleteReason === "awaitingPayment" && (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                border: "1px solid #bfdbfe",
                                lineHeight: "1.2",
                                whiteSpace: "nowrap",
                              }}
                              title="End date has passed and fully invoiced, awaiting invoice payment"
                            >
                              Awaiting payment
                            </span>
                          )}
                          {extraOutsideTags.map((tag, tagIdx) => (
                            <span
                              key={tagIdx}
                              style={{
                                display: "inline-block",
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#f1f5f9",
                                color: "#64748b",
                                border: "1px solid #cbd5e1",
                                lineHeight: "1.2",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {tag}
                            </span>
                          ))}
                        </div>
                      </td>

                      {/* Client */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word", whiteSpace: "normal" }}>
                        <div style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13px)", lineHeight: "1.35", wordBreak: "normal", overflowWrap: "break-word", whiteSpace: "normal" }}>
                          <HighlightText text={formatClientNameDisplay(job.client)} query={trimmedSearchQuery} />
                        </div>
                      </td>

                      {/* Job name */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", position: "relative", wordBreak: "normal", overflowWrap: "break-word", whiteSpace: "normal" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", width: "100%" }}>
                          <div style={{ flex: "1 1 auto", minWidth: 0, color: "#334155", fontWeight: 500, fontSize: "var(--pma-text-base, 13px)", lineHeight: "1.35", wordBreak: "normal", overflowWrap: "break-word", whiteSpace: "normal" }}>
                            <div>
                              <HighlightText text={job.jobName} query={trimmedSearchQuery} />
                            </div>
                            {nestedMatchSummary && !nestedMatchSummary.collapseToSummary && nestedMatchSummary.items.length > 0 && (
                              <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "4px" }}>
                                {nestedMatchSummary.items.map((m, mIdx) => (
                                  <span
                                    key={mIdx}
                                    title={m.title}
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "3px",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      lineHeight: 1.25,
                                      padding: "1px 6px",
                                      borderRadius: "4px",
                                      background: "#fefce8",
                                      border: "1px solid #fde68a",
                                      color: "#713f12",
                                      maxWidth: "100%",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    <span style={{ fontWeight: 700 }}>{m.label}:</span>
                                    <HighlightText text={m.snippet} query={trimmedSearchQuery} />
                                  </span>
                                ))}
                                {nestedMatchSummary.totalCount > nestedMatchSummary.items.length && (
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      color: "#854d0e",
                                      background: "#fef9c3",
                                      border: "1px solid #fde68a",
                                      padding: "1px 6px",
                                      borderRadius: "999px",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    +{nestedMatchSummary.totalCount - nestedMatchSummary.items.length} more
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                          {(() => {
                            const jKey = buildJobNoteKey(job);
                            const jSum = getEntitySummary(jKey);
                            const pSum = getParentSummary(jKey);
                            const combinedCount = (jSum?.count || 0) + (pSum?.count || 0);
                            const combinedOpen = (jSum?.openNotifyCount || 0) + (pSum?.openNotifyCount || 0);
                            const combinedUnread = (jSum?.unreadReplyCount || 0) + (pSum?.unreadReplyCount || 0);
                const mSearchQuery = searchTerm.trim();
                const mExtraNoteText = mSearchQuery ? `${jSum?.latestSnippet || ""} ${pSum?.latestSnippet || ""}`.trim() : "";
                const mNestedMatchSummary = mSearchQuery
                  ? getPortalJobNestedMatchSummary(job, mSearchQuery, {
                      maxItems: 2,
                      formatAmount: formatGBP,
                      extraNoteText: mExtraNoteText,
                      invoiceNumberFormatting,
                    })
                  : null;
                            const hasActiveJobNotes = Boolean(combinedCount > 0 || combinedOpen > 0 || combinedUnread > 0);
                            return (
                              <PulseNoteTrigger
                                variant="row"
                                count={combinedCount}
                                openNotifyCount={combinedOpen}
                                unreadReplyCount={combinedUnread}
                                latestSnippet={jSum?.latestSnippet || pSum?.latestSnippet || ""}
                                style={
                                  hasActiveJobNotes
                                    ? {}
                                    : {
                                        position: "absolute",
                                        right: "8px",
                                        top: "50%",
                                        transform: "translateY(-50%)",
                                        zIndex: 2,
                                      }
                                }
                                onClick={() =>
                                  openNotes({
                                    scopeType: "entity",
                                    entityType: "job",
                                    entityKey: jKey,
                                    parentEntityKey: jKey,
                                    includeChildren: true,
                                    entityLabel: buildJobNoteLabel(job),
                                    drawerTitle: "Job notes",
                                    contextMeta: {
                                      jobKey: jKey,
                                      projectCode: job.projectCode || "",
                                      tabType: job.type || "Confirmed",
                                    },
                                  })
                                }
                              />
                            );
                          })()}
                        </div>
                      </td>

                      {/* Project / Retainer */}
                      <td style={{ padding: "10px 6px", textAlign: "center", verticalAlign: "middle", overflow: "hidden" }}>
                        <div style={{ display: "inline-flex", flexDirection: "column", alignItems: "center", gap: "3px", maxWidth: "100%" }}>
                          {job.isVariableRetainer || job.isVariableRetainerSeries ? (
                            <span
                              title="Variable retainer"
                              style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                background: "#f0f9ff",
                                color: "#0369a1",
                                border: "1px solid #bae6fd",
                                whiteSpace: "nowrap",
                                display: "inline-block",
                              }}
                            >
                              Retainer (var)
                            </span>
                          ) : (
                            <span
                              style={{
                                padding: "2px 7px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                background: "#f1f5f9",
                                color: "#475569",
                                whiteSpace: "nowrap",
                                display: "inline-block",
                              }}
                            >
                              {job.projectRetainer || "Project"}
                            </span>
                          )}
                          {(() => {
                            const rMeta = retainerMetaByJob.get(job);
                            const isFixedRet = isJobRetainerRecord(job) && !job.isVariableRetainer && !job.isVariableRetainerSeries;
                            if (!isFixedRet || !rMeta?.cadence || rMeta.cadence.intervalMonths <= 1) return null;
                            return (
                              <span
                                style={{
                                  padding: "1px 6px",
                                  borderRadius: "4px",
                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                  fontWeight: 600,
                                  background: "#f0f9ff",
                                  color: "#0369a1",
                                  border: "1px solid #bae6fd",
                                  whiteSpace: "nowrap",
                                  display: "inline-block",
                                }}
                                title={`${rMeta.cadence.label} invoicing — revenue shown as monthly equivalent`}
                              >
                                {rMeta.cadence.intervalMonths === 3 ? "Quarterly inv." : `${rMeta.cadence.label} inv.`}
                              </span>
                            );
                          })()}
                          {Boolean(data?.formOptions?.splitEnabled ?? data?.splitEnabled ?? false) && String(job.splitStr || "").trim().toLowerCase().startsWith("[split]") && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: 700,
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                border: "1px solid #bfdbfe",
                                display: "inline-block",
                                whiteSpace: "nowrap",
                              }}
                              title={job.splitStr}
                            >
                              Split
                            </span>
                          )}
                        </div>
                      </td>

                      {/* Revenue & Commissions */}
                      {(() => {
                        const dealTarget = buildPortalCommissionDealTarget(job);
                        const commSummary = commissionsEnabled !== false ? getDealCommissionSummary(dealTarget) : null;
                        const commN = Number(commSummary?.totalUnweightedCommission) || 0;
                        const hasComm = Boolean(commSummary && (commSummary.agreementCount > 0 || commN > 0));
                        const canOpenComm = Boolean(!isSeniorRestricted && commissionsEnabled !== false && (dealTarget.jobId || dealTarget.retainerSeriesId));
                        const isRet = isJobRetainerRecord(job);
                        const isVarRet = Boolean(job.isVariableRetainer || job.isVariableRetainerSeries);
                        const retMeta = isRet ? retainerMetaByJob.get(job) : null;
                        const varRates = isVarRet ? retMeta?.varRates : null;
                        const displayRevNum = varRates
                          ? varRates.displayRevenue
                          : (parseMoney(job.revenue, thousandsSeparator) || 0);
                        const billing = isConfirmed && isRet && !isVarRet ? retMeta?.billing : null;
                        const rowLeftToInv = isConfirmed && !isRet && jobComp ? Number(jobComp.leftToInvoice || 0) : 0;
                        const rowFullyInvoiced = Boolean(isConfirmed && !isRet && jobComp && jobComp.billableTotal > 0.01 && rowLeftToInv <= 0.01);
                        return (
                          <td
                            data-sum-value={displayRevNum}
                            data-sum-currency={currencySymbol}
                            style={{ padding: "10px 8px", textAlign: "right", fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-base, 13.5px)", overflow: "hidden", verticalAlign: "middle" }}
                          >
                            <div>
                              {formatGBP(displayRevNum)}
                              {isRet && (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginLeft: "2px" }}>
                                  /mo
                                </span>
                              )}
                            </div>
                            {varRates?.isCurrentMonthOverride && Math.abs(varRates.displayRevenue - varRates.baseRevenue) > 0.005 && (
                              <div
                                style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 500, color: "#64748b", marginTop: "1px" }}
                                title={varRates.monthLabel ? `Override for ${varRates.monthLabel}` : "Current month override"}
                              >
                                Base: {formatGBP(varRates.baseRevenue)}/mo
                              </div>
                            )}
                            {isConfirmed && (parseMoney(job.rechargedExpenses, thousandsSeparator) || 0) > 0 && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginTop: "2px" }}>
                                + {formatGBP(job.rechargedExpenses)} recharged
                              </div>
                            )}
                            {billing ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end", gap: "4px", flexWrap: "wrap" }}>
                                {billing.overdueCount > 0 && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: "#fef2f2",
                                      color: "#b91c1c",
                                      border: "1px solid #fecaca",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {billing.overdueCount} overdue
                                  </span>
                                )}
                                {billing.overdueToSendCount > 0 && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: "#fef3c7",
                                      color: "#92400e",
                                      border: "1px solid #fde68a",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {billing.overdueToSendCount} due to send
                                  </span>
                                )}
                                {!billing.needsAttention && (billing.realCount > 0 || billing.placeholderCount > 0) && (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: "#dcfce7",
                                      color: "#166534",
                                      border: "1px solid #bbf7d0",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    Up to date
                                  </span>
                                )}
                              </div>
                            ) : rowLeftToInv > 0.01 ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                <span
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#fef3c7",
                                    color: "#92400e",
                                    border: "1px solid #fde68a",
                                    whiteSpace: "nowrap",
                                    maxWidth: "100%",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis",
                                  }}
                                  title={`Billable: ${formatGBP(jobComp.billableTotal)} · Invoiced: ${formatGBP(jobComp.invoicedTotal)} · Left to invoice: ${formatGBP(rowLeftToInv)}`}
                                >
                                  To inv: {formatGBP(rowLeftToInv)}
                                </span>
                              </div>
                            ) : rowFullyInvoiced ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                <span
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#dcfce7",
                                    color: "#166534",
                                    border: "1px solid #bbf7d0",
                                    whiteSpace: "nowrap",
                                    maxWidth: "100%",
                                  }}
                                  title={`Invoiced: ${formatGBP(jobComp.invoicedTotal)}`}
                                >
                                  ✓ Invoiced
                                </span>
                              </div>
                            ) : null}
                            {hasComm && (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                {canOpenComm ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setCommissionsModalDeal(dealTarget);
                                    }}
                                    title="View or manage job commissions"
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                      maxWidth: "100%",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                    }}
                                  >
                                    Comm: {formatGBP(commN)}
                                  </button>
                                ) : (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      whiteSpace: "nowrap",
                                      maxWidth: "100%",
                                      overflow: "hidden",
                                      textOverflow: "ellipsis",
                                    }}
                                  >
                                    Comm: {formatGBP(commN)}
                                  </span>
                                )}
                              </div>
                            )}
                          </td>
                        );
                      })()}

                      {/* Direct Costs */}
                      {dcUi.showJobDirectCosts && (() => {
                        const isRetDc = isJobRetainerRecord(job);
                        const isVarDc = Boolean(job.isVariableRetainer || job.isVariableRetainerSeries);
                        const retMetaDc = isRetDc ? retainerMetaByJob.get(job) : null;
                        const varRatesDc = isVarDc ? retMetaDc?.varRates : null;
                        const displayDcNum = varRatesDc
                          ? varRatesDc.displayDirectCosts
                          : (parseMoney(job.directCosts, thousandsSeparator) || 0);
                        const rowLeftToRec = isConfirmed && !isRetDc && jobComp ? Number(jobComp.leftToReceive || 0) : 0;
                        const rowDcBudget = isConfirmed && jobComp ? Number(jobComp.directCostsTotal || 0) : 0;
                        const rowFullyRec = Boolean(isConfirmed && !isRetDc && jobComp?.isCostsFullyReceived && rowDcBudget > 0.01);
                        const dualBreakdownTitle = dcUi.hasBoth
                          ? `Contractor costs: ${formatGBP(parseMoney(job.contractorCosts, thousandsSeparator) || 0)} · Pass-through costs: ${formatGBP(parseMoney(job.externalCosts, thousandsSeparator) || 0)}`
                          : undefined;
                        return (
                          <td
                            data-sum-value={displayDcNum}
                            data-sum-currency={currencySymbol}
                            title={dualBreakdownTitle}
                            style={{ padding: "10px 8px", textAlign: "right", color: "#64748b", fontSize: "var(--pma-text-base, 13.5px)", overflow: "hidden", verticalAlign: "middle", whiteSpace: "nowrap" }}
                          >
                            <div>
                              {formatGBP(displayDcNum)}
                              {isRetDc && (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 500, color: "#94a3b8", marginLeft: "2px" }}>
                                  /mo
                                </span>
                              )}
                            </div>
                            {varRatesDc?.isCurrentMonthOverride && Math.abs(varRatesDc.displayDirectCosts - varRatesDc.baseDirectCosts) > 0.005 && (
                              <div
                                style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 500, color: "#94a3b8", marginTop: "1px" }}
                                title={varRatesDc.monthLabel ? `Override for ${varRatesDc.monthLabel}` : "Current month override"}
                              >
                                Base: {formatGBP(varRatesDc.baseDirectCosts)}/mo
                              </div>
                            )}
                            {rowLeftToRec > 0.01 ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                <span
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#fef3c7",
                                    color: "#92400e",
                                    border: "1px solid #fde68a",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={`Direct costs: ${formatGBP(rowDcBudget)} · Received: ${formatGBP(jobComp.directCostsReceivedTotal)} · Left to receive: ${formatGBP(rowLeftToRec)}`}
                                >
                                  Left to rec: {formatGBP(rowLeftToRec)}
                                </span>
                              </div>
                            ) : rowFullyRec ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                <span
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#dcfce7",
                                    color: "#166534",
                                    border: "1px solid #bbf7d0",
                                    whiteSpace: "nowrap",
                                  }}
                                  title={`Received: ${formatGBP(jobComp.directCostsReceivedTotal)}`}
                                >
                                  ✓ Received
                                </span>
                              </div>
                            ) : null}
                          </td>
                        );
                      })()}

                      {/* Start Date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-xs, 12px)", whiteSpace: "nowrap", overflow: "hidden", verticalAlign: "middle" }}>
                        <JobPushedDateText job={job} field="start" formatDate={formatDateDMmmYy} />
                      </td>

                      {/* End Date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-xs, 12px)", whiteSpace: "nowrap", overflow: "hidden", verticalAlign: "middle" }}>
                        <div><JobPushedDateText job={job} field="end" formatDate={formatDateDMmmYy} /></div>
                        {(() => {
                          if (!isJobRetainerRecord(job)) return null;
                          const rMeta = retainerMetaByJob.get(job);
                          if (!rMeta) return null;
                          const endingSoon = Boolean(rMeta.statusInfo?.isEndingSoon);
                          const renewal = isConfirmed ? rMeta.renewal : null;
                          if (!endingSoon && (!renewal || renewal.status === "ongoing")) return null;
                          return (
                            <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "3px", marginTop: "3px" }}>
                              {endingSoon && (
                                <span
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#fef3c7",
                                    color: "#92400e",
                                    border: "1px solid #fde68a",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Ending soon ({rMeta.statusInfo.daysUntilEnd}d)
                                </span>
                              )}
                              {renewal?.status === "confirmed_renewal" && renewal.matchedJob && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenEditJob(renewal.matchedJob);
                                  }}
                                  title={`Open renewal: ${renewal.matchedJob.jobName || ""}`}
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#dcfce7",
                                    color: "#166534",
                                    border: "1px solid #bbf7d0",
                                    cursor: "pointer",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  Renewed
                                </button>
                              )}
                              {renewal?.status === "in_pipeline" && renewal.matchedJob && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenEditJob(renewal.matchedJob);
                                  }}
                                  title={`Open pipeline renewal: ${renewal.matchedJob.jobName || ""}`}
                                  style={{
                                    padding: "1px 6px",
                                    borderRadius: "6px",
                                    fontSize: "var(--pma-text-2xs, 10px)",
                                    fontWeight: 600,
                                    background: "#eff6ff",
                                    color: "#1d4ed8",
                                    border: "1px solid #bfdbfe",
                                    cursor: "pointer",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  In pipeline ({formatLikelihood(renewal.matchedJob.likelihood) || "50%"})
                                </button>
                              )}
                              {renewal?.status === "missing" && (
                                <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", flexWrap: "wrap", justifyContent: "center" }}>
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      background: "#f1f5f9",
                                      color: "#475569",
                                      border: "1px solid #cbd5e1",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    No renewal
                                  </span>
                                  {!isReadOnly && (
                                    <button
                                      type="button"
                                      onClick={(e) => {
                                        e.stopPropagation();
                                        applyRenewalJob(job);
                                      }}
                                      style={{
                                        padding: "1px 5px",
                                        borderRadius: "6px",
                                        fontSize: "var(--pma-text-2xs, 10px)",
                                        fontWeight: 600,
                                        background: "#ffffff",
                                        color: "#0047AB",
                                        border: "1px solid #bfdbfe",
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      + Add renewal
                                    </button>
                                  )}
                                </div>
                              )}
                            </div>
                          );
                        })()}
                      </td>

                      {/* Likelihood */}
                      <td style={{ padding: "10px 4px", textAlign: "center", overflow: "hidden", verticalAlign: "middle" }}>
                        <span
                          style={{
                            padding: "2px 7px",
                            borderRadius: "10px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 700,
                            background: isConfirmed ? "#f0fdf4" : "#fef3c7",
                            color: isConfirmed ? "#166534" : "#b45309",
                          }}
                        >
                          {formatLikelihood(job.likelihood) || (isConfirmed ? "100%" : "50%")}
                        </span>
                      </td>

                      {/* Date added (Date confirmed for Confirmed, Date added for Pipeline) */}
                      <td
                        title={addedBadgeInfo.tooltip}
                        style={{
                          padding: "10px 4px",
                          textAlign: "center",
                          whiteSpace: "nowrap",
                          overflow: "hidden",
                          verticalAlign: "middle",
                        }}
                      >
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontStyle: "italic",
                            color: job.dateConfirmed ? "#64748b" : "#94a3b8",
                          }}
                        >
                          {formatDateDMmmYy(job.dateConfirmed)}
                        </span>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>

          {/* Dedicated Mobile Card View (<= 768px) */}
          <div className="portal-mobile-card-list">
            {combinedRenderItems.length === 0 ? (
              <div style={{ padding: "2.25rem 1rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13.5px)" }}>
                <div>No jobs match your search or filter criteria.</div>
                {((!showCompletedJobs && hiddenCompletedCount > 0) || periodPreset !== "all" || onlyLeftToInvoice || filterType !== "all" || jobTypeFilter !== "all") && (
                  <div style={{ marginTop: "10px", display: "inline-flex", gap: "8px", flexWrap: "wrap", justifyContent: "center" }}>
                    {(onlyLeftToInvoice || filterType !== "all" || jobTypeFilter !== "all") && (
                      <button
                        type="button"
                        onClick={() => {
                          setFilterType("all");
                          setJobTypeFilter("all");
                          setOnlyLeftToInvoice(false);
                          setCurrentPage(1);
                        }}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#f8fafc",
                          color: "#0047AB",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Show all jobs
                      </button>
                    )}
                    {!showCompletedJobs && hiddenCompletedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setShowCompletedJobs(true);
                          setCurrentPage(1);
                        }}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#f8fafc",
                          color: "#0047AB",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Show completed jobs ({hiddenCompletedCount})
                      </button>
                    )}
                    {periodPreset !== "all" && (
                      <button
                        type="button"
                        onClick={() => {
                          setPeriodPreset("all");
                          setFilterType("all");
                          setJobTypeFilter("all");
                          setSearchTerm("");
                          setCurrentPage(1);
                        }}
                        style={{
                          padding: "6px 12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#f8fafc",
                          color: "#0047AB",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Show all time
                      </button>
                    )}
                  </div>
                )}
              </div>
            ) : (
              combinedRenderItems.map((item, renderIdx) => {
                if (item.kind === "divider") {
                  const dividerText =
                    filteredJobs.length > 0
                      ? `Outside current filters (${item.outsideCount})${outsideFilterSummaryText ? ` · ${outsideFilterSummaryText}` : ""}`
                      : `No matches in current filters — showing ${item.outsideCount} ${item.outsideCount === 1 ? "match" : "matches"} outside current filters${outsideFilterSummaryText ? ` (${outsideFilterSummaryText})` : ""}`;
                  return (
                    <div
                      key="m-search-outside-divider"
                      data-search-outside-divider="true"
                      style={{
                        padding: "8px 14px",
                        background: "#f1f5f9",
                        borderTop: filteredJobs.length > 0 ? "2px solid #cbd5e1" : "none",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        color: "#475569",
                      }}
                    >
                      {dividerText}
                    </div>
                  );
                }

                const { job, isOutsideFilter, outsideReasons, zebraIdx } = item;
                const idx = zebraIdx;
                const isConfirmed = job.type === "Confirmed";
                const isJobFromCrm = isCrmDeal(job, crmTool, crmDrives);
                const addedBadgeInfo = resolveJobAddedBadgeInfo(job, {
                  isCrmDeal: isJobFromCrm,
                  crmDisplayName,
                  formatDate: (v) => (isNoEndDateSentinel(v) ? "—" : formatDateDMmmYy(v)),
                });
                const jobComp = completionByJob.get(job);
                const rowCodeNorm = normalizeOverrideProjectCode(job.projectCode || "");
                const rowOverride = isJobFromCrm && rowCodeNorm ? crmOverridesByCode?.[rowCodeNorm] : null;
                const hasExternalSheetLink = Boolean(
                  job.externalSheetLinks?.revenue?.linked ||
                  job.externalSheetLinks?.directCosts?.linked ||
                  (job.isVariableRetainerSeries && (job.varSeriesMonths || []).some((m) => m.externalSheetLinks?.revenue?.linked || m.externalSheetLinks?.directCosts?.linked))
                );
                const jKey = buildJobNoteKey(job);
                const jSum = getEntitySummary(jKey);
                const pSum = getParentSummary(jKey);
                const combinedCount = (jSum?.count || 0) + (pSum?.count || 0);
                const combinedOpen = (jSum?.openNotifyCount || 0) + (pSum?.openNotifyCount || 0);
                const combinedUnread = (jSum?.unreadReplyCount || 0) + (pSum?.unreadReplyCount || 0);
                const mSearchQuery = searchTerm.trim();
                const mExtraNoteText = mSearchQuery ? `${jSum?.latestSnippet || ""} ${pSum?.latestSnippet || ""}`.trim() : "";
                const mNestedMatchSummary = mSearchQuery
                  ? getPortalJobNestedMatchSummary(job, mSearchQuery, {
                      maxItems: 2,
                      formatAmount: formatGBP,
                      extraNoteText: mExtraNoteText,
                      invoiceNumberFormatting,
                    })
                  : null;
                const mExtraOutsideTags = isOutsideFilter
                  ? outsideReasons.filter((r) => !(r === "completed jobs" && jobComp?.isCompleted)).slice(0, 2)
                  : [];

                return (
                  <div
                    key={`m-${getPortalRowKey(job, `${isOutsideFilter ? "out" : "in"}_${renderIdx}`)}`}
                    className={isOutsideFilter ? "search-outside-filter-row" : undefined}
                    onClick={(e) => handleOpenEditJob(job, e)}
                    style={{
                      padding: "12px 14px",
                      borderBottom: renderIdx === combinedRenderItems.length - 1 ? "none" : "1px solid #e2e8f0",
                      background: isOutsideFilter ? "#f8fafc" : (idx % 2 === 0 ? "#ffffff" : "#fbfcfe"),
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                      cursor: "pointer",
                    }}
                  >
                    {/* Top row: Single primary status badge | Revenue */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap", minWidth: 0 }}>
                        {(() => {
                          const hasActionableBadge = Boolean(
                            isConfirmed &&
                            (jobComp?.isCompleted ||
                              jobComp?.incompleteReason === "toInvoice" ||
                              jobComp?.incompleteReason === "awaitingPayment")
                          );
                          if (!isConfirmed) {
                            return (
                              <span
                                style={{
                                  padding: "2px 8px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  background: "#e0f2fe",
                                  color: "#0369a1",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                Pipeline · {formatLikelihood(job.likelihood) || "50%"}
                              </span>
                            );
                          }
                          if (!hasActionableBadge) {
                            return (
                              <span
                                style={{
                                  padding: "2px 8px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  background: "#dcfce7",
                                  color: "#166534",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                Confirmed
                              </span>
                            );
                          }
                          return null;
                        })()}
                        {isJobFromCrm && <CrmSyncBadge crmDisplayName={crmDisplayName} size={18} iconSize={10} />}
                        {rowOverride && (
                          canManageAdvanced ? (
                            <CrmRowStatusPills canManageAdvanced={canManageAdvanced} override={rowOverride} />
                          ) : (
                            <span
                              title={`Updated manually — awaiting ${crmDisplayName} update`}
                              style={{
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#fffbeb",
                                color: "#b45309",
                                border: "1px solid #fde68a",
                              }}
                            >
                              Updated manually — awaiting {crmDisplayName} update
                            </span>
                          )
                        )}
                        {hasExternalSheetLink && (
                          <span
                            title="Synced with linked source"
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              justifyContent: "center",
                              width: "18px",
                              height: "18px",
                              borderRadius: "999px",
                              background: "#e0f2fe",
                              border: "1px solid #bae6fd",
                            }}
                          >
                            <CrmSyncIcon size={10} color="#0369a1" strokeWidth={2.2} />
                          </span>
                        )}
                        {addedBadgeInfo.isNew && (
                          <div
                            title={addedBadgeInfo.tooltip}
                            style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}
                          >
                            <span
                              style={{
                                padding: "1px 5px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 9.5px)",
                                fontWeight: 700,
                                background: "#eef2ff",
                                color: "#4338ca",
                                border: "1px solid #c7d2fe",
                              }}
                            >
                              New
                            </span>
                            {addedBadgeInfo.sourceLabel && (
                              <span style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", fontWeight: 500, whiteSpace: "nowrap" }}>
                                {addedBadgeInfo.sourceLabel}
                              </span>
                            )}
                          </div>
                        )}
                        {jobComp?.isCompleted && (
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: "8px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                              background: "#f1f5f9",
                              color: "#475569",
                              border: "1px solid #cbd5e1",
                            }}
                          >
                            Completed
                          </span>
                        )}
                        {jobComp?.incompleteReason === "toInvoice" && (
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: "8px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                              background: "#fffbeb",
                              color: "#b45309",
                              border: "1px solid #fde68a",
                            }}
                          >
                            To invoice
                          </span>
                        )}
                        {jobComp?.incompleteReason === "awaitingPayment" && (
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: "8px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              border: "1px solid #bfdbfe",
                            }}
                          >
                            Awaiting payment
                          </span>
                        )}
                        {mExtraOutsideTags.map((tag, tagIdx) => (
                          <span
                            key={tagIdx}
                            style={{
                              padding: "1px 6px",
                              borderRadius: "8px",
                              fontSize: "var(--pma-text-2xs, 10px)",
                              fontWeight: 600,
                              background: "#f1f5f9",
                              color: "#64748b",
                              border: "1px solid #cbd5e1",
                            }}
                          >
                            {tag}
                          </span>
                        ))}
                      </div>

                      {(() => {
                        const mDeal = buildPortalCommissionDealTarget(job);
                        const mComm = commissionsEnabled !== false ? getDealCommissionSummary(mDeal) : null;
                        const mCommAmt = Number(mComm?.totalUnweightedCommission) || 0;
                        const mHasComm = Boolean(mComm && (mComm.agreementCount > 0 || mCommAmt > 0));
                        const mCanOpenComm = Boolean(!isSeniorRestricted && commissionsEnabled !== false && (mDeal.jobId || mDeal.retainerSeriesId));
                        const mIsRet = isJobRetainerRecord(job);
                        const mIsVarRet = Boolean(job.isVariableRetainer || job.isVariableRetainerSeries);
                        const mRetMeta = mIsRet ? retainerMetaByJob.get(job) : null;
                        const mVarRates = mIsVarRet ? mRetMeta?.varRates : null;
                        const mDisplayRevNum = mVarRates
                          ? mVarRates.displayRevenue
                          : (parseMoney(job.revenue, thousandsSeparator) || 0);
                        const mBilling = isConfirmed && mIsRet && !mIsVarRet ? mRetMeta?.billing : null;
                        const mLeftToInv = isConfirmed && !mIsRet && jobComp ? Number(jobComp.leftToInvoice || 0) : 0;
                        const mFullyInvoiced = Boolean(isConfirmed && !mIsRet && jobComp && jobComp.billableTotal > 0.01 && mLeftToInv <= 0.01);
                        return (
                          <div style={{ textAlign: "right", flexShrink: 0 }}>
                            <div style={{ fontWeight: 700, color: "#0047AB", fontSize: "var(--pma-text-md, 14px)", fontVariantNumeric: "tabular-nums" }}>
                              {formatGBP(mDisplayRevNum)}
                              {mIsRet && (
                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#64748b", marginLeft: "2px" }}>
                                  /mo
                                </span>
                              )}
                            </div>
                            {mVarRates?.isCurrentMonthOverride && Math.abs(mVarRates.displayRevenue - mVarRates.baseRevenue) > 0.005 && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#64748b" }}>
                                Base: {formatGBP(mVarRates.baseRevenue)}/mo
                              </div>
                            )}
                            {isConfirmed && (parseMoney(job.rechargedExpenses, thousandsSeparator) || 0) > 0 && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#64748b" }}>
                                + {formatGBP(job.rechargedExpenses)} recharged
                              </div>
                            )}
                            {mBilling ? (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end", gap: "4px", flexWrap: "wrap" }}>
                                {mBilling.overdueCount > 0 && (
                                  <span style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#fef2f2", color: "#b91c1c", border: "1px solid #fecaca", whiteSpace: "nowrap" }}>
                                    {mBilling.overdueCount} overdue
                                  </span>
                                )}
                                {mBilling.overdueToSendCount > 0 && (
                                  <span style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", whiteSpace: "nowrap" }}>
                                    {mBilling.overdueToSendCount} due to send
                                  </span>
                                )}
                                {!mBilling.needsAttention && (mBilling.realCount > 0 || mBilling.placeholderCount > 0) && (
                                  <span style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0", whiteSpace: "nowrap" }}>
                                    Up to date
                                  </span>
                                )}
                              </div>
                            ) : mLeftToInv > 0.01 ? (
                              <div
                                style={{
                                  marginTop: "2px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 600,
                                  color: "#b45309",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                                title={`Billable: ${formatGBP(jobComp.billableTotal)} · Invoiced: ${formatGBP(jobComp.invoicedTotal)} · Left to invoice: ${formatGBP(mLeftToInv)}`}
                              >
                                To inv: {formatGBP(mLeftToInv)}
                              </div>
                            ) : mFullyInvoiced ? (
                              <div
                                style={{
                                  marginTop: "2px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 600,
                                  color: "#15803d",
                                  whiteSpace: "nowrap",
                                }}
                                title={`Invoiced: ${formatGBP(jobComp.invoicedTotal)}`}
                              >
                                Invoiced
                              </div>
                            ) : null}
                            {mHasComm && (
                              <div style={{ marginTop: "3px", display: "flex", justifyContent: "flex-end" }}>
                                {mCanOpenComm ? (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setCommissionsModalDeal(mDeal);
                                    }}
                                    title="View or manage job commissions"
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    Comm: {formatGBP(mCommAmt)}
                                  </button>
                                ) : (
                                  <span
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      fontSize: "var(--pma-text-2xs, 10.5px)",
                                      fontWeight: 600,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    Comm: {formatGBP(mCommAmt)}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })()}
                    </div>

                    {/* Client & Job name */}
                    <div>
                      <div style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.3 }}>
                        <HighlightText text={formatClientNameDisplay(job.client)} query={mSearchQuery} />
                      </div>
                      <div style={{ color: "#334155", fontWeight: 500, fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.35, marginTop: "1px" }}>
                        <HighlightText text={job.jobName} query={mSearchQuery} />
                      </div>
                      {mNestedMatchSummary && !mNestedMatchSummary.collapseToSummary && mNestedMatchSummary.items.length > 0 && (
                        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "4px" }}>
                          {mNestedMatchSummary.items.map((m, mIdx) => (
                            <span
                              key={mIdx}
                              title={m.title}
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "3px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                lineHeight: 1.25,
                                padding: "1px 6px",
                                borderRadius: "4px",
                                background: "#fefce8",
                                border: "1px solid #fde68a",
                                color: "#713f12",
                                maxWidth: "100%",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span style={{ fontWeight: 700 }}>{m.label}:</span>
                              <HighlightText text={m.snippet} query={mSearchQuery} />
                            </span>
                          ))}
                        </div>
                      )}
                    </div>

                    {/* Type, Likelihood & Direct costs */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                        {job.isVariableRetainer || job.isVariableRetainerSeries ? (
                          <span
                            title="Variable retainer"
                            style={{
                              padding: "2px 7px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              background: "#f0f9ff",
                              color: "#0369a1",
                              border: "1px solid #bae6fd",
                              whiteSpace: "nowrap",
                            }}
                          >
                            Retainer (var)
                          </span>
                        ) : (
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              background: "#f1f5f9",
                              color: "#475569",
                            }}
                          >
                            {job.projectRetainer || "Project"}
                          </span>
                        )}
                        {(() => {
                          const mRMeta = retainerMetaByJob.get(job);
                          const mIsFixedRet = isJobRetainerRecord(job) && !job.isVariableRetainer && !job.isVariableRetainerSeries;
                          if (!mIsFixedRet || !mRMeta?.cadence || mRMeta.cadence.intervalMonths <= 1) return null;
                          return (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "4px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                background: "#f0f9ff",
                                color: "#0369a1",
                                border: "1px solid #bae6fd",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {mRMeta.cadence.intervalMonths === 3 ? "Quarterly inv." : `${mRMeta.cadence.label} inv.`}
                            </span>
                          );
                        })()}
                        {Boolean(data?.formOptions?.splitEnabled ?? data?.splitEnabled ?? false) && String(job.splitStr || "").trim().toLowerCase().startsWith("[split]") && (
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: "4px",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 700,
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              border: "1px solid #bfdbfe",
                            }}
                          >
                            Split
                          </span>
                        )}
                        {isConfirmed && (
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              background: "#f8fafc",
                              color: "#475569",
                            }}
                          >
                            {formatLikelihood(job.likelihood) || "100%"}
                          </span>
                        )}
                      </div>

                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", fontVariantNumeric: "tabular-nums", textAlign: "right" }}>
                        {dcUi.showJobDirectCosts && (() => {
                          const mIsRetDc = isJobRetainerRecord(job);
                          const mIsVarDc = Boolean(job.isVariableRetainer || job.isVariableRetainerSeries);
                          const mRetMetaDc = mIsRetDc ? retainerMetaByJob.get(job) : null;
                          const mVarRatesDc = mIsVarDc ? mRetMetaDc?.varRates : null;
                          const mDisplayDcNum = mVarRatesDc
                            ? mVarRatesDc.displayDirectCosts
                            : (parseMoney(job.directCosts, thousandsSeparator) || 0);
                          if (Math.abs(mDisplayDcNum) <= 0.005) return null;
                          return (
                            <>
                              <div>
                                {dcUi.jobDirectCostsLabel}: <strong style={{ color: "#334155" }}>{formatGBP(mDisplayDcNum)}{mIsRetDc ? "/mo" : ""}</strong>
                              </div>
                              {mVarRatesDc?.isCurrentMonthOverride && Math.abs(mVarRatesDc.displayDirectCosts - mVarRatesDc.baseDirectCosts) > 0.005 && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#94a3b8" }}>
                                  Base: {formatGBP(mVarRatesDc.baseDirectCosts)}/mo
                                </div>
                              )}
                            </>
                          );
                        })()}
                        {(() => {
                          const mIsRetDc = isJobRetainerRecord(job);
                          const mLeftToRec = isConfirmed && !mIsRetDc && jobComp ? Number(jobComp.leftToReceive || 0) : 0;
                          const mDcBudget = isConfirmed && jobComp ? Number(jobComp.directCostsTotal || 0) : 0;
                          const mFullyRec = Boolean(isConfirmed && !mIsRetDc && jobComp?.isCostsFullyReceived && mDcBudget > 0.01);
                          if (mLeftToRec > 0.01) {
                            return (
                              <div style={{ marginTop: "1px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#b45309", whiteSpace: "nowrap" }}>
                                Left to rec: {formatGBP(mLeftToRec)}
                              </div>
                            );
                          }
                          if (mFullyRec) {
                            return (
                              <div style={{ marginTop: "1px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#15803d", whiteSpace: "nowrap" }}>
                                Costs received
                              </div>
                            );
                          }
                          return null;
                        })()}
                      </div>
                    </div>

                    {/* Footer meta row + Touch-friendly Note trigger */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", paddingTop: "4px", borderTop: "1px solid #f1f5f9", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <span>
                          <JobPushedDateRange job={job} formatDate={formatDateDMmmYy} />
                        </span>
                        {job.dateConfirmed && addedBadgeInfo.isNew && (
                          <>
                            <span>·</span>
                            <span style={{ fontStyle: "italic" }}>
                              Added: {formatDateDMmmYy(job.dateConfirmed)}
                            </span>
                          </>
                        )}
                        {(() => {
                          if (!isJobRetainerRecord(job)) return null;
                          const mMeta = retainerMetaByJob.get(job);
                          if (!mMeta) return null;
                          const mEndingSoon = Boolean(mMeta.statusInfo?.isEndingSoon);
                          const mRenewal = isConfirmed ? mMeta.renewal : null;
                          return (
                            <>
                              {mEndingSoon && (
                                <span style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a", whiteSpace: "nowrap" }}>
                                  Ending soon ({mMeta.statusInfo.daysUntilEnd}d)
                                </span>
                              )}
                              {mRenewal?.status === "confirmed_renewal" && mRenewal.matchedJob && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenEditJob(mRenewal.matchedJob);
                                  }}
                                  style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0", cursor: "pointer", whiteSpace: "nowrap" }}
                                >
                                  Renewed
                                </button>
                              )}
                              {mRenewal?.status === "in_pipeline" && mRenewal.matchedJob && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    handleOpenEditJob(mRenewal.matchedJob);
                                  }}
                                  style={{ padding: "1px 6px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe", cursor: "pointer", whiteSpace: "nowrap" }}
                                >
                                  In pipeline ({formatLikelihood(mRenewal.matchedJob.likelihood) || "50%"})
                                </button>
                              )}
                              {mRenewal?.status === "missing" && !isReadOnly && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    applyRenewalJob(job);
                                  }}
                                  style={{ padding: "1px 5px", borderRadius: "6px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 600, background: "#ffffff", color: "#0047AB", border: "1px solid #bfdbfe", cursor: "pointer", whiteSpace: "nowrap" }}
                                >
                                  + Add renewal
                                </button>
                              )}
                            </>
                          );
                        })()}
                      </div>

                      <PulseNoteTrigger
                        variant="inline"
                        label=""
                        count={combinedCount}
                        openNotifyCount={combinedOpen}
                        unreadReplyCount={combinedUnread}
                        latestSnippet={jSum?.latestSnippet || pSum?.latestSnippet || ""}
                        onClick={() =>
                          openNotes({
                            scopeType: "entity",
                            entityType: "job",
                            entityKey: jKey,
                            parentEntityKey: jKey,
                            includeChildren: true,
                            entityLabel: buildJobNoteLabel(job),
                            drawerTitle: "Job notes",
                            contextMeta: {
                              jobKey: jKey,
                              projectCode: job.projectCode || "",
                              tabType: job.type || "Confirmed",
                            },
                          })
                        }
                      />
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>


        {/* Progressive row loading footer */}
        {filteredJobs.length > visibleRowLimit && (
          <div
            style={{
              padding: "0.6rem 1rem",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
              fontSize: "var(--pma-text-sm, 12px)",
              borderRadius: "0 0 7px 7px",
            }}
          >
            <span style={{ color: "#64748b", fontWeight: 500 }}>
              Showing {displayedFilteredJobs.length} of {filteredJobs.length} jobs
            </span>
            <div style={{ display: "flex", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setVisibleRowLimit((n) => n + 80)}
                style={{
                  padding: "4px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Show next {Math.min(80, filteredJobs.length - displayedFilteredJobs.length)}
              </button>
              <button
                type="button"
                onClick={() => setVisibleRowLimit(filteredJobs.length)}
                style={{
                  padding: "4px 12px",
                  borderRadius: "6px",
                  border: "1px solid #93c5fd",
                  background: "#eff6ff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Show all ({filteredJobs.length})
              </button>
            </div>
          </div>
        )}

        {/* Pagination footer */}
        {totalPages > 1 && (
          <div
            style={{
              padding: "0.5rem 1rem",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              fontSize: "var(--pma-text-sm, 12px)",
            }}
          >
            <span style={{ color: "#64748b" }}>
              Page {currentPage} of {totalPages} ({filteredJobs.length} jobs)
            </span>
            <div style={{ display: "flex", gap: "6px" }}>
              <button
                type="button"
                disabled={currentPage === 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                style={pageBtnStyle}
              >
                ◀ Prev
              </button>
              <button
                type="button"
                disabled={currentPage === totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                style={pageBtnStyle}
              >
                Next ▶
              </button>
            </div>
          </div>
        )}
      </div>
        </>
      )}

      <PortalJobEditModal ctx={
        {
          ...ctx,
          addExpense,
          addInvoice,
          adminDeleteCrmOverride,
          bookingOptions,
          setBookingOptions,
          deleteBookingCorrection,
          setDeleteBookingCorrection,
          invoiceNumberFormatting,
          applyDuplicateJob,
          applyRechargedSmartAllocation,
          applyRenewalJob,
          assignModalType,
          buildPortalCommissionDealTarget,
          bulkMoveSearch,
          bulkMoveTargetJobKey,
          canManageAdvanced,
          candidateTargetJobs,
          clientId,
          clientName,
          clientPlaceholderDefaults,
          commissionsData,
          commissionsEnabled,
          commissionsModalDeal,
          computeJobCostingTotals,
          contractorDayRate,
          crmDisplayName,
          crmDrives,
          crmLockedTooltip,
          crmTool,
          crmUnlockNote,
          crmUnlockPrompt,
          crmWarningPrompt,
          currencySymbol,
          customModalHeading,
          data,
          dcUi,
          deleteJobPrompt,
          deletePromptExpense,
          deletePromptInvoice,
          editingJob,
          editingJobChildMatches,
          editingJobCostMatchInfo,
          editingJobInvoiceMatchInfo,
          editingJobOverride,
          enableSplit,
          evenSplit,
          existingClientsList,
          existingVarConvertEligibility,
          extLinkModalTarget,
          externalSheetLinkingEnabled,
          formatGBP,
          formatSummaryNum,
          formulaOverridePrompt,
          formulaOverrideSaving,
          closedMonthChoicePrompt,
          closedMonthChoiceSaving,
          setClosedMonthChoicePrompt,
          setClosedMonthChoiceSaving,
          getDealAgreements,
          getDealCommissionSummary,
          getEntitySummary,
          getFieldInputStyle,
          getFieldLockTitle,
          getParentSummary,
          getViewInJobsHref,
          handleConfirmJob,
          handleDeleteJob,
          handleDuplicateJobClick,
          handleMoveExpenseToTarget,
          handleMoveInvoiceToTarget,
          handleRenewalJobClick,
          handleSaveJob,
          handleSplitFixedRetainer,
          handleUnassignExpense,
          handleUnconfirmJob,
          hasAccounting,
          hasAnyNonEmptyExpenses,
          hasAnyNonEmptyInvoices,
          hasEditingJobChanges,
          hasNonEmptyExpenseItem,
          hasNonEmptyInvoiceItem,
          hasRealOrManualExpenses,
          hasRealOrManualInvoices,
          isClientJobCosting,
          isConfirming,
          isConvertingExistingToVar,
          isCrmModalUnlocked,
          isDeleting,
          isEditFieldLocked,
          isEditingCrmDeal,
          isEditingCrmPipelineDeal,
          isMovingExpense,
          isMovingInvoice,
          isPassThroughMode,
          isPersistedEditingJob,
          isPortalAutoExpenseItem,
          isPortalAutoInvoiceItem,
          isReadOnly,
          isRechargedActiveForJob,
          isSaving,
          isSeniorRestricted,
          isSplitError,
          isSplitSectionVisible,
          isSysAdmin,
          jobModalBodyRef,
          leadSourceOptions,
          lockedMonthsRef,
          lockedSum,
          mobileViewport,
          modalOnly,
          modalZIndex,
          moveJobSearch,
          movingPromptExpense,
          movingPromptInvoice,
          newJobFromInvoice,
          normalizeAmount,
          onCommissionsChanged,
          onNavigateToDirectCost,
          onNavigateToInvoice,
          onRefresh,
          onViewInJobs,
          openNotes,
          overAllocationWarnings,
          parseDate,
          pipelineCustomExpensesMode,
          pipelineCustomInvoicesMode,
          pipelineExpensesExpanded,
          pipelineInvoicesExpanded,
          prefetchedCatalogByType,
          productLineOptions,
          reloadCommissions,
          remaining,
          removeExpense,
          removeInvoice,
          requestCloseEditingModal,
          resetPipelineSectionStates,
          resolveDefaultExpenseVatForJob,
          resolveVarTargetMonthMeta,
          saveError,
          sendDatesTarget,
          setAdminDeleteCrmOverride,
          setAssignModalType,
          setBulkMoveSearch,
          setBulkMoveTargetJobKey,
          setCommissionsData,
          setCommissionsModalDeal,
          setCrmUnlockNote,
          setCrmUnlockPrompt,
          setCrmWarningPrompt,
          setCustomModalHeading,
          setDeleteJobPrompt,
          setDeletePromptExpense,
          setDeletePromptInvoice,
          setEditingJob,
          setEnableSplit,
          setExtLinkModalTarget,
          setFormulaOverridePrompt,
          setFormulaOverrideSaving,
          setIsCrmModalUnlocked,
          setLockedMonths,
          setMoveJobSearch,
          setMovingPromptExpense,
          setMovingPromptInvoice,
          setNewJobFromInvoice,
          setPipelineCustomExpensesMode,
          setPipelineCustomInvoicesMode,
          setPipelineExpensesExpanded,
          setPipelineInvoicesExpanded,
          setPrefetchedCatalogByType,
          setSaveError,
          setSendDatesTarget,
          setShowVarMonthlyForecasts,
          setShowVarRechargedCol,
          setSplitError,
          setSplitMonth,
          setSplitNewAmount,
          setSplitPanelOpen,
          setSplitScope,
          setVarItemMonthFilter,
          setViewingExpenseDetails,
          setViewingInvoiceDetails,
          sheetBridgeMode,
          showVarMonthlyForecasts,
          showVarRechargedCol,
          splitDateError,
          splitError,
          splitErrorText,
          splitMonth,
          splitMonths,
          splitNewAmount,
          splitPanelOpen,
          splitSaving,
          splitScope,
          standardChargeOutRate,
          surface,
          syncEditingJobBaselineRef,
          thousandsSeparator,
          todayYmd,
          toggleRechargedExpenses,
          totRev,
          unlockedCount,
          updateExpense,
          updateInvoice,
          updateJobCostingField,
          user,
          validLocked,
          varForecastScrollRef,
          varItemMonthFilter,
          viewingExpenseDetails,
          viewingInvoiceDetails,
        }
      } />

      {/* Mobile Filters & Sort Bottom Drawer */}
      {isPortalJobsSurface && (
        <PortalMobileDrawer
          isOpen={mobileFiltersOpen}
          onClose={() => setMobileFiltersOpen(false)}
          title="Filters & sort"
          footer={
            <>
              <button
                type="button"
                onClick={() => {
                  setPeriodPreset("all");
                  setCustomFrom("");
                  setCustomTo("");
                  setJobTypeFilter("all");
                  setRetainerSubFilter("all");
                  setShowCompletedJobs(false);
                  setOnlyLeftToInvoice(false);
                  setShowZeroPercentJobs(false);
                  setCurrentPage(1);
                }}
                style={{
                  background: "transparent",
                  border: "1px solid #cbd5e1",
                  color: "#475569",
                  borderRadius: "7px",
                  padding: "7px 14px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Reset filters
              </button>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                style={{
                  background: "#0047AB",
                  border: "none",
                  color: "#ffffff",
                  borderRadius: "7px",
                  padding: "7px 18px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Done
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <label htmlFor="portal-jobs-mobile-period" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
              Time period
            </label>
            <select
              id="portal-jobs-mobile-period"
              value={periodPreset}
              onChange={(e) => {
                setPeriodPreset(e.target.value);
                setCurrentPage(1);
              }}
              style={{
                padding: "9px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                background: "#f8fafc",
                color: "#0f172a",
                fontFamily: "inherit",
                width: "100%",
              }}
            >
              {JOBS_PERIOD_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
            {periodPreset === "custom" && (
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginTop: "4px" }}>
                <DateInput
                  value={customFrom}
                  outputFormat="iso"
                  onChange={(e) => {
                    setCustomFrom(e.target.value);
                    setCurrentPage(1);
                  }}
                  aria-label="From date"
                  style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", width: "100%" }}
                />
                <DateInput
                  value={customTo}
                  outputFormat="iso"
                  onChange={(e) => {
                    setCustomTo(e.target.value);
                    setCurrentPage(1);
                  }}
                  aria-label="To date"
                  style={{ padding: "7px 9px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)", width: "100%" }}
                />
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Job type</span>
            <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
              {[
                { id: "all", label: `All (${visibleJobCounts.typeAll})` },
                { id: "project", label: `Projects (${visibleJobCounts.project})` },
                { id: "retainer", label: `Retainers (${visibleJobCounts.retainer})` },
              ].map((t) => {
                const active = jobTypeFilter === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => {
                      setJobTypeFilter(t.id);
                      if (t.id !== "retainer") setRetainerSubFilter("all");
                      setCurrentPage(1);
                    }}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "999px",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                      background: active ? "#0047AB" : "#f8fafc",
                      color: active ? "#ffffff" : "#334155",
                      fontFamily: "inherit",
                    }}
                  >
                    {t.label}
                  </button>
                );
              })}
            </div>
            {jobTypeFilter === "retainer" && (
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap", marginTop: "4px" }}>
                {[
                  { id: "all", label: `All (${retainerSubCounts.all})` },
                  { id: "fixed", label: `Fixed (${retainerSubCounts.fixed})` },
                  { id: "variable", label: `Variable (${retainerSubCounts.variable})` },
                  { id: "no_end_date", label: `No end date (${retainerSubCounts.no_end_date})` },
                  { id: "ending_soon", label: `Ending soon (${retainerSubCounts.ending_soon})` },
                  { id: "no_renewal", label: `No renewal (${retainerSubCounts.no_renewal})` },
                  { id: "needs_attention", label: `Needs attention (${retainerSubCounts.needs_attention})` },
                ].map((sub) => {
                  const active = retainerSubFilter === sub.id;
                  return (
                    <button
                      key={sub.id}
                      type="button"
                      onClick={() => {
                        setRetainerSubFilter(sub.id);
                        setCurrentPage(1);
                      }}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "999px",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        fontWeight: 600,
                        cursor: "pointer",
                        border: active ? "1px solid #0047AB" : "1px solid #e2e8f0",
                        background: active ? "#eff6ff" : "#ffffff",
                        color: active ? "#0047AB" : "#475569",
                        fontFamily: "inherit",
                      }}
                    >
                      {sub.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <label htmlFor="portal-jobs-drawer-sort" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
              Sort by
            </label>
            <select
              id="portal-jobs-drawer-sort"
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value);
                setCurrentPage(1);
              }}
              style={{
                padding: "9px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                background: "#f8fafc",
                color: "#0f172a",
                fontFamily: "inherit",
                width: "100%",
              }}
            >
              <option value="startDateAsc">Start date (oldest first)</option>
              <option value="startDateDesc">Start date (newest first)</option>
              <option value="endDateDesc">End date (latest first)</option>
              <option value="endDateAsc">End date (earliest first)</option>
              <option value="revDesc">Revenue (highest first)</option>
              <option value="revAsc">Revenue (lowest first)</option>
              {dcUi.showJobDirectCosts && <option value="costsDesc">{dcUi.jobDirectCostsLabel} (highest first)</option>}
              <option value="clientAsc">Client (A–Z)</option>
              <option value="jobNameAsc">Job name (A–Z)</option>
              <option value="statusAsc">Status</option>
              <option value="likelihoodDesc">Likelihood (highest first)</option>
              <option value="dateConfDesc">Date added (newest first)</option>
            </select>
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Display options</span>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-base, 13.5px)", color: "#0f172a", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showCompletedJobs}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked) captureTopVisibleJobAnchor();
                  else pendingPreserveAnchorRef.current = null;
                  setShowCompletedJobs(checked);
                  setCurrentPage(1);
                }}
                style={{ width: "16px", height: "16px", accentColor: "#0047AB", margin: 0, flexShrink: 0 }}
              />
              <span>Show completed jobs</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-base, 13.5px)", color: "#0f172a", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={onlyLeftToInvoice}
                onChange={(e) => {
                  const checked = e.target.checked;
                  if (checked && (filterType === "pipeline" || filterType === "stale_pipeline")) setFilterType("all");
                  setOnlyLeftToInvoice(checked);
                  setCurrentPage(1);
                }}
                style={{ width: "16px", height: "16px", accentColor: "#d97706", margin: 0, flexShrink: 0 }}
              />
              <span>Show left to invoice only ({visibleJobCounts.leftToInvoice})</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-base, 13.5px)", color: "#0f172a", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={showZeroPercentJobs}
                onChange={(e) => {
                  setShowZeroPercentJobs(e.target.checked);
                  setCurrentPage(1);
                }}
                style={{ width: "16px", height: "16px", accentColor: "#0047AB", margin: 0, flexShrink: 0 }}
              />
              <span>Show 0% jobs</span>
            </label>
          </div>

          {canShowCrmSync && !isReadOnly && (
            <div style={{ paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                disabled={crmSyncState.running}
                onClick={() => {
                  setMobileFiltersOpen(false);
                  handleStartCrmSync();
                }}
                style={{
                  width: "100%",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  gap: "8px",
                  padding: "10px 14px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0047AB",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  cursor: crmSyncState.running ? "wait" : "pointer",
                  fontFamily: "inherit",
                }}
              >
                <CrmSyncIcon size={15} color="#0047AB" />
                <span>{crmSyncState.running ? `Syncing with ${crmDisplayName}...` : `Sync with ${crmDisplayName}`}</span>
              </button>
            </div>
          )}
        </PortalMobileDrawer>
      )}

      <style jsx>{`
        .portal-mobile-sort-row,
        .portal-mobile-card-list,
        .portal-jobs-mobile-bar-btns {
          display: none;
        }
        .modal-form-row > *,
        .modal-tranche-grid > * {
          min-width: 0;
          max-width: 100%;
        }
        .portal-job-modal-body :global(input:not([type="checkbox"]):not([type="radio"])),
        .portal-job-modal-body :global(select),
        .portal-job-modal-body :global(textarea) {
          max-width: 100%;
          min-width: 0;
          box-sizing: border-box;
        }
        @media (max-width: 768px) {
          .portal-jobs-table-scroll {
            overflow-y: visible !important;
            max-height: none !important;
          }
          .portal-desktop-table {
            display: none !important;
          }
          .portal-mobile-card-list {
            display: flex !important;
            flex-direction: column;
          }
          .portal-mobile-sort-row {
            display: flex !important;
            align-items: center;
            gap: 8px;
            width: 100%;
          }
          .is-portal-jobs .portal-jobs-period-outer,
          .is-portal-jobs .portal-jobs-type-group,
          .is-portal-jobs .portal-jobs-filter-actions,
          .is-portal-jobs .portal-mobile-sort-row,
          .is-portal-jobs .portal-search-sort {
            display: none !important;
          }
          .is-portal-jobs .portal-filter-container {
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
          }
          .is-portal-jobs .portal-jobs-mobile-bar-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }
          .is-portal-jobs .portal-jobs-search-input-wrap {
            flex-wrap: nowrap !important;
            min-width: 0 !important;
            width: 100% !important;
          }
          .is-portal-jobs .portal-jobs-search-input-wrap > :global(div:has(> input)) {
            flex: 1 1 0% !important;
            min-width: 0 !important;
            max-width: none !important;
          }
          .portal-kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .portal-kpi-card {
            min-height: auto !important;
            padding: 9px 11px !important;
          }
          .portal-kpi-value {
            font-size: 1.18rem !important;
          }
        }
        tr.search-outside-filter-row > td,
        div.search-outside-filter-row {
          opacity: 0.78;
          transition: opacity 0.15s ease, background-color 0.15s ease;
        }
        tr.search-outside-filter-row:hover > td,
        div.search-outside-filter-row:hover {
          opacity: 1;
        }
        @media (max-width: 640px) {
          .portal-job-modal-card {
            height: 100% !important;
            max-height: 100% !important;
            border-radius: 10px !important;
          }
          .portal-job-modal-header {
            padding: 0.9rem 1rem 0.75rem !important;
          }
          .portal-job-modal-body {
            padding: 1rem !important;
          }
          .portal-job-modal-footer {
            padding: 0.6rem 0.85rem !important;
            gap: 8px !important;
          }
          .portal-job-modal-footer :global(button) {
            padding: 5px 10px !important;
          }
          .portal-action-bar {
            gap: 0.65rem !important;
          }
          .portal-action-bar h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .portal-filter-container {
            padding: 0.6rem 0.75rem !important;
          }
          .portal-job-status-cell {
            gap: 4px !important;
          }
          .portal-job-status-pill {
            font-size: 11px !important;
            padding: 2px 6px !important;
          }
          .portal-filter-pills {
            display: flex !important;
            overflow-x: auto !important;
            white-space: nowrap !important;
            flex-wrap: nowrap !important;
            width: 100% !important;
            padding-bottom: 4px !important;
            -webkit-overflow-scrolling: touch !important;
          }
          .portal-filter-pills > button {
            flex-shrink: 0 !important;
          }
          .portal-search-sort {
            width: 100% !important;
            flex-wrap: wrap !important;
          }
          .portal-jobs-search-bar {
            padding: 0.65rem 0.75rem !important;
          }
          .portal-jobs-search-bar :global(input:not([type="checkbox"])) {
            max-width: 100% !important;
            width: 100% !important;
          }
        }
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
        }
        @media (max-width: 768px) {
          .portal-filter-group-divider {
            display: none !important;
          }
          .modal-form-row-1,
          .modal-form-row-2,
          .modal-form-row-3,
          .modal-form-row-4,
          .modal-form-row-5,
          .modal-form-row-jc,
          .modal-form-row-var,
          .modal-tranche-grid {
            grid-template-columns: minmax(0, 1fr) !important;
          }
          .modal-sub-grid-row {
            grid-template-columns: 1fr 1fr !important;
          }
        }
      `}</style>
    </div>
  
  );
}

const pageBtnStyle = {
  padding: "3px 8px",
  borderRadius: "4px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  fontSize: "var(--pma-text-xs, 11px)",
  fontWeight: 600,
  color: "#0047AB",
  cursor: "pointer",
};

