// Extracted verbatim from components/AlertSelectionView.jsx (main JSX surface & styled-jsx).

import React from "react";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { ADMIN_ONLY_ALERT_TYPES, ALERT_PRIORITY_META, ALERT_PRIORITY_TIERS, filterAnalysisResultsForAlert, formatJobEndDateDisplay, formatSeenTimestamp, formatSignedGbp, getAlertJobTarget, getInfoCardTitle, getNoActionAnalysisBanner, getProactiveAlertBulkKey, getProactiveCardTitle, isCreditNoteAlert, isNoEndDateSentinel, isPlaceholderExpense, parseDirectCostsMismatchDetail, parseInfoAlertDetail, parseRetroactiveOutgoingsDetail, parseRevenueMismatchDetail, parseSheetDate, parseUnreceivedExpensesDetail, resolveInfoAlertClientJob, sanitizeSpreadsheetTerms, stripRowInfo, toInputDateFormat, toSheetDateFormat } from "../../utils/helpers";
import AlertSnoozeMenu from "./AlertSnoozeMenu";
import AnimatedAlertExitWrapper from "./AnimatedAlertExitWrapper";
import CrmDataCorrectionAlertCard from "../CrmDataCorrectionAlertCard";
import CrmOverrideAlertCard from "../CrmOverrideAlertCard";
import ClosedMonthDateChangeAlertCard from "./ClosedMonthDateChangeAlertCard";
import DateInput from "../DateInput";
import DeleteExpenseFromPulseModal from "../DeleteExpenseFromPulseModal";
import DeleteInvoiceFromPulseModal from "../DeleteInvoiceFromPulseModal";
import ExpenseDetailsModal from "../ExpenseDetailsModal";
import FixedDepreciationActualsAlertCard from "../expenses/FixedDepreciationActualsAlertCard";
import InvoiceDetailsModal from "../InvoiceDetailsModal";
import Link from "next/link";
import NonAdminAlertListView from "../NonAdminAlertListView";
import dynamic from "next/dynamic";
const OutgoingsDetailModal = dynamic(() => import("../OutgoingsDetailModal"), { ssr: false });
import OutgoingsGapQuickActions from "./OutgoingsGapQuickActions";
import PayableCommissionAlertCard from "./PayableCommissionAlertCard";
import PmaJobModalHost from "../jobs/PmaJobModalHost";
import ProactiveFinancialComparisonTable from "./ProactiveFinancialComparisonTable";
import ProactiveFinancialImpactNote from "./ProactiveFinancialImpactNote";
import ProactiveJobQuickActions from "./ProactiveJobQuickActions";
import RetainerAlertResolutionModal from "../RetainerAlertResolutionModal";
import RetainerChangeSendDatesModal from "../RetainerChangeSendDatesModal";
import RetainerCreditAdjustedAlertCard from "./RetainerCreditAdjustedAlertCard";
import RetainerMoveInvoiceModal from "../RetainerMoveInvoiceModal";
import RetainerSplitInvoiceModal from "../RetainerSplitInvoiceModal";
import Spinner from "../Spinner";
import StaleCarryoverAlertCard from "../cash/StaleCarryoverAlertCard";
import { ToastBottomOffsetReserve } from "../ToastHost";
import TruncatedCode from "../TruncatedCode";
import UnallocatedCreditNoteCard from "./UnallocatedCreditNoteCard";
import UninvoicedRevenueQuickActions from "../UninvoicedRevenueQuickActions";
import UnlinkedCommissionPayeeCard from "./UnlinkedCommissionPayeeCard";
import YeJournalReviewModal from "../expenses/YeJournalReviewModal";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions";
import { classifyRetroactiveOutgoingsYeJournalLink } from "../../utils/yeJournalHelpers";
import { collectAlertExitKeys, getAlertExitState } from "../../utils/alertExitAnimation";
import { getDiscrepancyAlertIdentityKey, getProactiveAlertIdentityKey } from "../../utils/alertIdentityKeys";
import { resolveProactiveJobTypeLabel } from "../../utils/proactiveFinancialImpact";
import { AdminBadge, KNOWN_PROACTIVE_TYPES } from "../AlertSelectionView";

