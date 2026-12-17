import React, { useMemo } from "react";
import dynamic from "next/dynamic";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import UnevenSplitModal from "./UnevenSplitModal";
import InvoicesEditModal from "./InvoicesEditModal";
import DirectCostsEditModal from "./DirectCostsEditModal";
import AssignAccountingItemsModal from "./AssignAccountingItemsModal";
import RetainersEditModal from "./RetainersEditModal";
import JobsNewJobModal from "./JobsNewJobModal";
import ConvertVariableRetainerModal from "./ConvertVariableRetainerModal";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import CrmOverrideUnlockModal from "./CrmOverrideUnlockModal";
import CellNoteModal from "./CellNoteModal";
import ExternalSheetLinkModal from "./ExternalSheetLinkModal";
const JobDetailModal = dynamic(() => import("./JobDetailModal"), { ssr: false });
import { formatCurrency, toSheetDateFormat } from "./jobsViewHelpers";
import { isCrmDeal, getCrmDisplayName } from "../utils/helpers";
import { buildJobDetailModalTarget } from "../utils/jobItemsHelpers";

export function JobsViewTopModals({ ctx }) {
  const {
    applyDuplicateJob,
    applyRenewalJob,
    cellNoteModalConfig,
    clientIsJobCosting = false,
    contractorDayRate = 0,
    crmDrives,
    crmTool,
    crmUnlockPrompt,
    crmWarningPrompt,
    deleteJobMoveSearch,
    deletingJob,
    deletingJobKeys,
    deletingJobRealInvoices,
    directCostsEditSlot,
    effectiveClientCommissionsEnabled = false,
    existingClients,
    filterType,
    getJobKey,
    handleDeleteJobDirect,
    handleConfirmUnlockCrmJob,
    handleMoveInvoicesThenDelete,
    handleSaveCellNote,
    hasAccountingIntegration,
    invalidateClientJobCaches,
    invoicesEditSlot,
    isAdmin,
    isJobZeroPercent,
    jobsClient,
    jobsData,
    jobsEditSplit,
    jobsTab,
    leadSources,
    loadJobsData,
    movingInvoiceThenDeleteLoading,
    movingInvoicesForDelete,
    newJobModalInitialData,
    outgoingsPullPendingRef,
    productLines,
    recentlyDeletedJobKeysRef,
    recentlyDeletedJobRowsRef,
    setCellNoteModalConfig,
    setCrmUnlockPrompt,
    setCrmWarningPrompt,
    setDeleteJobMoveSearch,
    setDeletingJob,
    setDirectCostsEditSlot,
    setDraftEdits,
    setExpandedJobIds,
    setFilterType,
    setInvoicesEditSlot,
    setJobsData,
    setJobsEditSplit,
    setMovingInvoicesForDelete,
    setNewJobModalInitialData,
    setRecentlySavedKeys,
    setSearchQuery,
    setShowAddJobModal,
    setShowZeroPercentJobs,
    setTargetJobForMoveDelete,
    showAddJobModal,
    splitEnabled,
    standardChargeOutRate = 0,
    targetJobForMoveDelete,
  } = ctx;

  useModalEscape(
    Boolean(deletingJob),
    () => {
      setDeletingJob(null);
      setMovingInvoicesForDelete(false);
      setTargetJobForMoveDelete(null);
    },
    {
      isSaving: Boolean(
        deletingJob &&
          (deletingJobKeys.has(getJobKey(deletingJob)) || movingInvoiceThenDeleteLoading)
      ),
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
      onBeforeEscape: () => {
        if (movingInvoicesForDelete) {
          setMovingInvoicesForDelete(false);
          setTargetJobForMoveDelete(null);
          return true;
        }
        return false;
      },
    }
  );

  useModalEscape(Boolean(crmWarningPrompt), () => setCrmWarningPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  return (
    <>
      {/* Modals reused across views */}
      {deletingJob && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(0,0,0,0.55)",
            zIndex: 2000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px"
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget && !deletingJobKeys.has(getJobKey(deletingJob)) && !movingInvoiceThenDeleteLoading) {
              setDeletingJob(null);
              setMovingInvoicesForDelete(false);
              setTargetJobForMoveDelete(null);
            }
          }}
        >
          {movingInvoicesForDelete ? (
            <div
              style={{
                background: "#ffffff",
                borderRadius: "12px",
                padding: "24px",
                width: "min(92vw, 560px)",
                maxHeight: "85vh",
                overflowY: "auto",
                boxShadow: "0 20px 60px rgba(0,0,0,0.3)"
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px" }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#1e293b" }}>
                    Move invoice to a different job
                  </h3>
                  <div style={{ fontSize: "12.5px", color: "#64748b", marginTop: "4px" }}>
                    Select the destination job for the invoice{deletingJobRealInvoices.length > 1 ? "s" : ""} from <strong>&ldquo;{deletingJob.jobName}&rdquo;</strong> before deleting.
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => { setMovingInvoicesForDelete(false); setTargetJobForMoveDelete(null); }}
                  disabled={movingInvoiceThenDeleteLoading}
                  style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}
                >
                  ×
                </button>
              </div>

              <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px", marginBottom: "14px" }}>
                <div style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: "6px" }}>
                  Invoices to be moved ({deletingJobRealInvoices.length})
                </div>
                <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  {deletingJobRealInvoices.map((inv, idx) => (
                    <div key={idx} style={{ fontSize: "12.5px", color: "#334155", display: "flex", justifyContent: "space-between" }}>
                      <span><strong>{inv.ref}</strong></span>
                      <span>{inv.amount ? formatCurrency(inv.amount) : "£0.00"}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div style={{ marginBottom: "12px" }}>
                <DeferredSearchInput
                  type="text"
                  placeholder="Search destination jobs by client or job name..."
                  value={deleteJobMoveSearch}
                  onChange={(e) => setDeleteJobMoveSearch(e.target.value)}
                  showClearButton
                  style={{
                    width: "100%",
                    padding: "8px 12px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "13px",
                    boxSizing: "border-box"
                  }}
                />
              </div>

              <div style={{ maxHeight: "240px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "8px", marginBottom: "20px" }}>
                {(() => {
                  const sourceTab = deletingJob?.tabName || "Confirmed";
                  const candidates = (jobsData || []).filter(j => getJobKey(j) !== getJobKey(deletingJob) && (j.tabName || "Confirmed") === sourceTab);
                  const filtered = candidates.filter(j => {
                    if (!deleteJobMoveSearch.trim()) return true;
                    const q = deleteJobMoveSearch.toLowerCase();
                    return (j.client || "").toLowerCase().includes(q) || (j.jobName || "").toLowerCase().includes(q);
                  });
                  if (filtered.length === 0) {
                    return (
                      <div style={{ padding: "16px", textAlign: "center", fontSize: "13px", color: "#94a3b8" }}>
                        No matching jobs found
                      </div>
                    );
                  }
                  return filtered.map((cJob) => {
                    const isSelected = targetJobForMoveDelete && getJobKey(targetJobForMoveDelete) === getJobKey(cJob);
                    return (
                      <div
                        key={getJobKey(cJob)}
                        onClick={() => setTargetJobForMoveDelete(cJob)}
                        style={{
                          padding: "10px 12px",
                          borderBottom: "1px solid #f1f5f9",
                          cursor: "pointer",
                          background: isSelected ? "#eff6ff" : "#ffffff",
                          display: "flex",
                          justifyContent: "space-between",
                          alignItems: "center",
                          transition: "background 0.15s ease"
                        }}
                        onMouseEnter={(e) => { if (!isSelected) e.currentTarget.style.background = "#f8fafc"; }}
                        onMouseLeave={(e) => { if (!isSelected) e.currentTarget.style.background = "#ffffff"; }}
                      >
                        <div>
                          <div style={{ fontSize: "13px", fontWeight: "600", color: isSelected ? "#1d4ed8" : "#1e293b" }}>
                            {cJob.client || "No client"} · {cJob.jobName || "Unnamed job"}
                          </div>
                          <div style={{ fontSize: "11px", color: "#64748b" }}>
                            Revenue: {formatCurrency(cJob.revenue || 0)} · {cJob.tabName || "Confirmed"}
                          </div>
                        </div>
                        <input
                          type="radio"
                          name="deleteMoveJobSelection"
                          checked={isSelected}
                          onChange={() => setTargetJobForMoveDelete(cJob)}
                          style={{ cursor: "pointer" }}
                        />
                      </div>
                    );
                  });
                })()}
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => { setMovingInvoicesForDelete(false); setTargetJobForMoveDelete(null); }}
                  disabled={movingInvoiceThenDeleteLoading}
                  style={{
                    padding: "8px 16px",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    color: "#475569",
                    cursor: "pointer"
                  }}
                >
                  Back
                </button>
                <button
                  type="button"
                  onClick={() => handleMoveInvoicesThenDelete(targetJobForMoveDelete)}
                  disabled={!targetJobForMoveDelete || movingInvoiceThenDeleteLoading}
                  style={{
                    padding: "8px 20px",
                    background: "#2563eb",
                    border: "none",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    color: "#ffffff",
                    cursor: !targetJobForMoveDelete || movingInvoiceThenDeleteLoading ? "not-allowed" : "pointer",
                    opacity: !targetJobForMoveDelete || movingInvoiceThenDeleteLoading ? 0.6 : 1,
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px"
                  }}
                >
                  {movingInvoiceThenDeleteLoading ? <><Spinner size={12} color="#ffffff" /> Moving and deleting...</> : "Move and delete job"}
                </button>
              </div>
            </div>
          ) : (
            <div
              style={{
                background: "#ffffff",
                borderRadius: "12px",
                padding: "24px",
                width: "min(92vw, 500px)",
                maxHeight: "85vh",
                overflowY: "auto",
                boxShadow: "0 20px 60px rgba(0,0,0,0.3)"
              }}
            >
              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <h3 style={{ margin: 0, fontSize: "17px", fontWeight: "700", color: "#991b1b" }}>
                    Delete job
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => { setDeletingJob(null); setMovingInvoicesForDelete(false); setTargetJobForMoveDelete(null); }}
                  disabled={deletingJobKeys.has(getJobKey(deletingJob))}
                  style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}
                >
                  ×
                </button>
              </div>

              <p style={{ fontSize: "14px", color: "#334155", lineHeight: "1.5", marginTop: 0, marginBottom: "14px" }}>
                Are you sure you want to delete <strong>&ldquo;{deletingJob.jobName || "this job"}&rdquo;</strong>?
              </p>

              <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "12px 14px", marginBottom: "16px", fontSize: "12.5px" }}>
                <div style={{ marginBottom: "6px" }}>
                  <span style={{ color: "#7f1d1d", fontWeight: "600", display: "inline-block", width: "70px" }}>Client:</span>
                  <strong style={{ color: "#1e293b" }}>{deletingJob.client || "—"}</strong>
                </div>
                <div style={{ marginBottom: isAdmin ? "6px" : 0 }}>
                  <span style={{ color: "#7f1d1d", fontWeight: "600", display: "inline-block", width: "70px" }}>{isAdmin ? "Tab:" : "Section:"}</span>
                  <span style={{ fontWeight: "600", color: "#0f172a" }}>{deletingJob.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed")}</span>
                </div>
                {isAdmin && (
                  <div>
                    <span style={{ color: "#7f1d1d", fontWeight: "600", display: "inline-block", width: "70px" }}>Rows:</span>
                    <span style={{ color: "#475569" }}>
                      {deletingJob.rows?.map(r => `Row ${r.rowNum}`).join(", ") || `Row ${deletingJob.rows?.[0]?.rowNum || "—"}`}
                    </span>
                  </div>
                )}
              </div>

              {isCrmDeal(deletingJob, crmTool, crmDrives) && (
                <div
                  style={{
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: "8px",
                    padding: "10px 12px",
                    marginBottom: "14px",
                    color: "#92400e",
                    fontSize: "12px",
                    lineHeight: "1.45",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "8px",
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginTop: "1px" }}>
                    <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                    <line x1="12" y1="9" x2="12" y2="13" />
                    <line x1="12" y1="17" x2="12.01" y2="17" />
                  </svg>
                  <span>
                    <strong>Synced with {getCrmDisplayName(crmTool)}:</strong> Deleting this job removes it from PMA, but if the deal still exists in {getCrmDisplayName(crmTool)} it may be re-imported at the next sync.
                  </span>
                </div>
              )}

              {deletingJobRealInvoices.length > 0 && (
                <div style={{ background: "#fffbeb", border: "1px solid #fef3c7", borderRadius: "8px", padding: "12px 14px", marginBottom: "16px", fontSize: "12.5px" }}>
                  <div style={{ fontWeight: "700", color: "#92400e", marginBottom: "6px" }}>
                    This job contains {deletingJobRealInvoices.length} active invoice{deletingJobRealInvoices.length > 1 ? "s" : ""}:
                  </div>
                  <ul style={{ margin: "0 0 10px 0", paddingLeft: "18px", fontSize: "12px", color: "#78350f" }}>
                    {deletingJobRealInvoices.map((inv, idx) => (
                      <li key={idx}>
                        <strong>{inv.ref}</strong> — {inv.amount ? formatCurrency(inv.amount) : "£0.00"}{inv.status ? ` (${inv.status})` : ""}
                      </li>
                    ))}
                  </ul>
                  <div style={{ fontSize: "12px", color: "#92400e", lineHeight: "1.45" }}>
                    Would you like to move {deletingJobRealInvoices.length > 1 ? "these invoices" : "this invoice"} to a different job before deleting? If you choose not to, {deletingJobRealInvoices.length > 1 ? "they" : "it"} will immediately return to your &ldquo;invoices to assign&rdquo; list and create a missing invoice alert.
                  </div>
                </div>
              )}

              <div style={{ fontSize: "12px", color: "#64748b", lineHeight: "1.45", marginBottom: "20px" }}>
                {isAdmin
                  ? "⚠️ The job will be removed entirely from the sheet by clearing the relevant cells on the row (preserving all formula columns, formatting, and surrounding structure). This action cannot be undone."
                  : "⚠️ This job and its associated entries will be permanently removed from Pulse. This action cannot be undone."}
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", flexWrap: "wrap" }}>
                <button
                  type="button"
                  onClick={() => { setDeletingJob(null); setMovingInvoicesForDelete(false); setTargetJobForMoveDelete(null); }}
                  disabled={deletingJobKeys.has(getJobKey(deletingJob))}
                  style={{
                    padding: "8px 16px",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    color: "#475569",
                    cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
                {deletingJobRealInvoices.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setMovingInvoicesForDelete(true)}
                    disabled={deletingJobKeys.has(getJobKey(deletingJob))}
                    style={{
                      padding: "8px 16px",
                      background: "#2563eb",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: "600",
                      color: "#ffffff",
                      cursor: "pointer"
                    }}
                  >
                    Move invoice to different job
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handleDeleteJobDirect(deletingJob)}
                  disabled={deletingJobKeys.has(getJobKey(deletingJob))}
                  style={{
                    padding: "8px 20px",
                    background: deletingJobRealInvoices.length > 0 ? "#ffffff" : "#dc2626",
                    border: deletingJobRealInvoices.length > 0 ? "1px solid #dc2626" : "none",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    color: deletingJobRealInvoices.length > 0 ? "#dc2626" : "#ffffff",
                    cursor: deletingJobKeys.has(getJobKey(deletingJob)) ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    opacity: deletingJobKeys.has(getJobKey(deletingJob)) ? 0.75 : 1
                  }}
                >
                  {deletingJobKeys.has(getJobKey(deletingJob)) ? (
                    <><Spinner size={12} color={deletingJobRealInvoices.length > 0 ? "#dc2626" : "#ffffff"} /> Deleting...</>
                  ) : (
                    deletingJobRealInvoices.length > 0 ? "Delete without moving" : "Yes, delete job"
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {jobsEditSplit && (
        <UnevenSplitModal
          editSplit={jobsEditSplit}
          client={jobsClient}
          tabName={jobsEditSplit.tabName || jobsTab}
          allowEnableSplit={splitEnabled}
          onClose={() => setJobsEditSplit(null)}
          onUpdateJobsData={(rNum, splitStr, updatedFields) => {
            setJobsData((prev) =>
              prev.map((j) => ({
                ...j,
                rows: j.rows.map((r) => {
                  if (r.rowNum === rNum) {
                    const updatedRow = { ...r, unevenSplit: splitStr };
                    if (updatedFields?.startDate) updatedRow.startDate = toSheetDateFormat(updatedFields.startDate);
                    if (updatedFields?.endDate) updatedRow.endDate = toSheetDateFormat(updatedFields.endDate);
                    if (updatedFields?.revenue !== undefined) updatedRow.revenue = updatedFields.revenue;
                    return updatedRow;
                  }
                  return r;
                })
              }))
            );
            // Clear the draft edits for this job since they were saved atomically with the split
            if (jobsEditSplit?.jobRow?.jobKey && updatedFields) {
              setDraftEdits((prev) => {
                const jKey = jobsEditSplit.jobRow.jobKey;
                if (!prev[jKey]) return prev;
                const nextDraft = { ...prev[jKey] };
                if (updatedFields.startDate) delete nextDraft.startDate;
                if (updatedFields.endDate) delete nextDraft.endDate;
                if (updatedFields.revenue !== undefined) delete nextDraft.revenue;
                if (Object.keys(nextDraft).length === 0) {
                  const nextAll = { ...prev };
                  delete nextAll[jKey];
                  return nextAll;
                }
                return { ...prev, [jKey]: nextDraft };
              });
            }
            invalidateClientJobCaches();
          }}
        />
      )}

      {invoicesEditSlot && (
        <InvoicesEditModal
          editSlot={invoicesEditSlot}
          invoicesClient={jobsClient}
          availableJobs={jobsData}
          isAdmin={isAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setInvoicesEditSlot(null)}
          onMarkPullPending={(masterId) => (outgoingsPullPendingRef.current = masterId)}
          onInvoiceMoved={async () => {
            invalidateClientJobCaches();
            await loadJobsData(jobsClient, "All", true);
          }}
          onUpdateInvoiceJobs={(rNum, sNum, newData, resData) => {
            invalidateClientJobCaches();
            if (invoicesEditSlot?.createNewRow || resData?.placeholderAdjustment?.newChildRowCreated) {
              loadJobsData(jobsClient, "All", true);
              return;
            }
            setJobsData((prev) =>
              prev &&
              prev.map((j) => {
                const hasRow = j.rows?.some(r => r.rowNum === rNum);
                let updatedJob = j;
                if (hasRow && resData?.placeholderAdjustment) {
                  const { rowNum: pRow, slotNum: pSlot, newAmount: pAmt } = resData.placeholderAdjustment;
                  updatedJob = {
                    ...updatedJob,
                    rows: updatedJob.rows.map(r => {
                      if (r.rowNum === pRow) {
                        return {
                          ...r,
                          invoiceSlots: (r.invoiceSlots || []).map(sl =>
                            sl.slotNum === pSlot ? { ...sl, amount: pAmt > 0 ? String(pAmt) : "" } : sl
                          )
                        };
                      }
                      return r;
                    })
                  };
                }
                if (hasRow && resData?.updatedRevenue !== undefined) {
                  updatedJob = {
                    ...updatedJob,
                    revenue: resData.updatedRevenue,
                    rows: updatedJob.rows.map(r => ({ ...r, revenue: resData.updatedRevenue }))
                  };
                }
                if (hasRow && resData?.updatedRechargedExpenses !== undefined) {
                  updatedJob = {
                    ...updatedJob,
                    rechargedExpenses: resData.updatedRechargedExpenses,
                    rows: updatedJob.rows.map(r => ({ ...r, rechargedExpenses: resData.updatedRechargedExpenses }))
                  };
                }
                const placeholderSlotUpdates = hasRow && Array.isArray(resData?.placeholderAdjustment?.slotUpdates)
                  ? resData.placeholderAdjustment.slotUpdates
                  : [];
                const normalizedSlotUpdates = hasRow && Array.isArray(resData?.normalizedSlots)
                  ? resData.normalizedSlots
                  : [];
                const restored = hasRow ? resData?.restoredPlaceholderSlot : null;
                return {
                  ...updatedJob,
                  rows: updatedJob.rows.map((r) => {
                    const matchesEditedRow = r.rowNum === rNum;
                    const matchesRestoredRow = restored && Number(r.rowNum) === Number(restored.rowNum);
                    const rowPlaceholderUpdates = placeholderSlotUpdates.filter((u) => Number(u.rowNum) === Number(r.rowNum));
                    const rowNormalizedUpdates = normalizedSlotUpdates.filter((u) => Number(u.rowNum) === Number(r.rowNum));
                    if (!matchesEditedRow && !matchesRestoredRow && rowPlaceholderUpdates.length === 0 && rowNormalizedUpdates.length === 0) return r;
                    return {
                      ...r,
                      invoiceSlots: r.invoiceSlots.map((sl) => {
                        const nUpd = rowNormalizedUpdates.find((u) => Number(u.slotNum) === Number(sl.slotNum));
                        if (nUpd) {
                          return {
                            ...sl,
                            amount: nUpd.amount ?? sl.amount,
                            ref: nUpd.ref ?? sl.ref,
                            sentDate: nUpd.sentDate ?? sl.sentDate,
                            daysToPay: nUpd.daysToPay ?? sl.daysToPay,
                            status: nUpd.status ?? sl.status,
                            ofWhichRechgd: nUpd.ofWhichRechgd !== undefined ? nUpd.ofWhichRechgd : sl.ofWhichRechgd,
                            costMonth: nUpd.costMonth !== undefined ? nUpd.costMonth : sl.costMonth,
                          };
                        }
                        if (matchesEditedRow && sl.slotNum === sNum) return { ...sl, ...newData };
                        const pUpd = rowPlaceholderUpdates.find((u) => Number(u.slotNum) === Number(sl.slotNum));
                        if (pUpd) {
                          return {
                            ...sl,
                            amount: pUpd.amount ?? sl.amount,
                            ref: pUpd.ref ?? sl.ref,
                            sentDate: pUpd.sentDate ?? sl.sentDate,
                            daysToPay: pUpd.daysToPay ?? sl.daysToPay,
                            status: pUpd.status ?? sl.status,
                            ofWhichRechgd: pUpd.ofWhichRechgd !== undefined ? pUpd.ofWhichRechgd : sl.ofWhichRechgd,
                            costMonth: pUpd.costMonth !== undefined ? pUpd.costMonth : sl.costMonth,
                          };
                        }
                        if (
                          matchesRestoredRow &&
                          Number(sl.slotNum) === Number(restored.slotNum || 1) &&
                          !(matchesEditedRow && Number(sNum) === Number(restored.slotNum || 1))
                        ) {
                          return {
                            ...sl,
                            ref: restored.ref || "",
                            amount: restored.amount || "",
                            sentDate: restored.sentDate || "",
                            daysToPay: restored.daysToPay || "",
                            status: restored.status || ""
                          };
                        }
                        return sl;
                      })
                    };
                  })
                };
              })
            );
          }}
        />
      )}

      {directCostsEditSlot && (
        <DirectCostsEditModal
          editSlot={directCostsEditSlot}
          client={jobsClient}
          availableJobs={(jobsData || []).filter(
            (j) => String(j.tabName || j.rows?.[0]?.tabName || "Confirmed").toLowerCase() === String(directCostsEditSlot.tabName || "Confirmed").toLowerCase()
          )}
          isAdmin={isAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setDirectCostsEditSlot(null)}
          onMarkPullPending={(masterId) => (outgoingsPullPendingRef.current = masterId)}
          onExpenseMoved={async () => {
            invalidateClientJobCaches();
            await loadJobsData(jobsClient, "All", true);
          }}
          onExpenseDeleted={async () => {
            invalidateClientJobCaches();
            await loadJobsData(jobsClient, "All", true);
          }}
          onUpdateJobs={(rNum, sNum, newData, resData) => {
            invalidateClientJobCaches();
            if (directCostsEditSlot?.createNewRow || resData?.placeholderAdjustment?.newChildRowCreated) {
              loadJobsData(jobsClient, "All", true);
              return;
            }
            setJobsData((prev) =>
              prev &&
              prev.map((j) => {
                const hasRow = j.rows?.some(r => r.rowNum === rNum);
                if (!hasRow) return j;
                const placeholderSlotUpdates = Array.isArray(resData?.placeholderAdjustment?.slotUpdates)
                  ? resData.placeholderAdjustment.slotUpdates
                  : [];
                const normalizedSlotUpdates = Array.isArray(resData?.normalizedSlots)
                  ? resData.normalizedSlots
                  : [];
                return {
                  ...j,
                  rows: j.rows.map((r) => {
                    const matchesEditedRow = r.rowNum === rNum;
                    const rowPlaceholderUpdates = placeholderSlotUpdates.filter((u) => Number(u.rowNum) === Number(r.rowNum));
                    const rowNormalizedUpdates = normalizedSlotUpdates.filter((u) => Number(u.rowNum) === Number(r.rowNum));
                    if (!matchesEditedRow && rowPlaceholderUpdates.length === 0 && rowNormalizedUpdates.length === 0) return r;
                    return {
                      ...r,
                      expenseSlots: (r.expenseSlots || []).map((sl) => {
                        const nUpd = rowNormalizedUpdates.find((u) => Number(u.slotNum) === Number(sl.slotNum));
                        if (nUpd) {
                          return {
                            ...sl,
                            description: nUpd.description ?? sl.description,
                            amount: nUpd.amount ?? sl.amount,
                            vat: nUpd.vat ?? sl.vat,
                            date: nUpd.date ?? sl.date,
                            daysToPay: nUpd.daysToPay ?? sl.daysToPay,
                            status: nUpd.status ?? sl.status,
                            transactionId: nUpd.transactionId ?? sl.transactionId,
                          };
                        }
                        if (matchesEditedRow && sl.slotNum === sNum) return { ...sl, ...newData };
                        const pUpd = rowPlaceholderUpdates.find((u) => Number(u.slotNum) === Number(sl.slotNum));
                        if (pUpd) {
                          return {
                            ...sl,
                            description: pUpd.description ?? sl.description,
                            amount: pUpd.amount ?? sl.amount,
                            vat: pUpd.vat ?? sl.vat,
                            date: pUpd.date ?? sl.date,
                            daysToPay: pUpd.daysToPay ?? sl.daysToPay,
                            status: pUpd.status ?? sl.status,
                            transactionId: pUpd.transactionId ?? sl.transactionId,
                          };
                        }
                        return sl;
                      })
                    };
                  })
                };
              })
            );
          }}
        />
      )}

      {showAddJobModal && (
        <JobsNewJobModal
          jobsClient={jobsClient}
          initialTab={newJobModalInitialData?.status || (filterType === "pipeline" ? "Pipeline" : "Confirmed")}
          productLines={productLines}
          leadSources={leadSources}
          existingClients={existingClients}
          splitEnabled={splitEnabled}
          isJobCosting={Boolean(newJobModalInitialData?.isJobCosting || clientIsJobCosting)}
          standardChargeOutRate={standardChargeOutRate}
          contractorDayRate={contractorDayRate}
          commissionsEnabled={effectiveClientCommissionsEnabled}
          initialJobData={newJobModalInitialData}
          onClose={() => {
            setShowAddJobModal(false);
            setNewJobModalInitialData(null);
          }}
          onSuccess={(targetTab, targetRow, resData) => {
            setShowAddJobModal(false);
            setNewJobModalInitialData(null);
            const tabClean = targetTab || "Confirmed";
            const tabLower = tabClean.toLowerCase();
            if (targetTab) {
              setFilterType(tabLower === "pipeline" ? "pipeline" : "confirmed");
            }
            setSearchQuery("");

            // Clear any deleted-row tombstones for this row so even if the user re-creates an identical job on the same row, it shows immediately
            recentlyDeletedJobKeysRef.current.clear();
            recentlyDeletedJobRowsRef.current.clear();

            if (targetRow && targetTab) {
              const newKey = `${tabLower}_${targetRow}`;
              setRecentlySavedKeys((prev) => new Set(prev).add(newKey));
              setExpandedJobIds((prev) => new Set(prev).add(newKey));

              const scrollToNewJob = () => {
                const el = document.getElementById(`pma-job-row-${newKey}`);
                if (el) {
                  el.scrollIntoView({ behavior: "smooth", block: "center" });
                  return true;
                }
                return false;
              };
              setTimeout(scrollToNewJob, 120);
              setTimeout(scrollToNewJob, 600);
              setTimeout(scrollToNewJob, 1500);
            }

            if (resData?.newJob && isJobZeroPercent(resData.newJob)) {
              setShowZeroPercentJobs(true);
            }

            // Optimistically insert the newly created job into jobsData so it is visible at 0ms
            if (resData?.newJob) {
              setJobsData((prev) => {
                const base = Array.isArray(prev) ? prev.filter((j) => getJobKey(j) !== getJobKey(resData.newJob)) : [];
                return [resData.newJob, ...base];
              });
            }

            invalidateClientJobCaches();
            loadJobsData(jobsClient, "All", true, true);
            if (resData?.backgroundProvisioning) {
              setTimeout(() => loadJobsData(jobsClient, "All", true, true), 3500);
              setTimeout(() => loadJobsData(jobsClient, "All", true, true), 7500);
            }
          }}
        />
      )}

      {cellNoteModalConfig && (
        <CellNoteModal
          isOpen={cellNoteModalConfig.isOpen}
          title={cellNoteModalConfig.title}
          subtitle={cellNoteModalConfig.subtitle}
          initialNote={cellNoteModalConfig.initialNote}
          onSave={handleSaveCellNote}
          onClose={() => setCellNoteModalConfig(null)}
        />
      )}

      {/* CRM sync warning confirmation modal */}
      {crmWarningPrompt && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(15, 23, 42, 0.45)",
            backdropFilter: "blur(2px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10001,
            padding: "1rem"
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
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
              border: "1px solid #e2e8f0"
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
                  flexShrink: 0
                }}
              >
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              </div>
              <div style={{ flex: 1 }}>
                <h4 style={{ margin: "0 0 6px 0", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>CRM sync confirmation</h4>
                <p style={{ margin: 0, fontSize: "13.5px", color: "#475569", lineHeight: "1.5" }}>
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
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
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
                  background: "#2563eb",
                  border: "none",
                  color: "#ffffff",
                  padding: "7px 16px",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer",
                  boxShadow: "0 1px 2px rgba(37, 99, 235, 0.2)"
                }}
              >
                Confirm and continue
              </button>
            </div>
          </div>
        </div>
      )}

      <CrmOverrideUnlockModal
        isOpen={Boolean(crmUnlockPrompt)}
        crmDisplayName={crmUnlockPrompt?.crmDisplayName || "CRM"}
        jobLabel={crmUnlockPrompt?.jobLabel || ""}
        isConfirmed={Boolean(crmUnlockPrompt?.isConfirmed)}
        onCancel={() => setCrmUnlockPrompt(null)}
        onConfirm={handleConfirmUnlockCrmJob}
      />

    </>
  );
}

