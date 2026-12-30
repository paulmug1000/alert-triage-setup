import React from "react";
import { scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding, SAFE_AREA_MODAL_PADDING } from "../../hooks/useMobileVisualViewport";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import SplitMonthCard from "../SplitMonthCard";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderInvoice, isPlaceholderExpense, isDraftInvoice, isDraftExpense, isCrmDeal, isNoEndDateSentinel, normalizeLikelihoodInput, MIN_INPUT_MONTH, MAX_INPUT_MONTH, sanitizeSpreadsheetTerms, getTodayLocalIsoDate, formatInvoiceRefForDisplay } from "../../utils/helpers";
import { sumRealReceivedJobExpenses, computeJobCostingContractorFromBills } from "../../utils/jobItemsHelpers";
import InvoicesNewJobModal from "../InvoicesNewJobModal";
import AssignAccountingItemsModal from "../AssignAccountingItemsModal";
import InvoiceDetailsModal from "../InvoiceDetailsModal";
import ExpenseDetailsModal from "../ExpenseDetailsModal";
import { CrmSyncIcon } from "../CrmSyncBadge";
import JobCommissionsModal from "../JobCommissionsModal";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { buildJobNoteKey, buildJobNoteLabel } from "../../utils/pulseNotesKeys";
import RetainerChangeSendDatesModal from "../RetainerChangeSendDatesModal";
import { CrmModalOverrideBanner, ExternalSheetFieldTrigger, ExternalSheetModalToggle, MarkPipelineAlreadyConfirmedButton, AdminDeleteJobDiagnostics, AdminCrmDeleteOverrideCheckbox, RoleModalExtensionsHost } from "../jobs/JobsRoleExtensions";
import PortalJobModalItemsSection from "./PortalJobModalItemsSection";
import JobPhasingScheduleSection from "./jobs/JobPhasingScheduleSection";
import RetainerLifecycleSection from "./jobs/RetainerLifecycleSection";
import ClosedMonthDateChangeModal from "./jobs/ClosedMonthDateChangeModal";
import {
  JobExcludeBookingsCheckbox,
  JobBookingsDeltaPreviewStrip,
  JobBookingsHistorySection,
} from "./jobs/JobBookingsAdjustmentStrip";
import {
  estimateModalBookingsDeltaPreview,
  parseBookingDateYm,
  getLondonTodayYm,
} from "../../utils/bookingAdjustmentsEngine";