export function AlertSelectionSurfaceSection({ ctx }) {
  const [retainerMoveInvoice, setRetainerMoveInvoice] = React.useState(null);
  const {
    PROACTIVE_TYPE_LABELS,
    acceptError,
    acknowledgeProactiveAlert,
    acknowledgingKey,
    alertPriorityFilter,
    alertSearchQuery,
    alertTypeFilter,
    allClients,
    allClientsMap,
    analyzeNoActionFlag,
    applyQuickAdjustProactivePatch,
    applyingClassification,
    autoLogModalAlert,
    bulkAcknowledgeProactive,
    bulkAlsoIgnoreInInbox,
    bulkCreateTasks,
    bulkIgnore,
    bulkIgnoreReason,
    bulkMode,
    bulkResolveInfo,
    bulkReviewAfterDate,
    bulkSelected,
    bulkSubmitting,
    bulkTaskNote,
    bulkTaskSnoozeDate,
    bulkTaskSnoozeTime,
    classificationMsg,
    clientHasManager,
    clientProactiveAlertsList,
    clientsWithFlags,
    confirmOverrideCrmKey,
    copiedAutoLog,
    crmBlockFeedback,
    crmCorrectionFeedback,
    crmOverrideFeedback,
    closedMonthDateFeedback,
    currentUser,
    deleteExpenseTarget,
    deleteInvoiceTarget,
    exitingAlerts,
    expandedAutoLogAlerts,
    filteredGroupedInfoAlerts,
    filteredGroupedProactiveAlerts,
    filteredVisibleCount,
    freqLabel,
    getAlertNotesForItem,
    getBulkSelectedAlerts,
    getClientInfoForAlert,
    getFlagName,
    getGroupSectionHeader,
    groupedAlerts,
    handleApplyPLClassification,
    handleInfoAlertSnoozed,
    handleMarkNoActionResolved,
    handleOpenSnoozeModal,
    handleOutgoingsDeleted,
    handleOutgoingsMoved,
    handleProactiveAlertSnoozed,
    handleResolveCrmDataCorrection,
    handleResolveCrmOverride,
    handleResolveClosedMonthDateChange,
    handleResolveCrmSyncBlock,
    handleResolveSalaryForecast,
    handleSavePartPaidDate,
    handleTidyJobLayout,
    handleViewJobOrExpense,
    hasActiveAlertFilters,
    infoBulkCreateTasks,
    infoBulkMode,
    infoBulkSelected,
    infoBulkSubmitting,
    infoBulkTaskNote,
    infoBulkTaskSnoozeDate,
    infoBulkTaskSnoozeTime,
    invalidateCachedClientData,
    isAdmin,
    isSingleClientUser,
    loadProactiveAlerts,
    managedClient,
    markPipelineCopied,
    markingOverlapId,
    noActionAnalysis,
    noActionAnalysisLoading,
    onNavCommissions,
    onNavInvoices,
    onNavOutgoings,
    onNavPassThrough,
    openAlertNotesModal,
    openExpenseDetailsFromAlert,
    openInvoiceDetailsFromAlert,
    partPaidDates,
    partPaidMsg,
    presentAlertTypes,
    priorityTierCounts,
    proactiveBulkCreateTasks,
    proactiveBulkMode,
    proactiveBulkSelected,
    proactiveBulkSnooze,
    proactiveBulkSubmitting,
    proactiveBulkTaskNote,
    proactiveBulkTaskSnoozeDate,
    proactiveBulkTaskSnoozeTime,
    pulseUpdatedAlerts,
    refreshTaskCount,
    removeResolvedProactiveAlert,
    renderAlertContent,
    renderNotesPreviewAndButton,
    resolveOutgoingsAlerts,
    resolvedNoActionFlags,
    resolvingCrmBlock,
    resolvingCrmCorrection,
    resolvingCrmOverride,
    resolvingClosedMonthDate,
    resolvingSalaryForecast,
    retainerAlertResolution,
    retainerChangeSendDates,
    retainerSplitInvoice,
    salaryForecastMsg,
    salaryForecastStartDates,
    selectAlert,
    selectedClassifications,
    selectedClient,
    sessionId,
    setAcceptError,
    setActiveNav,
    setAlertPriorityFilter,
    setAlertSearchQuery,
    setAlertTypeFilter,
    setAutoLogModalAlert,
    setBulkAlsoIgnoreInInbox,
    setBulkIgnoreReason,
    setBulkMode,
    setBulkReviewAfterDate,
    setBulkSelected,
    setBulkTaskNote,
    setBulkTaskSnoozeDate,
    setBulkTaskSnoozeTime,
    setConfirmOverrideCrmKey,
    setCopiedAutoLog,
    setDeleteExpenseTarget,
    setDeleteInvoiceTarget,
    setExpandedAutoLogAlerts,
    setInfoBulkMode,
    setInfoBulkSelected,
    setInfoBulkTaskNote,
    setInfoBulkTaskSnoozeDate,
    setInfoBulkTaskSnoozeTime,
    setPartPaidDates,
    setProactiveAlerts,
    setProactiveBulkMode,
    setProactiveBulkSelected,
    setProactiveBulkTaskNote,
    setProactiveBulkTaskSnoozeDate,
    setProactiveBulkTaskSnoozeTime,
    setRetainerAlertResolution,
    setRetainerChangeSendDates,
    setRetainerSplitInvoice,
    setSalaryForecastStartDates,
    setScreen,
    setSelectedClassifications,
    setShowBulkIgnoreModal,
    setShowBulkTaskModal,
    setShowInfoBulkTaskModal,
    setShowProactiveBulkTaskModal,
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
    setViewingJobTarget,
    setViewingOutgoingsTarget,
    setYeJournalModalTarget,
    showBulkIgnoreModal,
    showBulkTaskModal,
    showInfoBulkTaskModal,
    showProactiveBulkTaskModal,
    styles,
    tidyingAlertKey,
    totalVisibleAlertsCount,
    updatedPulseKeys,
    updatingPartPaid,
    viewingExpenseDetails,
    viewingInvoiceDetails,
    viewingJobTarget,
    viewingOutgoingsTarget,
    visibleNoActionAlerts,
    yeJournalModalTarget,
  } = ctx;
  const bulkModalOpen = Boolean(showInfoBulkTaskModal || showProactiveBulkTaskModal || showBulkIgnoreModal || showBulkTaskModal);
  const mobileViewport = useMobileVisualViewport(bulkModalOpen);
  const bulkOverlayStyle = {
    ...styles.modalOverlay,
    ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
    padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
    boxSizing: "border-box",
    overscrollBehavior: "contain",
  };
  const bulkCardStyle = {
    ...styles.modalCard,
    maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
    overflowY: "auto",
    WebkitOverflowScrolling: "touch",
  };
  return (

    <div className="pma-page-container" style={styles.container}>
      <div style={styles.header}>
        <h1 style={styles.title}>{selectedClient.clientName}</h1>
        <p style={styles.subtitle}>{totalVisibleAlertsCount} alert(s)</p>
      </div>

      <div className="alert-selection-card" style={styles.card}>
        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "16px" }}>
          {!managedClient && !isSingleClientUser && (!allClients || allClients.length > 1) && (
            <button className="triage-btn" onClick={() => {
              setAcceptError("");
              setScreen("clientSelection");
            }} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-base, 13px)", whiteSpace: "nowrap" }}>
              ← Back to clients
            </button>
          )}
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
            {!currentUser?.isReadOnly && (isAdmin ? totalVisibleAlertsCount > 1 : (visibleNoActionAlerts.length + clientProactiveAlertsList.length) > 1) && (
              <button className="triage-btn" onClick={() => {
                const next = !(bulkMode || infoBulkMode || proactiveBulkMode);
                if (isAdmin) setBulkMode(next);
                setInfoBulkMode(next);
                setProactiveBulkMode(next);
                setBulkSelected(new Set());
                setInfoBulkSelected(new Set());
                setProactiveBulkSelected(new Set());
              }}
                style={{
                  ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 10px", whiteSpace: "nowrap",
                  ...((bulkMode || infoBulkMode || proactiveBulkMode) ? { background: "#ede9fe", borderColor: "#7c3aed", color: "#5b21b6" } : {})
                }}>
                {(bulkMode || infoBulkMode || proactiveBulkMode) ? "✕ Cancel bulk" : "Bulk actions"}
              </button>
            )}
          </div>
        </div>

        {acceptError && <div style={styles.errorBanner}>{acceptError}</div>}

        {totalVisibleAlertsCount > 1 && (
          <div className="pma-alerts-filter-bar" style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center", marginBottom: "16px", padding: "10px 12px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px" }}>
            <input
              type="text"
              value={alertSearchQuery}
              onChange={(e) => setAlertSearchQuery(e.target.value)}
              placeholder="Search client, job, invoice ref, or keyword..."
              style={{ flex: "1 1 200px", fontSize: "var(--pma-text-sm, 12.5px)", padding: "6px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff" }}
            />
            <div style={{ display: "flex", gap: "5px", flexWrap: "wrap", alignItems: "center" }}>
              {[
                { key: "all", label: "All", count: priorityTierCounts.all, bg: "#e2e8f0", color: "#0f172a" },
                ...ALERT_PRIORITY_TIERS.map((tierKey) => ({
                  key: tierKey,
                  label: ALERT_PRIORITY_META[tierKey].label,
                  count: priorityTierCounts[tierKey] || 0,
                  bg: ALERT_PRIORITY_META[tierKey].bg,
                  color: ALERT_PRIORITY_META[tierKey].color,
                })),
              ].map((pill) => {
                const isActive = alertPriorityFilter === pill.key;
                return (
                  <button
                    key={pill.key}
                    type="button"
                    onClick={() => setAlertPriorityFilter(pill.key)}
                    style={{
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      fontWeight: isActive ? "700" : "500",
                      padding: "4px 9px",
                      borderRadius: "999px",
                      cursor: "pointer",
                      border: `1px solid ${isActive ? pill.color : "#cbd5e1"}`,
                      backgroundColor: isActive ? pill.bg : "#ffffff",
                      color: isActive ? pill.color : "#475569",
                    }}
                  >
                    {pill.label} ({pill.count})
                  </button>
                );
              })}
            </div>
            {presentAlertTypes.length > 1 && (
              <select
                value={alertTypeFilter}
                onChange={(e) => setAlertTypeFilter(e.target.value)}
                style={{ fontSize: "var(--pma-text-sm, 12.5px)", padding: "6px 9px", border: "1px solid #cbd5e1", borderRadius: "6px", backgroundColor: "#ffffff", color: "#334155", maxWidth: "220px" }}
              >
                <option value="all">All alert types</option>
                {presentAlertTypes.map((opt) => (
                  <option key={opt.key} value={opt.key}>{opt.label}</option>
                ))}
              </select>
            )}
            {hasActiveAlertFilters && (
              <button
                type="button"
                onClick={() => {
                  setAlertSearchQuery("");
                  setAlertPriorityFilter("all");
                  setAlertTypeFilter("all");
                }}
                style={{ fontSize: "var(--pma-text-sm, 12px)", background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontWeight: "600" }}
              >
                Clear
              </button>
            )}
          </div>
        )}

        {hasActiveAlertFilters && filteredVisibleCount === 0 && (
          <div style={{ textAlign: "center", padding: "24px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", border: "1px dashed #cbd5e1", borderRadius: "8px", marginBottom: "16px" }}>
            No alerts match the current search or filter criteria.
          </div>
        )}

        {!isAdmin ? (
          <NonAdminAlertListView
            styles={styles}
            sessionId={sessionId}
            groupedAlerts={groupedAlerts}
            groupedInfoAlerts={filteredGroupedInfoAlerts}
            groupedProactiveAlerts={filteredGroupedProactiveAlerts}
            getGroupSectionHeader={getGroupSectionHeader}
            getFlagName={getFlagName}
            PROACTIVE_TYPE_LABELS={PROACTIVE_TYPE_LABELS}
            renderAlertContent={renderAlertContent}
            selectAlert={selectAlert}
            selectedClient={selectedClient}
            setActiveNav={setActiveNav}
            resolvedNoActionFlags={resolvedNoActionFlags}
            noActionAnalysis={noActionAnalysis}
            noActionAnalysisLoading={noActionAnalysisLoading}
            analyzeNoActionFlag={analyzeNoActionFlag}
            handleMarkNoActionResolved={handleMarkNoActionResolved}
            openCreateTaskModal={handleOpenSnoozeModal}
            openSnoozeModal={handleOpenSnoozeModal}
            openAlertNotesModal={openAlertNotesModal}
            getAlertNotesForItem={getAlertNotesForItem}
            clientsWithFlags={clientsWithFlags}
            allClientsMap={allClientsMap}
            allClients={allClients}
            managedClient={managedClient}
            setRetainerAlertResolution={setRetainerAlertResolution}
            setRetainerMoveInvoice={setRetainerMoveInvoice}
            setRetainerSplitInvoice={setRetainerSplitInvoice}
            setRetainerChangeSendDates={setRetainerChangeSendDates}
            acknowledgeProactiveAlert={acknowledgeProactiveAlert}
            onRemoveResolvedProactiveAlert={removeResolvedProactiveAlert}
            onUpdateProactiveAlert={applyQuickAdjustProactivePatch}
            acknowledgingKey={acknowledgingKey}
            exitingAlerts={exitingAlerts}
            updatedPulseKeys={updatedPulseKeys}
            onPulseUpdatedAlert={pulseUpdatedAlerts}
            onNavInvoices={onNavInvoices}
            onNavOutgoings={onNavOutgoings}
            onNavPassThrough={onNavPassThrough}
            onNavCommissions={onNavCommissions}
            freqLabel={freqLabel}
            totalVisibleAlertsCount={totalVisibleAlertsCount}
            onViewJob={handleViewJobOrExpense}
            onViewInvoiceDetails={openInvoiceDetailsFromAlert}
            onViewExpenseDetails={openExpenseDetailsFromAlert}
            onDeleteInvoice={setDeleteInvoiceTarget}
            onDeleteExpense={setDeleteExpenseTarget}
            onReviewYeJournals={setYeJournalModalTarget}
            proactiveBulkMode={proactiveBulkMode}
            proactiveBulkSelected={proactiveBulkSelected}
            setProactiveBulkSelected={setProactiveBulkSelected}
            proactiveBulkSubmitting={proactiveBulkSubmitting}
            bulkAcknowledgeProactive={bulkAcknowledgeProactive}
            proactiveBulkSnooze={proactiveBulkSnooze}
            onOpenProactiveBulkTaskModal={() => setShowProactiveBulkTaskModal(true)}
            refreshTaskCount={refreshTaskCount}
            onSnoozeInfoAlert={handleInfoAlertSnoozed}
            onSnoozeProactiveAlert={handleProactiveAlertSnoozed}
          />
        ) : (
          <>
            {/* Actionable Alerts Section */}
            {Object.keys(groupedAlerts).length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                <div>
                  {Object.keys(groupedAlerts).map((type) => {
                    const groupAlerts = groupedAlerts[type];
                    const isInvoiceType = type === "invoiceDashboardDiscr";
                    const drafts = isInvoiceType
                      ? groupAlerts.filter(a => (a.summary?.status || "").toLowerCase() === "draft")
                          .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0))
                      : [];
                    const nonDrafts = isInvoiceType
                      ? groupAlerts.filter(a => (a.summary?.status || "").toLowerCase() !== "draft")
                          .sort((a, b) => parseInt(a.summary?.invoiceNo || 0) - parseInt(b.summary?.invoiceNo || 0))
                      : [];
                    const orderedGroupAlerts = isInvoiceType ? [...nonDrafts, ...drafts] : groupAlerts;
                    const groupKeys = orderedGroupAlerts.map((alert, idx) => getDiscrepancyAlertIdentityKey(alert, idx));
                    const allSelected = groupKeys.every(k => bulkSelected.has(k));
                    const anySelected = groupKeys.some(k => bulkSelected.has(k));
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "10px" }}>
                          <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: 0, display: "flex", alignItems: "center" }}>
                            <span>{getGroupSectionHeader(type, groupAlerts)}</span>
                            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                          </h3>
                          {bulkMode && groupAlerts.length > 1 && (
                            <button className="triage-btn" onClick={() => {
                              const newSel = new Set(bulkSelected);
                              if (allSelected) { groupKeys.forEach(k => newSel.delete(k)); }
                              else { groupKeys.forEach(k => newSel.add(k)); }
                              setBulkSelected(newSel);
                            }} style={{
                              ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "3px 8px",
                              ...(anySelected && !allSelected ? { background: "#eef4ff", borderColor: "#93c5fd", color: "#1d4ed8" } : {})
                            }}>
                              {allSelected ? "Deselect all" : anySelected ? `− Select remaining (${groupKeys.length - groupKeys.filter(k => bulkSelected.has(k)).length})` : "Select all"}
                            </button>
                          )}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-8px" }}>
                          {(() => {
                            if (isInvoiceType) {
                              const renderGroup = (alerts, label, globalOffset) => alerts.length === 0 ? null : (
                                <div key={label} style={{ marginBottom: "16px", width: "100%", minWidth: 0, maxWidth: "100%" }}>
                                  <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#888", textTransform: "uppercase", letterSpacing: "0.05em", padding: "6px 0 6px" }}>{label}</div>
                                  <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-10px", width: "100%", minWidth: 0, maxWidth: "100%" }}>
                                    {alerts.map((alert, localIdx) => {
                                      const selKey = getDiscrepancyAlertIdentityKey(alert, globalOffset + localIdx);
                                      const isChecked = bulkSelected.has(selKey);
                                      const exitState = getAlertExitState(exitingAlerts, alert, selKey);

                                      return (
                                        <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={10}>
                                          {({ badge, cardExitStyle, cardClassName }) =>
                                            bulkMode ? (
                                              <div
                                                className={cardClassName}
                                                onClick={() => {
                                                  const newSel = new Set(bulkSelected);
                                                  if (isChecked) newSel.delete(selKey); else newSel.add(selKey);
                                                  setBulkSelected(newSel);
                                                }}
                                                style={{ display: "flex", alignItems: "flex-start", gap: "12px", padding: "14px 16px", border: `1px solid ${isChecked ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", cursor: "pointer", backgroundColor: isChecked ? "#ede9fe" : "#fff", fontSize: "var(--pma-text-base, 13px)", width: "100%", boxSizing: "border-box", ...cardExitStyle }}
                                              >
                                                <input type="checkbox" checked={isChecked} onChange={() => { }} style={{ marginTop: "3px", accentColor: "#7c3aed", flexShrink: 0 }} />
                                                <div style={{ flex: 1, minWidth: 0 }}>{renderAlertContent(alert)}</div>
                                                {badge}
                                              </div>
                                            ) : (
                                              <button
                                                className={`triage-btn pma-alert-card ${cardClassName}`}
                                                onClick={() => selectAlert(alert)}
                                                style={{ ...styles.optionButton, display: "block", width: "100%", boxSizing: "border-box", textAlign: "left", padding: "14px 16px", border: "1px solid #cbd5e1", borderRadius: "8px", cursor: "pointer", backgroundColor: "#fff", fontSize: "var(--pma-text-base, 13px)", transition: "all 0.2s", ...cardExitStyle }}
                                                onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                                                onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                                              >
                                                {renderAlertContent(alert)}
                                                {badge}
                                              </button>
                                            )
                                          }
                                        </AnimatedAlertExitWrapper>
                                      );
                                    })}
                                  </div>
                                </div>
                              );

                              return (
                                <div>
                                  {renderGroup(nonDrafts, "Sent / non-draft", 0)}
                                  {renderGroup(drafts, "Draft", nonDrafts.length)}
                                  {selectedClient && (
                                    <div style={{ display: "flex", justifyContent: "flex-start", marginTop: "8px" }}>
                                      <button className="triage-btn"
                                        onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                                        style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}>
                                        Assign invoices
                                      </button>
                                    </div>
                                  )}
                                </div>
                              );
                            }
                            const isContractorExpenseGroup = type === "contractorsDashboardDiscr" || type === "expenseDashboardDiscr";
                            const isPassThroughExpenseGroup = type === "passThroughDashboardDiscr";
                            const alertBtns = groupAlerts.map((alert, idx) => {
                              const selKey = getDiscrepancyAlertIdentityKey(alert, idx);
                              const isChecked = bulkSelected.has(selKey);
                              const exitState = getAlertExitState(exitingAlerts, alert, selKey);

                              return (
                                <AnimatedAlertExitWrapper key={selKey} exitState={exitState} gapPx={8}>
                                  {({ badge, cardExitStyle, cardClassName }) =>
                                    bulkMode ? (
                                      <div
                                        className={cardClassName}
                                        onClick={() => {
                                          const newSel = new Set(bulkSelected);
                                          if (isChecked) newSel.delete(selKey); else newSel.add(selKey);
                                          setBulkSelected(newSel);
                                        }}
                                        style={{ display: "flex", alignItems: "flex-start", gap: "12px", padding: "14px 16px", border: `1px solid ${isChecked ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", cursor: "pointer", backgroundColor: isChecked ? "#ede9fe" : "#fff", fontSize: "var(--pma-text-base, 13px)", width: "100%", boxSizing: "border-box", ...cardExitStyle }}
                                      >
                                        <input type="checkbox" checked={isChecked} onChange={() => { }} style={{ marginTop: "3px", accentColor: "#7c3aed", flexShrink: 0 }} />
                                        <div style={{ flex: 1, minWidth: 0 }}>{renderAlertContent(alert)}</div>
                                        {badge}
                                      </div>
                                    ) : (
                                      <button
                                        className={`triage-btn pma-alert-card ${cardClassName}`}
                                        onClick={() => selectAlert(alert)}
                                        style={{ ...styles.optionButton, display: "block", width: "100%", boxSizing: "border-box", textAlign: "left", padding: "14px 16px", border: "1px solid #cbd5e1", borderRadius: "8px", cursor: "pointer", backgroundColor: "#fff", fontSize: "var(--pma-text-base, 13px)", transition: "all 0.2s", ...cardExitStyle }}
                                        onMouseEnter={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#f8fafc"; e.currentTarget.style.borderColor = "#2563eb"; } }}
                                        onMouseLeave={(e) => { if (!exitState) { e.currentTarget.style.backgroundColor = "#fff"; e.currentTarget.style.borderColor = "#cbd5e1"; } }}
                                      >
                                        {renderAlertContent(alert)}
                                        {badge}
                                      </button>
                                    )
                                  }
                                </AnimatedAlertExitWrapper>
                              );
                            });
                            const isInvoiceGroup = type === "invoiceDashboardDiscr";
                            const finalBtns = isContractorExpenseGroup && selectedClient
                              ? [...alertBtns, (
                                <div key="assign-btn-exp" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                  <button className="triage-btn"
                                    onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient) : setActiveNav("outgoings")}
                                    style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}>
                                    Assign contractor costs
                                  </button>
                                </div>
                              )]
                              : isPassThroughExpenseGroup && selectedClient
                                ? [...alertBtns, (
                                  <div key="assign-btn-passthrough" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                    <button className="triage-btn"
                                      onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient) : setActiveNav("passthrough")}
                                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#059669", borderColor: "#6ee7b7" }}>
                                      Assign pass-through costs
                                    </button>
                                  </div>
                                )]
                                : isInvoiceGroup && selectedClient
                                  ? [...alertBtns, (
                                    <div key="assign-btn-inv" style={{ display: "flex", justifyContent: "flex-start", marginTop: "4px" }}>
                                      <button className="triage-btn"
                                        onClick={() => onNavInvoices ? onNavInvoices(selectedClient) : setActiveNav("invoices")}
                                        style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 14px", color: "#ea580c", borderColor: "#fdba74" }}>
                                        Assign invoices
                                      </button>
                                    </div>
                                  )]
                                  : alertBtns;

                            return finalBtns;
                          })()}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Actionable */}
                {bulkMode && bulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-actionable" heightPx={66} />
                    <span style={{ fontSize: "var(--pma-text-base, 13px)", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={() => setShowBulkIgnoreModal(true)}
                      style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "6px 12px", color: "#dc2626", borderColor: "#fca5a5" }}>
                      Ignore selected
                    </button>
                    <button className="triage-btn" onClick={() => setShowBulkTaskModal(true)}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer"
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}

            {visibleNoActionAlerts.length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                {infoBulkMode && visibleNoActionAlerts.length > 0 && (() => {
                  const allKeys = visibleNoActionAlerts.map(a => a.fingerprintHash || `${a.flagType}-${a.flagDetail || ""}`);
                  const allSelected = allKeys.every(k => infoBulkSelected.has(k));
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      <button className="triage-btn" onClick={() => {
                        setInfoBulkSelected(allSelected ? new Set() : new Set(allKeys));
                      }} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "4px 10px" }}>
                        {allSelected ? "Deselect all" : "Select all"}
                      </button>
                    </div>
                  );
                })()}

                <div>
                  {Object.keys(filteredGroupedInfoAlerts).map(type => {
                    const groupAlerts = filteredGroupedInfoAlerts[type];
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: "0 0 10px 0", display: "flex", alignItems: "center" }}>
                          <span>{getFlagName(type)}</span>
                          {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                        </h3>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-12px" }}>
                          {groupAlerts.map((na) => {
                            const alertId = na.fingerprintHash || `${na.flagType}-${na.flagDetail || ""}`;
                            const isResolved = resolvedNoActionFlags.has(alertId);
                            const isRichFlag = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "retainerInvoicesCreated", "retainerInvoicesDeleted", "crmCopiedConfDelete", "invoiceStaleUnsentChanges"].includes(na.flagType);
                            const rawAnalysis = noActionAnalysis[alertId] || na.analysisResult;
                            const isLoading = noActionAnalysisLoading[alertId];
                            const displayedResults = filterAnalysisResultsForAlert(rawAnalysis?.results, na.flagDetail);
                            const analysisBanner = getNoActionAnalysisBanner(na.flagType, displayedResults, rawAnalysis, isAdmin);
                            const overallOk = analysisBanner.overallOk;
                            const analysis = rawAnalysis ? { ...rawAnalysis, results: displayedResults, overallOk } : null;

                            const cName = na.clientName || selectedClient?.clientName;
                            const clientInfo = getClientInfoForAlert(na, cName);
                            const parsed = parseInfoAlertDetail(na.flagType, na.flagDetail);
                            const primaryResult = displayedResults[0] || null;
                            const { client: displayClient, job: displayJob } = resolveInfoAlertClientJob(parsed, primaryResult);
                            const displayProjectCode = parsed.projectCode || primaryResult?.projectCode || "";
                            const displayJobType = parsed.jobType || primaryResult?.jobType || "";
                            const displayInvoiceAmount = parsed.invoiceAmount || primaryResult?.invoiceAmount || "";
                            const displayRevenue = parsed.revenue || primaryResult?.revenue || "";
                            const displayDirectCosts = parsed.directCosts || primaryResult?.directCosts || "";
                            const displayStartDate = parsed.startDate || primaryResult?.startDate || "";
                            const rawDisplayEndDate = parsed.endDate || primaryResult?.endDate || "";
                            const displayEndDate = rawDisplayEndDate ? formatJobEndDateDisplay(rawDisplayEndDate, rawDisplayEndDate) : "";
                            const isBulkSelected = infoBulkSelected.has(alertId);

                            const cardTitle = getInfoCardTitle(na, parsed, getFlagName, isAdmin);

                            const exitState = getAlertExitState(exitingAlerts, na, alertId);
                            const isExiting = Boolean(exitState);
                            return (
                              <AnimatedAlertExitWrapper key={alertId} exitState={exitState} gapPx={12}>
                                {({ badge, cardExitStyle, cardClassName }) => (
                                  <div className={`pma-alert-card ${cardClassName}`} style={{
                                    padding: "14px 16px",
                                    borderRadius: "8px",
                                    border: infoBulkMode && isBulkSelected ? "1px solid #7c3aed" : "1px solid #cbd5e1",
                                    background: infoBulkMode && isBulkSelected ? "#ede9fe" : "#ffffff",
                                    display: "flex",
                                    flexDirection: "column",
                                    gap: "4px",
                                    boxSizing: "border-box",
                                    width: "100%",
                                    transition: "background-color 200ms ease, border-color 200ms ease",
                                    ...cardExitStyle,
                                  }}>
                                    {badge}
                                    <div className="pma-alert-card-title" style={{
                                      fontWeight: "600",
                                      fontSize: "var(--pma-text-md, 14px)",
                                      color: "#0f172a",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "space-between",
                                      flexWrap: "wrap",
                                      gap: "8px",
                                      minWidth: 0,
                                      overflowWrap: "anywhere",
                                    }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", minWidth: 0, overflowWrap: "anywhere" }}>
                                        {infoBulkMode && (
                                          <input type="checkbox" checked={isBulkSelected} onChange={() => {
                                            setInfoBulkSelected(prev => {
                                              const next = new Set(prev);
                                              if (next.has(alertId)) next.delete(alertId); else next.add(alertId);
                                              return next;
                                            });
                                          }} style={{ accentColor: "#7c3aed", cursor: "pointer", flexShrink: 0 }} />
                                        )}
                                        <span>{cardTitle}</span>
                                        {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(na.flagType) && <AdminBadge show={clientHasManager} />}
                                      </div>
                                    </div>

                                    <div style={{
                                      fontSize: "var(--pma-text-sm, 12px)",
                                      color: "#555",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "2px",
                                      marginTop: "2px",
                                    }}>
                                      {parsed.tab && na.flagType !== "crmCopiedConfChecked" && na.flagType !== "invoiceStaleUnsentChanges" && (
                                        <div><strong>Section:</strong> {parsed.tab === "Confirmed" ? "Confirmed jobs" : parsed.tab === "Pipeline" ? "Pipeline jobs" : parsed.tab}</div>
                                      )}
                                      {parsed.month && <div><strong>Month:</strong> {parsed.month}</div>}
                                      {displayClient && <div><strong>End client:</strong> {displayClient}</div>}
                                      {parsed.contractor && <div><strong>{parsed.tab === "Outgoings" ? "Vendor:" : "Contractor:"}</strong> {parsed.contractor}</div>}
                                      {displayJob && <div><strong>Job:</strong> {displayJob}{displayProjectCode ? ` [${displayProjectCode}]` : ""}</div>}
                                      {!displayJob && displayProjectCode && <div><strong>Project code:</strong> {displayProjectCode}</div>}
                                      {displayJobType && <div><strong>Job type:</strong> {displayJobType}</div>}
                                      {displayInvoiceAmount && <div><strong>Invoice amount:</strong> {displayInvoiceAmount}</div>}
                                      {displayRevenue && <div><strong>Revenue:</strong> {displayRevenue}</div>}
                                      {displayDirectCosts && <div><strong>Direct costs:</strong> {displayDirectCosts}</div>}
                                      {displayStartDate && <div><strong>Start date:</strong> {displayStartDate}</div>}
                                      {displayEndDate && <div><strong>End date:</strong> {displayEndDate}</div>}
                                      {parsed.amount && <div><strong>Amount:</strong> {parsed.amount}</div>}
                                      {parsed.changes && parsed.changes.length > 0 && (
                                        <div style={{ marginTop: "3px" }}>
                                          <strong style={{ display: "block", marginBottom: "3px" }}>Date updates:</strong>
                                          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                                            {parsed.changes.map((ch, ci) => (
                                              <span key={ci} style={{
                                                padding: "2px 7px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600",
                                                background: "#f1f5f9",
                                                color: "#334155",
                                                border: "1px solid #cbd5e1",
                                              }}>
                                                {ch.label}
                                              </span>
                                            ))}
                                          </div>
                                        </div>
                                      )}
                                      {parsed.rawText && (
                                        <div style={{ marginTop: "2px", color: "#666", lineHeight: "1.4" }}>
                                          {sanitizeSpreadsheetTerms(parsed.rawText)}
                                        </div>
                                      )}
                                    </div>

                                    {analysis && !isLoading && (
                                      <div style={{ marginTop: "2px" }}>
                                        <div style={{
                                          padding: "6px 10px", borderRadius: "4px", marginBottom: "8px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600",
                                          background: analysisBanner.bg, color: analysisBanner.color,
                                          border: `1px solid ${analysisBanner.border}`
                                        }}>
                                          {analysisBanner.text}
                                        </div>
                                        {(analysis.results || []).map((r, ri) => (
                                          <div key={ri} style={{
                                            marginBottom: "8px", padding: "8px 10px", borderRadius: "4px",
                                            border: `1px solid ${r.status === "ok" ? "#c8e6c9" : r.status === "issue" ? "#ffccbc" : r.status === "awaiting_action" ? "#bfdbfe" : "#e0e0e0"}`,
                                            background: "#ffffff",
                                          }}>
                                            {(r.jobName || r.projectCode || r.contractor) && (
                                              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#333", marginBottom: "4px" }}>
                                                {r.clientName && <span style={{ fontWeight: "400", color: "#666" }}>{r.clientName} - </span>}
                                                {r.contractor && !r.jobName && <span style={{ fontWeight: "600", color: "#333" }}>{r.contractor}</span>}
                                                {r.jobName || r.projectCode}
                                                {r.projectCode && r.jobName && <TruncatedCode code={r.projectCode} />}
                                                {r.periodLabel && <span style={{ fontWeight: "400", color: "#666", marginLeft: "6px" }}> - {r.periodLabel}</span>}
                                              </div>
                                            )}
                                            {r.message && (!r.checks || r.checks.length === 0) && (
                                              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666" }}>{r.message}</div>
                                            )}
                                            {(r.checks || []).map((chk, ci) => (
                                              <div key={ci} style={{ fontSize: "var(--pma-text-sm, 12px)", color: chk.awaiting ? "#1e40af" : chk.ok ? "#2e7d32" : "#c62828", marginTop: "2px" }}>
                                                {(() => {
                                                  const parts = [];
                                                  const re = /\(([^)]{17,})\)/g;
                                                  let last = 0, m;
                                                  const msg = chk.message || "";
                                                  while ((m = re.exec(msg)) !== null) {
                                                    if (m.index > last) parts.push(msg.slice(last, m.index));
                                                    parts.push(<TruncatedCode key={m.index} code={m[1]} />);
                                                    last = m.index + m[0].length;
                                                  }
                                                  if (last < msg.length) parts.push(msg.slice(last));
                                                  return parts.length > 1 ? parts : msg;
                                                })()}
                                              </div>
                                            ))}
                                          </div>
                                        ))}
                                      </div>
                                    )}
                                    {analysis && !analysis.success && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c62828", marginTop: "4px" }}>Error: {analysis.error}</div>
                                    )}

                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginTop: "6px" }}>
                                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#888" }}>
                                        {na.firstSeen ? `First seen: ${formatSeenTimestamp(na.firstSeen)}` : ""}
                                        {na.firstSeen && na.lastSeen ? " · " : ""}
                                        {na.lastSeen ? `Last seen: ${formatSeenTimestamp(na.lastSeen)}` : ""}
                                      </div>
                                      <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
                                        {(() => {
                                          const jobTarget = getAlertJobTarget(analysis ? { ...na, analysisResult: analysis } : na, true, clientInfo);
                                          if (!jobTarget) return null;
                                          return (
                                            <button
                                              className="triage-btn"
                                              onClick={() => handleViewJobOrExpense(jobTarget)}
                                              style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                              title={jobTarget.isOutgoings ? "View Outgoings expense details" : "View and edit job details in pop-up"}
                                            >
                                              {jobTarget.isOutgoings ? "View expense" : "View job"}
                                            </button>
                                          );
                                        })()}
                                        {isRichFlag && !analysis && !isLoading && (
                                          <button className="triage-btn"
                                            onClick={() => analyzeNoActionFlag(na)}
                                            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                                          >
                                            Analyse
                                          </button>
                                        )}
                                        {isRichFlag && isLoading && (
                                          <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#888", padding: "4px 12px", display: "inline-flex", alignItems: "center", gap: "6px" }}><Spinner size={12} />Analysing…</span>
                                        )}
                                        {isRichFlag && analysis && !isLoading && (
                                          <button className="triage-btn"
                                            onClick={() => analyzeNoActionFlag(na)}
                                            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "4px 8px" }}
                                          >
                                            ↻ Re-run
                                          </button>
                                        )}
                                        <AlertSnoozeMenu
                                          alert={na}
                                          isProactive={false}
                                          isInfo={true}
                                          sessionId={sessionId}
                                          isReadOnly={Boolean(currentUser?.isReadOnly)}
                                          refreshTaskCount={refreshTaskCount}
                                          exitState={exitState}
                                          onSnoozed={(_a, data, preset) => handleInfoAlertSnoozed(na, data, preset)}
                                          onCustomTask={() => handleOpenSnoozeModal(na, false, true)}
                                          buttonStyle={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                                        />
                                        {renderNotesPreviewAndButton(na, false, true, false)}
                                        <button className="triage-btn no-click-spinner"
                                          onClick={() => handleMarkNoActionResolved(na)}
                                          disabled={isExiting}
                                          style={{
                                            ...styles.buttonSecondary,
                                            fontSize: "var(--pma-text-sm, 12px)",
                                            padding: "4px 12px",
                                            ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {})
                                          }}
                                        >
                                          {exitState?.kind === "acknowledged" ? "✓ Acknowledged" : "✓ Acknowledge"}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </AnimatedAlertExitWrapper>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Info */}
                {infoBulkMode && infoBulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-info" heightPx={66} />
                    <span style={{ fontSize: "var(--pma-text-base, 13px)", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {infoBulkSelected.size} alert{infoBulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={bulkResolveInfo} disabled={infoBulkSubmitting}
                      style={{
                        background: "#f5f3ff", color: "#7c3aed", border: "1px solid #c4b5fd", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: infoBulkSubmitting ? 0.5 : 1
                      }}>
                      {infoBulkSubmitting ? <><Spinner />Acknowledging...</> : `✓ Acknowledge (${infoBulkSelected.size})`}
                    </button>
                    <button className="triage-btn" onClick={() => setShowInfoBulkTaskModal(true)} disabled={infoBulkSubmitting}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: infoBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}

            {/* Info bulk snooze modal */}
            {showInfoBulkTaskModal && (
              <div style={bulkOverlayStyle} onClick={e => { if (e.target === e.currentTarget && !infoBulkSubmitting) setShowInfoBulkTaskModal(false); }}>
                <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={bulkCardStyle}>
                  <h3 style={styles.modalTitle}>Snooze {infoBulkSelected.size} alert{infoBulkSelected.size !== 1 ? "s" : ""}</h3>
                  <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
                  <textarea value={infoBulkTaskNote} onChange={e => setInfoBulkTaskNote(e.target.value)}
                    placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
                  <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                    <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                    <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                      <DateInput outputFormat="iso" value={infoBulkTaskSnoozeDate}
                        min={new Date().toISOString().split("T")[0]}
                        onChange={e => setInfoBulkTaskSnoozeDate(e.target.value)}
                        style={{ width: "auto", fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                      {infoBulkTaskSnoozeDate && (
                        <input type="time" value={infoBulkTaskSnoozeTime}
                          onChange={e => setInfoBulkTaskSnoozeTime(e.target.value)}
                          style={{ fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                      )}
                    </div>
                    {infoBulkTaskSnoozeDate && (
                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "6px" }}>
                        Alerts will be snoozed until {new Date(`${infoBulkTaskSnoozeDate}T${infoBulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                      </div>
                    )}
                  </div>
                  <div style={styles.modalButtons}>
                    <button className="triage-btn" disabled={infoBulkSubmitting} onClick={() => setShowInfoBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                    <button className="triage-btn" onClick={infoBulkCreateTasks} disabled={infoBulkSubmitting || !infoBulkTaskSnoozeDate}
                      style={{
                        background: "#d97706", color: "white", border: "none",
                        borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "var(--pma-text-base, 13px)",
                        cursor: infoBulkSubmitting || !infoBulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: infoBulkSubmitting || !infoBulkTaskSnoozeDate ? 0.5 : 1
                      }}>
                      {infoBulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${infoBulkSelected.size} alert${infoBulkSelected.size !== 1 ? "s" : ""}`}
                    </button>
                  </div>
                </div>
              </div>
            )}

            {clientProactiveAlertsList.length > 0 && (
              <div style={{ marginBottom: "24px" }}>
                {proactiveBulkMode && clientProactiveAlertsList.length > 0 && (() => {
                  const allKeys = clientProactiveAlertsList.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
                  const allSelected = allKeys.length > 0 && allKeys.every(k => proactiveBulkSelected.has(k));
                  return (
                    <div style={{ marginBottom: "16px" }}>
                      <button className="triage-btn" onClick={() => {
                        setProactiveBulkSelected(allSelected ? new Set() : new Set(allKeys));
                      }} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "4px 10px" }}>
                        {allSelected ? "Deselect all" : "Select all"}
                      </button>
                    </div>
                  );
                })()}

                <div>
                  {Object.keys(filteredGroupedProactiveAlerts).map(type => {
                    const groupAlerts = filteredGroupedProactiveAlerts[type];
                    const groupKeys = groupAlerts.map(a => getProactiveAlertBulkKey(a)).filter(Boolean);
                    const allGroupSelected = groupKeys.length > 0 && groupKeys.every(k => proactiveBulkSelected.has(k));
                    return (
                      <div key={type} style={{ marginBottom: "20px" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", margin: "0 0 10px 0" }}>
                          <h3 style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "bold", color: "#1976d2", margin: 0, display: "flex", alignItems: "center" }}>
                            <span>{PROACTIVE_TYPE_LABELS[type] || type || "Proactive alert"}</span>
                            {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(type) && <AdminBadge show={clientHasManager} />}
                          </h3>
                          {proactiveBulkMode && groupKeys.length > 0 && (
                            <button
                              type="button"
                              className="triage-btn"
                              onClick={() => {
                                setProactiveBulkSelected(prev => {
                                  const next = new Set(prev);
                                  if (allGroupSelected) {
                                    groupKeys.forEach(k => next.delete(k));
                                  } else {
                                    groupKeys.forEach(k => next.add(k));
                                  }
                                  return next;
                                });
                              }}
                              style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-xs, 11px)", padding: "3px 10px", whiteSpace: "nowrap" }}
                            >
                              {allGroupSelected ? "Deselect group" : "Select group"}
                            </button>
                          )}
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: 0, marginBottom: "-12px" }}>
                          {groupAlerts.map((alert, idx) => {
                            const m = alert.metadata || {};
                            const cardKey = getProactiveAlertIdentityKey(alert, idx);
                            const exitState = getAlertExitState(exitingAlerts, alert, cardKey);
                            const isExiting = Boolean(exitState);
                            const isPulseUpdated = collectAlertExitKeys(alert).some(k => updatedPulseKeys.has(k));
                            const bulkKey = getProactiveAlertBulkKey(alert);
                            const isBulkSelected = Boolean(bulkKey) && proactiveBulkSelected.has(bulkKey);
                            return (
                              <AnimatedAlertExitWrapper key={cardKey} exitState={exitState} gapPx={12} pulseHighlight={isPulseUpdated}>
                                {({ badge, cardExitStyle, cardClassName }) => (
                                  <div className={`pma-alert-card ${cardClassName}`} style={{ border: `1px solid ${proactiveBulkMode && isBulkSelected ? "#7c3aed" : "#cbd5e1"}`, borderRadius: "8px", padding: "14px 16px", backgroundColor: proactiveBulkMode && isBulkSelected ? "#ede9fe" : "#ffffff", boxSizing: "border-box", width: "100%", display: "flex", flexDirection: "column", gap: "4px", transition: "background-color 200ms ease, border-color 200ms ease", ...cardExitStyle }}>
                                    {badge}
                                    {proactiveBulkMode && (
                                      <label style={{ display: "flex", alignItems: "center", gap: "8px", marginBottom: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#5b21b6" }}>
                                        <input type="checkbox" checked={isBulkSelected} onChange={() => {
                                          setProactiveBulkSelected(prev => {
                                            const next = new Set(prev);
                                            if (isBulkSelected) next.delete(bulkKey); else if (bulkKey) next.add(bulkKey);
                                            return next;
                                          });
                                        }} style={{ accentColor: "#7c3aed", cursor: "pointer" }} />
                                        Select for bulk action
                                      </label>
                                    )}
                                    <div className="pma-alert-card-title" style={{ fontWeight: "600", fontSize: "var(--pma-text-md, 14px)", color: "#0f172a", marginBottom: "2px", display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", minWidth: 0, overflowWrap: "anywhere", wordBreak: "break-word" }}>
                                      <span>{getProactiveCardTitle(alert, isAdmin)}</span>
                                      {isAdmin && clientHasManager && ADMIN_ONLY_ALERT_TYPES.has(alert.alertType) && <AdminBadge show={clientHasManager} />}
                                    </div>
                                    {alert.alertType === "retainer_invoice" && (() => {
                                      const confirmedRow = m.confirmedRow || alert.confirmedRow;
                                      const jobName = m.jobName || alert.jobName;
                                      const endClientName = m.endClientName || alert.endClientName;
                                      const revenue = m.revenue || alert.revenue;
                                      const startDate = m.startDate || alert.startDate;
                                      const endDate = m.endDate || alert.endDate;
                                      const frequencyDays = m.frequencyDays || alert.frequencyDays;
                                      const lastInvoiceDate = m.lastInvoiceDate || alert.lastInvoiceDate;
                                      const expectedByDate = m.expectedByDate || alert.expectedByDate;
                                      const possibleMatchInvoiceNo = m.possibleMatchInvoiceNo || alert.possibleMatchInvoiceNo;
                                      const possibleMatchAmount = m.possibleMatchAmount || alert.possibleMatchAmount;
                                      const possibleMatchSentDate = m.possibleMatchSentDate || alert.possibleMatchSentDate;
                                      const possibleMatchConfidence = m.possibleMatchConfidence || alert.possibleMatchConfidence;
                                      const possibleMatchConfirmedRow = m.possibleMatchConfirmedRow || alert.possibleMatchConfirmedRow;
                                      const possibleMatchStatus = m.possibleMatchStatus || alert.possibleMatchStatus;
                                      const effectiveMatchCase = m.possibleMatchCase || alert.possibleMatchCase || (
                                        possibleMatchInvoiceNo
                                          ? ((possibleMatchAmount && revenue && Math.abs(parseFloat(possibleMatchAmount || 0) - parseFloat(revenue || 0)) > 0.01) ? "changed" : (possibleMatchStatus && !["sent", "paid"].includes(String(possibleMatchStatus).toLowerCase()) ? "draft" : "matches"))
                                          : ""
                                      );
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {endClientName && <div><strong>End client:</strong> {endClientName}</div>}
                                          {jobName && <div><strong>Job:</strong> {jobName}</div>}
                                          {revenue && <div><strong>Monthly revenue:</strong> {revenue}</div>}
                                          {startDate && <div><strong>Contract period:</strong> {startDate} → {formatJobEndDateDisplay(endDate, endDate)}</div>}
                                          {frequencyDays && <div><strong>Invoice frequency:</strong> {freqLabel(frequencyDays)} (every ~{frequencyDays} days)</div>}
                                          {lastInvoiceDate && <div><strong>Last invoice sent:</strong> {lastInvoiceDate}</div>}
                                          {expectedByDate && <div><strong>Next expected by:</strong> {expectedByDate}</div>}
                                          {possibleMatchInvoiceNo && (
                                            <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
                                              {effectiveMatchCase === "changed" && (
                                                <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }}>
                                                  Possible retainer change - {possibleMatchConfidence === "high" ? "high" : "medium"} confidence
                                                </div>
                                              )}
                                              {effectiveMatchCase === "draft" && (
                                                <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd" }}>
                                                  Draft invoice found nearby
                                                </div>
                                              )}
                                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                <span><strong>{effectiveMatchCase === "draft" ? "DRAFT invoice found:" : "Invoice found:"}</strong> #{possibleMatchInvoiceNo} for £{parseFloat(possibleMatchAmount || 0).toFixed(2)}, sent {possibleMatchSentDate}</span>
                                                <button
                                                  type="button"
                                                  onClick={() => openInvoiceDetailsFromAlert(alert, possibleMatchInvoiceNo, {
                                                    client: endClientName,
                                                    jobName,
                                                    amount: parseFloat(possibleMatchAmount || 0) || 0,
                                                    sentDate: possibleMatchSentDate || "",
                                                    status: effectiveMatchCase === "draft" ? "Draft" : "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              </div>
                                              <div>{possibleMatchConfirmedRow ? <>Already attached to a confirmed job in Pulse</> : <>Not yet attached to any confirmed job in Pulse</>}</div>
                                              {effectiveMatchCase === "changed" && <div style={{ marginTop: "4px" }}>This may mean the retainer value has changed.</div>}
                                              {effectiveMatchCase === "matches" && <div style={{ marginTop: "4px" }}>Matches the expected retainer amount.</div>}
                                              {effectiveMatchCase === "draft" && <div style={{ marginTop: "4px" }}>It likely just needs sending.</div>}
                                            </div>
                                          )}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(confirmedRow || jobName) && (
                                            <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                                              {possibleMatchInvoiceNo ? (
                                                <>
                                                  <button className="triage-btn" onClick={() => {
                                                    const clientInfo = getClientInfoForAlert(alert);
                                                    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                    const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                    setRetainerMoveInvoice({
                                                      alertMeta: {
                                                        ...alert,
                                                        ...m,
                                                        confirmedRow,
                                                        jobName,
                                                        endClientName,
                                                        lastInvoiceDate,
                                                        expectedByDate,
                                                        possibleMatchSentDate,
                                                        possibleMatchAmount,
                                                        possibleMatchInvoiceNo,
                                                        possibleMatchVatAmount: m.possibleMatchVatAmount || alert.possibleMatchVatAmount,
                                                        possibleMatchStatus,
                                                        possibleMatchConfirmedRow,
                                                        clientName: targetClientName,
                                                      },
                                                      alertKey: alert.alertKey,
                                                      ...(targetClientId ? { clientId: targetClientId } : {}),
                                                    });
                                                  }} style={{ padding: "6px 12px", background: "#059669", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>
                                                    {possibleMatchConfirmedRow ? "Move invoice to retainer" : "Attach invoice to retainer"}
                                                  </button>
                                                  <button className="triage-btn" onClick={() => {
                                                    const clientInfo = getClientInfoForAlert(alert);
                                                    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                    const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                    setRetainerAlertResolution({
                                                      resolutionType: "changeAmount",
                                                      alertMeta: {
                                                        ...alert,
                                                        ...m,
                                                        confirmedRow,
                                                        jobName,
                                                        endClientName,
                                                        lastInvoiceDate,
                                                        possibleMatchSentDate,
                                                        possibleMatchAmount,
                                                        possibleMatchInvoiceNo,
                                                        possibleMatchConfirmedRow,
                                                        clientName: targetClientName
                                                      },
                                                      alertKey: alert.alertKey,
                                                      ...(targetClientId ? { clientId: targetClientId } : {})
                                                    });
                                                  }} style={{ padding: "6px 12px", background: "#7c3aed", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>Change retainer amount</button>
                                                  <button className="triage-btn" onClick={() => {
                                                    const clientInfo = getClientInfoForAlert(alert);
                                                    const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                    const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                    setRetainerSplitInvoice({
                                                      alertMeta: {
                                                        ...alert,
                                                        ...m,
                                                        confirmedRow,
                                                        jobName,
                                                        endClientName,
                                                        lastInvoiceDate,
                                                        possibleMatchSentDate,
                                                        possibleMatchAmount,
                                                        possibleMatchInvoiceNo,
                                                        possibleMatchConfirmedRow,
                                                        clientName: targetClientName
                                                      },
                                                      alertKey: alert.alertKey,
                                                      ...(targetClientId ? { clientId: targetClientId } : {})
                                                    });
                                                  }} style={{ padding: "6px 12px", background: "#0891b2", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>Split invoice</button>
                                                </>
                                              ) : (
                                                <button className="triage-btn" onClick={() => {
                                                  const clientInfo = getClientInfoForAlert(alert);
                                                  const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                  const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                  setRetainerAlertResolution({
                                                    resolutionType: "end",
                                                    alertMeta: {
                                                      ...alert,
                                                      ...m,
                                                      confirmedRow,
                                                      jobName,
                                                      endClientName,
                                                      lastInvoiceDate,
                                                      clientName: targetClientName
                                                    },
                                                    alertKey: alert.alertKey,
                                                    ...(targetClientId ? { clientId: targetClientId } : {})
                                                  });
                                                }} style={{ padding: "6px 12px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}>End retainer</button>
                                              )}
                                              <button
                                                className="triage-btn"
                                                onClick={() => {
                                                  const clientInfo = getClientInfoForAlert(alert);
                                                  const targetClientId = clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "";
                                                  const targetClientName = alert.clientName || selectedClient?.clientName || "";
                                                  setRetainerChangeSendDates({
                                                    alert,
                                                    alertMeta: {
                                                      ...alert,
                                                      ...m,
                                                      confirmedRow,
                                                      jobName,
                                                      endClientName,
                                                      clientName: targetClientName
                                                    },
                                                    clientName: targetClientName,
                                                    endClientName,
                                                    jobName,
                                                    confirmedRow,
                                                    ...(targetClientId ? { clientId: targetClientId } : {})
                                                  });
                                                }}
                                                style={{ padding: "6px 12px", background: "#0284c7", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600" }}
                                              >
                                                Change send dates
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retainer_credit_adjusted_invoice" && (
                                      <RetainerCreditAdjustedAlertCard
                                        alert={alert}
                                        isAdmin={isAdmin}
                                        onViewInvoiceDetails={openInvoiceDetailsFromAlert}
                                      />
                                    )}

                                    {alert.alertType === "uninvoiced_new_job" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.endClientName && <div><strong>End client:</strong> {m.endClientName}</div>}
                                        {m.jobName && <div><strong>Job:</strong> {m.jobName}{m.projectCode ? ` [${m.projectCode}]` : ""}</div>}
                                        {(m.jobType || alert.jobType || m.isRetainer !== undefined) && (
                                          <div><strong>Job type:</strong> {m.jobType || alert.jobType || (String(m.isRetainer).toLowerCase() === "true" || String(m.isRetainer).toLowerCase() === "yes" ? "Retainer" : "Project")}</div>
                                        )}
                                        {m.startDate && <div><strong>Job started:</strong> {m.startDate}</div>}
                                        {(() => {
                                          const displayEndDate = m.endDate || alert.endDate || alert.detail?.match(/ends\s+([0-9a-zA-Z-]+)/i)?.[1];
                                          return displayEndDate ? <div><strong>Job end date:</strong> {formatJobEndDateDisplay(displayEndDate, displayEndDate)}</div> : null;
                                        })()}
                                        {(() => {
                                          const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? 0);
                                          const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? 0);
                                          const revTotalStr = m.billableBudget || m.revenue || alert.revenue;
                                          if (!revTotalStr) return null;
                                          if (rechExpNum > 0) {
                                            return (
                                              <div>
                                                <strong>Billable budget:</strong> £{parseFloat(revTotalStr).toFixed(2)}{" "}
                                                <span style={{ color: "#64748b" }}>(£{feeRevNum.toFixed(2)} fee + £{rechExpNum.toFixed(2)} recharged expenses)</span>
                                              </div>
                                            );
                                          }
                                          return <div><strong>Revenue:</strong> £{parseFloat(revTotalStr).toFixed(2)}</div>;
                                        })()}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>Over a month elapsed with zero real invoices sent.</div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName || "";
                                          const cInfo = getClientInfoForAlert(alert, cName);
                                          const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                          return (
                                            <ProactiveJobQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                            />
                                          );
                                        })()}
                                      </div>
                                    )}

                                    {alert.alertType === "uninvoiced_revenue" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.endClientName && <div><strong>End client:</strong> {m.endClientName}</div>}
                                        {m.jobName && <div><strong>Job:</strong> {m.jobName}{m.projectCode ? ` [${m.projectCode}]` : ""}</div>}
                                        <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                        {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                          <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                        )}
                                        {m.endDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : "Job ended:"}</strong> {formatJobEndDateDisplay(m.endDate, m.endDate)}</div>}
                                        {(() => {
                                          const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? 0);
                                          const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? 0);
                                          const feeInvNum = parseFloat(m.feeInvoiced ?? alert.feeInvoiced ?? 0);
                                          const rechInvNum = parseFloat(m.rechargedInvoiced ?? alert.rechargedInvoiced ?? 0);
                                          const revTotalStr = m.billableBudget || m.revenue || alert.revenue;
                                          const invTotalStr = m.totalInvoiced || alert.totalInvoiced;
                                          const uninvNum = parseFloat(m.uninvoicedAmount || alert.uninvoicedAmount || 0);
                                          const hasRechRows = rechExpNum > 0 || rechInvNum > 0;
                                          const compRows = [
                                            ...(hasRechRows ? [
                                              { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: Math.max(0, feeRevNum - feeInvNum) },
                                              { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: Math.max(0, rechExpNum - rechInvNum) },
                                            ] : []),
                                            { label: "Total billable", budget: parseFloat(revTotalStr || 0), actuals: parseFloat(invTotalStr || 0), diff: uninvNum, isTotal: true },
                                          ];
                                          const uninvClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                          return (
                                            <ProactiveFinancialComparisonTable
                                              alertType="uninvoiced_revenue"
                                              actualsHeader="Invoiced (real)"
                                              diffHeader="Uninvoiced"
                                              currencySymbol={uninvClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                              thousandsSeparator={uninvClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                              rows={compRows}
                                            />
                                          );
                                        })()}
                                        {m.uninvoicedAmount && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>£{parseFloat(m.uninvoicedAmount).toFixed(2)} uninvoiced (placeholders and drafts excluded)</div>}
                                        {m.draftCount && parseInt(m.draftCount) > 0 && <div style={{ marginTop: "4px", color: "#d97706" }}>{m.draftCount} invoice{parseInt(m.draftCount) > 1 ? "s" : ""} totalling £{parseFloat(m.draftTotal || 0).toFixed(2)} {parseInt(m.draftCount) > 1 ? "have" : "has"} a reference but {parseInt(m.draftCount) > 1 ? "are" : "is"} still <strong>Draft</strong> (not yet sent) - not counted as invoiced above.</div>}
                                        <ProactiveFinancialImpactNote alert={alert} />
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName || "";
                                          const cInfo = getClientInfoForAlert(alert, cName);
                                          const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                          return (
                                            <UninvoicedRevenueQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(_, data) => {
                                                setProactiveAlerts(prev => prev.map(a => {
                                                  if ((alert.alertKey && a.alertKey === alert.alertKey) || (alert.rowIndex != null && a.rowIndex === alert.rowIndex)) {
                                                    const nextMeta = {
                                                      ...(a.metadata || {}),
                                                      feeRevenue: String(data.feeRevenue),
                                                      rechargedExpenses: String(data.rechargedExpenses),
                                                      billableBudget: String(data.billableBudget),
                                                      revenue: String(data.billableBudget),
                                                      uninvoicedAmount: String(Number(data.uninvoicedAmount || 0).toFixed(2)),
                                                      uninvoicedFee: String(Number(data.uninvoicedFee || 0).toFixed(2)),
                                                      uninvoicedRecharged: String(Number(data.uninvoicedRecharged || 0).toFixed(2)),
                                                    };
                                                    return {
                                                      ...a,
                                                      feeRevenue: nextMeta.feeRevenue,
                                                      rechargedExpenses: nextMeta.rechargedExpenses,
                                                      billableBudget: nextMeta.billableBudget,
                                                      revenue: nextMeta.revenue,
                                                      uninvoicedAmount: nextMeta.uninvoicedAmount,
                                                      uninvoicedFee: nextMeta.uninvoicedFee,
                                                      uninvoicedRecharged: nextMeta.uninvoicedRecharged,
                                                      metadata: nextMeta,
                                                    };
                                                  }
                                                  return a;
                                                }));
                                              }}
                                            />
                                          );
                                        })()}
                                      </div>
                                    )}

                                    {alert.alertType === "unreceived_expenses" && (() => {
                                      const parsed = (!m.directCosts && !alert.directCosts) ? parseUnreceivedExpensesDetail(alert.detail) : {};
                                      const clientName = m.endClientName || m.jobClient || alert.endClientName || alert.jobClient || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const confRow = m.confirmedRow || alert.confirmedRow || parsed.confirmedRow;
                                      const eDate = m.endDate || alert.endDate || parsed.endDate;
                                      const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                                      const unrecAmt = m.unreceivedAmount || alert.unreceivedAmount || parsed.unreceivedAmount;
                                      const pCount = parseInt(m.placeholderCount || alert.placeholderCount || parsed.placeholderCount || "0", 10);
                                      const pTotal = parseFloat(m.placeholderTotal || alert.placeholderTotal || parsed.placeholderTotal || "0");

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : "Job ended:"}</strong> {formatJobEndDateDisplay(eDate, eDate)}</div>}
                                          {(() => {
                                            const budgetNum = parseFloat(dCosts || 0);
                                            const unrecNum = parseFloat(unrecAmt || 0);
                                            const receivedNum = Math.max(0, Math.round((budgetNum - unrecNum) * 100) / 100);
                                            const unrecClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                            return (
                                              <ProactiveFinancialComparisonTable
                                                alertType="unreceived_expenses"
                                                actualsHeader="Received (real)"
                                                diffHeader="Unreceived"
                                                currencySymbol={unrecClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                                thousandsSeparator={unrecClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                                rows={[{ label: "Direct costs", budget: budgetNum, actuals: receivedNum, diff: unrecNum, isTotal: true }]}
                                              />
                                            );
                                          })()}
                                          {unrecAmt && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>£{parseFloat(unrecAmt).toFixed(2)} unreceived (placeholders and estimates excluded)</div>}
                                          {pCount > 0 && (
                                            <div style={{ marginTop: "4px", color: "#d97706" }}>
                                              {pCount} expense{pCount > 1 ? "s" : ""} totalling £{pTotal.toFixed(2)} {pCount > 1 ? "are placeholders - not counted as received above." : "is a placeholder - not counted as received above."}
                                            </div>
                                          )}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "stale_unrecon_gap" && (() => {
                                      const contractor = m.contractor || alert.contractor;
                                      const cellCoord = m.cellCoord || alert.cellCoord;
                                      const month = m.month || alert.month;
                                      const amount = m.amount || alert.amount;
                                      const recDate = m.recDate || alert.recDate;
                                      const payDate = m.payDate || alert.payDate;
                                      const weeksAgo = m.weeksAgo || alert.weeksAgo;
                                      const daysOverdue = parseInt(m.daysOverdue || alert.daysOverdue || "0", 10);
                                      const appId = m.appId || alert.appId;
                                      const desc = m.description || alert.description;
                                      const overdueLabel = daysOverdue > 0 && daysOverdue < 14
                                        ? `${daysOverdue} days overdue`
                                        : weeksAgo ? `${weeksAgo} weeks ago - overdue` : "";

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {contractor && <div><strong>Contractor:</strong> {contractor}</div>}
                                          <div><strong>Location:</strong> {isAdmin ? `Outgoings${month ? ` (${month})` : ""}` : `Contractors${month ? ` (${month})` : ""}`}</div>
                                          {isAdmin && appId && <div><strong>App ID:</strong> {appId}</div>}
                                          {amount && <div><strong>Amount:</strong> £{parseFloat(amount).toFixed(2)}</div>}
                                          {recDate && <div><strong>Received date:</strong> {recDate} {overdueLabel ? <span style={{ color: "#b45309", fontWeight: "600" }}>({overdueLabel})</span> : null}</div>}
                                          {payDate && <div><strong>Estimated pay date:</strong> {payDate}</div>}
                                          {desc && <div style={{ marginTop: "2px", color: "#78716c", fontStyle: "italic" }}>{desc}</div>}
                                          {(() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <OutgoingsGapQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retroactive_outgoings_update" && (() => {
                                      const detailRaw = alert.detail || alert.detailsSnippet || m.details || "";
                                      const parsed = parseRetroactiveOutgoingsDetail(detailRaw, alert.heading || m.summary || "");
                                      const isExpanded = !!expandedAutoLogAlerts[alert.alertKey];
                                      const cInfoYe = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                      const clientFyStart =
                                        cInfoYe?.fyStartDate ||
                                        cInfoYe?.fy_start_date ||
                                        selectedClient?.fyStartDate ||
                                        selectedClient?.fy_start_date ||
                                        m.fyStartDate ||
                                        "";
                                      const yeLink = classifyRetroactiveOutgoingsYeJournalLink({
                                        summary: alert.heading || alert.title || m.summary || "",
                                        details: detailRaw,
                                        fyStartDateRaw: clientFyStart,
                                        existingMetadata: m,
                                      });

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", marginTop: "2px", marginBottom: "4px", lineHeight: "1.4" }}>
                                          {yeLink.isYeJournalDriven && (
                                            <div style={{ marginBottom: "5px" }}>
                                              <span
                                                style={{
                                                  display: "inline-block",
                                                  fontSize: "var(--pma-text-xs, 11px)",
                                                  fontWeight: 600,
                                                  padding: "2px 8px",
                                                  borderRadius: "999px",
                                                  background: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "#DBEAFE" : "#FEF3C7",
                                                  color: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "#1E40AF" : "#92400E",
                                                  border: yeLink.yeJournalOrigin === "actioned_ye_journal" ? "1px solid #93C5FD" : "1px solid #FCD34D",
                                                }}
                                              >
                                                {yeLink.yeJournalLabel}
                                              </span>
                                            </div>
                                          )}
                                          <div style={{ whiteSpace: "pre-line", wordBreak: "break-word", overflowWrap: "anywhere" }}>
                                            {parsed.basicLines.map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim())).join("\n")}
                                          </div>

                                          {parsed.hasMoreDetails && (
                                            <div style={{ marginTop: "6px" }}>
                                              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  onClick={() => setExpandedAutoLogAlerts(prev => ({ ...prev, [alert.alertKey]: !prev[alert.alertKey] }))}
                                                  style={{
                                                    fontSize: "var(--pma-text-xs, 11px)",
                                                    padding: "2px 8px",
                                                    color: "#6366f1",
                                                    borderColor: "#c7d2fe",
                                                    background: "#f5f7ff",
                                                    cursor: "pointer",
                                                    borderRadius: "4px"
                                                  }}
                                                >
                                                  {isExpanded ? "Hide full log details ▴" : "View full log details ▾"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  onClick={() => setAutoLogModalAlert(alert)}
                                                  style={{
                                                    fontSize: "var(--pma-text-xs, 11px)",
                                                    padding: "2px 8px",
                                                    color: "#475569",
                                                    borderColor: "#cbd5e1",
                                                    background: "#f8fafc",
                                                    cursor: "pointer",
                                                    borderRadius: "4px"
                                                  }}
                                                >
                                                  Open in modal ↗
                                                </button>
                                              </div>

                                              {isExpanded && (
                                                <div style={{
                                                  fontFamily: "monospace",
                                                  fontSize: "var(--pma-text-xs, 11px)",
                                                  color: "#334155",
                                                  backgroundColor: "#f8fafc",
                                                  border: "1px solid #e2e8f0",
                                                  borderRadius: "4px",
                                                  padding: "6px 8px",
                                                  marginTop: "6px",
                                                  whiteSpace: "pre-wrap",
                                                  wordBreak: "break-word",
                                                  maxHeight: "220px",
                                                  overflowY: "auto"
                                                }}>
                                                  {parsed.fullText.split(/\r?\n/).map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim())).join("\n")}
                                                </div>
                                              )}
                                            </div>
                                          )}
                                          {yeLink.isYeJournalDriven && (
                                            <div style={{ marginTop: "6px" }}>
                                              <button
                                                type="button"
                                                onClick={() => setYeJournalModalTarget({
                                                  clientId: alert.metadata?.clientId || selectedClient?.clientId || "",
                                                  clientName: alert.clientName || selectedClient?.clientName || "",
                                                  focusPeriodYm: yeLink.yeJournalPeriodYm || "",
                                                  alertKey: alert.alertKey || "",
                                                  rowIndex: alert.rowIndex ?? null,
                                                  openedFromAlert: true,
                                                })}
                                                style={{
                                                  padding: "5px 10px",
                                                  borderRadius: "6px",
                                                  border: "1px solid #023f98",
                                                  background: "#EFF6FF",
                                                  color: "#023f98",
                                                  fontSize: "var(--pma-text-sm, 12px)",
                                                  fontWeight: 600,
                                                  cursor: "pointer",
                                                }}
                                              >
                                                Review year-end journal lines
                                              </button>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "ye_journal_review" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px" }}>
                                        <div>{sanitizeSpreadsheetTerms(String(alert.detail || ""))}</div>
                                        <div>
                                          <button
                                            type="button"
                                            onClick={() => setYeJournalModalTarget({
                                              clientId: alert.metadata?.clientId || selectedClient?.clientId || "",
                                              clientName: alert.clientName || selectedClient?.clientName || "",
                                              focusPeriodYm: alert.metadata?.periodYm || "",
                                              alertKey: alert.alertKey || "",
                                              rowIndex: alert.rowIndex ?? null,
                                              openedFromAlert: true,
                                            })}
                                            style={{
                                              padding: "6px 12px",
                                              borderRadius: "6px",
                                              border: "none",
                                              background: "#023f98",
                                              color: "#FFFFFF",
                                              fontSize: "var(--pma-text-sm, 12px)",
                                              fontWeight: 600,
                                              cursor: "pointer",
                                            }}
                                          >
                                            Review journal lines
                                          </button>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "fixed_depreciation_actuals_detected" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      return (
                                        <FixedDepreciationActualsAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          onOpenDepreciationSettings={() => setYeJournalModalTarget({
                                            clientId: tClientId,
                                            clientName: cName,
                                            initialTab: "depreciation",
                                            alertKey: alert.alertKey || "",
                                            rowIndex: alert.rowIndex ?? null,
                                            openedFromAlert: true,
                                          })}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "unmapped_pl_category" && (() => {
                                      const catName = alert.metadata?.categoryName || alert.metadata?.cleanName || alert.heading;
                                      const cleanCatName = String(catName || "")
                                        .replace(/^["“]+|["”]+$/g, "")
                                        .replace(/^unmapped\s+p&l\s+(?:category|account):\s*["“]?/i, "")
                                        .replace(/^["“]+|["”]+$/g, "")
                                        .replace(/^\d+\s*[-–]\s*/, "")
                                        .toLowerCase()
                                        .trim();
                                      const isOtherExpenses = /^other\s+expenses?$/i.test(cleanCatName);
                                      const plSectionType = alert.metadata?.plSectionType || alert.plSectionType;
                                      const plSection = alert.metadata?.plSection || alert.plSection;
                                      const suggestedChoice = isOtherExpenses
                                        ? "non_delivery_expense"
                                        : (alert.metadata?.suggestedClassification || alert.suggestedClassification || "delivery_expense");
                                      const currentChoice = selectedClassifications[alert.alertKey] || suggestedChoice;
                                      const isApplying = !!applyingClassification[alert.alertKey];
                                      const msg = classificationMsg[alert.alertKey];

                                      const OPTIONS = [
                                        { value: "delivery_expense", label: "Delivery expense (other costs of sale)" },
                                        { value: "non_delivery_expense", label: "Non-delivery expense (overheads)" },
                                        { value: "revenue", label: "Revenue" },
                                        { value: "cos_staff", label: "CoS staff cost" },
                                        { value: "non_cos_staff", label: "Non-CoS staff cost" },
                                        { value: "contractor", label: "Track as a contractor" },
                                        { value: "corporation_tax", label: "Corporation tax" },
                                        { value: "depreciation", label: "Depreciation" },
                                        { value: "non_operating_income", label: "Non-operating income" },
                                        { value: "non_operating_expense", label: "Non-operating expense" },
                                        { value: "ignore", label: "Ignore entirely" }
                                      ];

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                          {plSectionType && (
                                            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "6px", marginTop: "2px", marginBottom: "2px" }}>
                                              <strong style={{ color: "#374151" }}>P&L section:</strong>
                                              <span style={{
                                                display: "inline-block",
                                                padding: "2px 8px",
                                                borderRadius: "4px",
                                                fontSize: "var(--pma-text-xs, 11px)",
                                                fontWeight: "600",
                                                backgroundColor: plSectionType.includes("Cost of sale") ? "#fef3c7" : plSectionType.includes("Operating") ? "#e0e7ff" : plSectionType.includes("Revenue") ? "#dcfce7" : "#f1f5f9",
                                                color: plSectionType.includes("Cost of sale") ? "#92400e" : plSectionType.includes("Operating") ? "#3730a3" : plSectionType.includes("Revenue") ? "#166534" : "#475569",
                                                border: "1px solid",
                                                borderColor: plSectionType.includes("Cost of sale") ? "#fde68a" : plSectionType.includes("Operating") ? "#c7d2fe" : plSectionType.includes("Revenue") ? "#bbf7d0" : "#cbd5e1"
                                              }}>
                                                {plSectionType}
                                              </span>
                                              {plSection && plSection.toLowerCase() !== plSectionType.toLowerCase() && (
                                                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#6b7280" }}>({plSection})</span>
                                              )}
                                            </div>
                                          )}

                                          <div style={{ color: "#4b5563", lineHeight: "1.4" }}>
                                            This account is currently quarantined to ensure unverified expenses are not included. Select how it should be mapped:
                                          </div>

                                          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", marginTop: "4px" }}>
                                            <select
                                              value={currentChoice}
                                              onChange={(e) => setSelectedClassifications(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                              disabled={isApplying}
                                              style={{
                                                padding: "6px 10px",
                                                fontSize: "var(--pma-text-sm, 12px)",
                                                fontWeight: "500",
                                                borderRadius: "6px",
                                                border: "1px solid #c4b5fd",
                                                backgroundColor: "#fff",
                                                color: "#1f2937",
                                                minWidth: 0,
                                                width: "min(280px, 100%)",
                                                maxWidth: "100%",
                                                boxSizing: "border-box",
                                                cursor: "pointer"
                                              }}
                                            >
                                              {OPTIONS.map(opt => (
                                                <option key={opt.value} value={opt.value}>{opt.label}</option>
                                              ))}
                                            </select>

                                            <button
                                              className="triage-btn"
                                              onClick={() => handleApplyPLClassification(alert)}
                                              disabled={isApplying}
                                              style={{
                                                background: "#7c3aed",
                                                color: "#fff",
                                                border: "none",
                                                borderRadius: "6px",
                                                padding: "6px 14px",
                                                fontSize: "var(--pma-text-sm, 12px)",
                                                fontWeight: "600",
                                                cursor: isApplying ? "default" : "pointer",
                                                display: "flex",
                                                alignItems: "center",
                                                gap: "6px",
                                                opacity: isApplying ? 0.7 : 1
                                              }}
                                            >
                                              {isApplying ? <><Spinner size={12} /> Confirming &amp; syncing...</> : "Confirm & apply"}
                                            </button>

                                            {msg && (
                                              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                {msg}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "crm_wipe" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {m.timestamp && <div><strong>Log timestamp:</strong> {m.timestamp}</div>}
                                        {m.sequenceType && <div><strong>Sequence:</strong> {m.sequenceType}</div>}
                                        {m.summary && <div><strong>Summary:</strong> {m.summary}</div>}
                                        {m.jobInfo && <div><strong>Job:</strong> {m.jobInfo}</div>}
                                        {m.detailsSnippet && <div style={{ marginTop: "4px" }}><strong>AutoLog details:</strong><div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{m.detailsSnippet}</div></div>}
                                      </div>
                                    )}

                                    {alert.alertType === "crm_sync_blocked" && (() => {
                                      const blkKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      const crmTool = m.crmTool || alert.crmTool || "CRM";
                                      const existingCount = m.existingCount ?? alert.existingCount;
                                      const incomingCount = m.incomingCount ?? alert.incomingCount;
                                      const delta = Number(m.delta ?? alert.delta ?? (Number(incomingCount) - Number(existingCount)));
                                      const pctChange = Number(m.pctChange ?? alert.pctChange ?? 0);
                                      const thresholdPct = Number(m.thresholdPct ?? alert.thresholdPct ?? 25);
                                      const blockedAt = m.blockedAt || alert.blockedAt;
                                      const busyMode = resolvingCrmBlock[blkKey];
                                      const isConfirming = confirmOverrideCrmKey === blkKey;
                                      const feedback = crmBlockFeedback[blkKey];
                                      const sign = delta >= 0 ? "+" : "";

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div><strong>CRM source:</strong> {crmTool}</div>
                                          {existingCount !== undefined && existingCount !== null && (
                                            <div><strong>Currently synced jobs:</strong> {existingCount}</div>
                                          )}
                                          {incomingCount !== undefined && incomingCount !== null && (
                                            <div><strong>Jobs returned by CRM:</strong> {incomingCount}</div>
                                          )}
                                          {Number.isFinite(delta) && (
                                            <div>
                                              <strong>Change:</strong>{" "}
                                              <span style={{ fontWeight: "600", color: "#b45309" }}>
                                                {sign}{delta} jobs ({sign}{pctChange}%, safety threshold ±{thresholdPct}%)
                                              </span>
                                            </div>
                                          )}
                                          {blockedAt && <div><strong>Paused at:</strong> {formatSeenTimestamp(blockedAt)}</div>}

                                          <div style={{ marginTop: "6px", padding: "8px 10px", backgroundColor: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", color: "#92400e", lineHeight: "1.45" }}>
                                            Sync was paused to protect your Pulse jobs from an accidental CRM filter or view change. If unintentional, fix the filter in your CRM and click Retry sync. If intentional, approve the override to proceed.
                                          </div>

                                          {feedback && (
                                            <div style={{
                                              marginTop: "4px",
                                              padding: "7px 10px",
                                              borderRadius: "6px",
                                              fontSize: "var(--pma-text-sm, 12px)",
                                              backgroundColor: feedback.type === "error" ? "#fef2f2" : "#fffbeb",
                                              border: `1px solid ${feedback.type === "error" ? "#fecaca" : "#fde68a"}`,
                                              color: feedback.type === "error" ? "#991b1b" : "#92400e",
                                            }}>
                                              {feedback.text}
                                            </div>
                                          )}

                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                            {!isConfirming ? (
                                              <>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => handleResolveCrmSyncBlock(alert, "retry")}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 12px", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  {busyMode === "retry" ? <><Spinner size={12} /> Retrying...</> : "Retry sync"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => setConfirmOverrideCrmKey(blkKey)}
                                                  style={{ padding: "6px 12px", background: "#d97706", color: "#fff", border: "none", borderRadius: "6px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  Override &amp; run sync
                                                </button>
                                              </>
                                            ) : (
                                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", width: "100%", backgroundColor: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "8px 10px" }}>
                                                <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", fontWeight: "500" }}>
                                                  Proceed with syncing {incomingCount} jobs from {crmTool}?
                                                </span>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => handleResolveCrmSyncBlock(alert, "override")}
                                                  style={{ padding: "5px 12px", background: "#b45309", color: "#fff", border: "none", borderRadius: "5px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px", opacity: busyMode ? 0.65 : 1 }}
                                                >
                                                  {busyMode === "override" ? <><Spinner size={12} color="#fff" /> Syncing...</> : "Confirm override"}
                                                </button>
                                                <button
                                                  type="button"
                                                  className="triage-btn"
                                                  disabled={!!busyMode}
                                                  onClick={() => setConfirmOverrideCrmKey(null)}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 10px" }}
                                                >
                                                  Cancel
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "crm_data_auto_corrected" && (() => {
                                      const corrKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      const corrClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                      return (
                                        <CrmDataCorrectionAlertCard
                                          alert={alert}
                                          alertKey={corrKey}
                                          styles={styles}
                                          busyMode={resolvingCrmCorrection[corrKey]}
                                          feedback={crmCorrectionFeedback[corrKey]}
                                          currencySymbol={corrClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                          thousandsSeparator={corrClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                          onResolve={handleResolveCrmDataCorrection}
                                        />
                                      );
                                    })()}

                                    {(alert.alertType === "crm_override_conflict" ||
                                      alert.alertType === "crm_override_superseded" ||
                                      alert.alertType === "crm_override_stale") && (() => {
                                      const ovKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      return (
                                        <CrmOverrideAlertCard
                                          alert={alert}
                                          alertKey={ovKey}
                                          styles={styles}
                                          busyMode={resolvingCrmOverride[ovKey]}
                                          feedback={crmOverrideFeedback[ovKey]}
                                          canAct={canUserOverrideCrm(currentUser)}
                                          onResolve={handleResolveCrmOverride}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "closed_month_date_change" && (() => {
                                      const cmKey = alert.alertKey || (alert.rowIndex != null ? `row-${alert.rowIndex}` : "");
                                      return (
                                        <ClosedMonthDateChangeAlertCard
                                          alert={alert}
                                          busyMode={resolvingClosedMonthDate[cmKey]}
                                          feedback={closedMonthDateFeedback[cmKey]}
                                          canAct={!currentUser?.isReadOnly}
                                          isSysAdmin={Boolean(isAdmin)}
                                          currencySymbol={selectedClient?.currencySymbol || alert?.currencySymbol}
                                          thousandsSeparator={selectedClient?.thousandsSeparator || alert?.thousandsSeparator}
                                          onResolve={handleResolveClosedMonthDateChange}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "revenue_mismatch" && (() => {
                                      const parsed = (!m.revenue && !alert.revenue && alert.detail) ? parseRevenueMismatchDetail(alert.detail) : {};
                                      const clientName = m.endClientName || alert.endClientName || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const confRow = m.confirmedRow || alert.confirmedRow || parsed.confirmedRow;
                                      const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                                      const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                                      const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                                      const todayMid = new Date();
                                      todayMid.setHours(0, 0, 0, 0);
                                      const endLabel = isNoEndDateSentinel(rawEDate) || (parsedEnd && parsedEnd > todayMid) ? "Job ends:" : "Job ended:";
                                      const rev = m.billableBudget || m.revenue || alert.revenue || parsed.revenue;
                                      const feeRevNum = parseFloat(m.feeRevenue ?? alert.feeRevenue ?? parsed.feeRevenue ?? 0);
                                      const rechExpNum = parseFloat(m.rechargedExpenses ?? alert.rechargedExpenses ?? parsed.rechargedExpenses ?? 0);
                                      const inv = m.totalInvoiced || alert.totalInvoiced || parsed.totalInvoiced;
                                      const feeInvNum = parseFloat(m.feeInvoiced ?? alert.feeInvoiced ?? parsed.feeInvoiced ?? 0);
                                      const rechInvNum = parseFloat(m.rechargedInvoiced ?? alert.rechargedInvoiced ?? parsed.rechargedInvoiced ?? 0);
                                      const rechDiffNum = parseFloat(m.rechargedDiff ?? alert.rechargedDiff ?? 0);
                                      const diff = m.diff || alert.diff || parsed.diff;
                                      const hasRechargedContext = rechExpNum > 0 || rechInvNum > 0;
                                      const manualPhCount = parseInt(m.manualPlaceholderCount ?? alert.manualPlaceholderCount ?? 0, 10) || 0;
                                      const manualPhTotal = parseFloat(m.manualPlaceholderTotal ?? alert.manualPlaceholderTotal ?? 0) || 0;
                                      const manualPhNote = manualPhCount > 0
                                        ? `Includes ${manualPhCount} manual placeholder${manualPhCount === 1 ? "" : "s"} (${formatSignedGbp(manualPhTotal, { useCommas: true })})`
                                        : "";
                                      const isFixedRetPeriod = Boolean(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod);
                                      const primaryInvRef = String(m.primaryInvoiceRef || alert.primaryInvoiceRef || "").trim();
                                      const primaryInvSendDate = String(m.primaryInvoiceSendDate || alert.primaryInvoiceSendDate || "").trim();
                                      const rawPrimaryInvDesc = String(m.primaryInvoiceDescription || alert.primaryInvoiceDescription || "").trim();
                                      const primaryInvDesc = rawPrimaryInvDesc
                                        ? (isAdmin ? rawPrimaryInvDesc : sanitizeSpreadsheetTerms(rawPrimaryInvDesc))
                                        : "";

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {isFixedRetPeriod && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{isFixedRetPeriod ? "Period ended:" : endLabel}</strong> {eDate}</div>}
                                          {isFixedRetPeriod && primaryInvRef && (
                                            <div>
                                              <strong>Invoice:</strong> {primaryInvRef}
                                              {primaryInvSendDate ? ` (sent ${toSheetDateFormat(primaryInvSendDate)})` : ""}
                                            </div>
                                          )}
                                          {isFixedRetPeriod && primaryInvDesc && (
                                            <div><strong>Description:</strong> {primaryInvDesc}</div>
                                          )}
                                          <ProactiveFinancialComparisonTable
                                            alertType="revenue_mismatch"
                                            actualsHeader="Invoiced"
                                            diffHeader="Difference"
                                            currencySymbol={getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "")?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                            thousandsSeparator={getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "")?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                            rows={[
                                              ...(hasRechargedContext ? [
                                                { label: "Fee revenue", budget: feeRevNum, actuals: feeInvNum, diff: feeInvNum - feeRevNum, signedDiff: true },
                                                { label: "Recharged expenses", budget: rechExpNum, actuals: rechInvNum, diff: rechInvNum - rechExpNum, signedDiff: true },
                                              ] : []),
                                              {
                                                label: isFixedRetPeriod && !hasRechargedContext ? "Period fee" : "Total billable",
                                                budget: parseFloat(rev || 0),
                                                actuals: parseFloat(inv || 0),
                                                ...(manualPhNote ? { actualsNote: manualPhNote } : {}),
                                                diff: parseFloat(inv || 0) - parseFloat(rev || 0),
                                                signedDiff: true,
                                                isTotal: true,
                                              },
                                            ]}
                                          />
                                          {diff && (
                                            rechDiffNum > 0.01 && Math.abs((parseFloat(inv || 0)) - (parseFloat(rev || 0))) <= 1.0 ? (
                                              <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>
                                                Recharged expenses difference: £{rechDiffNum.toFixed(2)}
                                              </div>
                                            ) : (
                                              <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>
                                                Difference: £{parseFloat(diff).toFixed(2)}
                                                {rechDiffNum > 0.01 ? ` (incl. £${rechDiffNum.toFixed(2)} recharged expenses diff)` : ""}
                                              </div>
                                            )
                                          )}
                                          {(m.scheduleOverflow || alert.scheduleOverflow) && (
                                            <div style={{ marginTop: "4px", display: "inline-block", padding: "2px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                              Schedule overflows contract by {m.overflowMonths ?? alert.overflowMonths ?? 1} month{(m.overflowMonths ?? alert.overflowMonths ?? 1) === 1 ? "" : "s"}
                                            </div>
                                          )}
                                          {(m.mixedRetainerSplit?.isMixedRetainerInvoice || alert.mixedRetainerSplit?.isMixedRetainerInvoice) && (() => {
                                            const split = m.mixedRetainerSplit || alert.mixedRetainerSplit;
                                            return (
                                              <div style={{ marginTop: "4px", padding: "6px 8px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                                                  Invoice line breakdown
                                                </div>
                                                <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)" }}>
                                                  {(split.retainerLines || []).map((ln, idx) => (
                                                    <div key={`ret-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#1e40af" }}>
                                                      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Retainer fee"} <em>(retainer)</em></span>
                                                      <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                    </div>
                                                  ))}
                                                  {(split.extraLines || []).map((ln, idx) => (
                                                    <div key={`ext-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#b45309" }}>
                                                      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Extra item"} <em>(extra ad-hoc)</em></span>
                                                      <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                    </div>
                                                  ))}
                                                </div>
                                              </div>
                                            );
                                          })()}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(!(alert.isRetainer || m.isRetainer) || ((alert.isFixedRetainerPeriod || m.isFixedRetainerPeriod) && !(alert.rechargedOnlyMismatch || m.rechargedOnlyMismatch))) && (() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "direct_costs_mismatch" && (() => {
                                      const parsed = (!m.directCosts && !alert.directCosts && alert.detail) ? parseDirectCostsMismatchDetail(alert.detail) : {};
                                      const tabName = m.tab || alert.tab || parsed.tab || "Confirmed";
                                      const clientName = m.endClientName || alert.endClientName || parsed.endClientName;
                                      const jName = m.jobName || alert.jobName || parsed.jobName;
                                      const pCode = m.projectCode || alert.projectCode || parsed.projectCode;
                                      const rowNum = m.confirmedRow || alert.confirmedRow || alert.sheetRow || parsed.rowNum;
                                      const rawEDate = m.endDate || alert.endDate || parsed.endDate;
                                      const eDate = rawEDate ? (isNoEndDateSentinel(rawEDate) ? formatJobEndDateDisplay(rawEDate) : toSheetDateFormat(rawEDate)) : "";
                                      const parsedEnd = eDate && !isNoEndDateSentinel(rawEDate) ? parseSheetDate(eDate) : null;
                                      const todayMid = new Date();
                                      todayMid.setHours(0, 0, 0, 0);
                                      const endLabel = isNoEndDateSentinel(rawEDate) || (parsedEnd && parsedEnd > todayMid) ? "Job ends:" : "Job ended:";
                                      const dCosts = m.directCosts || alert.directCosts || parsed.directCosts;
                                      const expenses = m.totalExpenses || alert.totalExpenses || parsed.totalExpenses || m.childExp || alert.childExp;
                                      const diff = m.diff || alert.diff || parsed.diff;

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {tabName && tabName !== "Confirmed" && (
                                            <span style={{ display: "inline-block", marginBottom: "4px", padding: "2px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                              {tabName} jobs
                                            </span>
                                          )}
                                          {clientName && <div><strong>End client:</strong> {clientName}</div>}
                                          {jName && <div><strong>Job:</strong> {jName}{pCode ? ` [${pCode}]` : ""}</div>}
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                          {(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) && (m.periodLabel || alert.periodLabel) && (
                                            <div><strong>Billing period:</strong> {m.periodLabel || alert.periodLabel}</div>
                                          )}
                                          {eDate && <div><strong>{(m.isFixedRetainerPeriod || alert.isFixedRetainerPeriod) ? "Period ended:" : endLabel}</strong> {eDate}</div>}
                                          {(() => {
                                            const budgetVal = parseFloat(m.expectedForRow ?? alert.expectedForRow ?? dCosts ?? 0);
                                            const expVal = parseFloat(expenses || 0);
                                            const dcClient = getClientInfoForAlert(alert, alert.clientName || selectedClient?.clientName || "");
                                            return (
                                              <ProactiveFinancialComparisonTable
                                                alertType="direct_costs_mismatch"
                                                actualsHeader="Expenses"
                                                diffHeader="Difference"
                                                currencySymbol={dcClient?.currencySymbol || selectedClient?.currencySymbol || alert?.currencySymbol || "£"}
                                                thousandsSeparator={dcClient?.thousandsSeparator || selectedClient?.thousandsSeparator || alert?.thousandsSeparator || ","}
                                                rows={[{ label: "Direct costs", budget: budgetVal, actuals: expVal, diff: expVal - budgetVal, signedDiff: true, isTotal: true }]}
                                              />
                                            );
                                          })()}
                                          {diff && <div style={{ marginTop: "4px", fontWeight: "600", color: "#c62828" }}>Difference: £{parseFloat(diff).toFixed(2)}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {!(alert.isRetainer || m.isRetainer) && (() => {
                                            const cName = alert.clientName || selectedClient?.clientName || "";
                                            const cInfo = getClientInfoForAlert(alert, cName);
                                            const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                            return (
                                              <ProactiveJobQuickActions
                                                alert={alert}
                                                clientName={cName}
                                                clientId={tClientId}
                                                sessionId={sessionId}
                                                isAdmin={isAdmin}
                                                user={currentUser}
                                                onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                                onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                              />
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "pipeline_confirmed_overlap" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ marginBottom: "2px" }}><strong>Confirmed jobs</strong></div>
                                          {md.endClientName && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Client: {md.endClientName}</div>}
                                          {md.jobName && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Job: {md.jobName}</div>}
                                          {md.projectCode && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Project code: {md.projectCode}</div>}
                                          {md.jobType && <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Job type: {md.jobType}</div>}
                                          <div style={{ marginBottom: "2px", marginTop: "4px" }}><strong>Pipeline jobs</strong></div>
                                          <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>Likelihood: <strong>{md.likelihood ? (parseFloat(md.likelihood) * 100).toFixed(0) + "%" : "(blank)"}</strong></div>
                                          <div style={{ paddingLeft: "8px", marginBottom: "2px" }}>&quot;Copied to confirmed?&quot;: <strong>{md.copiedToConf || "(blank)"}</strong></div>
                                          <div style={{ marginTop: "4px", color: "#0369a1", fontStyle: "italic" }}>Expected fix: set Pipeline likelihood to 0% or mark &quot;Copied to confirmed?&quot; as Yes.</div>
                                          <ProactiveFinancialImpactNote alert={alert} />
                                          {(md.pipelineJobUuid || md.jobUuid || md.pipelineRow) && (() => {
                                            const overlapKey = alert.alertKey || alert.rowIndex || md.pipelineJobUuid || md.jobUuid || md.pipelineRow;
                                            const isMarking = markingOverlapId === overlapKey;
                                            return (
                                              <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                                <button className="triage-btn" disabled={isMarking} onClick={() => markPipelineCopied(alert)} style={{ padding: "6px 14px", background: "#16a34a", color: "#fff", border: "none", borderRadius: "6px", cursor: isMarking ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px", opacity: isMarking ? 0.75 : 1 }}>
                                                  {isMarking ? <><Spinner size={12} color="#fff" /> Saving...</> : <>Mark &quot;Copied to confirmed?&quot; = Yes</>}
                                                </button>
                                              </div>
                                            );
                                          })()}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retainer_shrink_blocked" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {md.clientJobStr && <div style={{ marginBottom: "2px" }}><strong>Job:</strong> {md.clientJobStr}</div>}
                                          {md.timestamp && <div style={{ marginBottom: "4px" }}><strong>First detected:</strong> {String(md.timestamp).slice(0, 10)}</div>}
                                          <div style={{ color: "#0369a1", fontStyle: "italic" }}>
                                            A scheduled billing entry falls outside the new contract period but contains actuals (invoices or expenses) so cannot be auto-removed. Manual review required.
                                          </div>
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "autolog_error" && (() => {
                                      const md = alert.metadata || {};
                                      const fullDetails = md.detailsSnippet || md.rawSnippet;
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          {md.category && <div style={{ marginBottom: "2px" }}><strong>Category / step:</strong> {md.category}</div>}
                                          {md.occurrenceCount && <div style={{ marginBottom: "2px" }}><strong>Occurrences (last 100 log rows):</strong> {md.occurrenceCount}</div>}
                                          {md.timestamp && <div style={{ marginBottom: "2px" }}><strong>Last seen in log:</strong> {formatSeenTimestamp(md.timestamp)}</div>}
                                          {md.errorSnippet && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>Extracted error:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {md.errorSnippet}
                                              </div>
                                            </div>
                                          )}
                                          {fullDetails && fullDetails.trim() !== (md.errorSnippet || "").trim() && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>AutoLog details:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {fullDetails}
                                              </div>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "duplicate_confirmed_job" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const dupRows = Array.isArray(md.duplicateRows) ? md.duplicateRows : [];
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "3px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5", width: "fit-content" }}>
                                            {md.duplicateCount || alert.duplicateCount || 2} duplicate entries
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.periodLabel || alert.periodLabel) && <div><strong>Dates:</strong> {md.periodLabel || alert.periodLabel}</div>}
                                          {isAdmin && dupRows.length > 0 && (
                                            <div style={{ color: "#64748b" }}><strong>Rows:</strong> {dupRows.join(", ")}</div>
                                          )}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "retainer_schedule_anomaly" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const kind = md.anomalyKind || alert.anomalyKind || "";
                                      const badgeLabel = kind === "schedule_overflow"
                                        ? "Contract overflow"
                                        : kind === "duplicate_month_invoices"
                                          ? "Duplicate monthly invoices"
                                          : kind === "full_month_date_shift"
                                            ? "Full-month date shift"
                                            : "Schedule review";
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "3px", background: "#fef3c7", color: "#92400e", border: "1px solid #fcd34d", width: "fit-content" }}>
                                            {badgeLabel}
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.periodLabel || alert.periodLabel) && <div><strong>Billing period:</strong> {md.periodLabel || alert.periodLabel}</div>}
                                          {(md.invoiceRef || alert.invoiceRef) && <div><strong>Invoice:</strong> {md.invoiceRef || alert.invoiceRef}</div>}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          <ProactiveFinancialImpactNote alert={alert} />
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "sheet_bridge_retainer_edit" && (() => {
                                      const md = alert.metadata || {};
                                      const clientNm = md.endClientName || alert.endClientName || "";
                                      const jNm = md.jobName || alert.jobName || "";
                                      const pCode = md.projectCode || alert.projectCode || "";
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const split = md.mixedRetainerSplit || alert.mixedRetainerSplit;
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "3px", background: "#fee2e2", color: "#991b1b", border: "1px solid #fca5a5", width: "fit-content" }}>
                                            Admin only · Google Sheet edit
                                          </div>
                                          {clientNm && <div><strong>End client:</strong> {clientNm}</div>}
                                          {jNm && <div><strong>Job:</strong> {jNm}{pCode ? ` [${pCode}]` : ""}</div>}
                                          {(md.invoiceRef || alert.invoiceRef) && <div><strong>Invoice:</strong> {md.invoiceRef || alert.invoiceRef}</div>}
                                          {alert.detail && <div style={{ marginTop: "2px", color: "#475569" }}>{alert.detail}</div>}
                                          {split?.isMixedRetainerInvoice && (
                                            <div style={{ marginTop: "4px", padding: "6px 8px", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "5px" }}>
                                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>
                                                Invoice line breakdown
                                              </div>
                                              <div style={{ display: "flex", flexDirection: "column", gap: "2px", fontSize: "var(--pma-text-xs, 11px)" }}>
                                                {(split.retainerLines || []).map((ln, idx) => (
                                                  <div key={`b-ret-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#1e40af" }}>
                                                    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Retainer fee"} <em>(retainer)</em></span>
                                                    <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                  </div>
                                                ))}
                                                {(split.extraLines || []).map((ln, idx) => (
                                                  <div key={`b-ext-${idx}`} style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "4px 12px", color: "#b45309" }}>
                                                    <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>{ln.description || "Extra item"} <em>(extra ad-hoc)</em></span>
                                                    <strong>£{Number(ln.amount || 0).toFixed(2)}</strong>
                                                  </div>
                                                ))}
                                              </div>
                                            </div>
                                          )}
                                          {(md.primaryJobInvoiceId || alert.primaryJobInvoiceId) && (
                                            <ProactiveJobQuickActions
                                              alert={alert}
                                              clientName={cName}
                                              clientId={tClientId}
                                              sessionId={sessionId}
                                              isAdmin={isAdmin}
                                              user={currentUser}
                                              onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                              onUpdated={(a, data) => applyQuickAdjustProactivePatch(a, data)}
                                            />
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "infinite_loop" && (() => {
                                      const md = alert.metadata || {};
                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                          <div style={{ display: "inline-block", padding: "1px 8px", borderRadius: "4px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", marginBottom: "4px", background: "#f0f9ff", color: "#0369a1", border: "1px solid #bae6fd", width: "fit-content" }}>
                                            {(md.conflictType === "intra_run" || md.conflictType === "intra_run_oscillation") ? "Within-run oscillation" : "Multi-run flip-flop"}
                                          </div>
                                          {md.invoiceNo && (() => {
                                            const isCnLoop = isCreditNoteAlert({ invoiceNo: md.invoiceNo, ...md, heading: alert.heading, detail: alert.detail });
                                            return (
                                            <div style={{ marginBottom: "2px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <span><strong>{isCnLoop ? "Credit note:" : "Invoice:"}</strong> {md.invoiceNo}</span>
                                              <button
                                                type="button"
                                                onClick={() => openInvoiceDetailsFromAlert(alert, md.invoiceNo, {
                                                  client: md.endClientName || alert.endClientName || "",
                                                  jobName: md.jobName || alert.jobName || "",
                                                })}
                                                style={{
                                                  padding: "1px 7px",
                                                  borderRadius: "5px",
                                                  border: "1px solid #cbd5e1",
                                                  background: "#ffffff",
                                                  color: "#475569",
                                                  fontSize: "var(--pma-text-2xs, 10.5px)",
                                                  fontWeight: "600",
                                                  cursor: "pointer",
                                                  whiteSpace: "nowrap",
                                                }}
                                              >
                                                View details
                                              </button>
                                            </div>
                                            );
                                          })()}
                                          {md.fieldName && <div style={{ marginBottom: "2px" }}><strong>Conflicting field:</strong> {md.fieldName}</div>}
                                          {(md.transition1 || md.transition2) && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>Conflicting transitions:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word", overflowWrap: "anywhere" }}>
                                                {md.transition1 && <div>1. {md.transition1}</div>}
                                                {md.transition2 && <div>2. {md.transition2}</div>}
                                              </div>
                                            </div>
                                          )}
                                          {md.suggestion && (
                                            <div style={{ marginTop: "4px", color: "#0369a1", fontStyle: "italic" }}>
                                              {md.suggestion}
                                            </div>
                                          )}
                                          {md.rawSnippet && (
                                            <div style={{ marginTop: "4px" }}>
                                              <strong>AutoLog context:</strong>
                                              <div style={{ fontFamily: "monospace", fontSize: "var(--pma-text-xs, 11px)", color: "#666", backgroundColor: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "6px 8px", marginTop: "2px", whiteSpace: "pre-wrap", wordBreak: "break-word" }}>
                                                {md.rawSnippet}
                                              </div>
                                            </div>
                                          )}
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "deleted_invoice" && (() => {
                                      const isCnDeleted = isCreditNoteAlert(alert);
                                      const acctLabelInv = m.accountingTool || alert.accountingTool || "your accounting system";
                                      return (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {(m.jobType || alert.jobType || m.isRetainer !== undefined || alert.isRetainer !== undefined) && (
                                          <div><strong>Job type:</strong> {resolveProactiveJobTypeLabel(alert)}</div>
                                        )}
                                        {(m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef) && <div><strong>{isCnDeleted ? "Credit note number:" : "Invoice ref:"}</strong> {m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef}</div>}
                                        {(m.amount || alert.amount) && <div><strong>Amount:</strong> {formatSignedGbp(m.amount || alert.amount, { useCommas: false })}</div>}
                                        {(m.sentDate || alert.sentDate) && <div><strong>{isCnDeleted ? "Issue date:" : "Sent date:"}</strong> {m.sentDate || alert.sentDate}</div>}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>
                                          {isCnDeleted
                                            ? `Credit note reference appears in Pulse confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`
                                            : `Invoice reference appears in Pulse confirmed jobs but was not found in the accounting system (it may have been deleted or voided in ${acctLabelInv}).`}
                                        </div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                      </div>
                                      );
                                    })()}

                                    {alert.alertType === "deleted_expense" && (() => {
                                      const acctLabelExp = m.accountingTool || alert.accountingTool || "your accounting system";
                                      return (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}</div>}
                                        {(m.expRef || m.stableJobKey || alert.stableJobKey) && <div><strong>Expense ID / Ref:</strong> {m.expRef || m.stableJobKey || alert.stableJobKey}</div>}
                                        {(m.description || alert.description) && <div><strong>Description:</strong> {m.description || alert.description}</div>}
                                        {(m.amount || alert.amount) && <div><strong>Amount:</strong> £{parseFloat(String(m.amount || alert.amount).replace(/[£,\s]/g, "")).toFixed(2)}</div>}
                                        {(m.recDate || alert.recDate) && <div><strong>Date:</strong> {m.recDate || alert.recDate}</div>}
                                        <div style={{ marginTop: "4px", color: "#c62828" }}>
                                          Expense reference appears in Pulse but was not found in the accounting system (it may have been deleted or voided in {acctLabelExp}).
                                        </div>
                                        <ProactiveFinancialImpactNote alert={alert} />
                                      </div>
                                      );
                                    })()}

                                    {alert.alertType === "job_structure_error" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {alert.detail && (
                                          <div style={{ marginTop: "4px", color: "#c62828" }}>
                                            {sanitizeSpreadsheetTerms(alert.detail)}
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {alert.alertType === "part_paid_balance" && (() => {
                                      const isExp = (m.itemType || alert.itemType) === "expense";
                                      const clientName = m.endClientName || alert.endClientName || alert.clientName;
                                      const jName = m.jobName || alert.jobName || m.contractor || alert.contractor;
                                      const ref = m.ref || alert.ref || (isExp ? (m.appId || alert.appId) : "");
                                      const balance = m.balanceAmount || alert.balanceAmount;
                                      const totalAmount = m.totalAmount || alert.totalAmount;
                                      const parsedTotal = totalAmount !== undefined && totalAmount !== null && totalAmount !== "" ? parseFloat(totalAmount) : NaN;
                                      const sendDate = m.sendDate || alert.sendDate || m.recDate || alert.recDate;
                                      const targetDate = m.targetDate || alert.targetDate;
                                      const defaultIso = m.isoTargetDate || toInputDateFormat(targetDate);
                                      const currentSelectedDate = partPaidDates[alert.alertKey] ?? defaultIso;
                                      const isUpdating = !!updatingPartPaid[alert.alertKey];
                                      const msg = partPaidMsg[alert.alertKey];

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "3px", marginTop: "2px", marginBottom: "4px" }}>
                                          {clientName && <div><strong>{isExp ? "Contractor:" : "End client:"}</strong> {clientName}</div>}
                                          {jName && !isExp && <div><strong>Job:</strong> {jName}</div>}
                                          {ref && (
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <span title={ref.length > 20 ? ref : undefined}>
                                                <strong>{isExp ? "Expense ID:" : "Invoice ref:"}</strong>{" "}
                                                {ref.length > 20 ? `${ref.slice(0, 8)}…${ref.slice(-4)}` : ref}
                                              </span>
                                              {!isExp ? (
                                                <button
                                                  type="button"
                                                  onClick={() => openInvoiceDetailsFromAlert(alert, ref, {
                                                    client: clientName,
                                                    jobName: jName,
                                                    amount: !isNaN(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined,
                                                    sentDate: sendDate || "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              ) : (
                                                <button
                                                  type="button"
                                                  onClick={() => openExpenseDetailsFromAlert(alert, ref, {
                                                    supplierName: clientName,
                                                    jobName: jName,
                                                    amount: !isNaN(parsedTotal) && parsedTotal > 0 ? parsedTotal : undefined,
                                                    date: sendDate || "",
                                                  })}
                                                  style={{
                                                    padding: "1px 7px",
                                                    borderRadius: "5px",
                                                    border: "1px solid #cbd5e1",
                                                    background: "#ffffff",
                                                    color: "#475569",
                                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    whiteSpace: "nowrap",
                                                  }}
                                                >
                                                  View details
                                                </button>
                                              )}
                                            </div>
                                          )}
                                          {!isNaN(parsedTotal) && parsedTotal > 0 && (
                                            <div>
                                              <strong>{isExp ? "Total expense amount:" : "Total invoice amount:"}</strong>{" "}
                                              <span style={{ fontWeight: "600", color: "#0f172a" }}>
                                                £{parsedTotal.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              </span>
                                            </div>
                                          )}
                                          {balance && <div><strong>Unpaid balance:</strong> <span style={{ fontWeight: "600", color: "#0f172a" }}>£{parseFloat(balance).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>}
                                          {sendDate && <div><strong>{isExp ? "Received date:" : "Sent date:"}</strong> {sendDate}</div>}

                                          <div style={{
                                            marginTop: "6px",
                                            padding: "8px 10px",
                                            backgroundColor: "#f5f3ff",
                                            border: "1px solid #ddd6fe",
                                            borderRadius: "6px",
                                            color: "#5b21b6",
                                            lineHeight: "1.4"
                                          }}>
                                            {alert.explanation ? sanitizeSpreadsheetTerms(alert.explanation) : (
                                              <>
                                                Pulse is assuming this remaining balance will be {isExp ? "paid" : "collected"} on <strong>{targetDate}</strong> based on the {isExp ? "contractor monthly pay run rule (28th of the month, cutoff 20th)" : "overdue mid-month collection rule"}. You can select an alternative date below if agreed otherwise.
                                              </>
                                            )}
                                          </div>

                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0" }}>
                                            <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#374151", marginBottom: "4px" }}>
                                              Adjust expected payment date:
                                            </label>
                                            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <DateInput
                                                outputFormat="iso"
                                                value={currentSelectedDate}
                                                onChange={(e) => setPartPaidDates(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                                disabled={isUpdating}
                                                style={{
                                                  width: "auto",
                                                  padding: "5px 8px",
                                                  borderRadius: "5px",
                                                  border: "1px solid #cbd5e1",
                                                  fontSize: "var(--pma-text-sm, 12px)",
                                                  color: "#1e293b",
                                                  backgroundColor: "#fff"
                                                }}
                                              />
                                              <button
                                                className="triage-btn"
                                                onClick={() => handleSavePartPaidDate(alert)}
                                                disabled={isUpdating}
                                                style={{
                                                  padding: "5px 12px",
                                                  background: "#7c3aed",
                                                  color: "#fff",
                                                  border: "none",
                                                  borderRadius: "5px",
                                                  cursor: isUpdating ? "default" : "pointer",
                                                  fontSize: "var(--pma-text-sm, 12px)",
                                                  fontWeight: "600",
                                                  display: "flex",
                                                  alignItems: "center",
                                                  gap: "5px",
                                                  opacity: isUpdating ? 0.7 : 1
                                                }}
                                              >
                                                {isUpdating ? <><Spinner size={12} /> Updating...</> : "Update date"}
                                              </button>
                                              {msg && (
                                                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                  {msg}
                                                </span>
                                              )}
                                            </div>
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "salary_forecast_in_actual_month" && (() => {
                                      const empName = m.employeeName || alert.employeeName;
                                      const empRole = m.role || alert.role;
                                      const monthLabel = m.monthLabel || alert.monthLabel;
                                      const forecastTotal = Number(m.forecastEmployerCost ?? alert.forecastEmployerCost ?? 0);
                                      const forecastSal = Number(m.forecastSalary ?? alert.forecastSalary ?? 0);
                                      const forecastErNic = Number(m.forecastErNic ?? alert.forecastErNic ?? 0);
                                      const forecastErPen = Number(m.forecastErPen ?? alert.forecastErPen ?? 0);
                                      const contractorAmt = Number(m.contractorAmount ?? alert.contractorAmount ?? 0);
                                      const startDate = m.startDate || alert.startDate;
                                      const defaultStartIso = m.suggestedNextStartIso || alert.suggestedNextStartIso || "";
                                      const chosenStart = salaryForecastStartDates[alert.alertKey] ?? defaultStartIso;
                                      const isBusy = !!resolvingSalaryForecast[alert.alertKey];
                                      const msg = salaryForecastMsg[alert.alertKey];

                                      return (
                                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                          {empName && <div><strong>Employee:</strong> {empName}{empRole ? ` (${empRole})` : ""}</div>}
                                          {monthLabel && <div><strong>Period:</strong> {monthLabel}</div>}
                                          {startDate && <div><strong>Current start date:</strong> {startDate}</div>}
                                          {isAdmin && (m.sheetRow || alert.sheetRow) && (
                                            <div><strong>Salaries row:</strong> {m.sheetRow || alert.sheetRow}{(m.colStartLetter || alert.colStartLetter) ? `, col ${m.colStartLetter || alert.colStartLetter}` : ""}</div>
                                          )}
                                          <div>
                                            <strong>Forecast amount included:</strong>{" "}
                                            <span style={{ fontWeight: "700", color: "#b91c1c" }}>
                                              £{forecastTotal.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                            </span>{" "}
                                            <span style={{ color: "#64748b" }}>
                                              (Salary £{forecastSal.toFixed(2)}, Er NICs £{forecastErNic.toFixed(2)}, Er pension £{forecastErPen.toFixed(2)})
                                            </span>
                                          </div>
                                          {contractorAmt > 0 && (
                                            <div style={{ color: "#92400e", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "5px", padding: "5px 8px", marginTop: "2px" }}>
                                              Also recorded under Contractors in {monthLabel}: <strong>£{contractorAmt.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                                            </div>
                                          )}
                                          {(m.explanation || alert.explanation) && (
                                            <div style={{ marginTop: "4px", padding: "7px 10px", backgroundColor: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#991b1b", lineHeight: "1.4" }}>
                                              {sanitizeSpreadsheetTerms(m.explanation || alert.explanation)}
                                            </div>
                                          )}
                                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                            <button
                                              type="button"
                                              className="triage-btn"
                                              onClick={() => handleResolveSalaryForecast(alert, "zero_out")}
                                              disabled={isBusy}
                                              style={{ padding: "5px 11px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                            >
                                              {isBusy ? "Saving..." : `Zero out for ${monthLabel || "month"}`}
                                            </button>
                                            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "4px" }}>
                                              <DateInput
                                                outputFormat="iso"
                                                value={chosenStart}
                                                onChange={(e) => setSalaryForecastStartDates(prev => ({ ...prev, [alert.alertKey]: e.target.value }))}
                                                disabled={isBusy}
                                                style={{ width: "auto", padding: "4px 6px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", color: "#1e293b", backgroundColor: "#fff" }}
                                              />
                                              <button
                                                type="button"
                                                className="triage-btn"
                                                onClick={() => handleResolveSalaryForecast(alert, "update_start_date")}
                                                disabled={isBusy || !chosenStart}
                                                style={{ padding: "5px 11px", background: "#0369a1", color: "#fff", border: "none", borderRadius: "5px", cursor: (isBusy || !chosenStart) ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: (isBusy || !chosenStart) ? 0.65 : 1 }}
                                              >
                                                Move start date
                                              </button>
                                            </div>
                                            <button
                                              type="button"
                                              className="triage-btn"
                                              onClick={() => handleResolveSalaryForecast(alert, "keep_forecast")}
                                              disabled={isBusy}
                                              style={{ padding: "5px 11px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                            >
                                              Keep on forecast
                                            </button>
                                            {msg && (
                                              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: msg.startsWith("✓") ? "#16a34a" : "#dc2626" }}>
                                                {msg}
                                              </span>
                                            )}
                                          </div>
                                        </div>
                                      );
                                    })()}

                                    {alert.alertType === "external_sheet_sync_error" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}</div>}
                                        {(m.fieldLabel || alert.fieldLabel) && <div><strong>Linked field:</strong> {m.fieldLabel || alert.fieldLabel}</div>}
                                        {(m.externalSheetName || alert.externalSheetName) && (m.externalCellRef || alert.externalCellRef) && (
                                          <div><strong>Source reference:</strong> {m.externalSheetName || alert.externalSheetName}!{m.externalCellRef || alert.externalCellRef}</div>
                                        )}
                                        <div style={{ marginTop: "2px", padding: "6px 9px", backgroundColor: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#991b1b", lineHeight: "1.4" }}>
                                          {isAdmin ? (m.lastError || alert.detail) : sanitizeSpreadsheetTerms(m.lastError || alert.detail || "Failed to read linked Google Sheet cell.")}
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "accounting_cross_check_drift" && isAdmin && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "6px" }}>
                                        {(m.monthLabel || alert.monthLabel) && (
                                          <div><strong>Closed month:</strong> {m.monthLabel || alert.monthLabel}</div>
                                        )}
                                        {Array.isArray(m.issues || alert.issues) && (m.issues || alert.issues).map((iss, idx) => (
                                          <div
                                            key={iss.key || idx}
                                            style={{
                                              padding: "5px 9px",
                                              backgroundColor: "#fef2f2",
                                              border: "1px solid #fecaca",
                                              borderRadius: "6px",
                                              color: "#991b1b",
                                              display: "flex",
                                              justifyContent: "space-between",
                                              gap: "12px",
                                              flexWrap: "wrap",
                                            }}
                                          >
                                            <span>
                                              <strong>{iss.label}</strong>
                                              {iss.status === "drifted_since_signoff" ? " (drifted since sign-off)" : ""}
                                            </span>
                                            <span>
                                              Pulse: £{Number(iss.pulseAmount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              {" · "}
                                              Accounting: £{Number(iss.accountingAmount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                                              {" · "}
                                              <strong>Variance: {Number(iss.variance || 0) < 0 ? "-" : ""}£{Math.abs(Number(iss.variance || 0)).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
                                            </span>
                                          </div>
                                        ))}
                                      </div>
                                    )}

                                    {alert.alertType === "unallocated_credit_note" && (
                                      <UnallocatedCreditNoteCard
                                        alert={alert}
                                        onViewInvoiceDetails={openInvoiceDetailsFromAlert}
                                      />
                                    )}

                                    {alert.alertType === "unlinked_commission_payee" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const targetClient = cInfo
                                        ? { ...cInfo, ...(tClientId ? { clientId: tClientId } : {}), clientName: cName || cInfo.clientName || "" }
                                        : { ...(tClientId ? { clientId: tClientId } : {}), clientName: cName };
                                      return (
                                        <UnlinkedCommissionPayeeCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          sessionId={sessionId}
                                          currencySymbol={cInfo?.currencySymbol || selectedClient?.currencySymbol}
                                          thousandsSeparator={cInfo?.thousandsSeparator || selectedClient?.thousandsSeparator}
                                          invalidateCachedClientData={invalidateCachedClientData}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          onOpenCommissions={
                                            typeof onNavCommissions === "function"
                                              ? () => onNavCommissions(targetClient)
                                              : typeof setActiveNav === "function"
                                                ? () => setActiveNav("commissions")
                                                : null
                                          }
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "commission_payable_on_payment" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      const targetClient = cInfo
                                        ? { ...cInfo, ...(tClientId ? { clientId: tClientId } : {}), clientName: cName || cInfo.clientName || "" }
                                        : { ...(tClientId ? { clientId: tClientId } : {}), clientName: cName };
                                      return (
                                        <PayableCommissionAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          sessionId={sessionId}
                                          currencySymbol={cInfo?.currencySymbol || selectedClient?.currencySymbol}
                                          thousandsSeparator={cInfo?.thousandsSeparator || selectedClient?.thousandsSeparator}
                                          invalidateCachedClientData={invalidateCachedClientData}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          onOpenCommissions={
                                            typeof onNavCommissions === "function"
                                              ? () => onNavCommissions(targetClient)
                                              : typeof setActiveNav === "function"
                                                ? () => setActiveNav("commissions")
                                                : null
                                          }
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "stale_cash_recon_carryover" && (() => {
                                      const cName = alert.clientName || selectedClient?.clientName || "";
                                      const cInfo = getClientInfoForAlert(alert, cName);
                                      const tClientId = cInfo?.clientId || selectedClient?.clientId || alert?.pulseClientId || alert?.clientId || "";
                                      return (
                                        <StaleCarryoverAlertCard
                                          alert={alert}
                                          user={currentUser}
                                          clientId={tClientId}
                                          clientName={cName}
                                          onResolved={() => removeResolvedProactiveAlert(alert.alertKey, alert.rowIndex)}
                                        />
                                      );
                                    })()}

                                    {alert.alertType === "unconfigured_initial_tax_placeholder" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Initial tax estimates need confirmation with an actual bill or best estimate.")}</div>
                                        <div>
                                          <a
                                            href={m.taxesUrl || alert.taxesUrl || `/pma?nav=taxes&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#0047AB",
                                              color: "#ffffff",
                                              fontSize: "var(--pma-text-xs, 11.5px)",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Review tax bills and estimates
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "sub_zero_cash_dip" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Projected operating cash balance dips below zero.")}</div>
                                        <div>
                                          <a
                                            href={m.cashUrl || alert.cashUrl || `/pma?nav=cash&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#b91c1c",
                                              color: "#ffffff",
                                              fontSize: "var(--pma-text-xs, 11.5px)",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Open cashflow forecast
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {alert.alertType === "tax_pot_shortfall" && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#334155", marginTop: "4px", marginBottom: "6px", display: "flex", flexDirection: "column", gap: "6px" }}>
                                        <div>{sanitizeSpreadsheetTerms(alert.detail || "Saved tax savings pot balance is below accrued unpaid tax.")}</div>
                                        <div>
                                          <a
                                            href={m.taxesUrl || alert.taxesUrl || `/pma?nav=taxes&client=${encodeURIComponent(alert.clientName || selectedClient?.clientName || "")}`}
                                            style={{
                                              display: "inline-block",
                                              padding: "4px 10px",
                                              borderRadius: "6px",
                                              background: "#b91c1c",
                                              color: "#ffffff",
                                              fontSize: "var(--pma-text-xs, 11.5px)",
                                              fontWeight: 600,
                                              textDecoration: "none",
                                            }}
                                          >
                                            Open taxes
                                          </a>
                                        </div>
                                      </div>
                                    )}

                                    {!KNOWN_PROACTIVE_TYPES.has(alert.alertType) && (
                                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
                                        {(m.endClientName || alert.endClientName) && <div><strong>End client:</strong> {m.endClientName || alert.endClientName}</div>}
                                        {(m.jobName || alert.jobName) && <div><strong>Job:</strong> {m.jobName || alert.jobName}{(m.projectCode || alert.projectCode) ? ` [${m.projectCode || alert.projectCode}]` : ""}</div>}
                                        {alert.detail && (
                                          <div style={{ marginTop: "4px", color: "#444" }}>
                                            {sanitizeSpreadsheetTerms(alert.detail)}
                                          </div>
                                        )}
                                      </div>
                                    )}

                                    {(() => {
                                      const prevAck = alert.previousAckInfo || m.previousAckInfo;
                                      if (!prevAck || (!prevAck.changeReason && !prevAck.acknowledgedAt)) return null;
                                      const ackWhen = prevAck.acknowledgedAt ? formatSeenTimestamp(prevAck.acknowledgedAt) : "";
                                      const ackWho = prevAck.acknowledgedBy ? ` by ${prevAck.acknowledgedBy}` : "";
                                      const rawReason = prevAck.changeReason || "Underlying figures changed";
                                      const cleanReason = isAdmin ? rawReason : sanitizeSpreadsheetTerms(stripRowInfo(rawReason));
                                      return (
                                        <div style={{
                                          marginTop: "6px",
                                          marginBottom: "4px",
                                          padding: "6px 10px",
                                          borderRadius: "6px",
                                          background: "#fffbeb",
                                          border: "1px solid #fde68a",
                                          color: "#92400e",
                                          fontSize: "var(--pma-text-xs, 11.5px)",
                                          lineHeight: "1.4",
                                        }}>
                                          <strong>Previously acknowledged</strong>
                                          {ackWhen || ackWho ? ` (${ackWhen}${ackWho})` : ""}
                                          {" — re-raised: "}
                                          {cleanReason}
                                        </div>
                                      );
                                    })()}

                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginTop: "6px" }}>
                                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#888" }}>
                                        {alert.firstSeen ? `First seen: ${formatSeenTimestamp(alert.firstSeen)}` : ""}
                                        {alert.firstSeen && alert.lastSeen ? " · " : ""}
                                        {alert.lastSeen ? `Last seen: ${formatSeenTimestamp(alert.lastSeen)}` : ""}
                                      </div>
                                      <div style={{ display: "flex", gap: "8px", flexWrap: "wrap" }}>
                                        {(() => {
                                          const cName = alert.clientName || selectedClient?.clientName;
                                          const clientInfo = getClientInfoForAlert(alert, cName);
                                          const jobTarget = getAlertJobTarget(alert, false, clientInfo);
                                          return (
                                            <>
                                              {alert.alertType === "accounting_cross_check_drift" && isAdmin && (
                                                <Link
                                                  href={`/pma?nav=crosscheck&client=${encodeURIComponent(cName || "")}&month=${encodeURIComponent(m.periodYm || alert.periodYm || "")}`}
                                                  className="triage-btn"
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0047AB", borderColor: "#bfdbfe", textDecoration: "none" }}
                                                >
                                                  Open cross-check
                                                </Link>
                                              )}
                                              {jobTarget && (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => handleViewJobOrExpense({ ...jobTarget, sourceProactiveAlert: alert })}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0284c7", borderColor: "#bae6fd" }}
                                                  title={jobTarget.isOutgoings ? "View Outgoings expense details" : "View and edit job details in pop-up"}
                                                >
                                                  {jobTarget.isOutgoings ? "View expense" : "View job"}
                                                </button>
                                              )}
                                              {alert.alertType === "deleted_invoice" && (() => {
                                                const isCnDeletedBtn = isCreditNoteAlert(alert);
                                                return (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => {
                                                    const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                                    const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/invoice slot\s*(\d+)/i)?.[1]);
                                                    const invoiceRef = m.stableJobKey || alert.stableJobKey || m.invoiceRef || alert.invoiceRef || (alert.detail && alert.detail.match(/(?:Invoice|Credit note)\s+([^\s(]+)/i)?.[1]);
                                                    setDeleteInvoiceTarget({
                                                      alert,
                                                      clientInfo,
                                                      clientName: cName,
                                                      clientId: clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "",
                                                      confirmedRow: rowNum ? Number(rowNum) : null,
                                                      slotNum: slotNum ? Number(slotNum) : null,
                                                      invoiceRef: invoiceRef ? String(invoiceRef).trim() : "",
                                                      jobName: m.jobName || alert.jobName,
                                                      endClientName: m.endClientName || alert.endClientName,
                                                      projectCode: m.projectCode || alert.projectCode,
                                                      amount: m.amount || alert.amount,
                                                      sentDate: m.sentDate || alert.sentDate,
                                                      isCreditNote: isCnDeletedBtn,
                                                    });
                                                  }}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca" }}
                                                  title={isCnDeletedBtn ? "Delete this credit note entry from Pulse" : "Delete this invoice entry from Pulse"}
                                                >
                                                  {isCnDeletedBtn ? "Delete credit note from Pulse" : "Delete invoice from Pulse"}
                                                </button>
                                                );
                                              })()}
                                              {alert.alertType === "deleted_expense" && (
                                                <button
                                                  className="triage-btn"
                                                  onClick={() => {
                                                    const rowNum = m.confirmedRow || alert.confirmedRow || (alert.detail && alert.detail.match(/row\s*(\d+)/i)?.[1]);
                                                    const slotNum = m.slotNum || alert.slotNum || (alert.detail && alert.detail.match(/expense slot\s*(\d+)/i)?.[1]);
                                                    const expRef = m.expRef || m.stableJobKey || alert.stableJobKey || (alert.detail && alert.detail.match(/Expense\s+([^\s(]+)/i)?.[1]);
                                                    setDeleteExpenseTarget({
                                                      alert,
                                                      clientInfo,
                                                      clientName: cName,
                                                      clientId: clientInfo?.clientId || selectedClient?.clientId || alert.pulseClientId || alert.clientId || "",
                                                      confirmedRow: rowNum ? Number(rowNum) : null,
                                                      slotNum: slotNum ? Number(slotNum) : null,
                                                      expRef: expRef ? String(expRef).trim() : "",
                                                      jobName: m.jobName || alert.jobName,
                                                      endClientName: m.endClientName || alert.endClientName,
                                                      description: m.description || alert.description,
                                                      amount: m.amount || alert.amount,
                                                      recDate: m.recDate || alert.recDate,
                                                    });
                                                  }}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#dc2626", borderColor: "#fecaca" }}
                                                  title="Delete this expense entry from Pulse"
                                                >
                                                  Delete expense from Pulse
                                                </button>
                                              )}
                                              {isAdmin &&
                                                alert.alertType === "job_structure_error" &&
                                                !(clientInfo?.clientMode === "supabase" && clientInfo?.sheetBridgeMode === "off") &&
                                                (m.sheetBridgeMode || alert.sheetBridgeMode) !== "off" &&
                                                (m.scope || alert.scope) !== "domain" &&
                                                (m.canAutoTidy || alert.canAutoTidy || /slot\s+[123]|empty.*slot|after an automatic placeholder/i.test(alert.detail || "")) && (
                                                <button
                                                  className="triage-btn"
                                                  disabled={tidyingAlertKey === (alert.alertKey || `row-${alert.rowIndex}`)}
                                                  onClick={() => handleTidyJobLayout(alert, clientInfo, cName)}
                                                  style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#0f766e", borderColor: "#99f6e4", whiteSpace: "nowrap" }}
                                                  title="Compact and resync invoice and expense entries on the paired Google Sheet"
                                                >
                                                  {tidyingAlertKey === (alert.alertKey || `row-${alert.rowIndex}`) ? "Tidying..." : "Tidy sheet layout"}
                                                </button>
                                              )}
                                              {(alert.alertType === "contractorsDashboardDiscr" || alert.alertType === "expenseDashboardDiscr") && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavOutgoings ? onNavOutgoings(selectedClient || clientInfo) : setActiveNav("outgoings")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign contractor costs</button>
                                              )}
                                              {alert.alertType === "passThroughDashboardDiscr" && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavPassThrough ? onNavPassThrough(selectedClient || clientInfo) : setActiveNav("passthrough")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#059669", borderColor: "#6ee7b7", whiteSpace: "nowrap" }}>Assign pass-through costs</button>
                                              )}
                                              {alert.alertType === "invoiceDashboardDiscr" && clientInfo && (
                                                <button className="triage-btn" onClick={() => onNavInvoices ? onNavInvoices(selectedClient || clientInfo) : setActiveNav("invoices")} style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px", color: "#ea580c", borderColor: "#fdba74", whiteSpace: "nowrap" }}>Assign invoices</button>
                                              )}
                                            </>
                                          );
                                        })()}
                                        <AlertSnoozeMenu
                                          alert={alert}
                                          isProactive={true}
                                          isInfo={false}
                                          sessionId={sessionId}
                                          isReadOnly={Boolean(currentUser?.isReadOnly)}
                                          refreshTaskCount={refreshTaskCount}
                                          exitState={exitState}
                                          onSnoozed={(_a, data, preset) => handleProactiveAlertSnoozed(alert, data, preset)}
                                          onCustomTask={() => handleOpenSnoozeModal(alert, true)}
                                          buttonStyle={{ fontSize: "var(--pma-text-sm, 12px)", padding: "4px 12px" }}
                                        />
                                        {renderNotesPreviewAndButton(alert, true, false, false)}
                                        <button
                                          className="triage-btn no-click-spinner"
                                          onClick={() => acknowledgeProactiveAlert(alert.alertKey, alert.rowIndex)}
                                          disabled={isExiting}
                                          style={{
                                            ...styles.buttonSecondary,
                                            fontSize: "var(--pma-text-sm, 12px)",
                                            padding: "4px 12px",
                                            ...(exitState?.kind === "acknowledged" ? { color: "#16a34a", borderColor: "#86efac", background: "#f0fdf4" } : {})
                                          }}
                                        >
                                          {exitState?.kind === "acknowledged" ? "✓ Acknowledged" : "✓ Acknowledge"}
                                        </button>
                                      </div>
                                    </div>
                                  </div>
                                )}
                              </AnimatedAlertExitWrapper>
                            );
                          })}
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Sticky bulk action bar for Proactive */}
                {proactiveBulkMode && proactiveBulkSelected.size > 0 && (
                  <div style={{
                    position: "sticky", bottom: 0, background: "#fff", borderTop: "2px solid #7c3aed",
                    padding: "12px", display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap",
                    boxShadow: "0 -2px 8px rgba(0,0,0,0.08)", zIndex: 10, marginTop: "12px"
                  }}>
                    <ToastBottomOffsetReserve offsetKey="alert-bulk-proactive" heightPx={66} />
                    <span style={{ fontSize: "var(--pma-text-base, 13px)", color: "#5b21b6", fontWeight: "600", flex: 1 }}>
                      {proactiveBulkSelected.size} alert{proactiveBulkSelected.size !== 1 ? "s" : ""} selected
                    </span>
                    <button className="triage-btn" onClick={() => proactiveBulkSnooze("1_week")} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze 1 week
                    </button>
                    <button className="triage-btn" onClick={() => proactiveBulkSnooze("month_end")} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#fffbeb", color: "#b45309", border: "1px solid #fcd34d", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Until month-end
                    </button>
                    <button className="triage-btn" onClick={bulkAcknowledgeProactive} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#f5f3ff", color: "#7c3aed", border: "1px solid #c4b5fd", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      {proactiveBulkSubmitting ? <><Spinner />Acknowledging...</> : `✓ Acknowledge ${proactiveBulkSelected.size} alert${proactiveBulkSelected.size !== 1 ? "s" : ""}`}
                    </button>
                    <button className="triage-btn" onClick={() => setShowProactiveBulkTaskModal(true)} disabled={proactiveBulkSubmitting}
                      style={{
                        background: "#d97706", color: "white", border: "none", borderRadius: "6px",
                        padding: "6px 12px", fontWeight: "600", fontSize: "var(--pma-text-sm, 12px)", cursor: "pointer",
                        opacity: proactiveBulkSubmitting ? 0.5 : 1
                      }}>
                      Snooze...
                    </button>
                  </div>
                )}
              </div>
            )}
          </>
        )}

        {/* Proactive bulk snooze modal */}
        {showProactiveBulkTaskModal && (
          <div style={bulkOverlayStyle} onClick={e => { if (e.target === e.currentTarget && !proactiveBulkSubmitting) setShowProactiveBulkTaskModal(false); }}>
            <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={bulkCardStyle}>
              <h3 style={styles.modalTitle}>Snooze {proactiveBulkSelected.size} alert{proactiveBulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
              <textarea value={proactiveBulkTaskNote} onChange={e => setProactiveBulkTaskNote(e.target.value)}
                placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <DateInput outputFormat="iso" value={proactiveBulkTaskSnoozeDate}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={e => setProactiveBulkTaskSnoozeDate(e.target.value)}
                    style={{ width: "auto", fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                  {proactiveBulkTaskSnoozeDate && (
                    <input type="time" value={proactiveBulkTaskSnoozeTime}
                      onChange={e => setProactiveBulkTaskSnoozeTime(e.target.value)}
                      style={{ fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                  )}
                </div>
                {proactiveBulkTaskSnoozeDate && (
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "6px" }}>
                    Alerts will be snoozed until {new Date(`${proactiveBulkTaskSnoozeDate}T${proactiveBulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                  </div>
                )}
              </div>
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={proactiveBulkSubmitting} onClick={() => setShowProactiveBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={proactiveBulkCreateTasks} disabled={proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate}
                  style={{
                    background: "#d97706", color: "white", border: "none",
                    borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "var(--pma-text-base, 13px)",
                    cursor: proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: proactiveBulkSubmitting || !proactiveBulkTaskSnoozeDate ? 0.5 : 1
                  }}>
                  {proactiveBulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${proactiveBulkSelected.size} alert${proactiveBulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bulk ignore modal */}
        {showBulkIgnoreModal && (
          <div style={bulkOverlayStyle} onClick={e => { if (e.target === e.currentTarget && !bulkSubmitting) setShowBulkIgnoreModal(false); }}>
            <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={bulkCardStyle}>
              <h3 style={styles.modalTitle}>Ignore {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>These alerts will be marked as ignored and removed from future triage runs.</p>
              <textarea value={bulkIgnoreReason} onChange={e => setBulkIgnoreReason(e.target.value)}
                placeholder="Reason for ignoring (optional)..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <label style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#475569" }}>Review after (optional):</label>
                <DateInput
                  outputFormat="iso"
                  value={bulkReviewAfterDate}
                  min={new Date().toISOString().split("T")[0]}
                  onChange={(e) => setBulkReviewAfterDate(e.target.value)}
                  style={{ width: "auto", fontSize: "var(--pma-text-sm, 12.5px)", padding: "5px 8px", border: "1px solid #cbd5e1", borderRadius: "4px" }}
                />
                {bulkReviewAfterDate && (
                  <button
                    type="button"
                    onClick={() => setBulkReviewAfterDate("")}
                    style={{ fontSize: "var(--pma-text-sm, 12px)", background: "none", border: "none", color: "#64748b", cursor: "pointer" }}
                  >
                    Clear
                  </button>
                )}
              </div>
              {(() => {
                const selectedAlertsForIgn = getBulkSelectedAlerts();
                const missingInboxAlerts = selectedAlertsForIgn.filter((a) => {
                  const t = String(a?.flagType || a?.alertType || a?.type || "");
                  const isInvOrDc =
                    t === "invoiceDashboardDiscr" ||
                    t === "invoice" ||
                    t === "contractorsDashboardDiscr" ||
                    t === "passThroughDashboardDiscr" ||
                    t === "expenseDashboardDiscr" ||
                    t === "expense";
                  return isInvOrDc && Array.isArray(a?.data?.flags) && String(a.data.flags[0] || "").trim() === "1";
                });
                if (missingInboxAlerts.length === 0) return null;
                const hasDraft = missingInboxAlerts.some(
                  (a) => String(a?.summary?.status || a?.data?.accounting?.[9] || a?.data?.accounting?.[5] || "").trim().toLowerCase() === "draft"
                );
                return (
                  <label style={{ marginTop: "10px", display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer", background: "#f8fafc", padding: "8px 10px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                    <input
                      type="checkbox"
                      checked={bulkAlsoIgnoreInInbox}
                      onChange={(e) => setBulkAlsoIgnoreInInbox(e.target.checked)}
                      style={{ marginTop: "2px", cursor: "pointer" }}
                    />
                    <span>
                      <strong>Also permanently hide from the unassigned inbox</strong>
                      <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                        {hasDraft
                          ? "One or more selected items are Draft — leave unticked if you still expect to assign them once issued."
                          : "Removes these items from Invoices / Direct costs inbox and KPI counts until restored."}
                      </span>
                    </span>
                  </label>
                );
              })()}
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={bulkSubmitting} onClick={() => { setShowBulkIgnoreModal(false); setBulkAlsoIgnoreInInbox(false); }} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={bulkIgnore} disabled={bulkSubmitting}
                  style={{
                    background: "#dc2626", color: "white", border: "none", borderRadius: "6px",
                    padding: "9px 18px", fontWeight: "600", fontSize: "var(--pma-text-base, 13px)", cursor: "pointer",
                    opacity: bulkSubmitting ? 0.5 : 1
                  }}>
                  {bulkSubmitting ? <><Spinner />Ignoring...</> : `Ignore ${bulkSelected.size} alert${bulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

        {/* Bulk snooze modal */}
        {showBulkTaskModal && (
          <div style={bulkOverlayStyle} onClick={e => { if (e.target === e.currentTarget && !bulkSubmitting) setShowBulkTaskModal(false); }}>
            <div onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)} style={bulkCardStyle}>
              <h3 style={styles.modalTitle}>Snooze {bulkSelected.size} alert{bulkSelected.size !== 1 ? "s" : ""}</h3>
              <p style={styles.modalSubtitle}>Snoozed alerts move to the Snoozed tab and are shared with everyone assigned to this client. They will return automatically when the snooze date arrives.</p>
              <textarea value={bulkTaskNote} onChange={e => setBulkTaskNote(e.target.value)}
                placeholder="Optional note for these alerts..." style={styles.modalTextarea} autoFocus />
              <div style={{ marginTop: "12px", borderTop: "1px solid #eee", paddingTop: "12px" }}>
                <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#444", marginBottom: "8px" }}>Snooze until</div>
                <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
                  <DateInput outputFormat="iso" value={bulkTaskSnoozeDate}
                    min={new Date().toISOString().split("T")[0]}
                    onChange={e => setBulkTaskSnoozeDate(e.target.value)}
                    style={{ width: "auto", fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px" }} />
                  {bulkTaskSnoozeDate && (
                    <input type="time" value={bulkTaskSnoozeTime}
                      onChange={e => setBulkTaskSnoozeTime(e.target.value)}
                      style={{ fontSize: "var(--pma-text-input, 13px)", padding: "6px 8px", border: "1px solid #ddd", borderRadius: "4px", width: "100px" }} />
                  )}
                </div>
                {bulkTaskSnoozeDate && (
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d97706", marginTop: "6px" }}>
                    Alerts will be snoozed until {new Date(`${bulkTaskSnoozeDate}T${bulkTaskSnoozeTime}:00`).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}.
                  </div>
                )}
              </div>
              <div style={styles.modalButtons}>
                <button className="triage-btn" disabled={bulkSubmitting} onClick={() => setShowBulkTaskModal(false)} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={bulkCreateTasks} disabled={bulkSubmitting || !bulkTaskSnoozeDate}
                  style={{
                    background: "#d97706", color: "white", border: "none",
                    borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "var(--pma-text-base, 13px)",
                    cursor: bulkSubmitting || !bulkTaskSnoozeDate ? "not-allowed" : "pointer", opacity: bulkSubmitting || !bulkTaskSnoozeDate ? 0.5 : 1
                  }}>
                  {bulkSubmitting ? <><Spinner />Snoozing...</> : `Snooze ${bulkSelected.size} alert${bulkSelected.size !== 1 ? "s" : ""}`}
                </button>
              </div>
            </div>
          </div>
        )}

      </div>

      {/* Full AutoLog entry modal */}
      {autoLogModalAlert && (() => {
        const modalRawDetail = autoLogModalAlert.detail || autoLogModalAlert.detailsSnippet || autoLogModalAlert.metadata?.details || "";
        const modalRawHeading = autoLogModalAlert.heading || autoLogModalAlert.metadata?.summary || "";
        const modalFullText = parseRetroactiveOutgoingsDetail(modalRawDetail, modalRawHeading).fullText || modalRawDetail;
        const modalDisplayText = isAdmin
          ? modalFullText
          : String(modalFullText)
              .split(/\r?\n/)
              .map(l => (l.match(/^\s*/)?.[0] || "") + sanitizeSpreadsheetTerms(l.trim()))
              .join("\n");
        const modalCleanHeading = String(autoLogModalAlert.heading || "").replace(/\(\s*Δ\s*([+-]?£-?[\d,]+(?:\.\d+)?)\s*\)/g, "($1)");
        const modalDisplayHeading = isAdmin ? modalCleanHeading : sanitizeSpreadsheetTerms(modalCleanHeading);

        return (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget) setAutoLogModalAlert(null); }}>
            <div style={{ ...styles.modalCard, maxWidth: "680px", width: "95%" }}>
              <h3 style={styles.modalTitle}>AutoLog entry: Retroactive P&L outgoings update</h3>
              <p style={{ ...styles.modalSubtitle, marginBottom: "8px" }}>
                <strong>Client:</strong> {autoLogModalAlert.clientName}
                {autoLogModalAlert.timestamp && <span style={{ marginLeft: "10px" }}>• <strong>Timestamp:</strong> {autoLogModalAlert.timestamp}</span>}
              </p>
              {modalDisplayHeading && (
                <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#374151", marginBottom: "8px" }}>
                  {modalDisplayHeading}
                </div>
              )}
              <div style={{
                fontFamily: "monospace",
                fontSize: "var(--pma-text-xs, 11px)",
                color: "#1e293b",
                backgroundColor: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                padding: "10px 12px",
                whiteSpace: "pre-wrap",
                wordBreak: "break-word",
                maxHeight: "380px",
                overflowY: "auto"
              }}>
                {modalDisplayText}
              </div>
              <div style={{ ...styles.modalButtons, marginTop: "16px", display: "flex", justifyContent: "flex-end", gap: "8px" }}>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => {
                    navigator.clipboard.writeText(modalDisplayText);
                    setCopiedAutoLog(true);
                    setTimeout(() => setCopiedAutoLog(false), 2000);
                  }}
                  style={styles.buttonSecondary}
                >
                  {copiedAutoLog ? "Copied" : "Copy to clipboard"}
                </button>
                <button
                  type="button"
                  className="triage-btn"
                  onClick={() => setAutoLogModalAlert(null)}
                  style={{ ...styles.buttonSecondary, background: "#1f2937", color: "#fff", borderColor: "#1f2937" }}
                >
                  Close
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {retainerAlertResolution && (
        <RetainerAlertResolutionModal
          resolutionType={retainerAlertResolution.resolutionType}
          alertMeta={retainerAlertResolution.alertMeta}
          alertKey={retainerAlertResolution.alertKey}
          sessionId={sessionId}
          clientId={retainerAlertResolution.clientId || selectedClient?.clientId || ""}
          clientName={retainerAlertResolution.alertMeta?.clientName || selectedClient?.clientName}
          isAdmin={isAdmin}
          onClose={() => setRetainerAlertResolution(null)}
          onResolved={(resolvedKey, resolvedRowIndex) => removeResolvedProactiveAlert(resolvedKey, resolvedRowIndex)}
        />
      )}
      {retainerMoveInvoice && (
        <RetainerMoveInvoiceModal
          alertMeta={retainerMoveInvoice.alertMeta}
          alertKey={retainerMoveInvoice.alertKey}
          sessionId={sessionId}
          clientId={retainerMoveInvoice.clientId || selectedClient?.clientId || ""}
          clientName={retainerMoveInvoice.alertMeta?.clientName || selectedClient?.clientName}
          isAdmin={isAdmin}
          onClose={() => setRetainerMoveInvoice(null)}
          onResolved={(resolvedKey, resolvedRowIndex) => removeResolvedProactiveAlert(resolvedKey, resolvedRowIndex)}
        />
      )}
      {retainerSplitInvoice && (
        <RetainerSplitInvoiceModal
          alertMeta={retainerSplitInvoice.alertMeta}
          alertKey={retainerSplitInvoice.alertKey}
          sessionId={sessionId}
          clientId={retainerSplitInvoice.clientId || selectedClient?.clientId || ""}
          clientName={retainerSplitInvoice.alertMeta?.clientName || selectedClient?.clientName}
          isAdmin={isAdmin}
          onClose={() => setRetainerSplitInvoice(null)}
          onResolved={(resolvedKey, resolvedRowIndex) => removeResolvedProactiveAlert(resolvedKey, resolvedRowIndex)}
        />
      )}

      {retainerChangeSendDates && (
        <RetainerChangeSendDatesModal
          isOpen={Boolean(retainerChangeSendDates)}
          target={retainerChangeSendDates}
          onClose={() => setRetainerChangeSendDates(null)}
          onUpdated={async (result) => {
            const activeTarget = retainerChangeSendDates;
            const activeAlert = activeTarget?.alert;
            if (activeAlert?.alertType === "retainer_invoice" && result?.movedIntoFuture) {
              if (activeAlert.alertKey) {
                try {
                  const resolutionText = result.updatedExpectedDate
                    ? `Changed expected retainer send date to ${result.updatedExpectedDate} (moved into the future)`
                    : "Changed expected retainer send dates into the future";
                  const targetId = activeTarget.clientId || activeAlert.pulseClientId || activeAlert.clientId || selectedClient?.clientId || "";
                  await fetch("/api/triage", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                      action: "resolve_proactive_alert",
                      alertKey: activeAlert.alertKey,
                      ...(targetId ? { clientId: targetId } : {}),
                      clientName: activeTarget.clientName || activeAlert.clientName || selectedClient?.clientName,
                      sessionId,
                      alertData: activeAlert,
                      rowIndex: activeAlert.rowIndex,
                      resolution: resolutionText,
                    }),
                  });
                } catch (resolveErr) {
                  console.error("Failed to auto-acknowledge retainer alert after moving send dates:", resolveErr);
                }
              }
              removeResolvedProactiveAlert(activeAlert.alertKey, activeAlert.rowIndex);
            } else {
              loadProactiveAlerts();
            }
          }}
        />
      )}

      {viewingJobTarget && (
        <PmaJobModalHost
          isOpen={Boolean(viewingJobTarget)}
          target={viewingJobTarget}
          isAdmin={isAdmin}
          onClose={(saved, closeMeta) => {
            const target = viewingJobTarget;
            setViewingJobTarget(null);
            if ((saved === true || closeMeta?.commissionsSaved) && target) {
              const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
              const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
              if (cacheKey) {
                invalidateCachedClientData?.(cacheKey, saved === true ? null : undefined);
              }
              const srcAlert = target.sourceProactiveAlert;
              if (srcAlert?.alertType) {
                fetch("/api/triage", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    action: "revalidate_proactive_alert",
                    clientName: srcAlert.clientName || cName || "",
                    ...(target.clientId || selectedClient?.clientId ? { clientId: target.clientId || selectedClient?.clientId } : {}),
                    alertType: srcAlert.alertType,
                    alertKey: srcAlert.alertKey || "",
                    legacyAlertKey: srcAlert.legacyAlertKey || srcAlert.metadata?.legacyAlertKey || "",
                    stableJobKey: srcAlert.stableJobKey || srcAlert.metadata?.stableJobKey || "",
                    confirmedRow: srcAlert.confirmedRow || srcAlert.metadata?.confirmedRow || null,
                    rowIndex: srcAlert.rowIndex ?? null,
                    sessionId,
                  }),
                })
                  .then((r) => r.json())
                  .then((data) => {
                    if (!data?.success) return;
                    if (data.resolved) {
                      removeResolvedProactiveAlert(srcAlert.alertKey, srcAlert.rowIndex, {
                        kind: "actioned",
                        label: "Resolved",
                        toastMessage: data.message || "Alert automatically cleared after saving job changes.",
                      });
                    } else if (data.updatedAlert) {
                      setProactiveAlerts((prev) =>
                        prev.map((a) =>
                          (srcAlert.alertKey && a.alertKey === srcAlert.alertKey) ||
                          (srcAlert.rowIndex != null && a.rowIndex === srcAlert.rowIndex)
                            ? { ...a, ...data.updatedAlert, metadata: { ...(a.metadata || {}), ...(data.updatedAlert.metadata || {}) } }
                            : a
                        )
                      );
                    }
                  })
                  .catch(() => { });
              }
            }
          }}
        />
      )}

      {viewingOutgoingsTarget && (
        <OutgoingsDetailModal
          isOpen={Boolean(viewingOutgoingsTarget)}
          target={viewingOutgoingsTarget}
          onClose={(saved) => {
            const target = viewingOutgoingsTarget;
            setViewingOutgoingsTarget(null);
            if (saved === true && target) {
              const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
              const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
              if (cacheKey) invalidateCachedClientData?.(cacheKey);
            }
          }}
          onSaved={({ target, blocks, cellTotal, isAlertedEntry, updatedBlock, resolvedAlert, resolutionMessage }) => {
            if (!target) return;
            const cName = target.clientName || target.client?.clientName || selectedClient?.clientName;
            const cacheKey = target.clientId || target.client?.clientId || selectedClient?.clientId || (cName && allClientsMap?.[cName]?.clientId) || cName || "";
            if (cacheKey) invalidateCachedClientData?.(cacheKey);
            if (resolvedAlert === true) {
              resolveOutgoingsAlerts(target, {
                resolution: resolutionMessage || "Updated expense details",
              });
              return;
            }
            const srcAlert = target.sourceProactiveAlert || target.sourceAlert;
            if (srcAlert?.alertType === "stale_unrecon_gap" && Array.isArray(blocks)) {
              const realReceivedTotal = Math.round(
                blocks
                  .filter((b) => {
                    const bId = String(b?.appId || "").trim();
                    const bUpper = bId.toUpperCase();
                    if (!bId || bUpper.startsWith("PLACE-COMM-")) return false;
                    return !isPlaceholderExpense(bId, b?.description, b?.status);
                  })
                  .reduce((sum, b) => sum + (parseFloat(String(b?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0), 0) * 100
              ) / 100;
              const cellBudgetTotal = Math.round((Number(cellTotal) || 0) * 100) / 100;
              setProactiveAlerts((prev) =>
                prev.map((a) => {
                  const isMatch =
                    (srcAlert.alertKey && a.alertKey === srcAlert.alertKey) ||
                    (srcAlert.rowIndex != null && a.rowIndex === srcAlert.rowIndex);
                  if (!isMatch) return a;
                  const patchFields = {
                    cellBudgetTotal: cellBudgetTotal.toFixed(2),
                    realReceivedTotal: realReceivedTotal.toFixed(2),
                  };
                  if (isAlertedEntry && updatedBlock) {
                    const nextAmt = parseFloat(String(updatedBlock.amount ?? "").replace(/[£$€,\s]/g, ""));
                    if (Number.isFinite(nextAmt)) patchFields.amount = nextAmt.toFixed(2);
                    if (updatedBlock.recDate !== undefined) patchFields.recDate = updatedBlock.recDate;
                    if (updatedBlock.payDate !== undefined) patchFields.payDate = updatedBlock.payDate;
                    if (updatedBlock.description !== undefined) patchFields.description = updatedBlock.description;
                    if (updatedBlock.appId) patchFields.appId = updatedBlock.appId;
                  }
                  return {
                    ...a,
                    ...patchFields,
                    metadata: { ...(a.metadata || {}), ...patchFields },
                  };
                })
              );
            }
          }}
          onDeleted={handleOutgoingsDeleted}
          onMoved={handleOutgoingsMoved}
          isAdmin={isAdmin}
        />
      )}

      {viewingInvoiceDetails && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoiceDetails)}
          target={viewingInvoiceDetails}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingInvoiceDetails(null)}
        />
      )}

      {viewingExpenseDetails && (
        <ExpenseDetailsModal
          isOpen={Boolean(viewingExpenseDetails)}
          target={viewingExpenseDetails}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingExpenseDetails(null)}
        />
      )}

      {deleteInvoiceTarget && (
        <DeleteInvoiceFromPulseModal
          isOpen={Boolean(deleteInvoiceTarget)}
          target={deleteInvoiceTarget}
          sessionId={sessionId}
          isAdmin={isAdmin}
          onClose={() => setDeleteInvoiceTarget(null)}
          onDeleted={(alertKey, rowIndex) => {
            setDeleteInvoiceTarget(null);
            removeResolvedProactiveAlert(alertKey, rowIndex);
          }}
        />
      )}

      {deleteExpenseTarget && (
        <DeleteExpenseFromPulseModal
          isOpen={Boolean(deleteExpenseTarget)}
          target={deleteExpenseTarget}
          sessionId={sessionId}
          isAdmin={isAdmin}
          onClose={() => setDeleteExpenseTarget(null)}
          onDeleted={(alertKey, rowIndex) => {
            setDeleteExpenseTarget(null);
            removeResolvedProactiveAlert(alertKey, rowIndex);
          }}
        />
      )}

      {yeJournalModalTarget && (
        <YeJournalReviewModal
          isOpen={Boolean(yeJournalModalTarget)}
          onClose={() => setYeJournalModalTarget(null)}
          clientId={yeJournalModalTarget.clientId || selectedClient?.clientId || ""}
          clientName={yeJournalModalTarget.clientName || selectedClient?.clientName || ""}
          focusPeriodYm={yeJournalModalTarget.focusPeriodYm || ""}
          initialTab={yeJournalModalTarget.initialTab || "journals"}
          openedFromAlert={Boolean(yeJournalModalTarget.openedFromAlert)}
          originAlertKey={yeJournalModalTarget.alertKey || ""}
          sessionId={sessionId || ""}
          onSaved={(saveRes) => {
            const targetKey = yeJournalModalTarget.alertKey;
            const targetRow = yeJournalModalTarget.rowIndex;
            const targetClientId = yeJournalModalTarget.clientId || selectedClient?.clientId || "";
            const targetClientName = yeJournalModalTarget.clientName || selectedClient?.clientName || "";
            const extraKeys = Array.isArray(saveRes?.autoAcknowledgedAlertKeys)
              ? saveRes.autoAcknowledgedAlertKeys
              : [];
            setYeJournalModalTarget(null);
            if (targetClientId || targetClientName) {
              invalidateCachedClientData?.(
                targetClientId ? { clientId: targetClientId, clientName: targetClientName } : targetClientName,
                ["expenses", "outgoings", "views", "cash", "performance", "dashboard", "nbtofind"]
              );
            }
            const allKeys = [...new Set([targetKey, ...extraKeys].filter(Boolean))];
            for (const k of allKeys) {
              removeResolvedProactiveAlert(k, k === targetKey ? targetRow : null);
            }
          }}
        />
      )}

      <style jsx>{`
        @media (max-width: 640px) {
          .alert-selection-card {
            padding: 14px 12px !important;
          }
        }
      `}</style>
    </div>
  
  );
}