export function JobsViewBottomModals({ ctx }) {
  const {
    assignModalConfig,
    confirmingJobKeys,
    convertVarRetainerTarget,
    effectiveViewMode,
    extLinkModalTarget,
    formulaOverridePrompt,
    handlePullJobsFromSheet,
    invalidateClientJobCaches,
    isAdmin,
    isSysAdmin,
    jobsClient,
    jobsTab,
    loadJobsData,
    outgoingsPullPendingRef,
    pullingFromSheet,
    reloadCommissions,
    retainersEditJob,
    savingJobKeys,
    selectedJobForDetail,
    setAssignModalConfig,
    setCommissionsData,
    setConvertVarRetainerTarget,
    setDraftEdits,
    setExtLinkModalTarget,
    setFormulaOverridePrompt,
    setRetainersEditJob,
    setSelectedJobForDetail,
    setShowPullFromSheetConfirm,
    showPullFromSheetConfirm,
  } = ctx;

  useModalEscape(
    Boolean(isSysAdmin && showPullFromSheetConfirm && jobsClient),
    () => setShowPullFromSheetConfirm(false),
    {
      isSaving: Boolean(pullingFromSheet),
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    }
  );

  const resolvedJobDetailTarget = useMemo(() => {
    if (!selectedJobForDetail) return null;
    if (selectedJobForDetail.clientId && selectedJobForDetail.clientName) {
      return selectedJobForDetail;
    }
    const built = buildJobDetailModalTarget(selectedJobForDetail, jobsClient);
    return built ? { ...selectedJobForDetail, ...built } : selectedJobForDetail;
  }, [selectedJobForDetail, jobsClient]);

  return (
    <>
      {isSysAdmin && showPullFromSheetConfirm && jobsClient && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            backgroundColor: "rgba(15, 23, 42, 0.45)",
            zIndex: 1100,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
          }}
          onClick={() => !pullingFromSheet && setShowPullFromSheetConfirm(false)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              padding: "22px 24px",
              width: "100%",
              maxWidth: "430px",
              boxShadow: "0 14px 36px rgba(15, 23, 42, 0.22)",
              border: "1px solid #e2e8f0",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
              Pull latest jobs from sheet
            </h3>
            <p style={{ margin: "0 0 18px", fontSize: "13px", color: "#475569", lineHeight: 1.5 }}>
              Re-read {jobsClient.clientName}&apos;s Confirmed, Pipeline, and CRM tabs directly from Google Sheets and refresh Supabase?
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                disabled={pullingFromSheet}
                onClick={() => setShowPullFromSheetConfirm(false)}
                style={{
                  padding: "7px 14px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: pullingFromSheet ? "default" : "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={pullingFromSheet}
                onClick={handlePullJobsFromSheet}
                style={{
                  padding: "7px 15px",
                  borderRadius: "7px",
                  border: "none",
                  background: "#2563eb",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: pullingFromSheet ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  opacity: pullingFromSheet ? 0.75 : 1,
                }}
              >
                {pullingFromSheet ? <><Spinner size={13} color="#ffffff" /> Pulling...</> : "Pull from sheet"}
              </button>
            </div>
          </div>
        </div>
      )}

      {assignModalConfig && jobsClient && (
        <AssignAccountingItemsModal
          isOpen={Boolean(assignModalConfig)}
          onClose={() => setAssignModalConfig(null)}
          itemType={assignModalConfig.itemType}
          surface="pma"
          isAdmin={isAdmin}
          clientName={jobsClient.clientName || ""}
          clientId={jobsClient.clientId || ""}
          targetJob={(() => {
            const j = assignModalConfig.job;
            const pRow = j?.rows?.[0] || j || {};
            const m = assignModalConfig.metrics || {};
            return {
              client: pRow.client || j?.client || "",
              jobName: pRow.jobName || j?.jobName || "",
              projectCode: pRow.projectCode || j?.projectCode || "",
              ...((pRow.jobUuid || j?.jobUuid) ? { jobUuid: pRow.jobUuid || j?.jobUuid } : {}),
              isRetainer: Boolean(assignModalConfig.isRetainer),
              startDate: pRow.startDate || "",
              endDate: pRow.endDate || "",
              revenue: m.revenue ?? 0,
              rechargedExpenses: m.rechargedExpenses ?? 0,
              directCosts: m.directCosts ?? 0,
              isJobCosting: Boolean(j?.isJobCosting),
              rowNum: pRow.rowNum || j?.rowNum,
              currentRealInvoiced: m.realInvoiced ?? 0,
              currentRealDirectCosts: m.realCostsReceived ?? 0,
            };
          })()}
          onCompleted={() => {
            if (jobsClient?.clientId) {
              outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
            }
            invalidateClientJobCaches();
            loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
          }}
        />
      )}
      {retainersEditJob && jobsClient && (
        <RetainersEditModal
          job={retainersEditJob}
          clientName={jobsClient.clientName || ""}
          clientId={jobsClient.clientId || ""}
          onClose={() => setRetainersEditJob(null)}
          onRenamedInPlace={() => {
            invalidateClientJobCaches();
            setRetainersEditJob(null);
          }}
          onNeedsReload={() => {
            if (jobsClient?.clientId) {
              outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
            }
            invalidateClientJobCaches();
            loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
          }}
        />
      )}
      {extLinkModalTarget && jobsClient && (
        <ExternalSheetLinkModal
          isOpen={Boolean(extLinkModalTarget)}
          onClose={() => setExtLinkModalTarget(null)}
          clientName={jobsClient.clientName || ""}
          clientId={jobsClient.clientId || ""}
          jobUuid={extLinkModalTarget.jobUuid || null}
          tabName={extLinkModalTarget.tabName || "Confirmed"}
          rowNum={extLinkModalTarget.rowNum}
          jobLabel={extLinkModalTarget.jobLabel || ""}
          fieldType={extLinkModalTarget.fieldType || "revenue"}
          isAdmin={Boolean(isAdmin)}
          currentLink={extLinkModalTarget.currentLink || null}
          onSaved={(savedData) => {
            if (savedData && !savedData.unlinked && savedData.fieldType && extLinkModalTarget.jobKey) {
              setDraftEdits((prev) => {
                const jobDraft = prev[extLinkModalTarget.jobKey];
                if (!jobDraft || jobDraft[savedData.fieldType] === undefined) return prev;
                const nextJobDraft = { ...jobDraft };
                delete nextJobDraft[savedData.fieldType];
                const next = { ...prev };
                if (Object.keys(nextJobDraft).length === 0) {
                  delete next[extLinkModalTarget.jobKey];
                } else {
                  next[extLinkModalTarget.jobKey] = nextJobDraft;
                }
                return next;
              });
            }
            if (jobsClient?.clientId) {
              outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
            }
            invalidateClientJobCaches();
            loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
          }}
        />
      )}
      {convertVarRetainerTarget && jobsClient && (
        <ConvertVariableRetainerModal
          job={convertVarRetainerTarget.job}
          tabName={convertVarRetainerTarget.tabName}
          draft={convertVarRetainerTarget.draft}
          clientName={jobsClient.clientName || ""}
          clientId={jobsClient.clientId || ""}
          eligibility={convertVarRetainerTarget.eligibility}
          isAdmin={isSysAdmin}
          onClose={() => setConvertVarRetainerTarget(null)}
          onConverted={async () => {
            if (convertVarRetainerTarget.jobKey) {
              setDraftEdits((prev) => {
                if (!prev[convertVarRetainerTarget.jobKey]) return prev;
                const next = { ...prev };
                delete next[convertVarRetainerTarget.jobKey];
                return next;
              });
            }
            if (jobsClient?.clientId) {
              outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
            }
            invalidateClientJobCaches();
            await loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
          }}
        />
      )}
      {resolvedJobDetailTarget && (
        <JobDetailModal
          isOpen={Boolean(resolvedJobDetailTarget)}
          target={resolvedJobDetailTarget}
          isAdmin={isAdmin}
          onMarkPullPending={(masterId) => (outgoingsPullPendingRef.current = masterId)}
          onClose={async (saved) => {
            setSelectedJobForDetail(null);
            if (saved && jobsClient) {
              invalidateClientJobCaches();
              await loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
            }
          }}
          onJobSaved={(info) => {
            if (info?.commissionsOnly) {
              if (typeof setCommissionsData === "function" && Array.isArray(info?.commissionsPayload?.agreements)) {
                setCommissionsData(info.commissionsPayload);
              } else {
                reloadCommissions?.({ silent: true });
              }
              return;
            }
            invalidateClientJobCaches();
          }}
        />
      )}
      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingJobKeys.size > 0 || confirmingJobKeys.size > 0}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />
    </>
  );
}