export default function PortalJobEditModal({ ctx }) {
  const {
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
    clientId,
    clientName,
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
    deleteJobPrompt,
    editingJob,
    editingJobCostMatchInfo,
    editingJobInvoiceMatchInfo,
    editingJobOverride,
    enableSplit,
    evenSplit,
    existingClientsList,
    existingVarConvertEligibility,
    extLinkModalTarget,
    externalSheetLinkingEnabled,
    invoiceNumberFormatting,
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
    handleRenewalJobClick,
    handleSaveJob,
    handleSplitFixedRetainer,
    handleUnconfirmJob,
    hasEditingJobChanges,
    isClientJobCosting,
    isConfirming,
    isConvertingExistingToVar,
    isCrmModalUnlocked,
    isDeleting,
    isEditFieldLocked,
    isEditingCrmDeal,
    isEditingCrmPipelineDeal,
    isMovingInvoice,
    isPersistedEditingJob,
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
    newJobFromInvoice,
    normalizeAmount,
    onCommissionsChanged,
    onRefresh,
    onViewInJobs,
    openNotes,
    overAllocationWarnings,
    prefetchedCatalogByType,
    productLineOptions,
    reloadCommissions,
    remaining,
    requestCloseEditingModal,
    resetPipelineSectionStates,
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
    setEditingJob,
    setEnableSplit,
    setExtLinkModalTarget,
    setFormulaOverridePrompt,
    setFormulaOverrideSaving,
    setIsCrmModalUnlocked,
    setLockedMonths,
    setNewJobFromInvoice,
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
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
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
    updateJobCostingField,
    user,
    validLocked,
    varForecastScrollRef,
    viewingExpenseDetails,
    viewingInvoiceDetails,
  } = ctx;

  const [activePhasingMode, setActivePhasingMode] = React.useState(
    () => String(editingJob?.recognitionMode || "straight_line")
  );
  const phasingCompiledSplitRef = React.useRef(null);
  const lifecycleMutatedRef = React.useRef(false);
  React.useEffect(() => {
    setActivePhasingMode(String(editingJob?.recognitionMode || "straight_line"));
    phasingCompiledSplitRef.current = null;
    lifecycleMutatedRef.current = false;
  }, [editingJob?.jobUuid, editingJob?.recognitionMode]);

  const isJobModalOpen = Boolean(editingJob);
  React.useEffect(() => {
    if (!isJobModalOpen || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && /^(INPUT|TEXTAREA|SELECT)$/i.test(String(active.tagName || "")) && !active.closest?.(".portal-job-modal-overlay")) {
      active.blur();
    }
  }, [isJobModalOpen]);

  return (
    <>
      {/* Job Edit / Add Modal */}
      {editingJob && (
        <div
          className="portal-job-modal-overlay"
          role="dialog"
          aria-modal="true"
          aria-label="Job details"
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            display: "flex",
            alignItems: mobileViewport ? "stretch" : "center",
            justifyContent: "center",
            zIndex: modalZIndex,
            padding: getSafeAreaOverlayPadding(mobileViewport, 6, "1rem"),
            boxSizing: "border-box",
            overscrollBehavior: "contain",
          }}
        >
          <div
            aria-hidden="true"
            onClick={requestCloseEditingModal}
            style={{
              position: "absolute",
              inset: 0,
              background: "rgba(15, 23, 42, 0.55)",
              backdropFilter: "blur(4px)",
              WebkitBackdropFilter: "blur(4px)",
              zIndex: 0,
            }}
          />
          <div
            className="portal-job-modal-card"
            style={{
              position: "relative",
              zIndex: 1,
              background: "#ffffff",
              borderRadius: "12px",
              boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
              maxWidth: mobileViewport ? "100%" : "min(860px, 100%)",
              width: "100%",
              minWidth: 0,
              height: mobileViewport ? "100%" : undefined,
              maxHeight: mobileViewport ? "100%" : "90dvh",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              fontFamily: "var(--font-pulse-sans)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header (Fixed at top) */}
            <div
              className="portal-job-modal-header"
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
                borderBottom: "1px solid #e2e8f0",
                padding: "1.25rem 1.75rem 1rem",
                background: "#ffffff",
                flexShrink: 0,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <h3 style={{ margin: 0, fontSize: "1.25rem", fontWeight: 700, color: "#0047AB" }}>
                  {customModalHeading || (isReadOnly ? "View job" : (isPersistedEditingJob ? "Edit job" : "Add new job"))}
                </h3>
                {isReadOnly && (
                  <span
                    style={{
                      background: "#f1f5f9",
                      color: "#475569",
                      border: "1px solid #cbd5e1",
                      borderRadius: "12px",
                      padding: "2px 8px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 600,
                    }}
                  >
                    Read-only
                  </span>
                )}
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {isPersistedEditingJob && !editingJob.isVariableRetainerSeries && (
                  <ExternalSheetModalToggle
                    canManageAdvanced={canManageAdvanced}
                    externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                    externalSheetLinks={editingJob.externalSheetLinks || null}
                    onLinkField={(ft) =>
                      setExtLinkModalTarget({
                        jobUuid: editingJob.jobUuid || null,
                        tabName: String(editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed",
                        rowNum: editingJob.rowNumber,
                        jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                        fieldType: ft,
                        currentLink: editingJob.externalSheetLinks?.[ft] || null,
                      })
                    }
                  />
                )}
                {modalOnly && isPersistedEditingJob && typeof onViewInJobs === "function" && (
                  <a
                    href={typeof getViewInJobsHref === "function" ? getViewInJobsHref(editingJob) : "/pulse?view=jobs&period=all"}
                    onClick={(e) => {
                      if (e.ctrlKey || e.metaKey || e.shiftKey || e.altKey || e.button !== 0) {
                        return;
                      }
                      e.preventDefault();
                      if (isSaving || isConfirming || isDeleting || isMovingInvoice) return;
                      if (
                        hasEditingJobChanges() &&
                        typeof window !== "undefined" &&
                        !window.confirm("You have unsaved changes to this job. Leave without saving?")
                      ) {
                        return;
                      }
                      const targetJob = editingJob;
                      setEditingJob(null);
                      setCustomModalHeading(null);
                      onViewInJobs(targetJob);
                    }}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#0047AB",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 600,
                      textDecoration: "none",
                      whiteSpace: "nowrap",
                      cursor: "pointer",
                    }}
                  >
                    View in jobs →
                  </a>
                )}
                {isPersistedEditingJob && (() => {
                  const jKey = buildJobNoteKey(editingJob);
                  const jSum = getEntitySummary(jKey);
                  const pSum = getParentSummary(jKey);
                  const combinedCount = (jSum?.count || 0) + (pSum?.count || 0);
                  const combinedOpen = (jSum?.openNotifyCount || 0) + (pSum?.openNotifyCount || 0);
                  const combinedUnread = (jSum?.unreadReplyCount || 0) + (pSum?.unreadReplyCount || 0);
                  return (
                    <PulseNoteTrigger
                      variant="pill"
                      label="Job notes"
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
                          entityLabel: buildJobNoteLabel(editingJob),
                          drawerTitle: "Job notes",
                          contextMeta: {
                            jobKey: jKey,
                            projectCode: editingJob.projectCode || "",
                            tabType: editingJob.type || "Confirmed",
                          },
                        })
                      }
                    />
                  );
                })()}
                <button
                  type="button"
                  onClick={requestCloseEditingModal}
                  disabled={isSaving || isConfirming || isDeleting}
                  style={{
                    background: "transparent",
                    border: "none",
                    fontSize: "var(--pma-text-xl, 18px)",
                    cursor: "pointer",
                    color: "#64748b",
                  }}
                >
                  ✕
                </button>
              </div>
            </div>

            {/* Scrollable Form Body */}
            <div
              ref={jobModalBodyRef}
              onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, jobModalBodyRef.current)}
              className="portal-job-modal-body"
              style={{
                flex: 1,
                minHeight: 0,
                overflowY: "auto",
                overflowX: "hidden",
                WebkitOverflowScrolling: "touch",
                padding: "1.25rem 1.75rem",
                overscrollBehavior: "contain",
              }}
            >
              {saveError && (
                <div
                  style={{
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    borderRadius: "6px",
                    padding: "0.6rem 0.85rem",
                    color: "#991b1b",
                    fontSize: "var(--pma-text-sm, 12px)",
                    marginBottom: "1rem",
                  }}
                >
                  {saveError}
                </div>
              )}

              {(overAllocationWarnings.invoicesOver || overAllocationWarnings.expensesOver) && (
                <div
                  style={{
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: "6px",
                    padding: "0.6rem 0.85rem",
                    color: "#92400e",
                    fontSize: "var(--pma-text-sm, 12px)",
                    marginBottom: "1rem",
                    display: "flex",
                    flexDirection: "column",
                    gap: "4px",
                  }}
                >
                  <div style={{ fontWeight: 700 }}>Over-allocation warning</div>
                  {overAllocationWarnings.invoicesOver && <div>{overAllocationWarnings.invoicesMessage}</div>}
                  {overAllocationWarnings.expensesOver && <div>{overAllocationWarnings.expensesMessage}</div>}
                </div>
              )}

              <CrmModalOverrideBanner
                canManageAdvanced={canManageAdvanced}
                isCrmDeal={isEditingCrmDeal}
                crmDisplayName={crmDisplayName}
                isUnlocked={isCrmModalUnlocked}
                override={editingJobOverride}
                projectCode={editingJob.projectCode || ""}
                clientId={clientId || ""}
                clientName={clientName || ""}
                onRequestUnlock={() =>
                  setCrmUnlockPrompt({
                    crmDisplayName,
                    jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                    isConfirmed: String(editingJob.type || "").toLowerCase() === "confirmed",
                  })
                }
                onRelock={() => {
                  setIsCrmModalUnlocked(false);
                  setCrmUnlockNote("");
                }}
                onAfterResolve={() => {
                  onRefresh?.();
                }}
                onError={(msg) => setSaveError(msg)}
              />

              <form id="job-modal-form" onSubmit={handleSaveJob} style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", maxWidth: "100%", minWidth: 0 }}>
                <fieldset disabled={isReadOnly} style={{ border: "none", padding: 0, margin: 0, display: "flex", flexDirection: "column", gap: "1rem", minWidth: 0, width: "100%", maxWidth: "100%" }}>
                  {isEditingCrmDeal && (
                    <div style={{ marginBottom: "-0.25rem", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span
                        title={crmDisplayName ? `Synced with ${crmDisplayName}` : "Synced with CRM"}
                        style={{
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: "normal",
                          color: "#64748b",
                          background: "#f1f5f9",
                          padding: "2px 7px",
                          borderRadius: "4px",
                          border: "1px solid #e2e8f0",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        <CrmSyncIcon size={11} color="#64748b" />
                        <span>Syncing with CRM</span>
                      </span>
                      {editingJobOverride && (
                        <span
                          style={{
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            color: "#b45309",
                            background: "#fffbeb",
                            padding: "2px 8px",
                            borderRadius: "4px",
                            border: "1px solid #fde68a",
                          }}
                        >
                          Updated manually — awaiting {crmDisplayName} update
                        </span>
                      )}
                    </div>
                  )}

                  {/* Row 1: Client Name (25%) | Job Name (75%) */}
                  <div className="modal-form-row modal-form-row-1" style={{ display: "grid", gridTemplateColumns: "1fr 3fr", gap: "0.75rem" }}>
                    <div title={getFieldLockTitle("client")}>
                      <label style={formLabelStyle} title="Compulsory field">Client name *</label>
                      <input
                        type="text"
                        required
                        list="pulse-jobs-existing-clients-list"
                        disabled={isEditFieldLocked("client")}
                        title={getFieldLockTitle("client")}
                        value={editingJob.client || ""}
                        onChange={(e) => setEditingJob({ ...editingJob, client: e.target.value })}
                        style={getFieldInputStyle("client", false)}
                      />
                      <datalist id="pulse-jobs-existing-clients-list">
                        {existingClientsList.map((c) => (
                          <option key={c} value={c} />
                        ))}
                      </datalist>
                    </div>
                    <div title={getFieldLockTitle("jobName")}>
                      <label style={formLabelStyle} title="Compulsory field">Job name *</label>
                      <input
                        type="text"
                        required
                        disabled={isEditFieldLocked("jobName")}
                        title={getFieldLockTitle("jobName")}
                        value={editingJob.jobName || ""}
                        onChange={(e) => setEditingJob({ ...editingJob, jobName: e.target.value })}
                        style={getFieldInputStyle("jobName", false)}
                      />
                    </div>
                  </div>

                  {/* Row 2: Type | Status | % likelihood (Pipeline only) */}
                  <div className="modal-form-row modal-form-row-2" style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "0.75rem" }}>
                    <div title={getFieldLockTitle("projectRetainer")}>
                      <label style={formLabelStyle} title="Compulsory field">Type *</label>
                      <select
                        value={editingJob.projectRetainer || "Project"}
                        disabled={isEditFieldLocked("projectRetainer") || Boolean(editingJob.isVariableRetainerSeries)}
                        title={getFieldLockTitle("projectRetainer")}
                        onChange={(e) => {
                          if (isEditFieldLocked("projectRetainer") || editingJob.isVariableRetainerSeries) return;
                          const val = e.target.value;
                          setEditingJob({
                            ...editingJob,
                            projectRetainer: val,
                            ...(val !== "Retainer" ? { noEndDate: false, isVariableRetainer: false } : {}),
                          });
                          if (val === "Retainer") {
                            setEnableSplit(false);
                            setLockedMonths({});
                          }
                        }}
                        style={{
                          ...getFieldInputStyle("projectRetainer", true),
                          ...(editingJob.isVariableRetainerSeries ? { cursor: "not-allowed", backgroundColor: "#f8fafc", opacity: 0.85 } : {}),
                        }}
                      >
                        <option value="Project">Project</option>
                        <option value="Retainer">Retainer</option>
                      </select>
                      {editingJob.isVariableRetainerSeries || (isPersistedEditingJob && editingJob.originalIsVariableRetainer) ? (
                        <div style={{ marginTop: "6px" }}>
                          <span
                            style={{
                              display: "inline-block",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              color: "#0369a1",
                              background: "#e0f2fe",
                              border: "1px solid #bae6fd",
                              borderRadius: "10px",
                              padding: "1px 8px",
                            }}
                          >
                            Variable monthly amount
                          </span>
                        </div>
                      ) : (!isPersistedEditingJob && editingJob.projectRetainer === "Retainer") ? (
                        <label
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "5px",
                            marginTop: "6px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            color: editingJob.isVariableRetainer ? "#0369a1" : "#475569",
                            cursor: isReadOnly ? "default" : "pointer",
                            userSelect: "none",
                          }}
                        >
                          <input
                            type="checkbox"
                            disabled={isReadOnly}
                            checked={Boolean(editingJob.isVariableRetainer)}
                            onChange={(e) => setEditingJob({ ...editingJob, isVariableRetainer: e.target.checked })}
                            style={{ margin: 0 }}
                          />
                          Variable monthly amount
                        </label>
                      ) : (isPersistedEditingJob && editingJob.projectRetainer === "Retainer" && existingVarConvertEligibility) ? (
                        <div
                          style={{ marginTop: "6px" }}
                          title={existingVarConvertEligibility.eligible ? "Convert to a variable-rate retainer" : existingVarConvertEligibility.reason}
                        >
                          <label
                            title={existingVarConvertEligibility.eligible ? "Convert to a variable-rate retainer" : existingVarConvertEligibility.reason}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              color: !existingVarConvertEligibility.eligible
                                ? "#94a3b8"
                                : (editingJob.isVariableRetainer ? "#0369a1" : "#475569"),
                              opacity: !existingVarConvertEligibility.eligible ? 0.65 : 1,
                              cursor: (isReadOnly || !existingVarConvertEligibility.eligible) ? "not-allowed" : "pointer",
                              userSelect: "none",
                            }}
                          >
                            <input
                              type="checkbox"
                              disabled={isReadOnly || !existingVarConvertEligibility.eligible}
                              checked={Boolean(editingJob.isVariableRetainer)}
                              title={existingVarConvertEligibility.eligible ? "Convert to a variable-rate retainer" : existingVarConvertEligibility.reason}
                              onChange={(e) => {
                                if (!existingVarConvertEligibility.eligible) return;
                                const checked = e.target.checked;
                                if (checked) {
                                  setEnableSplit(false);
                                  setLockedMonths({});
                                  lockedMonthsRef.current = {};
                                }
                                setEditingJob({
                                  ...editingJob,
                                  isVariableRetainer: checked,
                                  ...(checked ? { hasRechargedExpenses: false, rechargedExpenses: "", sendDay: editingJob.sendDay || "28" } : {}),
                                });
                              }}
                              style={{
                                margin: 0,
                                opacity: !existingVarConvertEligibility.eligible ? 0.65 : 1,
                                cursor: (isReadOnly || !existingVarConvertEligibility.eligible) ? "not-allowed" : "pointer",
                              }}
                            />
                            Variable monthly amount
                          </label>
                        </div>
                      ) : null}
                      {editingJob.projectRetainer === "Retainer" &&
                        !editingJob.isVariableRetainer &&
                        !editingJob.isVariableRetainerSeries &&
                        !(isPersistedEditingJob && editingJob.originalIsVariableRetainer) && (() => {
                          const hasRealInvForFreq = Boolean(
                            isPersistedEditingJob &&
                            editingJob.type === "Confirmed" &&
                            (editingJob.invoices || []).some((inv) => {
                              const r = String(inv?.ref || "").trim();
                              const st = String(inv?.status || "").trim().toLowerCase();
                              return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
                            })
                          );
                          const freqDisabled = Boolean(isReadOnly || hasRealInvForFreq);
                          return (
                            <div style={{ marginTop: "8px" }}>
                              <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>
                                Invoicing frequency
                              </label>
                              <select
                                value={editingJob.invoiceFrequency === "quarterly" ? "quarterly" : "monthly"}
                                disabled={freqDisabled}
                                title={hasRealInvForFreq ? "Invoicing frequency cannot be changed after real invoices have been recorded on this retainer." : undefined}
                                onChange={(e) => {
                                  if (freqDisabled) return;
                                  setEditingJob({
                                    ...editingJob,
                                    invoiceFrequency: e.target.value === "quarterly" ? "quarterly" : "monthly",
                                  });
                                }}
                                style={{
                                  ...formSelectStyle,
                                  padding: "4px 8px",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  ...(freqDisabled ? { cursor: "not-allowed", backgroundColor: "#f8fafc", opacity: 0.78 } : {}),
                                }}
                              >
                                <option value="monthly">Monthly</option>
                                <option value="quarterly">Quarterly</option>
                              </select>
                              {hasRealInvForFreq ? (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "3px", lineHeight: 1.35 }}>
                                  Locked because real invoices have already been recorded.
                                </div>
                              ) : editingJob.invoiceFrequency === "quarterly" ? (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", marginTop: "3px", lineHeight: 1.35 }}>
                                  Quarterly invoices bill 3 × monthly revenue every 3 months. Always enter revenue as monthly.
                                </div>
                              ) : null}
                            </div>
                          );
                        })()}
                    </div>
                    <div title={crmLockedTooltip}>
                      <label style={formLabelStyle} title="Compulsory field">Status *</label>
                      <select
                        value={editingJob.type || ""}
                        disabled={isReadOnly || (isEditingCrmDeal && !(canManageAdvanced && isCrmModalUnlocked)) || (isEditingCrmPipelineDeal && !(canManageAdvanced && isCrmModalUnlocked)) || Boolean(editingJob.isVariableRetainerSeries)}
                        title={crmLockedTooltip || (isEditingCrmPipelineDeal && !(canManageAdvanced && isCrmModalUnlocked) ? `Status must be updated directly in ${crmDisplayName}` : undefined)}
                        onChange={(e) => {
                          if ((isEditingCrmPipelineDeal || isEditingCrmDeal) && !(canManageAdvanced && isCrmModalUnlocked)) return;
                          if (editingJob.isVariableRetainerSeries) return;
                          const newType = e.target.value;
                          const isExistingPipe = String(editingJob.originalType || "").toLowerCase() === "pipeline";
                          if (newType === "Confirmed") {
                            setEditingJob({
                              ...editingJob,
                              type: "Confirmed",
                              likelihood: "100%",
                              ...(
                                !editingJob._dateConfirmedManuallyEdited &&
                                (isExistingPipe || !editingJob.dateConfirmed)
                                  ? { dateConfirmed: getTodayLocalIsoDate() }
                                  : {}
                              ),
                            });
                          } else {
                            const cleanedInvoices = (editingJob.invoices || []).map((inv) => ({
                              ...inv,
                              ofWhichRechgd: "",
                              costMonth: "",
                            }));
                            if (newType === "Pipeline") {
                              resetPipelineSectionStates(cleanedInvoices, editingJob.directExpenses);
                            }
                            setEditingJob({
                              ...editingJob,
                              type: newType,
                              likelihood:
                                newType === "Pipeline"
                                  ? ((editingJob.likelihood === "100%" || !editingJob.likelihood) ? "50%" : editingJob.likelihood)
                                  : "",
                              ...(
                                newType === "Pipeline" && !editingJob._dateConfirmedManuallyEdited
                                  ? {
                                      dateConfirmed: isExistingPipe
                                        ? (editingJob.originalDateConfirmed || "")
                                        : (editingJob.dateConfirmed || getTodayLocalIsoDate()),
                                    }
                                  : {}
                              ),
                              hasRechargedExpenses: false,
                              rechargedExpenses: "",
                              invoices: cleanedInvoices,
                            });
                          }
                        }}
                        style={{
                          ...formInputStyle,
                          cursor: ((isEditingCrmDeal || isEditingCrmPipelineDeal) && !(canManageAdvanced && isCrmModalUnlocked)) || editingJob.isVariableRetainerSeries ? "not-allowed" : "pointer",
                          backgroundColor: ((isEditingCrmDeal || isEditingCrmPipelineDeal) && !(canManageAdvanced && isCrmModalUnlocked)) || editingJob.isVariableRetainerSeries ? "#f8fafc" : "#ffffff",
                          opacity: ((isEditingCrmDeal || isEditingCrmPipelineDeal) && !(canManageAdvanced && isCrmModalUnlocked)) || editingJob.isVariableRetainerSeries ? 0.85 : 1,
                        }}
                      >
                        <option value=""></option>
                        <option value="Confirmed">Confirmed</option>
                        <option value="Pipeline">Pipeline</option>
                      </select>
                    </div>
                    {String(editingJob.type || "").toLowerCase() === "pipeline" && (
                    <div title={getFieldLockTitle("likelihood")}>
                      <label style={formLabelStyle}>% likelihood</label>
                      <input
                        type="text"
                        value={editingJob.likelihood !== undefined ? editingJob.likelihood : "50%"}
                        disabled={isEditFieldLocked("likelihood")}
                        title={getFieldLockTitle("likelihood")}
                        onChange={(e) => {
                          if (isEditFieldLocked("likelihood")) return;
                          const val = e.target.value;
                          const num = parseFloat(String(val).trim().replace(/[%\s]/g, "").replace(",", "."));
                          if (!isNaN(num) && num >= 100) {
                            if (isEditingCrmPipelineDeal && !(canManageAdvanced && isCrmModalUnlocked)) {
                              setSaveError(`CRM pipeline deals cannot be manually promoted to confirmed. This must be updated directly in ${crmDisplayName}.`);
                              return;
                            }
                            setEditingJob({
                              ...editingJob,
                              likelihood: "100%",
                              type: "Confirmed",
                              ...(
                                !editingJob._dateConfirmedManuallyEdited &&
                                (String(editingJob.originalType || "").toLowerCase() === "pipeline" || !editingJob.dateConfirmed)
                                  ? { dateConfirmed: getTodayLocalIsoDate() }
                                  : {}
                              ),
                            });
                          } else {
                            setEditingJob({ ...editingJob, likelihood: val });
                          }
                        }}
                        onBlur={(e) => {
                          if (isEditFieldLocked("likelihood") || editingJob.type === "Confirmed") return;
                          const raw = String(e.target.value || "").trim();
                          if (!raw) {
                            setEditingJob((prev) => prev ? { ...prev, likelihood: "50%" } : prev);
                            return;
                          }
                          const normalized = normalizeLikelihoodInput(raw);
                          const num = parseFloat(String(normalized).trim().replace(/[%\s]/g, "").replace(",", "."));
                          if (!isNaN(num) && num >= 100) {
                            if (isEditingCrmPipelineDeal && !(canManageAdvanced && isCrmModalUnlocked)) {
                              setSaveError(`CRM pipeline deals cannot be manually promoted to confirmed. This must be updated directly in ${crmDisplayName}.`);
                              return;
                            }
                            setEditingJob((prev) => prev ? {
                              ...prev,
                              likelihood: "100%",
                              type: "Confirmed",
                              ...(
                                !prev._dateConfirmedManuallyEdited &&
                                (String(prev.originalType || "").toLowerCase() === "pipeline" || !prev.dateConfirmed)
                                  ? { dateConfirmed: getTodayLocalIsoDate() }
                                  : {}
                              ),
                            } : prev);
                          } else {
                            setEditingJob((prev) => prev ? { ...prev, likelihood: normalized } : prev);
                          }
                        }}
                        style={{
                          ...formInputStyle,
                          cursor: isEditFieldLocked("likelihood") ? "not-allowed" : "text",
                          backgroundColor: isEditFieldLocked("likelihood") ? "#f8fafc" : "#ffffff",
                          opacity: isEditFieldLocked("likelihood") ? 0.85 : 1,
                        }}
                      />
                    </div>
                    )}
                  </div>

                  {/* Variable conversion panel when converting an existing job */}
                  {isConvertingExistingToVar && (() => {
                    const invCnt = existingVarConvertEligibility?.realInvoiceCount || 0;
                    const expCnt = existingVarConvertEligibility?.realExpenseCount || 0;
                    const hasAct = invCnt > 0 || expCnt > 0;
                    const actMonth = existingVarConvertEligibility?.actualMonthLabel || "";
                    const actParts = [];
                    if (invCnt > 0) actParts.push(`${invCnt} ${invCnt === 1 ? "invoice" : "invoices"}`);
                    if (expCnt > 0) actParts.push(`${expCnt} ${expCnt === 1 ? "expense" : "expenses"}`);
                    const willBeConfirmed = String(editingJob.type || "").toLowerCase() === "confirmed";
                    return (
                      <div
                        style={{
                          padding: "10px 12px",
                          borderRadius: "8px",
                          background: "#f0f9ff",
                          border: "1px solid #bae6fd",
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: "12px",
                          flexWrap: "wrap",
                        }}
                      >
                        <div style={{ flex: "1 1 260px", fontSize: "var(--pma-text-sm, 12px)", color: "#0369a1", lineHeight: 1.45 }}>
                          <div style={{ fontWeight: 600 }}>Converting to variable-rate retainer</div>
                          <div>
                            {willBeConfirmed
                              ? "Saving will convert this job into monthly variable-rate entries using your base revenue and direct costs."
                              : "Saving will mark this pipeline job as a variable-rate retainer and create monthly entries when confirmed."}
                          </div>
                          {hasAct && (
                            <div style={{ marginTop: "4px", fontWeight: 600 }}>
                              Existing assigned items{actMonth ? ` for ${actMonth}` : ""} ({actParts.join(", ")}) will be kept on the {actMonth || "corresponding"} month.
                            </div>
                          )}
                        </div>
                        <div style={{ width: "160px" }}>
                          <label style={formLabelStyle}>Invoice send day (1–28)</label>
                          <input
                            type="number"
                            min="1"
                            max="28"
                            disabled={isReadOnly}
                            value={editingJob.sendDay ?? "28"}
                            onChange={(e) => setEditingJob({ ...editingJob, sendDay: e.target.value })}
                            style={formInputStyle}
                          />
                        </div>
                      </div>
                    );
                  })()}

                  {/* Recharged expenses toggle (Confirmed jobs only) */}
                  {editingJob.type === "Confirmed" && !editingJob.isVariableRetainerSeries && !isConvertingExistingToVar && !(isPersistedEditingJob && editingJob.originalIsVariableRetainer) && (() => {
                    const isRechOn = isRechargedActiveForJob(editingJob);
                    return (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "6px",
                        padding: isRechOn ? "6px 10px" : "2px 0",
                        borderRadius: isRechOn ? "6px" : 0,
                        background: isRechOn ? "#eff6ff" : "transparent",
                        border: isRechOn ? "1px solid #bfdbfe" : "none",
                      }}
                    >
                      <label
                        title="Costs incurred on behalf of clients and added to invoices (excluded from revenue)"
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "7px",
                          fontSize: "var(--pma-text-sm, 12.5px)",
                          fontWeight: 600,
                          color: isRechOn ? "#0047AB" : "#334155",
                          cursor: isReadOnly ? "default" : "pointer",
                          margin: 0,
                          userSelect: "none",
                        }}
                      >
                        <input
                          type="checkbox"
                          checked={isRechOn}
                          disabled={isReadOnly}
                          title="Costs incurred on behalf of clients and added to invoices (excluded from revenue)"
                          onChange={(e) => toggleRechargedExpenses(e.target.checked)}
                          style={{ cursor: isReadOnly ? "default" : "pointer" }}
                        />
                        <span>Recharged expenses?</span>
                      </label>
                    </div>
                    );
                  })()}

                  {/* Row 3: Revenue | Direct Costs | VAT */}
                  {Boolean(editingJob.isJobCosting || isClientJobCosting) ? (() => {
                    const jcTotals = computeJobCostingTotals(editingJob);
                    const rechActive = !isConvertingExistingToVar && !(isPersistedEditingJob && editingJob.originalIsVariableRetainer) && isRechargedActiveForJob(editingJob);
                    const showRechRow = editingJob.type === "Confirmed" && rechActive;
                    const jcRevExtLinked = Boolean(editingJob?.externalSheetLinks?.revenue?.linked);
                    const jcRevDisabled = Boolean(isEditFieldLocked("revenue") || jcRevExtLinked);
                    const jcRevLockedTitle = jcRevExtLinked ? "Synced with linked source" : getFieldLockTitle("revenue");
                    const isRetainerRow3 = String(editingJob.projectRetainer || "").toLowerCase() === "retainer";
                    const isVarRetainerRow3 = Boolean(
                      editingJob.isVariableRetainerSeries ||
                      isConvertingExistingToVar ||
                      (isPersistedEditingJob && editingJob.originalIsVariableRetainer) ||
                      (isRetainerRow3 && editingJob.isVariableRetainer)
                    );
                    return (
                      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "0.85rem" }}>
                        <div className="modal-form-row modal-form-row-3" style={{ display: "grid", gridTemplateColumns: showRechRow ? "2fr 2fr 2fr 1fr" : "2fr 1fr", gap: "0.75rem" }}>
                          <div title={jcRevLockedTitle}>
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                              <label style={formLabelStyle} title="Compulsory field">
                                {isVarRetainerRow3 ? "Base monthly revenue (excl. VAT) *" : (isRetainerRow3 ? "Monthly revenue (excl. VAT) *" : "Revenue (excl. VAT) *")}
                              </label>
                              {isPersistedEditingJob && !editingJob.isVariableRetainerSeries && (
                                <ExternalSheetFieldTrigger
                                  canManageAdvanced={canManageAdvanced}
                                  externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                                  isSysAdmin={isSysAdmin}
                                  fieldLabel="revenue"
                                  link={editingJob.externalSheetLinks?.revenue || null}
                                  compact
                                  onClick={() =>
                                    setExtLinkModalTarget({
                                      jobUuid: editingJob.jobUuid || null,
                                      tabName: String(editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed",
                                      rowNum: editingJob.rowNumber,
                                      jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                                      fieldType: "revenue",
                                      currentLink: editingJob.externalSheetLinks?.revenue || null,
                                    })
                                  }
                                />
                              )}
                            </div>
                            <input
                              type="text"
                              required
                              disabled={jcRevDisabled}
                              readOnly={jcRevDisabled}
                              title={jcRevLockedTitle}
                              value={editingJob.revenue ?? ""}
                              onChange={(e) => {
                                if (jcRevDisabled) return;
                                updateJobCostingField({ revenue: e.target.value });
                              }}
                              onBlur={(e) => {
                                if (jcRevDisabled) return;
                                const fmt = normalizeAmount(e.target.value);
                                if (fmt) updateJobCostingField({ revenue: fmt });
                              }}
                              style={{
                                ...getFieldInputStyle("revenue", false),
                                ...(jcRevExtLinked ? { backgroundColor: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed", fontWeight: 600 } : {}),
                              }}
                            />
                            {jcRevExtLinked ? (
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, marginTop: "4px" }}>
                                <CrmSyncIcon size={11} color="#0369a1" strokeWidth={2.2} />
                                <span>Synced with linked source</span>
                              </div>
                            ) : isVarRetainerRow3 ? (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                                Enter the base monthly forecast (each month can vary)
                              </div>
                            ) : null}
                            {editingJobInvoiceMatchInfo?.isConfirmed && !editingJobInvoiceMatchInfo.isRetainer && !editingJobInvoiceMatchInfo.isVariableRetainer && (
                              editingJobInvoiceMatchInfo.liveComp.leftToInvoice > 0.01 ||
                              (editingJobInvoiceMatchInfo.matchInvoicedTarget && !jcRevDisabled)
                            ) && (
                              <div style={{ marginTop: "5px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                {editingJobInvoiceMatchInfo.liveComp.leftToInvoice > 0.01 && (
                                  <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", padding: "1px 6px", borderRadius: "6px", fontWeight: 600, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                    Left to inv: {formatGBP(editingJobInvoiceMatchInfo.liveComp.leftToInvoice)}
                                  </span>
                                )}
                                {editingJobInvoiceMatchInfo.matchInvoicedTarget && !jcRevDisabled && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      updateJobCostingField({
                                        revenue: formatMoney(
                                          editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue,
                                          2,
                                          currencySymbol,
                                          thousandsSeparator
                                        ),
                                      })
                                    }
                                    title={
                                      editingJobInvoiceMatchInfo.matchInvoicedTarget.rechargedExpenses > 0
                                        ? `Set fee revenue to ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue)} so total billable matches ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.realInvoiced)} invoiced (${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.rechargedExpenses)} recharged)`
                                        : `Set revenue to match ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.realInvoiced)} invoiced so far`
                                    }
                                    style={{
                                      padding: "2px 8px",
                                      borderRadius: "6px",
                                      border: "1px solid #93c5fd",
                                      background: "#eff6ff",
                                      color: "#1d4ed8",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 600,
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    Match invoiced ({formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue)})
                                  </button>
                                )}
                              </div>
                            )}
                          </div>
                          {showRechRow && (
                            <>
                              <div>
                                <label style={formLabelStyle}>Recharged expenses (excl. VAT)</label>
                                <input
                                  type="text"
                                  disabled={isReadOnly}
                                  value={editingJob.rechargedExpenses || ""}
                                  placeholder={`${currencySymbol}0`}
                                  onChange={(e) => updateJobCostingField({ rechargedExpenses: e.target.value })}
                                  onBlur={(e) => setEditingJob((prev) => applyRechargedSmartAllocation(prev, e.target.value))}
                                  style={formInputStyle}
                                />
                              </div>
                              <div>
                                <label style={formLabelStyle}>Total billable (excl. VAT)</label>
                                <input
                                  type="text"
                                  readOnly
                                  disabled
                                  value={jcTotals.totalRevFormatted}
                                  style={{ ...formInputStyle, background: "#f1f5f9", color: "#334155", fontWeight: 600, cursor: "not-allowed" }}
                                />
                              </div>
                            </>
                          )}
                          <div title={getFieldLockTitle("vat")}>
                            <label style={formLabelStyle} title="Compulsory field">VAT? *</label>
                            <select
                              value={editingJob.vat || "Yes"}
                              disabled={isEditFieldLocked("vat")}
                              title={getFieldLockTitle("vat")}
                              onChange={(e) => setEditingJob({ ...editingJob, vat: e.target.value })}
                              style={getFieldInputStyle("vat", true)}
                            >
                              <option value="Yes">Yes</option>
                              <option value="No">No</option>
                            </select>
                          </div>
                        </div>

                        <div className="modal-form-row modal-form-row-jc" style={{ display: "grid", gridTemplateColumns: "2fr 2fr 2fr", gap: "0.75rem" }}>
                          <div>
                            <label style={formLabelStyle}>Contractor costs (override)</label>
                            <input
                              type="text"
                              disabled={isReadOnly}
                              value={editingJob.contractorCosts || ""}
                              placeholder={`Auto: ${jcTotals.equivContractorFormatted} (${jcTotals.equivDays.toFixed(1)}d)`}
                              onChange={(e) => updateJobCostingField({ contractorCosts: e.target.value })}
                              style={formInputStyle}
                            />
                            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                              {editingJob.matchContractorToBills
                                ? `Auto-matching ${formatGBP(editingJobCostMatchInfo?.realAttachedBills || 0)} attached bills`
                                : `Leave blank to calculate from day rates (${jcTotals.equivContractorFormatted})`}
                            </div>
                            {editingJobCostMatchInfo?.isConfirmed && !editingJobCostMatchInfo.isRetainer && !editingJobCostMatchInfo.isVariableRetainer && (
                              <div style={{ marginTop: "5px", display: "flex", flexDirection: "column", gap: "4px" }}>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: isReadOnly ? "#94a3b8" : "#334155", cursor: isReadOnly ? "not-allowed" : "pointer" }}>
                                  <input
                                    type="checkbox"
                                    disabled={isReadOnly}
                                    checked={Boolean(editingJob.matchContractorToBills)}
                                    onChange={(e) => updateJobCostingField({ matchContractorToBills: e.target.checked })}
                                  />
                                  Auto-match attached bills
                                </label>
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                  {!editingJob.matchContractorToBills && editingJobCostMatchInfo.contractorMatchTarget && !isReadOnly && (
                                    <button
                                      type="button"
                                      onClick={() =>
                                        updateJobCostingField({
                                          contractorCosts: formatMoney(
                                            editingJobCostMatchInfo.contractorMatchTarget.targetContractorCosts,
                                            2,
                                            currencySymbol,
                                            thousandsSeparator
                                          ),
                                          matchContractorToBills: false,
                                        })
                                      }
                                      title={`Set contractor costs to ${formatGBP(editingJobCostMatchInfo.contractorMatchTarget.targetContractorCosts)} so total direct costs match ${formatGBP(editingJobCostMatchInfo.contractorMatchTarget.realAttachedBills)} in attached bills`}
                                      style={{
                                        padding: "2px 8px",
                                        borderRadius: "6px",
                                        border: "1px solid #93c5fd",
                                        background: "#eff6ff",
                                        color: "#1d4ed8",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      Match billed ({formatGBP(editingJobCostMatchInfo.contractorMatchTarget.targetContractorCosts)})
                                    </button>
                                  )}
                                  {!isReadOnly && (String(editingJob.contractorCosts || "").trim() !== "" || editingJob.matchContractorToBills) && (
                                    <button
                                      type="button"
                                      onClick={() => updateJobCostingField({ contractorCosts: "", matchContractorToBills: false })}
                                      style={{
                                        padding: "2px 8px",
                                        borderRadius: "6px",
                                        border: "1px solid #cbd5e1",
                                        background: "#ffffff",
                                        color: "#475569",
                                        fontSize: "var(--pma-text-xs, 11px)",
                                        fontWeight: 600,
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      Reset to day-rate
                                    </button>
                                  )}
                                </div>
                              </div>
                            )}
                          </div>
                          <div>
                            <label style={formLabelStyle}>External costs</label>
                            <input
                              type="text"
                              disabled={isReadOnly}
                              value={editingJob.externalCosts || ""}
                              placeholder={`${currencySymbol}0`}
                              onChange={(e) => updateJobCostingField({ externalCosts: e.target.value })}
                              style={formInputStyle}
                            />
                          </div>
                          <div>
                            <label style={formLabelStyle}>
                              {isRetainerRow3 ? "Total monthly direct costs (excl. VAT)" : "Total direct costs (excl. VAT)"}
                            </label>
                            <input
                              type="text"
                              readOnly
                              disabled
                              value={jcTotals.totalDcFormatted}
                              style={{ ...formInputStyle, background: "#f1f5f9", color: "#334155", fontWeight: 600, cursor: "not-allowed" }}
                            />
                          </div>
                        </div>
                      </div>
                    );
                  })() : (() => {
                    const stdRechActive = editingJob.type === "Confirmed" && isRechargedActiveForJob(editingJob);
                    const stdRevNum = parseMoney(editingJob.revenue, thousandsSeparator) || 0;
                    const stdRechNum = stdRechActive ? (parseMoney(editingJob.rechargedExpenses, thousandsSeparator) || 0) : 0;
                    const stdTotalBillable = formatMoney(stdRevNum + stdRechNum, 2, currencySymbol, thousandsSeparator);
                    const stdRevExtLinked = Boolean(!editingJob.isVariableRetainerSeries && editingJob?.externalSheetLinks?.revenue?.linked);
                    const stdDcExtLinked = Boolean(!editingJob.isVariableRetainerSeries && editingJob?.externalSheetLinks?.directCosts?.linked);
                    const stdRevDisabled = Boolean(isEditFieldLocked("revenue") || stdRevExtLinked);
                    const stdDcDisabled = Boolean(isEditFieldLocked("directCosts") || stdDcExtLinked);
                    const stdRevTitle = stdRevExtLinked ? "Synced with linked source" : getFieldLockTitle("revenue");
                    const stdDcTitle = stdDcExtLinked ? "Synced with linked source" : getFieldLockTitle("directCosts");
                    const isRetainerRow3 = String(editingJob.projectRetainer || "").toLowerCase() === "retainer";
                    const isVarRetainerRow3 = Boolean(
                      editingJob.isVariableRetainerSeries ||
                      isConvertingExistingToVar ||
                      (isPersistedEditingJob && editingJob.originalIsVariableRetainer) ||
                      (isRetainerRow3 && editingJob.isVariableRetainer)
                    );
                    return (
                    <div className="modal-form-row modal-form-row-3" style={{ display: "grid", gridTemplateColumns: stdRechActive ? "2fr 2fr 2fr 2fr 1fr" : "2fr 2fr 1fr", gap: "0.75rem" }}>
                      <div title={stdRevTitle}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          <label style={formLabelStyle} title="Compulsory field">
                            {isVarRetainerRow3 ? "Base monthly revenue (excl. VAT) *" : (isRetainerRow3 ? "Monthly revenue (excl. VAT) *" : "Revenue (excl. VAT) *")}
                          </label>
                          {isPersistedEditingJob && !editingJob.isVariableRetainerSeries && (
                            <ExternalSheetFieldTrigger
                              canManageAdvanced={canManageAdvanced}
                              externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                              isSysAdmin={isSysAdmin}
                              fieldLabel="revenue"
                              link={editingJob.externalSheetLinks?.revenue || null}
                              compact
                              onClick={() =>
                                setExtLinkModalTarget({
                                  jobUuid: editingJob.jobUuid || null,
                                  tabName: String(editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed",
                                  rowNum: editingJob.rowNumber,
                                  jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                                  fieldType: "revenue",
                                  currentLink: editingJob.externalSheetLinks?.revenue || null,
                                })
                              }
                            />
                          )}
                        </div>
                        <input
                          type="text"
                          required
                          disabled={stdRevDisabled}
                          readOnly={stdRevDisabled}
                          title={stdRevTitle}
                          value={editingJob.revenue ?? ""}
                          onChange={(e) => {
                            if (stdRevDisabled) return;
                            setEditingJob({ ...editingJob, revenue: e.target.value });
                          }}
                          onBlur={(e) => {
                            if (stdRevDisabled) return;
                            const fmt = normalizeAmount(e.target.value);
                            if (fmt) setEditingJob((prev) => prev ? { ...prev, revenue: fmt } : prev);
                          }}
                          style={{
                            ...getFieldInputStyle("revenue", false),
                            ...(stdRevExtLinked ? { backgroundColor: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed", fontWeight: 600 } : {}),
                          }}
                        />
                        {stdRevExtLinked ? (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, marginTop: "4px" }}>
                            <CrmSyncIcon size={11} color="#0369a1" strokeWidth={2.2} />
                            <span>Synced with linked source</span>
                          </div>
                        ) : isVarRetainerRow3 ? (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "3px" }}>
                            Base monthly forecast for uninvoiced future months
                          </div>
                        ) : null}
                        {!isReadOnly &&
                          isPersistedEditingJob &&
                          editingJob.type === "Confirmed" &&
                          isRetainerRow3 &&
                          !isVarRetainerRow3 && (() => {
                            const hasRealSentOrPaidInv = (editingJob.invoices || []).some((inv) => {
                              const r = String(inv?.ref || "").trim();
                              const st = String(inv?.status || "").trim().toLowerCase();
                              return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
                            });
                            return (
                              <div style={{ marginTop: "6px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  {hasRealSentOrPaidInv && (
                                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                                      Past sent or paid invoices remain unchanged.
                                    </span>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSplitError("");
                                      if (!splitMonth) setSplitMonth(String(todayYmd || "").slice(0, 7));
                                      if (splitPanelOpen && splitScope === "single_month") {
                                        setSplitPanelOpen(false);
                                      } else {
                                        setSplitScope?.("single_month");
                                        setSplitPanelOpen(true);
                                      }
                                    }}
                                    style={{
                                      background: splitPanelOpen && splitScope === "single_month" ? "#eff6ff" : "#f8fafc",
                                      border: "1px solid #bfdbfe",
                                      color: "#0047AB",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 600,
                                      padding: "2px 8px",
                                      borderRadius: "5px",
                                      cursor: "pointer",
                                    }}
                                  >
                                    {splitPanelOpen && splitScope === "single_month" ? "Hide override" : "Override month fee…"}
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setSplitError("");
                                      if (!splitMonth) setSplitMonth(String(todayYmd || "").slice(0, 7));
                                      if (splitPanelOpen && splitScope === "from_month_onward") {
                                        setSplitPanelOpen(false);
                                      } else {
                                        setSplitScope?.("from_month_onward");
                                        setSplitPanelOpen(true);
                                      }
                                    }}
                                    style={{
                                      background: splitPanelOpen && splitScope === "from_month_onward" ? "#eff6ff" : "#f8fafc",
                                      border: "1px solid #bfdbfe",
                                      color: "#0047AB",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      fontWeight: 600,
                                      padding: "2px 8px",
                                      borderRadius: "5px",
                                      cursor: "pointer",
                                    }}
                                  >
                                    {splitPanelOpen && splitScope === "from_month_onward" ? "Hide split" : "Split retainer from month…"}
                                  </button>
                                </div>
                                {splitPanelOpen && (
                                  <div
                                    style={{
                                      marginTop: "8px",
                                      padding: "10px",
                                      borderRadius: "6px",
                                      border: "1px solid #bfdbfe",
                                      background: "#f8fafc",
                                      display: "flex",
                                      flexDirection: "column",
                                      gap: "8px",
                                    }}
                                  >
                                    <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#0f172a" }}>
                                      {splitScope === "single_month"
                                        ? "Override a single unbilled month's fee"
                                        : "Split retainer fee from a chosen month"}
                                    </div>
                                    <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", width: "fit-content", gap: "2px" }}>
                                      <button
                                        type="button"
                                        disabled={splitSaving}
                                        onClick={() => {
                                          setSplitScope?.("single_month");
                                          setSplitError("");
                                        }}
                                        style={{
                                          padding: "3px 9px",
                                          borderRadius: "5px",
                                          border: "none",
                                          background: splitScope === "single_month" ? "#ffffff" : "transparent",
                                          color: splitScope === "single_month" ? "#0047AB" : "#475569",
                                          fontSize: "var(--pma-text-xs, 11px)",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                          boxShadow: splitScope === "single_month" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                                        }}
                                      >
                                        Single month only
                                      </button>
                                      <button
                                        type="button"
                                        disabled={splitSaving}
                                        onClick={() => {
                                          setSplitScope?.("from_month_onward");
                                          setSplitError("");
                                        }}
                                        style={{
                                          padding: "3px 9px",
                                          borderRadius: "5px",
                                          border: "none",
                                          background: splitScope === "from_month_onward" ? "#ffffff" : "transparent",
                                          color: splitScope === "from_month_onward" ? "#0047AB" : "#475569",
                                          fontSize: "var(--pma-text-xs, 11px)",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                          boxShadow: splitScope === "from_month_onward" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                                        }}
                                      >
                                        From this month onward
                                      </button>
                                    </div>
                                    <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", alignItems: "end" }}>
                                      <div>
                                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>
                                          {splitScope === "single_month" ? "Billing month" : "Effective from month"}
                                        </label>
                                        <input
                                          type="month"
                                          min={MIN_INPUT_MONTH}
                                          max={MAX_INPUT_MONTH}
                                          value={splitMonth}
                                          disabled={splitSaving}
                                          onChange={(e) => setSplitMonth(e.target.value)}
                                          style={{ ...formInputStyle, padding: "5px 8px", fontSize: "var(--pma-text-sm, 12px)" }}
                                        />
                                      </div>
                                      <div>
                                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569", marginBottom: "3px" }}>
                                          {splitScope === "single_month"
                                            ? `Fee for this month (excl. VAT, ${currencySymbol || "£"}0 to pause)`
                                            : "New monthly revenue (excl. VAT)"}
                                        </label>
                                        <input
                                          type="text"
                                          value={splitNewAmount}
                                          disabled={splitSaving}
                                          placeholder={editingJob.revenue || "0.00"}
                                          onChange={(e) => setSplitNewAmount(e.target.value)}
                                          style={{ ...formInputStyle, padding: "5px 8px", fontSize: "var(--pma-text-sm, 12px)" }}
                                        />
                                      </div>
                                    </div>
                                    {splitError && (
                                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#b91c1c", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "4px", padding: "6px 8px" }}>
                                        {splitError}
                                      </div>
                                    )}
                                    <div style={{ display: "flex", justifyContent: "flex-end", gap: "6px" }}>
                                      <button
                                        type="button"
                                        disabled={splitSaving}
                                        onClick={() => {
                                          setSplitPanelOpen(false);
                                          setSplitError("");
                                        }}
                                        style={{
                                          padding: "4px 10px",
                                          borderRadius: "5px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#475569",
                                          fontSize: "var(--pma-text-xs, 11.5px)",
                                          fontWeight: 600,
                                          cursor: splitSaving ? "not-allowed" : "pointer",
                                        }}
                                      >
                                        Cancel
                                      </button>
                                      <button
                                        type="button"
                                        disabled={splitSaving}
                                        onClick={handleSplitFixedRetainer}
                                        style={{
                                          padding: "4px 12px",
                                          borderRadius: "5px",
                                          border: "none",
                                          background: "#0047AB",
                                          color: "#ffffff",
                                          fontSize: "var(--pma-text-xs, 11.5px)",
                                          fontWeight: 600,
                                          cursor: splitSaving ? "not-allowed" : "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "5px",
                                        }}
                                      >
                                        {splitSaving
                                          ? <><Spinner size={12} color="#ffffff" style={{ marginRight: 0 }} /> Applying…</>
                                          : (splitScope === "single_month" ? "Apply month fee" : "Apply split")}
                                      </button>
                                    </div>
                                  </div>
                                )}
                              </div>
                            );
                          })()}
                        {editingJobInvoiceMatchInfo?.isConfirmed && !editingJobInvoiceMatchInfo.isRetainer && !editingJobInvoiceMatchInfo.isVariableRetainer && (
                          editingJobInvoiceMatchInfo.liveComp.leftToInvoice > 0.01 ||
                          (editingJobInvoiceMatchInfo.matchInvoicedTarget && !stdRevDisabled)
                        ) && (
                          <div style={{ marginTop: "5px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            {editingJobInvoiceMatchInfo.liveComp.leftToInvoice > 0.01 && (
                              <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", padding: "1px 6px", borderRadius: "6px", fontWeight: 600, background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }}>
                                Left to inv: {formatGBP(editingJobInvoiceMatchInfo.liveComp.leftToInvoice)}
                              </span>
                            )}
                            {editingJobInvoiceMatchInfo.matchInvoicedTarget && !stdRevDisabled && (
                              <button
                                type="button"
                                onClick={() =>
                                  setEditingJob((prev) =>
                                    prev
                                      ? {
                                          ...prev,
                                          revenue: formatMoney(
                                            editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue,
                                            2,
                                            currencySymbol,
                                            thousandsSeparator
                                          ),
                                        }
                                      : prev
                                  )
                                }
                                title={
                                  editingJobInvoiceMatchInfo.matchInvoicedTarget.rechargedExpenses > 0
                                    ? `Set fee revenue to ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue)} so total billable matches ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.realInvoiced)} invoiced (${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.rechargedExpenses)} recharged)`
                                    : `Set revenue to match ${formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.realInvoiced)} invoiced so far`
                                }
                                style={{
                                  padding: "2px 8px",
                                  borderRadius: "6px",
                                  border: "1px solid #93c5fd",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                Match invoiced ({formatGBP(editingJobInvoiceMatchInfo.matchInvoicedTarget.targetRevenue)})
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                      {stdRechActive && (
                        <>
                          <div>
                            <label style={formLabelStyle}>Recharged expenses (excl. VAT)</label>
                            <input
                              type="text"
                              disabled={isReadOnly}
                              value={editingJob.rechargedExpenses || ""}
                              placeholder={`${currencySymbol}0.00`}
                              onChange={(e) => setEditingJob({ ...editingJob, rechargedExpenses: e.target.value })}
                              onBlur={(e) => setEditingJob((prev) => applyRechargedSmartAllocation(prev, e.target.value))}
                              style={formInputStyle}
                            />
                          </div>
                          <div>
                            <label style={formLabelStyle}>Total billable (excl. VAT)</label>
                            <input
                              type="text"
                              readOnly
                              disabled
                              value={stdTotalBillable}
                              style={{ ...formInputStyle, background: "#f1f5f9", color: "#334155", fontWeight: 600, cursor: "not-allowed" }}
                            />
                          </div>
                        </>
                      )}
                      <div title={stdDcTitle}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          <label style={formLabelStyle} title="Compulsory field">
                            {isVarRetainerRow3 ? "Base monthly direct costs (excl. VAT) *" : (isRetainerRow3 ? "Monthly direct costs (excl. VAT) *" : "Direct costs (excl. VAT) *")}
                          </label>
                          {isPersistedEditingJob && !editingJob.isVariableRetainerSeries && (
                            <ExternalSheetFieldTrigger
                              canManageAdvanced={canManageAdvanced}
                              externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                              isSysAdmin={isSysAdmin}
                              fieldLabel="direct costs"
                              link={editingJob.externalSheetLinks?.directCosts || null}
                              compact
                              onClick={() =>
                                setExtLinkModalTarget({
                                  jobUuid: editingJob.jobUuid || null,
                                  tabName: String(editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed",
                                  rowNum: editingJob.rowNumber,
                                  jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                                  fieldType: "directCosts",
                                  currentLink: editingJob.externalSheetLinks?.directCosts || null,
                                })
                              }
                            />
                          )}
                        </div>
                        <input
                          type="text"
                          required
                          disabled={stdDcDisabled}
                          readOnly={stdDcDisabled}
                          title={stdDcTitle}
                          value={editingJob.directCosts ?? ""}
                          onChange={(e) => {
                            if (stdDcDisabled) return;
                            setEditingJob({ ...editingJob, directCosts: e.target.value });
                          }}
                          onBlur={(e) => {
                            if (stdDcDisabled) return;
                            const fmt = normalizeAmount(e.target.value);
                            if (fmt) setEditingJob((prev) => prev ? { ...prev, directCosts: fmt } : prev);
                          }}
                          style={{
                            ...getFieldInputStyle("directCosts", false),
                            ...(stdDcExtLinked ? { backgroundColor: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed", fontWeight: 600 } : {}),
                          }}
                        />
                        {stdDcExtLinked && (
                          <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, marginTop: "4px" }}>
                            <CrmSyncIcon size={11} color="#0369a1" strokeWidth={2.2} />
                            <span>Synced with linked source</span>
                          </div>
                        )}
                        {editingJobCostMatchInfo?.isConfirmed && !editingJobCostMatchInfo.isRetainer && !editingJobCostMatchInfo.isVariableRetainer && editingJobCostMatchInfo.directCostsMatchTarget && !stdDcDisabled && (
                          <div style={{ marginTop: "5px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <button
                              type="button"
                              onClick={() =>
                                setEditingJob((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        directCosts: formatMoney(
                                          editingJobCostMatchInfo.directCostsMatchTarget.targetDirectCosts,
                                          2,
                                          currencySymbol,
                                          thousandsSeparator
                                        ),
                                      }
                                    : prev
                                )
                              }
                              title={`Set direct costs to match ${formatGBP(editingJobCostMatchInfo.directCostsMatchTarget.realAttachedBills)} in attached bills`}
                              style={{
                                padding: "2px 8px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: 600,
                                cursor: "pointer",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Match billed ({formatGBP(editingJobCostMatchInfo.directCostsMatchTarget.targetDirectCosts)})
                            </button>
                          </div>
                        )}
                      </div>
                      <div title={getFieldLockTitle("vat")}>
                        <label style={formLabelStyle} title="Compulsory field">VAT? *</label>
                        <select
                          value={editingJob.vat || "Yes"}
                          disabled={isEditFieldLocked("vat")}
                          title={getFieldLockTitle("vat")}
                          onChange={(e) => setEditingJob({ ...editingJob, vat: e.target.value })}
                          style={getFieldInputStyle("vat", true)}
                        >
                          <option value="Yes">Yes</option>
                          <option value="No">No</option>
                        </select>
                      </div>
                    </div>
                    );
                  })()}

                  {/* Row 4: Start date | End date | Product line (only when defined) */}
                  <div className="modal-form-row modal-form-row-4" style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "0.75rem" }}>
                    <div title={getFieldLockTitle("startDate")}>
                      <label style={formLabelStyle} title="Compulsory field">Start date *</label>
                      <DateInput
                        outputFormat="iso"
                        required
                        disabled={isEditFieldLocked("startDate") || Boolean(editingJob.isVariableRetainerSeries)}
                        title={getFieldLockTitle("startDate")}
                        value={editingJob.startDate || ""}
                        onChange={(e) => setEditingJob({ ...editingJob, startDate: e.target.value })}
                        style={{
                          ...getFieldInputStyle("startDate", false),
                          ...(editingJob.isVariableRetainerSeries ? { cursor: "not-allowed", backgroundColor: "#f8fafc", opacity: 0.85 } : {}),
                        }}
                      />
                    </div>
                    <div title={getFieldLockTitle("endDate")}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "4px" }}>
                        <label style={{ ...formLabelStyle, marginBottom: 0 }} title="Compulsory field">End date *</label>
                        {String(editingJob.projectRetainer || "").toLowerCase() === "retainer" && (
                          <label
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "5px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: 600,
                              color: isEditFieldLocked("endDate") ? "#94a3b8" : "#475569",
                              cursor: isEditFieldLocked("endDate") ? "not-allowed" : "pointer",
                              userSelect: "none",
                            }}
                          >
                            <input
                              type="checkbox"
                              checked={Boolean(editingJob.noEndDate)}
                              disabled={isEditFieldLocked("endDate")}
                              onChange={(e) => {
                                if (isEditFieldLocked("endDate")) return;
                                const checked = e.target.checked;
                                setEditingJob({
                                  ...editingJob,
                                  noEndDate: checked,
                                  endDate: checked ? "" : editingJob.endDate,
                                });
                              }}
                              style={{ margin: 0, cursor: isEditFieldLocked("endDate") ? "not-allowed" : "pointer" }}
                            />
                            <span>No end date</span>
                          </label>
                        )}
                      </div>
                      {String(editingJob.projectRetainer || "").toLowerCase() === "retainer" && editingJob.noEndDate ? (
                        <input
                          type="text"
                          disabled
                          value="No end date"
                          style={{
                            ...getFieldInputStyle("endDate", false),
                            backgroundColor: "#f1f5f9",
                            color: "#64748b",
                            cursor: "not-allowed",
                          }}
                        />
                      ) : (
                        <DateInput
                          outputFormat="iso"
                          required
                          disabled={isEditFieldLocked("endDate")}
                          title={getFieldLockTitle("endDate")}
                          value={editingJob.endDate || ""}
                          min={editingJob.startDate || undefined}
                          onChange={(e) => setEditingJob({ ...editingJob, endDate: e.target.value, noEndDate: false })}
                          style={getFieldInputStyle("endDate", false)}
                        />
                      )}
                    </div>
                    {(productLineOptions.length > 0 || Boolean(String(editingJob.productLine || "").trim())) && (
                      <div title={getFieldLockTitle("prodLine")}>
                        <label style={formLabelStyle}>Product line</label>
                        <select
                          value={editingJob.productLine || ""}
                          disabled={isEditFieldLocked("prodLine")}
                          title={getFieldLockTitle("prodLine")}
                          onChange={(e) => setEditingJob({ ...editingJob, productLine: e.target.value })}
                          style={getFieldInputStyle("prodLine", true)}
                        >
                          <option value="">Select...</option>
                          {productLineOptions.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </div>

                  {/* Row 5: Date added / confirmed | Lead source | Project code */}
                  <div style={{ borderTop: "1px solid #f1f5f9", paddingTop: "0.75rem" }}>
                    <div className="modal-form-row modal-form-row-5" style={{ display: "grid", gridTemplateColumns: "repeat(3, 1fr)", gap: "0.75rem" }}>
                      <div title={getFieldLockTitle("dateConf")}>
                        <label style={formLabelStyle}>
                          {editingJob.type === "Pipeline" ? "Date added" : "Date confirmed"}
                        </label>
                        <DateInput
                          outputFormat="iso"
                          disabled={isEditFieldLocked("dateConf")}
                          title={getFieldLockTitle("dateConf")}
                          value={editingJob.dateConfirmed || ""}
                          onChange={(e) => setEditingJob({ ...editingJob, dateConfirmed: e.target.value, _dateConfirmedManuallyEdited: true })}
                          style={getFieldInputStyle("dateConf", false)}
                        />
                      </div>
                      <div title={getFieldLockTitle("leadSrc")}>
                        <label style={formLabelStyle}>Lead source</label>
                        <select
                          value={editingJob.leadSource || ""}
                          disabled={isEditFieldLocked("leadSrc")}
                          title={getFieldLockTitle("leadSrc")}
                          onChange={(e) => setEditingJob({ ...editingJob, leadSource: e.target.value })}
                          style={getFieldInputStyle("leadSrc", true)}
                        >
                          <option value="">Select...</option>
                          {leadSourceOptions.map((opt) => (
                            <option key={opt} value={opt}>
                              {opt}
                            </option>
                          ))}
                        </select>
                      </div>
                      <div title={getFieldLockTitle("projectCode")}>
                        <label style={formLabelStyle}>Project code</label>
                        <input
                          type="text"
                          value={editingJob.projectCode || ""}
                          disabled={isEditFieldLocked("projectCode")}
                          title={getFieldLockTitle("projectCode")}
                          onChange={(e) => setEditingJob({ ...editingJob, projectCode: e.target.value })}
                          style={getFieldInputStyle("projectCode", false)}
                        />
                      </div>
                    </div>
                    {!isReadOnly && (isSysAdmin || canManageAdvanced) && (
                      <div style={{ marginTop: "0.55rem", display: "flex", justifyContent: "flex-start" }}>
                        <JobExcludeBookingsCheckbox
                          isPipeline={editingJob.type === "Pipeline"}
                          checked={Boolean(editingJob.excludeFromBookings)}
                          onChange={(val) => setEditingJob({ ...editingJob, excludeFromBookings: val })}
                        />
                      </div>
                    )}
                  </div>

                  {/* Variable Retainer Monthly Forecasts & Base Settings */}
                  {editingJob.isVariableRetainerSeries && (() => {
                    const monthForecasts = Array.isArray(editingJob.varMonthForecasts) ? editingJob.varMonthForecasts : [];
                    const overriddenCount = monthForecasts.filter((mf) => mf.isRevOverridden || mf.isDcOverridden).length;
                    const baseRevVal = parseMoney(editingJob.revenue, thousandsSeparator) || 0;
                    const baseDcVal = parseMoney(editingJob.directCosts, thousandsSeparator) || 0;
                    const isVarJc = Boolean(editingJob.isJobCosting || isClientJobCosting);
                    const hasAnyVarRech = showVarRechargedCol || monthForecasts.some((mf) => (parseFloat(mf.rechargedExpenses) || 0) > 0.005);
                    const getVarMonthId = (m) => (m ? String(m.jobUuid || m.monthKey || m.rowNumber || "") : "");
                    const updateMonthForecastField = (monthId, patch) => {
                      setEditingJob((prev) => {
                        if (!prev) return prev;
                        const nextList = (prev.varMonthForecasts || []).map((item) =>
                          getVarMonthId(item) === String(monthId) ? { ...item, ...patch } : item
                        );
                        return { ...prev, varMonthForecasts: nextList };
                      });
                    };

                    return (
                      <div
                        style={{
                          padding: "0.85rem 1rem",
                          background: "#f8fafc",
                          border: "1px solid #cbd5e1",
                          borderRadius: "8px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "0.75rem",
                        }}
                      >
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                          <div>
                            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                              Monthly forecasts &amp; base settings
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                              Updating base revenue or direct costs applies to uninvoiced, non-overridden months from the selected month onward.
                            </div>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            {!isReadOnly && (
                              <button
                                type="button"
                                onClick={() => {
                                  if (!hasAnyVarRech) setShowVarMonthlyForecasts(true);
                                  setShowVarRechargedCol((v) => !v);
                                }}
                                style={{
                                  padding: "5px 10px",
                                  borderRadius: "6px",
                                  border: "1px solid #cbd5e1",
                                  background: hasAnyVarRech ? "#eff6ff" : "#ffffff",
                                  color: hasAnyVarRech ? "#0047AB" : "#475569",
                                  fontSize: "var(--pma-text-sm, 12px)",
                                  fontWeight: 600,
                                  cursor: "pointer",
                                }}
                              >
                                {hasAnyVarRech ? "Recharged expenses column active" : "+ Add recharged expenses"}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => setShowVarMonthlyForecasts((v) => !v)}
                              style={{
                                padding: "5px 10px",
                                borderRadius: "6px",
                                border: "1px solid #cbd5e1",
                                background: "#ffffff",
                                color: "#0369a1",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              {showVarMonthlyForecasts
                                ? "Hide monthly forecasts"
                                : `Monthly forecasts (${monthForecasts.length} ${monthForecasts.length === 1 ? "month" : "months"}${overriddenCount > 0 ? ` · ${overriddenCount} overridden` : ""})`}
                            </button>
                          </div>
                        </div>

                        <div className="modal-form-row modal-form-row-var" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "0.75rem" }}>
                          <div>
                            <label style={formLabelStyle}>Update base rates from</label>
                            <input
                              type="month"
                              min={MIN_INPUT_MONTH}
                              max={MAX_INPUT_MONTH}
                              disabled={isReadOnly}
                              value={editingJob.effectiveMonth || ""}
                              onChange={(e) => setEditingJob({ ...editingJob, effectiveMonth: e.target.value })}
                              style={formInputStyle}
                            />
                          </div>
                          <div>
                            <label style={formLabelStyle}>Invoice send day (1–28)</label>
                            <input
                              type="number"
                              min="1"
                              max="28"
                              disabled={isReadOnly}
                              value={editingJob.sendDay || "28"}
                              onChange={(e) => setEditingJob({ ...editingJob, sendDay: e.target.value })}
                              style={formInputStyle}
                            />
                          </div>
                        </div>

                        {showVarMonthlyForecasts && (
                          <div
                            ref={varForecastScrollRef}
                            style={{ maxHeight: "280px", overflowY: "auto", overflowX: "auto", maxWidth: "100%", border: "1px solid #e2e8f0", borderRadius: "6px", background: "#ffffff" }}
                          >
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                              <thead>
                                <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#64748b", textAlign: "left" }}>
                                  <th style={{ padding: "6px 8px" }}>Month</th>
                                  <th style={{ padding: "6px 8px" }}>Status</th>
                                  <th style={{ padding: "6px 8px" }}>Revenue ({currencySymbol})</th>
                                  {hasAnyVarRech && <th style={{ padding: "6px 8px" }}>Recharged ({currencySymbol})</th>}
                                  {isVarJc ? (
                                    <>
                                      <th style={{ padding: "6px 8px" }}>Contractor ({currencySymbol})</th>
                                      <th style={{ padding: "6px 8px" }}>External ({currencySymbol})</th>
                                      <th style={{ padding: "6px 8px" }}>Direct costs ({currencySymbol})</th>
                                    </>
                                  ) : (
                                    <th style={{ padding: "6px 8px" }}>Direct costs ({currencySymbol})</th>
                                  )}
                                  <th style={{ padding: "6px 8px", textAlign: "right" }}>Action</th>
                                </tr>
                              </thead>
                              <tbody>
                                {monthForecasts.map((mf) => {
                                  const isOverridden = Boolean(mf.isRevOverridden || mf.isDcOverridden);
                                  const isCurMonthRow = Boolean(mf.monthKey && mf.monthKey === String(todayYmd || "").slice(0, 7));
                                  const stLabel = mf.invoiced ? "Invoiced" : (isOverridden ? "Overridden" : "Base forecast");
                                  const stStyle = mf.invoiced
                                    ? { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }
                                    : isOverridden
                                      ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }
                                      : { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
                                  const monthTabName = String(editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
                                  const mfId = getVarMonthId(mf);
                                  return (
                                    <tr
                                      key={mfId}
                                      data-current-month={isCurMonthRow ? "true" : undefined}
                                      style={{
                                        borderBottom: "1px solid #f1f5f9",
                                        ...(isCurMonthRow ? { background: "#eff6ff" } : {}),
                                      }}
                                    >
                                      <td style={{ padding: "6px 8px", fontWeight: 600, color: "#1e293b", whiteSpace: "nowrap" }}>
                                        {mf.monthLabel}
                                      </td>
                                      <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                                        <span style={{ fontSize: "var(--pma-text-2xs, 10px)", padding: "1px 6px", borderRadius: "999px", fontWeight: 600, ...stStyle }}>
                                          {stLabel}
                                        </span>
                                      </td>
                                      <td style={{ padding: "5px 8px" }}>
                                        {(() => {
                                          const isRevExtLinked = Boolean(mf.externalSheetLinks?.revenue?.linked);
                                          return (
                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                                              <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                                <input
                                                  type="number"
                                                  step="0.01"
                                                  disabled={isReadOnly || isRevExtLinked}
                                                  readOnly={isRevExtLinked}
                                                  title={isRevExtLinked ? "Synced with linked source" : undefined}
                                                  value={mf.revenue}
                                                  onChange={(e) => {
                                                    if (isRevExtLinked) return;
                                                    const v = e.target.value;
                                                    const vNum = parseFloat(v);
                                                    const nextPatch = {
                                                      revenue: v,
                                                      resetToBase: false,
                                                      isRevOverridden: !isNaN(vNum) && Math.abs(vNum - baseRevVal) > 0.005,
                                                    };
                                                    if (isVarJc && String(mf.contractorCosts ?? "").trim() === "" && standardChargeOutRate > 0) {
                                                      const autoContractor = ((isNaN(vNum) ? 0 : vNum) / standardChargeOutRate) * contractorDayRate;
                                                      const extN = parseFloat(mf.externalCosts) || 0;
                                                      const recomputedDc = Math.round((autoContractor + extN) * 100) / 100;
                                                      nextPatch.directCosts = String(recomputedDc);
                                                      nextPatch.isDcOverridden = Math.abs(recomputedDc - baseDcVal) > 0.005;
                                                    }
                                                    updateMonthForecastField(mfId, nextPatch);
                                                  }}
                                                  style={{
                                                    ...formInputStyle,
                                                    padding: "4px 6px",
                                                    fontSize: "var(--pma-text-sm, 12px)",
                                                    minWidth: "74px",
                                                    ...(isRevExtLinked ? { backgroundColor: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed", fontWeight: 600 } : {}),
                                                  }}
                                                />
                                                <ExternalSheetFieldTrigger
                                                  canManageAdvanced={canManageAdvanced}
                                                  externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                                                  isSysAdmin={isSysAdmin}
                                                  fieldLabel="revenue"
                                                  link={mf.externalSheetLinks?.revenue || null}
                                                  compact
                                                  onClick={() =>
                                                    setExtLinkModalTarget({
                                                      jobUuid: mf.jobUuid || null,
                                                      tabName: monthTabName,
                                                      rowNum: mf.rowNumber,
                                                      jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""} (${mf.monthLabel})`,
                                                      fieldType: "revenue",
                                                      currentLink: mf.externalSheetLinks?.revenue || null,
                                                    })
                                                  }
                                                />
                                              </div>
                                              {isRevExtLinked && (
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
                                                  <CrmSyncIcon size={9} color="#0369a1" strokeWidth={2.2} />
                                                  <span>Synced with linked source</span>
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })()}
                                      </td>
                                      {hasAnyVarRech && (
                                        <td style={{ padding: "5px 8px" }}>
                                          <input
                                            type="number"
                                            step="0.01"
                                            min="0"
                                            disabled={isReadOnly}
                                            value={mf.rechargedExpenses ?? "0"}
                                            onChange={(e) =>
                                              updateMonthForecastField(mfId, {
                                                rechargedExpenses: e.target.value,
                                              })
                                            }
                                            style={{ ...formInputStyle, padding: "4px 6px", fontSize: "var(--pma-text-sm, 12px)", minWidth: "70px" }}
                                          />
                                        </td>
                                      )}
                                      {isVarJc && (
                                        <>
                                          <td style={{ padding: "5px 8px" }}>
                                            <input
                                              type="number"
                                              step="0.01"
                                              min="0"
                                              placeholder="Auto"
                                              disabled={isReadOnly}
                                              value={mf.contractorCosts ?? ""}
                                              onChange={(e) => {
                                                const v = e.target.value;
                                                const revN = parseFloat(mf.revenue) || 0;
                                                const extN = parseFloat(mf.externalCosts) || 0;
                                                const cN = v.trim() === ""
                                                  ? (standardChargeOutRate > 0 ? (revN / standardChargeOutRate) * contractorDayRate : 0)
                                                  : (parseFloat(v) || 0);
                                                const nextDc = Math.round((cN + extN) * 100) / 100;
                                                updateMonthForecastField(mfId, {
                                                  contractorCosts: v,
                                                  directCosts: String(nextDc),
                                                  resetToBase: false,
                                                  isDcOverridden: Math.abs(nextDc - baseDcVal) > 0.005,
                                                });
                                              }}
                                              style={{ ...formInputStyle, padding: "4px 6px", fontSize: "var(--pma-text-sm, 12px)", minWidth: "68px" }}
                                            />
                                          </td>
                                          <td style={{ padding: "5px 8px" }}>
                                            <input
                                              type="number"
                                              step="0.01"
                                              min="0"
                                              disabled={isReadOnly}
                                              value={mf.externalCosts ?? "0"}
                                              onChange={(e) => {
                                                const v = e.target.value;
                                                const revN = parseFloat(mf.revenue) || 0;
                                                const cStr = String(mf.contractorCosts ?? "").trim();
                                                const cN = cStr === ""
                                                  ? (standardChargeOutRate > 0 ? (revN / standardChargeOutRate) * contractorDayRate : 0)
                                                  : (parseFloat(cStr) || 0);
                                                const nextDc = Math.round((cN + (parseFloat(v) || 0)) * 100) / 100;
                                                updateMonthForecastField(mfId, {
                                                  externalCosts: v,
                                                  directCosts: String(nextDc),
                                                  resetToBase: false,
                                                  isDcOverridden: Math.abs(nextDc - baseDcVal) > 0.005,
                                                });
                                              }}
                                              style={{ ...formInputStyle, padding: "4px 6px", fontSize: "var(--pma-text-sm, 12px)", minWidth: "68px" }}
                                            />
                                          </td>
                                        </>
                                      )}
                                      <td style={{ padding: "5px 8px" }}>
                                        {(() => {
                                          const isDcExtLinked = Boolean(mf.externalSheetLinks?.directCosts?.linked);
                                          return (
                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                                              <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                                <input
                                                  type="number"
                                                  step="0.01"
                                                  disabled={isReadOnly || isDcExtLinked || isVarJc}
                                                  readOnly={isDcExtLinked || isVarJc}
                                                  title={isDcExtLinked ? "Synced with linked source" : isVarJc ? "Computed from Contractor + External costs" : undefined}
                                                  value={mf.directCosts}
                                                  onChange={(e) => {
                                                    if (isDcExtLinked || isVarJc) return;
                                                    const v = e.target.value;
                                                    const vNum = parseFloat(v);
                                                    updateMonthForecastField(mfId, {
                                                      directCosts: v,
                                                      resetToBase: false,
                                                      isDcOverridden: !isNaN(vNum) && Math.abs(vNum - baseDcVal) > 0.005,
                                                    });
                                                  }}
                                                  style={{
                                                    ...formInputStyle,
                                                    padding: "4px 6px",
                                                    fontSize: "var(--pma-text-sm, 12px)",
                                                    minWidth: "74px",
                                                    ...(isVarJc ? { backgroundColor: "#f1f5f9", cursor: "not-allowed" } : {}),
                                                    ...(isDcExtLinked ? { backgroundColor: "#f0f9ff", color: "#0369a1", borderColor: "#bae6fd", cursor: "not-allowed", fontWeight: 600 } : {}),
                                                  }}
                                                />
                                                <ExternalSheetFieldTrigger
                                                  canManageAdvanced={canManageAdvanced}
                                                  externalSheetLinkingEnabled={externalSheetLinkingEnabled}
                                                  isSysAdmin={isSysAdmin}
                                                  fieldLabel="direct costs"
                                                  link={mf.externalSheetLinks?.directCosts || null}
                                                  compact
                                                  onClick={() =>
                                                    setExtLinkModalTarget({
                                                      jobUuid: mf.jobUuid || null,
                                                      tabName: monthTabName,
                                                      rowNum: mf.rowNumber,
                                                      jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""} (${mf.monthLabel})`,
                                                      fieldType: "directCosts",
                                                      currentLink: mf.externalSheetLinks?.directCosts || null,
                                                    })
                                                  }
                                                />
                                              </div>
                                              {isDcExtLinked && (
                                                <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", fontSize: "var(--pma-text-2xs, 10px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
                                                  <CrmSyncIcon size={9} color="#0369a1" strokeWidth={2.2} />
                                                  <span>Synced with linked source</span>
                                                </div>
                                              )}
                                            </div>
                                          );
                                        })()}
                                      </td>
                                      <td style={{ padding: "6px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                                        {(() => {
                                          const isRevExtLinked = Boolean(mf.externalSheetLinks?.revenue?.linked);
                                          const isDcExtLinked = Boolean(mf.externalSheetLinks?.directCosts?.linked);
                                          const canResetSome = (!isRevExtLinked && mf.isRevOverridden) || (!isDcExtLinked && mf.isDcOverridden);
                                          if (isReadOnly || !isOverridden || !canResetSome) return null;
                                          return (
                                            <button
                                              type="button"
                                              onClick={() => updateMonthForecastField(mfId, {
                                                ...(!isRevExtLinked ? { revenue: String(baseRevVal), isRevOverridden: false } : {}),
                                                ...(!isDcExtLinked ? { directCosts: String(baseDcVal), contractorCosts: "", externalCosts: "0", isDcOverridden: false } : {}),
                                                resetToBase: !isRevExtLinked && !isDcExtLinked,
                                              })}
                                              style={{
                                                padding: "3px 8px",
                                                borderRadius: "5px",
                                                border: "1px solid #cbd5e1",
                                                background: "#ffffff",
                                                color: "#475569",
                                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                                fontWeight: 600,
                                                cursor: "pointer",
                                              }}
                                            >
                                              Reset to base
                                            </button>
                                          );
                                        })()}
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {/* Phasing Schedule Section (independent of uneven split flag so direct-cost phasing is always available) */}
                  {editingJob?.jobUuid &&
                    String(editingJob?.projectRetainer || "").toLowerCase() === "project" && (
                      <JobPhasingScheduleSection
                        clientId={clientId || ""}
                        clientName={clientName || ""}
                        jobUuid={editingJob.jobUuid}
                        startDate={editingJob.startDate || ""}
                        endDate={editingJob.endDate || ""}
                        revenue={editingJob.revenue ?? 0}
                        directCosts={editingJob.directCosts ?? editingJob.externalCosts ?? 0}
                        originalStartDate={editingJob.originalStartDate || editingJob.startDate || ""}
                        originalEndDate={editingJob.originalEndDate || editingJob.endDate || ""}
                        originalRevenue={editingJob.originalRevenue ?? editingJob.revenue ?? 0}
                        originalDirectCosts={editingJob.originalDirectCosts ?? editingJob.directCosts ?? 0}
                        currencySymbol={currencySymbol || "£"}
                        thousandsSeparator={thousandsSeparator}
                        canUnlockClosedMonths={Boolean(isSysAdmin || canManageAdvanced)}
                        isReadOnly={Boolean(
                          isReadOnly ||
                            editingJob?.externalSheetLinks?.revenue?.linked ||
                            editingJob?.externalSheetLinks?.directCosts?.linked
                        )}
                        isRevenueLocked={Boolean(
                          isEditFieldLocked("revenue") ||
                            editingJob?.externalSheetLinks?.revenue?.linked ||
                            editingJob?.externalSheetLinks?.directCosts?.linked
                        )}
                        onScheduleLoaded={(json) => {
                          if (json?.recognitionMode) {
                            setActivePhasingMode(String(json.recognitionMode));
                          }
                          if (json?.compiled?.unevenSplitString !== undefined) {
                            phasingCompiledSplitRef.current = String(json.compiled.unevenSplitString || "");
                          }
                        }}
                        onScheduleSaved={(json) => {
                          const nextMode = String(json?.recognitionMode || "straight_line");
                          setActivePhasingMode(nextMode);
                          if (json?.compiled?.unevenSplitString !== undefined) {
                            phasingCompiledSplitRef.current = String(json.compiled.unevenSplitString || "");
                          }
                          if (json?.compiled?.hasCustomRevenueSplit) {
                            setEnableSplit(true);
                          } else if (nextMode === "straight_line") {
                            setEnableSplit(false);
                            setLockedMonths({});
                            lockedMonthsRef.current = {};
                          }
                          if (typeof ctx.onPhasingScheduleSaved === "function") {
                            ctx.onPhasingScheduleSaved(json);
                          }
                        }}
                      />
                    )}

                  {/* Uneven Revenue Split Section */}
                  {isSplitSectionVisible && (() => {
                    const hasExternalSheetLinks = Boolean(
                      editingJob?.externalSheetLinks?.revenue?.linked ||
                      editingJob?.externalSheetLinks?.directCosts?.linked
                    );
                    const isSplitLocked = isEditFieldLocked("revenue") || hasExternalSheetLinks;
                    const splitTooltip = hasExternalSheetLinks
                      ? "External source linking cannot be combined with an uneven revenue split"
                      : getFieldLockTitle("revenue");
                    if (activePhasingMode !== "straight_line") {
                      return (
                        <div
                          id="split-revenue-section"
                          style={{
                            marginTop: "0.35rem",
                            marginBottom: "0.35rem",
                            padding: "6px 10px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            background: "#f8fafc",
                            fontSize: "var(--pma-text-sm, 12px)",
                            color: "#475569",
                          }}
                        >
                          Uneven revenue split is managed by the revenue &amp; direct-cost phasing schedule above.
                        </div>
                      );
                    }
                    return (
                    <div
                      id="split-revenue-section"
                      title={splitTooltip}
                      style={{
                        marginTop: enableSplit ? "0.5rem" : "0.15rem",
                        marginBottom: enableSplit ? "0.5rem" : "0.1rem",
                        padding: enableSplit ? "0.85rem 1rem" : "2px 0",
                        border: enableSplit ? `1px solid ${isSplitError ? "#ef4444" : "#cbd5e1"}` : "none",
                        borderRadius: enableSplit ? "8px" : 0,
                        background: enableSplit ? "#f8fafc" : "transparent",
                        transition: "border-color 0.2s ease",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", gap: "0.5rem" }} title={splitTooltip}>
                        <input
                          type="checkbox"
                          id="enable-split"
                          name="enableSplit"
                          checked={enableSplit}
                          disabled={isReadOnly || isSplitLocked}
                          title={splitTooltip}
                          onChange={(e) => {
                            if (isSplitLocked) return;
                            const checked = e.target.checked;
                            setEnableSplit(checked);
                            if (!checked) {
                              setLockedMonths({});
                              lockedMonthsRef.current = {};
                            }
                          }}
                          style={{ width: enableSplit ? "16px" : "15px", height: enableSplit ? "16px" : "15px", cursor: isSplitLocked ? "not-allowed" : "pointer" }}
                        />
                        <label
                          htmlFor="enable-split"
                          style={{
                            fontWeight: 600,
                            color: isSplitLocked ? "#64748b" : "#0047AB",
                            cursor: isSplitLocked ? "not-allowed" : "pointer",
                            userSelect: "none",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                          }}
                        >
                          Uneven revenue split?
                        </label>
                      </div>

                      {enableSplit && isSplitError && (
                        <div
                          id="split-error-message"
                          style={{
                            color: "#ef4444",
                            fontSize: "0.85rem",
                            marginTop: "0.5rem",
                            fontWeight: 600,
                          }}
                        >
                          {splitErrorText || "Revenue split must be updated to match the total before saving."}
                        </div>
                      )}

                      {enableSplit && (
                        <div
                          id="split-grid-container"
                          title={getFieldLockTitle("revenue")}
                          style={{
                            marginTop: "0.75rem",
                            pointerEvents: isEditFieldLocked("revenue") ? "none" : "auto",
                            opacity: isEditFieldLocked("revenue") ? 0.75 : 1,
                          }}
                        >
                          {splitDateError ? (
                            <p style={{ color: "#64748b", fontSize: "0.9rem", margin: "0.5rem 0" }}>
                              {splitDateError}
                            </p>
                          ) : (
                            <>
                              <div
                                style={{
                                  display: "grid",
                                  gridTemplateColumns: "repeat(auto-fill, minmax(min(165px, 100%), 1fr))",
                                  gap: "0.75rem",
                                  marginBottom: "1rem",
                                }}
                              >
                                {splitMonths.map((m) => {
                                  const mKey = m.toLowerCase();
                                  const isLocked = validLocked[mKey] !== undefined;
                                  const val = isLocked ? validLocked[mKey] : evenSplit;
                                  const valStr = Number.isInteger(val) ? val.toString() : val.toFixed(2);

                                  return (
                                    <SplitMonthCard
                                      key={m}
                                      month={m}
                                      mKey={mKey}
                                      isLocked={isLocked}
                                      displayVal={valStr}
                                      currencySymbol={currencySymbol}
                                      onCommit={(k, newVal) => {
                                        setLockedMonths((prev) => {
                                          const next = { ...prev };
                                          if (newVal === null || newVal === undefined || isNaN(newVal)) {
                                            delete next[k];
                                          } else {
                                            next[k] = newVal;
                                          }
                                          lockedMonthsRef.current = next;
                                          return next;
                                        });
                                      }}
                                    />
                                  );
                                })}
                              </div>

                              <div style={{ marginTop: "-0.5rem", marginBottom: "0.75rem", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", textAlign: "right", fontStyle: "italic" }}>
                                Click Locked to unlock, or delete an amount to return that month to automatic allocation.
                              </div>

                              <div
                                style={{
                                  display: "flex",
                                  justifyContent: "flex-end",
                                  alignItems: "center",
                                  flexWrap: "wrap",
                                  gap: "1.25rem",
                                  paddingTop: "0.75rem",
                                  borderTop: "1px dashed #cbd5e1",
                                  fontSize: "0.85rem",
                                }}
                              >
                                <div>
                                  <span style={{ color: "#64748b" }}>Job revenue:</span>{" "}
                                  <strong style={{ color: "#1e293b" }}>
                                    {currencySymbol}{formatSummaryNum(totRev)}
                                  </strong>
                                </div>
                                <div>
                                  <span style={{ color: "#64748b" }}>Locked assigned:</span>{" "}
                                  <strong style={{ color: "#0047AB" }}>
                                    {currencySymbol}{formatSummaryNum(lockedSum)}
                                  </strong>
                                </div>
                                <div
                                  style={{
                                    color:
                                      (unlockedCount === 0 && Math.abs(remaining) > 0.05) || lockedSum > totRev + 0.05
                                        ? "#ef4444"
                                        : "#64748b",
                                  }}
                                >
                                  <span style={{ opacity: 0.9 }}>
                                    {unlockedCount === 0 ? "Unassigned:" : "Remaining (Auto-spread):"}
                                  </span>{" "}
                                  <strong>
                                    {currencySymbol}{formatSummaryNum(remaining)}
                                  </strong>
                                </div>
                              </div>
                              <div
                                style={{
                                  textAlign: "right",
                                  marginTop: "0.5rem",
                                  fontSize: "0.8rem",
                                  color: "#64748b",
                                  fontStyle: "italic",
                                }}
                              >
                                Delete an amount to unlock that month and return to automatic allocations.
                              </div>
                            </>
                          )}
                        </div>
                      )}
                    </div>
                    );
                  })()}

                  {isPersistedEditingJob &&
                    editingJob?.jobUuid &&
                    String(editingJob?.projectRetainer || "").toLowerCase() === "retainer" && (
                      <RetainerLifecycleSection
                        clientId={clientId || ""}
                        clientName={clientName || ""}
                        jobUuid={editingJob.jobUuid}
                        retainerSeriesId={editingJob.retainerSeriesId || ""}
                        isPipeline={String(editingJob.type || "").toLowerCase() === "pipeline"}
                        currencySymbol={currencySymbol || "£"}
                        thousandsSeparator={thousandsSeparator}
                        canUnlockClosedMonths={Boolean(isSysAdmin || canManageAdvanced)}
                        canManageBookings={Boolean(!isReadOnly && (isSysAdmin || canManageAdvanced))}
                        leadSourceOptions={leadSourceOptions}
                        dateConfirmed={editingJob.originalDateConfirmed || editingJob.dateConfirmed || ""}
                        excludeFromBookings={Boolean(editingJob.excludeFromBookings)}
                        isReadOnly={Boolean(isReadOnly)}
                        onLifecycleMutated={(json) => {
                          lifecycleMutatedRef.current = true;
                          if (typeof ctx.onRetainerLifecycleMutated === "function") {
                            ctx.onRetainerLifecycleMutated(json);
                          }
                          if (typeof onRefresh === "function") onRefresh();
                        }}
                        onPromoted={() => {
                          if (typeof ctx.onRetainerPromoted === "function") {
                            ctx.onRetainerPromoted();
                          } else {
                            if (typeof onRefresh === "function") onRefresh();
                            requestCloseEditingModal();
                          }
                        }}
                      />
                    )}

                  <PortalJobModalItemsSection ctx={ctx} />
                  {/* Commissions section inside Edit Job modal */}
                  {commissionsEnabled !== false && (() => {
                    const modalDeal = buildPortalCommissionDealTarget(editingJob);
                    const modalCommSummary = getDealCommissionSummary(modalDeal);
                    const modalAgreements = isSeniorRestricted ? [] : getDealAgreements(modalDeal);
                    const commTotal = Number(modalCommSummary?.totalUnweightedCommission) || 0;
                    const canManageDeal = Boolean(modalDeal.jobId || modalDeal.retainerSeriesId);

                    if (isSeniorRestricted) {
                      if (commTotal <= 0) return null;
                      return (
                        <div style={{ padding: "0.75rem 1rem", background: "#eef2ff", border: "1px solid #c7d2fe", borderRadius: "8px", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                          <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#3730a3" }}>
                            Total commission: {formatGBP(commTotal)}
                          </div>
                        </div>
                      );
                    }

                    if (!canManageDeal && modalAgreements.length === 0 && commTotal <= 0) {
                      return null;
                    }

                    if (modalAgreements.length === 0 && commTotal <= 0) {
                      return (
                        <div style={{ borderTop: "1px solid #f1f5f9", padding: "6px 8px", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#0047AB" }}>
                              Commissions
                            </span>
                            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                              · None
                            </span>
                          </div>
                          {!isReadOnly && canManageDeal && (
                            <button
                              type="button"
                              onClick={() => setCommissionsModalDeal(modalDeal)}
                              style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                border: "none",
                                background: "transparent",
                                color: "#0047AB",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              + Add commission
                            </button>
                          )}
                        </div>
                      );
                    }

                    return (
                      <div style={{ padding: "0.85rem 1rem", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", display: "flex", flexDirection: "column", gap: "8px" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                          <div>
                            <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                              Commissions ({modalAgreements.length})
                            </div>
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                              {`Total commission: ${formatGBP(commTotal)}`}
                            </div>
                          </div>
                          {!isReadOnly && canManageDeal && (
                            <button
                              type="button"
                              onClick={() => setCommissionsModalDeal(modalDeal)}
                              style={{
                                padding: "6px 12px",
                                borderRadius: "6px",
                                border: "1px solid #c7d2fe",
                                background: "#eef2ff",
                                color: "#3730a3",
                                fontSize: "var(--pma-text-sm, 12px)",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Manage commissions
                            </button>
                          )}
                        </div>
                        {modalAgreements.length > 0 && (
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                            {modalAgreements.map((a) => (
                              <span
                                key={a.id}
                                style={{
                                  padding: "3px 8px",
                                  borderRadius: "6px",
                                  background: "#ffffff",
                                  border: "1px solid #cbd5e1",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  color: "#1e293b",
                                  fontWeight: 500,
                                }}
                              >
                                {a.payeeDisplayName}: <strong>{formatGBP(a.calculatedTotal)}</strong>
                              </span>
                            ))}
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  {!isReadOnly &&
                    (isSysAdmin || canManageAdvanced) &&
                    isPersistedEditingJob &&
                    String(editingJob?.type || "").toLowerCase() === "confirmed" && (() => {
                      const revOrIncMode = data?.revenueOrIncomeMode || data?.clientInfo?.revenueOrIncomeMode || "Revenue";
                      const noEndMonths = Number(data?.noEndDateRetainerMonths || data?.clientInfo?.noEndDateRetainerMonths) || 18;
                      const preview = estimateModalBookingsDeltaPreview({
                        editingJob,
                        revenueOrIncomeMode: revOrIncMode,
                        noEndDateRetainerMonths: noEndMonths,
                        configuredSources: leadSourceOptions,
                        thousandsSeparator,
                      });
                      return (
                        <>
                          <JobBookingsDeltaPreviewStrip
                            preview={preview}
                            bookingOptions={bookingOptions}
                            onChangeOptions={setBookingOptions}
                            leadSourceOptions={leadSourceOptions}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                          />
                          <JobBookingsHistorySection
                            jobId={editingJob.jobUuid}
                            retainerSeriesId={editingJob.retainerSeriesId || ""}
                            clientId={clientId || ""}
                            clientName={clientName || ""}
                            leadSourceOptions={leadSourceOptions}
                            isIncomeMode={String(revOrIncMode).toLowerCase() === "income"}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                            onMutated={onRefresh}
                          />
                        </>
                      );
                    })()}

                </fieldset>
              </form>
            </div>

            {/* Sticky / Hovering Action Bar (Always visible at bottom of modal) */}
            <div
              className="portal-job-modal-footer"
              style={{
                flexShrink: 0,
                borderTop: "1px solid #e2e8f0",
                background: "#f8fafc",
                boxShadow: "0 -4px 6px -1px rgba(0, 0, 0, 0.04)",
                padding: "0.85rem 1.75rem",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                gap: "12px",
                flexWrap: "wrap",
                zIndex: 10,
              }}
            >
              {/* Left side: Confirm / Unconfirm, Duplicate, Renewal & Delete buttons on one horizontal row */}
              {(() => {
                const isExistingEditable = Boolean(!isReadOnly && isPersistedEditingJob);
                const jobTypeLower = String(editingJob.type || "").toLowerCase();
                const showConfirmBtn = isExistingEditable && jobTypeLower === "pipeline" && (!isEditingCrmPipelineDeal || (canManageAdvanced && isCrmModalUnlocked));
                const showUnconfirmBtn = isExistingEditable && !editingJob.isVariableRetainerSeries && jobTypeLower === "confirmed" && (!isEditingCrmDeal || (canManageAdvanced && isCrmModalUnlocked));
                const showAlreadyConfirmedBtn = isExistingEditable && jobTypeLower === "pipeline";
                const hasActualInvoices = showUnconfirmBtn && (editingJob.invoices || []).some(
                  (inv) => Boolean(inv.ref && String(inv.ref).trim() !== "" && !isPlaceholderInvoice(inv.ref, inv.status))
                );
                const hasActualExpenses = showUnconfirmBtn && (editingJob.directExpenses || []).some((exp) => {
                  const hasData = Boolean(
                    (exp.amount && Math.abs(parseMoney(exp.amount, thousandsSeparator)) > 0) ||
                    (exp.desc && String(exp.desc).trim() !== "") ||
                    (exp.appId && String(exp.appId).trim() !== "")
                  );
                  return hasData && !isPlaceholderExpense(exp.appId, exp.desc, exp.status);
                });
                const hasActualInvoicesOrExpenses = hasActualInvoices || hasActualExpenses;
                const isBusy = isSaving || isConfirming || isDeleting;
                const isRetainerJob = String(editingJob.projectRetainer || "").toLowerCase() === "retainer";
                const hasNoEndDate = Boolean(editingJob.noEndDate || isNoEndDateSentinel(editingJob.endDate));

                return (
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "5px", flex: "1 1 auto", minWidth: 0 }}>
                    {isExistingEditable && (
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        {showConfirmBtn && (
                          <button
                            type="button"
                            onClick={handleConfirmJob}
                            disabled={isBusy}
                            style={{
                              background: "#16a34a",
                              border: "none",
                              color: "#ffffff",
                              padding: "7px 14px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-base, 13px)",
                              fontWeight: 700,
                              cursor: isConfirming ? "wait" : (isBusy ? "not-allowed" : "pointer"),
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              opacity: isConfirming ? 0.7 : 1,
                              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.05)",
                            }}
                          >
                            {isConfirming ? <Spinner size={14} color="#ffffff" /> : null}
                            <span>{isConfirming ? "Confirming..." : "Confirm job"}</span>
                          </button>
                        )}

                        {showAlreadyConfirmedBtn && (
                          <MarkPipelineAlreadyConfirmedButton
                            canManageAdvanced={canManageAdvanced}
                            isPipelineJob={jobTypeLower === "pipeline"}
                            isNewJob={!isPersistedEditingJob}
                            isCrmLocked={isEditingCrmPipelineDeal}
                            isCrmUnlocked={isCrmModalUnlocked}
                            crmDisplayName={crmDisplayName}
                            crmOverrideNote={crmUnlockNote}
                            clientId={clientId || ""}
                            clientName={clientName || ""}
                            job={editingJob}
                            disabled={isBusy}
                            onRequireUnlock={() =>
                              setCrmUnlockPrompt({
                                crmDisplayName,
                                jobLabel: `${editingJob.client ? `${editingJob.client} - ` : ""}${editingJob.jobName || ""}`,
                                isConfirmed: false,
                              })
                            }
                            onSuccess={() => {
                              setEditingJob(null);
                              setIsCrmModalUnlocked(false);
                              setCrmUnlockNote("");
                              onRefresh?.();
                            }}
                            onError={(msg) => setSaveError(msg)}
                          />
                        )}

                        {showUnconfirmBtn && (
                          <button
                            type="button"
                            onClick={hasActualInvoicesOrExpenses ? undefined : handleUnconfirmJob}
                            disabled={isBusy || hasActualInvoicesOrExpenses}
                            style={{
                              background: hasActualInvoicesOrExpenses ? "#f1f5f9" : "#fffbeb",
                              border: `1px solid ${hasActualInvoicesOrExpenses ? "#cbd5e1" : "#f59e0b"}`,
                              color: hasActualInvoicesOrExpenses ? "#94a3b8" : "#b45309",
                              padding: "7px 14px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-base, 13px)",
                              fontWeight: 700,
                              cursor: hasActualInvoicesOrExpenses ? "not-allowed" : (isConfirming ? "wait" : (isBusy ? "not-allowed" : "pointer")),
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              opacity: isConfirming ? 0.7 : 1,
                            }}
                            title={
                              hasActualInvoicesOrExpenses
                                ? "Cannot unconfirm a job that has actual invoices or expenses assigned to it. Reassign or remove them before moving this job back to the pipeline."
                                : "Move job from confirmed back to pipeline"
                            }
                          >
                            {isConfirming ? <Spinner size={14} color="#b45309" /> : null}
                            <span>{isConfirming ? "Unconfirming..." : "Unconfirm job"}</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => handleDuplicateJobClick(editingJob)}
                          disabled={isBusy}
                          style={{
                            background: "#ffffff",
                            border: "1px solid #cbd5e1",
                            color: "#334155",
                            padding: "7px 14px",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-base, 13px)",
                            fontWeight: 600,
                            cursor: isBusy ? "not-allowed" : "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            transition: "all 0.15s ease",
                          }}
                          onMouseEnter={(e) => { if (!isBusy) e.currentTarget.style.backgroundColor = "#f8fafc"; }}
                          onMouseLeave={(e) => { e.currentTarget.style.backgroundColor = "#ffffff"; }}
                          title="Create a new job pre-populated with details from this job"
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                            <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                            <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                          </svg>
                          <span>Duplicate job</span>
                        </button>

                        {isRetainerJob && (
                          <button
                            type="button"
                            onClick={hasNoEndDate ? undefined : () => handleRenewalJobClick(editingJob)}
                            disabled={isBusy || hasNoEndDate}
                            style={{
                              background: hasNoEndDate ? "#f8fafc" : "#ffffff",
                              border: `1px solid ${hasNoEndDate ? "#e2e8f0" : "#cbd5e1"}`,
                              color: hasNoEndDate ? "#94a3b8" : "#334155",
                              padding: "7px 14px",
                              borderRadius: "6px",
                              fontSize: "var(--pma-text-base, 13px)",
                              fontWeight: 600,
                              cursor: hasNoEndDate || isBusy ? "not-allowed" : "pointer",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              opacity: hasNoEndDate ? 0.7 : 1,
                              transition: "all 0.15s ease",
                            }}
                            onMouseEnter={(e) => { if (!hasNoEndDate && !isBusy) e.currentTarget.style.backgroundColor = "#f8fafc"; }}
                            onMouseLeave={(e) => { if (!hasNoEndDate) e.currentTarget.style.backgroundColor = "#ffffff"; }}
                            title={hasNoEndDate ? "Pipeline renewals can only be created for jobs that have an end date" : "Create a new pipeline job for a potential contract renewal"}
                          >
                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                              <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                            </svg>
                            <span>Add renewal in pipeline</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => {
                            setBulkMoveTargetJobKey("");
                            setBulkMoveSearch("");
                            setAdminDeleteCrmOverride(false);
                            setDeleteBookingCorrection(false);
                            setDeleteJobPrompt(editingJob);
                          }}
                          disabled={isBusy || (isEditingCrmDeal && !isSysAdmin)}
                          style={{
                            background: isEditingCrmDeal && !isSysAdmin ? "#f1f5f9" : "#ffffff",
                            border: `1px solid ${isEditingCrmDeal && !isSysAdmin ? "#cbd5e1" : "#fca5a5"}`,
                            color: isEditingCrmDeal && !isSysAdmin ? "#94a3b8" : "#dc2626",
                            padding: "7px 14px",
                            borderRadius: "6px",
                            fontSize: "var(--pma-text-base, 13px)",
                            fontWeight: 600,
                            cursor: (isBusy || (isEditingCrmDeal && !isSysAdmin)) ? "not-allowed" : "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            transition: "all 0.15s ease",
                          }}
                          onMouseEnter={(e) => { if (!isBusy && (!isEditingCrmDeal || isSysAdmin)) e.currentTarget.style.backgroundColor = "#fef2f2"; }}
                          onMouseLeave={(e) => { if (!isEditingCrmDeal || isSysAdmin) e.currentTarget.style.backgroundColor = "#ffffff"; }}
                          title={isEditingCrmDeal && !isSysAdmin ? `Synced with ${crmDisplayName}` : "Delete this job from Pulse"}
                        >
                          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                            <polyline points="3 6 5 6 21 6" />
                            <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                            <line x1="10" y1="11" x2="10" y2="17" />
                            <line x1="14" y1="11" x2="14" y2="17" />
                          </svg>
                          <span>Delete job</span>
                        </button>
                      </div>
                    )}

                    {showUnconfirmBtn && hasActualInvoicesOrExpenses && (
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", lineHeight: "1.3" }}>
                        Cannot be unconfirmed while actual invoices or expenses are assigned to this job.
                      </span>
                    )}
                  </div>
                );
              })()}

              {/* Right side: Cancel & Save buttons */}
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexShrink: 0 }}>
                <button
                  type="button"
                  onClick={requestCloseEditingModal}
                  disabled={isSaving || isConfirming || isDeleting}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: "#475569",
                    padding: "7px 16px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: isSaving || isConfirming || isDeleting ? "not-allowed" : "pointer",
                  }}
                >
                  {isReadOnly ? "Close" : "Cancel"}
                </button>

                {!isReadOnly && (
                  <button
                    type="submit"
                    form="job-modal-form"
                    disabled={isSaving || isConfirming || isDeleting}
                    style={{
                      background: "#0047AB",
                      border: "none",
                      color: "#ffffff",
                      padding: "7px 20px",
                      borderRadius: "6px",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 700,
                      cursor: isSaving ? "wait" : (isConfirming || isDeleting ? "not-allowed" : "pointer"),
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      boxShadow: "0 1px 2px rgba(0, 71, 171, 0.2)",
                    }}
                  >
                    {isSaving ? <Spinner size={14} color="#ffffff" /> : null}
                    <span>{isSaving ? "Saving..." : "Save job"}</span>
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>

      )}

      {/* Delete job confirmation modal */}
      {deleteJobPrompt && (() => {
        const realInvoices = (deleteJobPrompt.invoices || []).filter(
          (inv) => Boolean(inv.ref && String(inv.ref).trim() !== "" && !isPlaceholderInvoice(inv.ref, inv.status))
        );
        const realExpenses = (deleteJobPrompt.directExpenses || []).filter((exp) => {
          const hasData = Boolean(
            (exp.amount && Math.abs(parseMoney(exp.amount, thousandsSeparator)) > 0) ||
            (exp.desc && String(exp.desc).trim() !== "") ||
            (exp.appId && String(exp.appId).trim() !== "")
          );
          return hasData && !isPlaceholderExpense(exp.appId, exp.desc, exp.status);
        });
        const isVarSeriesBlocked = Boolean(deleteJobPrompt.isVariableRetainerSeries && (realInvoices.length > 0 || realExpenses.length > 0));
        const isPromptCrm = isCrmDeal(deleteJobPrompt, crmTool, crmDrives);
        const allJobsListForDelete = Array.isArray(data?.jobs?.all) ? data.jobs.all : [];
        const bulkSearch = bulkMoveSearch.trim().toLowerCase();
        const sourceTab = deleteJobPrompt.type || "Confirmed";
        const bulkMoveCandidateJobs = allJobsListForDelete.filter((j) => {
          if (!j || (j.type || "Confirmed") !== sourceTab) return false;
          if (j.jobUuid && deleteJobPrompt.jobUuid && j.jobUuid === deleteJobPrompt.jobUuid) return false;
          if (j.rowNumber && deleteJobPrompt.rowNumber && j.rowNumber === deleteJobPrompt.rowNumber) return false;
          if (!bulkSearch) return true;
          return (
            String(j.jobName || "").toLowerCase().includes(bulkSearch) ||
            String(j.client || "").toLowerCase().includes(bulkSearch)
          );
        });
        const selectedBulkMoveTarget = bulkMoveTargetJobKey
          ? allJobsListForDelete.find((j) => String(j.jobUuid || j.id || j.rowNumber) === bulkMoveTargetJobKey) || null
          : null;
        const deleteBlockedByCrm = Boolean(isPromptCrm && (!isSysAdmin || !adminDeleteCrmOverride));

        return (
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm delete job"
            style={{
              position: "fixed",
              inset: 0,
              backgroundColor: "rgba(15, 23, 42, 0.5)",
              backdropFilter: "blur(2px)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: Math.max(10003, modalZIndex + 3),
              padding: SAFE_AREA_MODAL_PADDING,
              boxSizing: "border-box",
            }}
            onClick={(e) => {
              if (e.target === e.currentTarget && !isDeleting) {
                setDeleteJobPrompt(null);
                setBulkMoveTargetJobKey("");
                setBulkMoveSearch("");
                setAdminDeleteCrmOverride(false);
              }
            }}
          >
            <div
              style={{
                background: "#ffffff",
                borderRadius: "12px",
                padding: "1.5rem",
                maxWidth: "510px",
                width: "100%",
                maxHeight: "min(90dvh, 100%)",
                overflowY: "auto",
                boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15), 0 10px 10px -5px rgba(0, 0, 0, 0.05)",
                border: "1px solid #e2e8f0",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: "12px", marginBottom: "1rem" }}>
                <div
                  style={{
                    width: "36px",
                    height: "36px",
                    borderRadius: "50%",
                    backgroundColor: "#fee2e2",
                    color: "#dc2626",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    flexShrink: 0,
                  }}
                >
                  <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <polyline points="3 6 5 6 21 6" />
                    <path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" />
                  </svg>
                </div>
                <div style={{ flex: 1 }}>
                  <h4 style={{ margin: "0 0 6px 0", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#991b1b" }}>
                    Delete job
                  </h4>
                  <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", color: "#334155", lineHeight: "1.5" }}>
                    Are you sure you want to delete <strong>&ldquo;{deleteJobPrompt.jobName || "this job"}&rdquo;</strong>?
                  </p>
                  <AdminDeleteJobDiagnostics
                    isSysAdmin={isSysAdmin}
                    rowNumber={deleteJobPrompt.rowNumber}
                    childRowNumbers={deleteJobPrompt.childRowNumbers}
                  />
                </div>
              </div>

              <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "10px 12px", marginBottom: "12px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                <div style={{ marginBottom: "4px" }}>
                  <span style={{ color: "#7f1d1d", fontWeight: 600, display: "inline-block", width: "64px" }}>Client:</span>
                  <strong style={{ color: "#1e293b" }}>{deleteJobPrompt.client || "—"}</strong>
                </div>
                <div>
                  <span style={{ color: "#7f1d1d", fontWeight: 600, display: "inline-block", width: "64px" }}>Status:</span>
                  <span style={{ fontWeight: 600, color: "#0f172a" }}>{deleteJobPrompt.type || "Confirmed"}</span>
                </div>
              </div>

              {isVarSeriesBlocked ? (
                <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", padding: "10px 12px", marginBottom: "12px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e", lineHeight: "1.45" }}>
                  This variable retainer cannot be deleted because it has actual invoices or expenses assigned to it. Please reassign or remove them first.
                </div>
              ) : (realInvoices.length > 0 || realExpenses.length > 0) && (
                <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", padding: "10px 12px", marginBottom: "12px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e" }}>
                  {realInvoices.length > 0 && (
                    <div style={{ marginBottom: realExpenses.length > 0 ? "10px" : 0 }}>
                      <div style={{ fontWeight: 700, marginBottom: "5px" }}>
                        This job contains {realInvoices.length} active invoice{realInvoices.length > 1 ? "s" : ""}:
                      </div>
                      <ul style={{ margin: "0 0 6px 0", paddingLeft: "18px", fontSize: "var(--pma-text-sm, 12px)", color: "#78350f" }}>
                        {realInvoices.map((inv, idx) => {
                          const rawRef = String(inv.ref || "").replace(/^#/, "");
                          const dispRef = formatInvoiceRefForDisplay(rawRef, invoiceNumberFormatting || "Full") || rawRef;
                          return (
                            <li key={idx}>
                              <strong title={dispRef !== rawRef ? `Full reference: ${rawRef}` : undefined}>{dispRef}</strong> — {inv.amount ? formatGBP(inv.amount) : `${currencySymbol}0.00`}
                            </li>
                          );
                        })}
                      </ul>
                      <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px dashed #fcd34d" }}>
                        <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#92400e", marginBottom: "4px" }}>
                          Move {realInvoices.length > 1 ? "invoices" : "invoice"} to another job first (optional):
                        </label>
                        <input
                          type="text"
                          placeholder="Filter destination jobs..."
                          value={bulkMoveSearch}
                          onChange={(e) => setBulkMoveSearch(e.target.value)}
                          style={{ ...formInputStyle, padding: "4px 8px", fontSize: "var(--pma-text-sm, 11.5px)", marginBottom: "5px" }}
                        />
                        <select
                          value={bulkMoveTargetJobKey}
                          onChange={(e) => setBulkMoveTargetJobKey(e.target.value)}
                          style={{ ...formInputStyle, padding: "5px 8px", fontSize: "var(--pma-text-sm, 12px)" }}
                        >
                          <option value="">Leave unassigned after deleting</option>
                          {bulkMoveCandidateJobs.slice(0, 60).map((j, i) => {
                            const k = String(j.jobUuid || j.id || j.rowNumber || i);
                            return (
                              <option key={k} value={k}>
                                {j.client ? `${j.client} — ` : ""}{j.jobName}
                              </option>
                            );
                          })}
                        </select>
                      </div>
                    </div>
                  )}
                  {realExpenses.length > 0 && (
                    <div>
                      <div style={{ fontWeight: 700, marginBottom: "5px" }}>
                        This job contains {realExpenses.length} active direct cost{realExpenses.length > 1 ? "s" : ""}:
                      </div>
                      <ul style={{ margin: "0 0 4px 0", paddingLeft: "18px", fontSize: "var(--pma-text-sm, 12px)", color: "#78350f" }}>
                        {realExpenses.map((exp, idx) => (
                          <li key={idx}>
                            <strong>{exp.desc || exp.appId || "Direct cost"}</strong> — {exp.amount ? formatGBP(exp.amount) : `${currencySymbol}0.00`}
                          </li>
                        ))}
                      </ul>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)" }}>
                        Deleting this job will unassign {realExpenses.length > 1 ? "these direct costs" : "this direct cost"} from it.
                      </div>
                    </div>
                  )}
                </div>
              )}

              {isPromptCrm && (
                <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", padding: "10px 12px", marginBottom: "12px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", lineHeight: "1.45" }}>
                  This job is syncing with {crmDisplayName}. Deleting it here will not remove it from {crmDisplayName}, so it may reappear on the next sync.
                  <AdminCrmDeleteOverrideCheckbox
                    isSysAdmin={isSysAdmin}
                    isCrmDeal={isPromptCrm}
                    crmDisplayName={crmDisplayName}
                    checked={adminDeleteCrmOverride}
                    onChange={setAdminDeleteCrmOverride}
                  />
                </div>
              )}

              {!isReadOnly &&
                (isSysAdmin || canManageAdvanced) &&
                String(deleteJobPrompt.type || "").toLowerCase() === "confirmed" &&
                !deleteJobPrompt.excludeFromBookings &&
                parseBookingDateYm(deleteJobPrompt.dateConfirmed) &&
                parseBookingDateYm(deleteJobPrompt.dateConfirmed) !== getLondonTodayYm() && (
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      padding: "8px 10px",
                      marginBottom: "12px",
                      borderRadius: "6px",
                      border: "1px solid #bfdbfe",
                      background: "#eff6ff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      color: "#1e293b",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={Boolean(deleteBookingCorrection)}
                      onChange={(e) => setDeleteBookingCorrection(e.target.checked)}
                    />
                    <span>This was an error — remove from original booking</span>
                  </label>
                )}

              <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "1.45", marginBottom: "1.25rem" }}>
                This job and its forecast entries will be permanently removed from Pulse. This action cannot be undone.
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  onClick={() => {
                    setDeleteJobPrompt(null);
                    setBulkMoveTargetJobKey("");
                    setBulkMoveSearch("");
                    setAdminDeleteCrmOverride(false);
                    setDeleteBookingCorrection(false);
                  }}
                  disabled={isDeleting}
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: "#475569",
                    padding: "7px 15px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: isDeleting ? "not-allowed" : "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  onClick={() => handleDeleteJob(deleteJobPrompt, { bulkMoveTargetJob: selectedBulkMoveTarget })}
                  disabled={isDeleting || isVarSeriesBlocked || deleteBlockedByCrm}
                  style={{
                    background: isVarSeriesBlocked || deleteBlockedByCrm ? "#f1f5f9" : "#dc2626",
                    border: isVarSeriesBlocked || deleteBlockedByCrm ? "1px solid #cbd5e1" : "none",
                    color: isVarSeriesBlocked || deleteBlockedByCrm ? "#94a3b8" : "#ffffff",
                    padding: "7px 16px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 700,
                    cursor: isDeleting ? "wait" : (isVarSeriesBlocked || deleteBlockedByCrm ? "not-allowed" : "pointer"),
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    opacity: isDeleting ? 0.8 : 1,
                  }}
                >
                  {isDeleting ? <Spinner size={13} color="#ffffff" /> : null}
                  <span>
                    {isDeleting
                      ? "Deleting..."
                      : selectedBulkMoveTarget
                        ? "Move invoices & delete job"
                        : "Delete job"}
                  </span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* CRM sync warning confirmation modal */}
      {crmWarningPrompt && (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="CRM sync warning"
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(15, 23, 42, 0.45)",
            backdropFilter: "blur(2px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: Math.max(10002, modalZIndex + 2),
            padding: SAFE_AREA_MODAL_PADDING,
            boxSizing: "border-box",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) setCrmWarningPrompt(null);
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "1.5rem",
              maxWidth: "480px",
              width: "100%",
              maxHeight: "100%",
              overflowY: "auto",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
              border: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: "12px", marginBottom: "1rem" }}>
              <div
                style={{
                  width: "36px",
                  height: "36px",
                  borderRadius: "50%",
                  backgroundColor: "#fef3c7",
                  color: "#d97706",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              </div>
              <div style={{ flex: 1 }}>
                <h4 style={{ margin: "0 0 6px 0", fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>CRM sync confirmation</h4>
                <p style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", color: "#475569", lineHeight: "1.5" }}>
                  The original job was syncing with your CRM, but the new job won&apos;t be. Please confirm.
                </p>
              </div>
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "1.25rem" }}>
              <button
                type="button"
                onClick={() => setCrmWarningPrompt(null)}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  color: "#475569",
                  padding: "7px 15px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={() => {
                  const { type, job } = crmWarningPrompt;
                  setCrmWarningPrompt(null);
                  if (type === "duplicate") {
                    applyDuplicateJob(job);
                  } else if (type === "renewal") {
                    applyRenewalJob(job);
                  }
                }}
                style={{
                  background: "#0047AB",
                  border: "none",
                  color: "#ffffff",
                  padding: "7px 16px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(0, 71, 171, 0.2)",
                }}
              >
                Confirm and continue
              </button>
            </div>
          </div>
        </div>

      )}

      {newJobFromInvoice && (
        <InvoicesNewJobModal
          newJobData={{
            inv: {
              invoiceNo: newJobFromInvoice.inv.ref || "",
              client: editingJob?.client || clientName,
              job: editingJob?.jobName || "",
              amount: parseMoney(newJobFromInvoice.inv.amount || 0, thousandsSeparator),
              sentDate: newJobFromInvoice.inv.sendDate || "",
              daysToPay: parseInt(newJobFromInvoice.inv.days) || 30,
              status: newJobFromInvoice.inv.status || "",
            }
          }}
          invoicesClient={{
            clientId,
            clientName,
            defaultDaysToPay: 30,
          }}
          surface={surface || "portal"}
          currencySymbol={currencySymbol}
          onClose={() => setNewJobFromInvoice(null)}
          onMarkPullPending={() => { }}
          onSuccess={async () => {
            const previousInvoices = editingJob?.invoices || [];
            const updatedInvoices = previousInvoices.filter((_, i) => i !== newJobFromInvoice.idx);
            syncEditingJobBaselineRef.current = true;
            setEditingJob((prev) => (prev ? { ...prev, invoices: updatedInvoices } : prev));
            if (editingJob?.jobUuid || editingJob?.rowNumber) {
              try {
                const res = await fetch("/api/portal/save-job", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    clientId,
                    clientName,
                    job: {
                      ...editingJob,
                      invoices: updatedInvoices,
                    },
                  }),
                });
                const resData = await res.json().catch(() => ({}));
                if (!res.ok || !resData?.success) {
                  throw new Error(resData?.error || "Failed to update source job after creating new job.");
                }
              } catch (saveErr) {
                setEditingJob((prev) => (prev ? { ...prev, invoices: previousInvoices } : prev));
                setSaveError(sanitizeSpreadsheetTerms(saveErr?.message || "Failed to update source job after creating new job."));
                setNewJobFromInvoice(null);
                return;
              }
            }
            setNewJobFromInvoice(null);
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {viewingInvoiceDetails && (
        <InvoiceDetailsModal
          isOpen={Boolean(viewingInvoiceDetails)}
          target={viewingInvoiceDetails}
          surface={surface}
          isAdmin={isSysAdmin}
          onClose={() => setViewingInvoiceDetails(null)}
        />
      )}

      {viewingExpenseDetails && (
        <ExpenseDetailsModal
          isOpen={Boolean(viewingExpenseDetails)}
          target={viewingExpenseDetails}
          surface={surface}
          isAdmin={isSysAdmin}
          onClose={() => setViewingExpenseDetails(null)}
        />
      )}

      {assignModalType && editingJob && (() => {
        const getAssignMonthId = (m) => (m ? String(m.jobUuid || m.monthKey || m.rowNumber || "") : "");
        const getAssignItemMonthId = (it) => (it ? String(it.monthJobUuid || it.monthKey || it.monthRowNumber || "") : "");
        const assignTargetMonth = editingJob.isVariableRetainerSeries ? resolveVarTargetMonthMeta(editingJob) : null;
        const assignTargetMonthId = getAssignMonthId(assignTargetMonth);
        const targetRowNum = assignTargetMonth?.rowNumber || editingJob.rowNumber;
        const scopedInvoices = assignTargetMonth
          ? (editingJob.invoices || []).filter((inv) => getAssignItemMonthId(inv) === assignTargetMonthId)
          : (editingJob.invoices || []);
        const scopedExpenses = assignTargetMonth
          ? (editingJob.directExpenses || []).filter((exp) => getAssignItemMonthId(exp) === assignTargetMonthId)
          : (editingJob.directExpenses || []);

        return (
          <AssignAccountingItemsModal
            isOpen={Boolean(assignModalType)}
            onClose={() => setAssignModalType(null)}
            itemType={assignModalType}
            surface={surface}
            isAdmin={isSysAdmin}
            clientName={clientName}
            clientId={clientId}
            currencySymbol={currencySymbol}
            thousandsSeparator={thousandsSeparator}
            prefetchedCatalog={prefetchedCatalogByType[assignModalType] || null}
            onCatalogUpdated={(type, nextCatalog) =>
              setPrefetchedCatalogByType((prev) => ({ ...prev, [type]: nextCatalog }))
            }
            targetJob={(() => {
              const resolvedTargetJobUuid =
                editingJob.isVariableRetainerSeries && assignTargetMonth?.jobUuid
                  ? assignTargetMonth.jobUuid
                  : editingJob.jobUuid;
              return {
                client: editingJob.client || "",
                jobName: editingJob.jobName || "",
                projectCode: editingJob.projectCode || "",
                ...(resolvedTargetJobUuid ? { jobUuid: resolvedTargetJobUuid } : {}),
                isRetainer: Boolean(String(editingJob.projectRetainer || "").toLowerCase().includes("retainer") && !editingJob.isVariableRetainerSeries),
                startDate: editingJob.startDate || "",
                endDate: editingJob.endDate || "",
                revenue: assignTargetMonth ? assignTargetMonth.revenue : editingJob.revenue,
                rechargedExpenses: editingJob.rechargedExpenses,
                directCosts: assignTargetMonth ? assignTargetMonth.directCosts : editingJob.directCosts,
                isJobCosting: Boolean(editingJob.isJobCosting || isClientJobCosting),
                rowNum: targetRowNum,
                currentRealInvoiced: scopedInvoices.reduce((sum, inv) => {
                  if (inv.ref && !isPlaceholderInvoice(inv.ref, inv.status) && !isDraftInvoice(inv.ref, inv.status)) {
                    return sum + (parseMoney(inv.amount, thousandsSeparator) || 0);
                  }
                  return sum;
                }, 0),
                currentRealDirectCosts: scopedExpenses.reduce((sum, exp) => {
                  if (!isPlaceholderExpense(exp.appId, exp.desc, exp.status) && !isDraftExpense(exp, exp.status) && exp.appId) {
                    return sum + (parseMoney(exp.amount, thousandsSeparator) || 0);
                  }
                  return sum;
                }, 0),
              };
            })()}
            onCompleted={(res) => {
              setPrefetchedCatalogByType({ invoice: null, directCost: null });
              syncEditingJobBaselineRef.current = true;
              setEditingJob((prev) => {
                if (!prev) return prev;
                const next = { ...prev };
                const monthTag = assignTargetMonth
                  ? {
                      monthRowNumber: assignTargetMonth.rowNumber,
                      monthJobUuid: assignTargetMonth.jobUuid || null,
                      monthKey: assignTargetMonth.monthKey,
                      monthLabel: assignTargetMonth.monthLabel,
                    }
                  : null;

                if (assignModalType === "invoice" && Array.isArray(res?.updatedInvoices)) {
                  const mappedUpdated = res.updatedInvoices.map((inv) => ({
                    ...inv,
                    amount: normalizeAmount(inv.amount),
                    ofWhichRechgd: normalizeAmount(inv.ofWhichRechgd),
                    costMonth: inv.costMonth || "",
                    status: inv.status || "",
                    ...(monthTag || {}),
                  }));
                  if (prev.isVariableRetainerSeries && assignTargetMonth) {
                    const otherInvs = (prev.invoices || []).filter(
                      (inv) => getAssignItemMonthId(inv) !== assignTargetMonthId
                    );
                    next.invoices = [...otherInvs, ...mappedUpdated].map((inv, i) => ({ ...inv, num: i + 1 }));
                  } else {
                    next.invoices =
                      mappedUpdated.length > 0
                        ? mappedUpdated.map((inv, i) => ({ ...inv, num: i + 1 }))
                        : [{ num: 1, amount: "", ofWhichRechgd: "", costMonth: "", ref: "", sendDate: "", days: "30", status: "" }];
                  }
                }
                if (assignModalType === "directCost" && Array.isArray(res?.updatedDirectExpenses)) {
                  const mappedUpdated = res.updatedDirectExpenses.map((exp) => ({
                    ...exp,
                    amount: normalizeAmount(exp.amount),
                    status: exp.status || "",
                    ...(monthTag || {}),
                  }));
                  if (prev.isVariableRetainerSeries && assignTargetMonth) {
                    const otherExps = (prev.directExpenses || []).filter(
                      (exp) => getAssignItemMonthId(exp) !== assignTargetMonthId
                    );
                    next.directExpenses = [...otherExps, ...mappedUpdated].map((exp, i) => ({ ...exp, num: i + 1 }));
                  } else {
                    next.directExpenses =
                      mappedUpdated.length > 0
                        ? mappedUpdated.map((exp, i) => ({ ...exp, num: i + 1 }))
                        : [{ num: 1, desc: "", amount: "", vat: "Yes", recDate: "", days: "30", status: "" }];
                    if (
                      prev.matchContractorToBills &&
                      prev.type === "Confirmed" &&
                      !String(prev.projectRetainer || "").toLowerCase().includes("retainer") &&
                      (prev.isJobCosting || isClientJobCosting)
                    ) {
                      const realAttachedBills = sumRealReceivedJobExpenses(next.directExpenses);
                      const extCostsNum = Math.max(0, parseMoney(next.externalCosts, thousandsSeparator) || 0);
                      const lockedContractor = computeJobCostingContractorFromBills({
                        realAttachedBills,
                        externalCosts: extCostsNum,
                        legacyPropSuccFeeAmt: 0,
                      });
                      next.contractorCosts = formatMoney(lockedContractor, 2, currencySymbol, thousandsSeparator);
                      next.directCosts = computeJobCostingTotals(next).totalDcFormatted;
                    }
                  }
                }
                if (prev.isVariableRetainerSeries && assignTargetMonth) {
                  if (res?.updatedRevenue !== undefined || res?.updatedDirectCosts !== undefined) {
                    next.varMonthForecasts = (prev.varMonthForecasts || []).map((mf) => {
                      if (getAssignMonthId(mf) !== assignTargetMonthId) return mf;
                      const updRev = res?.updatedRevenue !== undefined ? String(parseMoney(res.updatedRevenue, thousandsSeparator) || 0) : mf.revenue;
                      const updDc = res?.updatedDirectCosts !== undefined ? String(parseMoney(res.updatedDirectCosts, thousandsSeparator) || 0) : mf.directCosts;
                      return {
                        ...mf,
                        revenue: updRev,
                        origRevenue: updRev,
                        directCosts: updDc,
                        origDirectCosts: updDc,
                      };
                    });
                  }
                } else {
                  if (res?.updatedRevenue !== undefined) {
                    next.revenue = normalizeAmount(res.updatedRevenue);
                  }
                  if (res?.updatedDirectCosts !== undefined) {
                    next.directCosts = normalizeAmount(res.updatedDirectCosts);
                  }
                }
                return next;
              });
              if (onRefresh) onRefresh();
            }}
          />
        );
      })()}

      {!isSeniorRestricted && commissionsEnabled !== false && (
        <JobCommissionsModal
          isOpen={Boolean(commissionsModalDeal)}
          onClose={() => setCommissionsModalDeal(null)}
          surface={surface}
          clientId={clientId || ""}
          clientName={clientName || ""}
          deal={commissionsModalDeal}
          commissionsData={commissionsData}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isReadOnly={isReadOnly}
          isSysAdmin={isSysAdmin}
          onSaved={(savedPayload) => {
            if (typeof setCommissionsData === "function" && Array.isArray(savedPayload?.agreements)) {
              setCommissionsData(savedPayload);
            } else {
              reloadCommissions({ silent: true });
            }
            if (onCommissionsChanged) {
              onCommissionsChanged(savedPayload);
            } else {
              onRefresh?.();
            }
          }}
        />
      )}

      <RetainerChangeSendDatesModal
        isOpen={Boolean(sendDatesTarget)}
        target={sendDatesTarget}
        clientId={clientId || ""}
        user={user}
        usePortalApi={true}
        onClose={() => setSendDatesTarget(null)}
        onUpdated={async () => {
          setSendDatesTarget(null);
          setEditingJob(null);
          if (onRefresh) await onRefresh();
        }}
      />

      <RoleModalExtensionsHost
        crmUnlockPrompt={crmUnlockPrompt}
        onCancelCrmUnlock={() => setCrmUnlockPrompt(null)}
        onConfirmCrmUnlock={(note) => {
          setIsCrmModalUnlocked(true);
          setCrmUnlockNote(String(note || "").trim());
          setCrmUnlockPrompt(null);
        }}
        extLinkModalTarget={extLinkModalTarget}
        clientId={clientId || ""}
        clientName={clientName || ""}
        currencySymbol={currencySymbol}
        isSysAdmin={isSysAdmin}
        onCloseExtLinkModal={() => setExtLinkModalTarget(null)}
        onSavedExtLink={(savedInfo) => {
          setExtLinkModalTarget(null);
          if (savedInfo?.fieldType) {
            setEditingJob((prev) => {
              if (!prev) return prev;
              const nextLinkVal = savedInfo.removed ? null : (savedInfo.link || { linked: true });
              if (prev.isVariableRetainerSeries && (savedInfo.jobUuid || savedInfo.rowNum)) {
                const nextMonths = (prev.varMonthForecasts || []).map((mf) => {
                  const matches = savedInfo.jobUuid
                    ? String(mf.jobUuid || "") === String(savedInfo.jobUuid)
                    : (Number(savedInfo.rowNum) > 0 && Number(mf.rowNumber) === Number(savedInfo.rowNum));
                  if (!matches) return mf;
                  return {
                    ...mf,
                    externalSheetLinks: {
                      ...(mf.externalSheetLinks || {}),
                      [savedInfo.fieldType]: nextLinkVal,
                    },
                  };
                });
                return { ...prev, varMonthForecasts: nextMonths };
              }
              return {
                ...prev,
                externalSheetLinks: {
                  ...(prev.externalSheetLinks || {}),
                  [savedInfo.fieldType]: nextLinkVal,
                },
              };
            });
          }
          onRefresh?.();
        }}
        formulaOverridePrompt={formulaOverridePrompt}
        formulaOverrideSaving={formulaOverrideSaving}
        onCancelFormulaOverride={() => setFormulaOverridePrompt(null)}
        onConfirmFormulaOverride={async () => {
          if (formulaOverrideSaving) return;
          setFormulaOverrideSaving(true);
          try {
            setFormulaOverridePrompt(null);
            await handleSaveJob(null, { confirmFormulaOverride: true });
          } finally {
            setFormulaOverrideSaving(false);
          }
        }}
      />
      <ClosedMonthDateChangeModal
        prompt={closedMonthChoicePrompt}
        isSaving={closedMonthChoiceSaving}
        currencySymbol={currencySymbol || "£"}
        onSelectMode={(nextMode) =>
          setClosedMonthChoicePrompt((prev) =>
            prev ? { ...prev, selectedMode: nextMode } : prev
          )
        }
        onCancel={() => {
          if (!closedMonthChoiceSaving) setClosedMonthChoicePrompt(null);
        }}
        onConfirm={async (selectedMode) => {
          if (closedMonthChoiceSaving) return;
          setClosedMonthChoiceSaving(true);
          try {
            setClosedMonthChoicePrompt(null);
            await handleSaveJob(null, {
              closedMonthSpreadMode: selectedMode === "lock_closed" ? "lock_closed" : "even_all",
            });
          } finally {
            setClosedMonthChoiceSaving(false);
          }
        }}
      />
      <style jsx global>{`
        .modal-form-row > *,
        .modal-tranche-grid > * {
          min-width: 0;
          max-width: 100%;
        }
        .portal-job-modal-body input:not([type="checkbox"]):not([type="radio"]),
        .portal-job-modal-body select,
        .portal-job-modal-body textarea {
          max-width: 100%;
          min-width: 0;
          box-sizing: border-box;
        }
        @media (max-width: 640px) {
          .portal-job-modal-card { height: 100% !important; max-height: 100% !important; border-radius: 10px !important; }
          .portal-job-modal-header { padding: 0.9rem 1rem 0.75rem !important; }
          .portal-job-modal-body { padding: 1rem !important; }
          .portal-job-modal-footer { padding: 0.6rem 0.85rem !important; gap: 8px !important; }
          .portal-job-modal-footer button { padding: 5px 10px !important; }
        }
        @media (max-width: 768px) {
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
    </>
  );
}

export const formLabelStyle = {
  display: "block",
  fontSize: "12px",
  fontWeight: 700,
  color: "#0047AB",
  marginBottom: "4px",
};

export const formInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "6.5px 10px",
  borderRadius: "6px",
  border: "1px solid #cbd5e1",
  fontSize: "13.2px",
  color: "#0f172a",
  background: "#ffffff",
};

export const formSelectStyle = {
  ...formInputStyle,
  cursor: "pointer",
};

