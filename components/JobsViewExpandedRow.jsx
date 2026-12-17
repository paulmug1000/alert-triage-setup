import React from "react";
import Spinner from "./Spinner";
import NoteIndicatorButton from "./NoteIndicatorButton";
import { CrmSyncIcon } from "./CrmSyncBadge";
import { ExternalSheetSyncIcon } from "./ExternalSheetLinkModal";
import PlaceholderPill, { isAutoPlaceholder } from "./PlaceholderPill";
import { normalizeOverrideProjectCode } from "../utils/crmSyncPermissions";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  getRetainerRowMonthLabel,
  calculatePaymentDate,
  groupSlotItemsForDisplay,
  isNoEndDateSentinel,
  stripCurrency,
  normalizeLikelihoodInput,
} from "../utils/helpers";
import {
  HighlightText,
  JobDateInput,
  formatCurrency,
  getJobExpenseItems,
  getJobInvoiceItems,
  getStatusPill,
  jobHasActualInvoicesOrExpenses,
  textMatchesQuery,
  toSheetDateFormat,
} from "./jobsViewHelpers";
import { computeMatchBilledContractorCostsTarget } from "../utils/jobItemsHelpers";

export default function JobsViewExpandedRow({ ctx, row }) {
  const {
    auth,
    canOverrideCrm,
    commissionsSummary = null,
    commissionsAgreementsCount = 0,
    deletingJobKeys,
    draftEdits,
    effectiveViewMode,
    externalLinkToggleByKey,
    externalSheetLinkingEnabled,
    filterType,
    handleAddNewExpensePlaceholder,
    handleAddNewInvoicePlaceholder,
    handleConfirmJob,
    handleDiscardChanges,
    handleDraftFieldChange,
    handleDuplicateJobClick,
    handleFieldKeyDown,
    handleMarkAlreadyConfirmed,
    handleQuickResolveCrmOverride,
    handleRelockCrmJob,
    handleRenewalJobClick,
    handleRequestUnlockCrmJob,
    handleSaveJob,
    handleUnconfirmJob,
    hasAccountingIntegration,
    invalidateClientJobCaches,
    isAdmin,
    isFieldLockedForJob,
    isSysAdmin,
    jobsClient,
    jobsTab,
    loadJobsData,
    markingAlreadyConfirmedKeys,
    openSlotNoteModal,
    outgoingsPullPendingRef,
    rechargedToggleByKey,
    resolvingOverrideCode,
    searchQuery,
    searchScope,
    setAssignModalConfig,
    setCommissionsModalDeal,
    setDeletingJob,
    setDirectCostsEditSlot,
    setExtLinkModalTarget,
    setExternalLinkToggleByKey,
    setInvoicesEditSlot,
    setJobsEditSplit,
    setRechargedToggleByKey,
    setRetainersEditJob,
    setSelectedJobForDetail,
    setUnlinkingExtKeys,
    splitEnabled,
    unlinkingExtKeys,
  } = ctx;
  const {
    crmDisplayName,
    dateConfVal,
    effectiveCommissionsEnabled = false,
    effectiveIsJobCosting = false,
    effectiveJobForDisplay,
    endDateVal,
    isConfirmed,
    isConfirming,
    isCrmUnlocked,
    isDirty,
    isExpanded,
    isJobFromCrm,
    isJobLocked,
    isRetainer,
    isSaving,
    jcInfo = null,
    job,
    jobDealTarget,
    jobKey,
    jobOverride,
    leadSrcVal,
    likelihoodVal,
    lockTooltip,
    lsOptions,
    metrics,
    parentRow,
    plOptions,
    prodLineVal,
    projectCodeVal,
    rechVal,
    tabName,
    unevenSplitVal,
    vatVal,
  } = row;
  return (
    <>
                              {/* Expanded Panel Details */}
                              {isExpanded && job.isVariableRetainerSeries && (
                                <tr>
                                  <td colSpan={12} style={{ padding: 0, borderBottom: "1px solid #e2e8f0" }}>
                                    <div className="jobs-expanded-panel-inner" style={{ background: "#f8fafc", padding: "18px 24px 22px", borderTop: "1px solid #e2e8f0" }}>
                                      <div style={{ background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", padding: "14px 16px" }}>
                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "8px", marginBottom: "10px", paddingBottom: "8px", borderBottom: "1px solid #f1f5f9" }}>
                                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                            <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>Monthly schedule</span>
                                            <span style={{ fontSize: "11px", padding: "1px 7px", borderRadius: "10px", background: "#f1f5f9", color: "#475569", fontWeight: "600" }}>
                                              {(job.varSeriesMonths || []).length} {(job.varSeriesMonths || []).length === 1 ? "month" : "months"}
                                            </span>
                                            <span style={{ fontSize: "11.5px", color: "#64748b" }}>
                                              Base forecast: {job.revenue}/month revenue · {job.directCosts}/month direct costs
                                            </span>
                                          </div>
                                          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                                            {externalSheetLinkingEnabled && !job.isJobCosting && (() => {
                                              const varLinkedUuids = (job.varSeriesMonths || [])
                                                .filter((m) => Boolean(m.externalSheetLinks?.revenue?.spreadsheetId || m.externalSheetLinks?.directCosts?.spreadsheetId))
                                                .map((m) => m.jobUuid)
                                                .filter(Boolean);
                                              const varHasAnyExtLink = varLinkedUuids.length > 0;
                                              const varExtChecked = varHasAnyExtLink || Boolean(externalLinkToggleByKey[jobKey]);
                                              const revAllowedExt = !isFieldLockedForJob(job, "revenue", false);
                                              const dcAllowedExt = !isFieldLockedForJob(job, "directCosts", false);
                                              const crmBlocksAllExt = Boolean(isJobFromCrm && !revAllowedExt && !dcAllowedExt);
                                              const varExtDisabled = Boolean(auth?.user?.isReadOnly || crmBlocksAllExt || unlinkingExtKeys.has(jobKey));
                                              const varExtTitle = crmBlocksAllExt
                                                ? `External sheet linking is disabled for CRM-synced jobs (${crmDisplayName})`
                                                : auth?.user?.isReadOnly
                                                  ? "Read-only session"
                                                  : "Show sync icons next to each month row to link external Google Sheet cells";
                                              return (
                                                <label
                                                  title={varExtTitle}
                                                  onClick={(e) => e.stopPropagation()}
                                                  style={{
                                                    display: "inline-flex",
                                                    alignItems: "center",
                                                    gap: "5px",
                                                    fontSize: "11.5px",
                                                    fontWeight: "600",
                                                    color: varExtDisabled ? "#94a3b8" : "#334155",
                                                    cursor: varExtDisabled ? "not-allowed" : "pointer",
                                                    margin: 0,
                                                  }}
                                                >
                                                  <input
                                                    type="checkbox"
                                                    checked={varExtChecked}
                                                    disabled={varExtDisabled}
                                                    onChange={async (e) => {
                                                      const checked = e.target.checked;
                                                      if (!checked && varHasAnyExtLink) {
                                                        const ok = window.confirm("Remove external Google Sheet link(s) from all months in this variable retainer? The current numeric amounts will be kept.");
                                                        if (!ok) return;
                                                        setUnlinkingExtKeys((prev) => new Set(prev).add(jobKey));
                                                        try {
                                                          const resp = await fetch("/api/pma/external-sheet-link", {
                                                            method: "POST",
                                                            headers: { "Content-Type": "application/json" },
                                                            body: JSON.stringify({
                                                              action: "unlink",
                                                              clientName: jobsClient?.clientName || "",
                                                              clientId: jobsClient?.clientId || "",
                                                              jobUuid: varLinkedUuids[0] || job.jobUuid || parentRow.jobUuid || null,
                                                              jobUuids: varLinkedUuids,
                                                              tabName,
                                                              rowNum: parentRow.rowNum || job.rowNum,
                                                              jobLabel: `${parentRow.client || job.client || ""} — ${parentRow.jobName || job.jobName || ""}`,
                                                              fieldType: "all",
                                                            }),
                                                          });
                                                          const resData = await resp.json();
                                                          if (!resp.ok || !resData?.success) {
                                                            alert(resData?.error || "Failed to remove external sheet links.");
                                                            return;
                                                          }
                                                          setExternalLinkToggleByKey((prev) => ({ ...prev, [jobKey]: false }));
                                                          if (jobsClient?.clientId) {
                                                            outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
                                                          }
                                                          invalidateClientJobCaches();
                                                          await loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
                                                        } catch (err) {
                                                          alert(err?.message || "Failed to remove external sheet links.");
                                                        } finally {
                                                          setUnlinkingExtKeys((prev) => {
                                                            const next = new Set(prev);
                                                            next.delete(jobKey);
                                                            return next;
                                                          });
                                                        }
                                                        return;
                                                      }
                                                      setExternalLinkToggleByKey((prev) => ({ ...prev, [jobKey]: checked }));
                                                    }}
                                                  />
                                                  Link to external sheet
                                                </label>
                                              );
                                            })()}
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                setRetainersEditJob({
                                                  ...job,
                                                  rows: job.varSeriesMonths || [],
                                                });
                                              }}
                                              style={{
                                                padding: "5px 12px",
                                                borderRadius: "6px",
                                                border: "1px solid #0284c7",
                                                background: "#f0f9ff",
                                                color: "#0369a1",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: "pointer"
                                              }}
                                            >
                                              Manage base &amp; overrides
                                            </button>
                                            {(jobDealTarget?.jobId || jobDealTarget?.retainerSeriesId) && (
                                              <button
                                                type="button"
                                                onClick={(e) => {
                                                  e.stopPropagation();
                                                  setCommissionsModalDeal?.(jobDealTarget);
                                                }}
                                                style={{
                                                  padding: "5px 12px",
                                                  borderRadius: "6px",
                                                  border: "1px solid #c7d2fe",
                                                  background: "#eef2ff",
                                                  color: "#3730a3",
                                                  fontSize: "12px",
                                                  fontWeight: "600",
                                                  cursor: "pointer",
                                                }}
                                              >
                                                {commissionsAgreementsCount > 0
                                                  ? `Commissions (${commissionsAgreementsCount} · ${formatCurrency(commissionsSummary?.totalUnweightedCommission || 0)})`
                                                  : "Commissions"}
                                              </button>
                                            )}
                                          </div>
                                        </div>

                                        {/* Shared Job Details Strip */}
                                        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(135px, 1fr))", gap: "8px 14px", padding: "8px 10px", marginBottom: "12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "11.5px" }}>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>Project code</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>{job.projectCode || "—"}</div>
                                          </div>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>VAT?</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>{job.vat || "Yes"}</div>
                                          </div>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>Date confirmed</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>{job.dateConfirmed || "—"}</div>
                                          </div>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>Product line</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>{job.productLine || "—"}</div>
                                          </div>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>Lead source</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>{job.leadSource || "—"}</div>
                                          </div>
                                          <div>
                                            <div style={{ color: "#64748b", fontSize: "10.5px", fontWeight: 600 }}>Contract dates</div>
                                            <div style={{ color: "#1e293b", fontWeight: 600 }}>
                                              {job.startDate || "—"} – {isNoEndDateSentinel(job.endDate) ? "Ongoing" : (job.endDate || "—")}
                                            </div>
                                          </div>
                                        </div>

                                        <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", maxHeight: "340px", overflowY: "auto" }}>
                                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                                            <thead>
                                              <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#64748b", textAlign: "left" }}>
                                                <th style={{ padding: "6px 8px" }}>Month</th>
                                                <th style={{ padding: "6px 8px" }}>Status</th>
                                                <th style={{ padding: "6px 8px", textAlign: "right" }}>Revenue</th>
                                                <th style={{ padding: "6px 8px", textAlign: "right" }}>Direct costs</th>
                                                <th style={{ padding: "6px 8px" }}>Invoices</th>
                                                <th style={{ padding: "6px 8px" }}>Direct bills</th>
                                                <th style={{ padding: "6px 8px", textAlign: "right" }}>Actions</th>
                                              </tr>
                                            </thead>
                                            <tbody>
                                              {(job.varSeriesMonths || []).map((mr, mIdx) => {
                                                const mLabel = getRetainerRowMonthLabel(mr, mIdx, job);
                                                const mrSourceRows = mr.sourceRows || [mr];
                                                const mrJobObj = {
                                                  ...mr,
                                                  client: mr.client || job.client,
                                                  jobName: mr.jobName || job.jobName,
                                                  rows: mrSourceRows,
                                                  isJobCosting: Boolean(mr.isJobCosting || job.isJobCosting),
                                                };
                                                const realInvs = (mr.invoiceSlots || []).filter((s) => {
                                                  const r = String(s.ref || "").trim();
                                                  const st = String(s.status || "").trim().toLowerCase();
                                                  return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
                                                });
                                                const realExpsTotal = (mr.expenseSlots || []).reduce((sum, es) => {
                                                  const d = String(es.description || "").trim();
                                                  const tid = String(es.transactionId || "").trim();
                                                  if ((tid || d) && !isPlaceholderExpense(tid, d, es.status)) {
                                                    return sum + (parseFloat(stripCurrency(es.amount)) || 0);
                                                  }
                                                  return sum;
                                                }, 0);
                                                const mrMetrics = {
                                                  revenue: parseFloat(stripCurrency(mr.revenue)) || 0,
                                                  rechargedExpenses: parseFloat(stripCurrency(mr.rechargedExpenses)) || 0,
                                                  directCosts: parseFloat(stripCurrency(mr.directCosts)) || 0,
                                                  realInvoiced: realInvs.reduce((sum, s) => sum + (parseFloat(stripCurrency(s.amount)) || 0), 0),
                                                  realCostsReceived: realExpsTotal,
                                                };
                                                const visibleExpSlots = (mr.expenseSlots || []).filter((es) =>
                                                  (es.description && String(es.description).trim() !== "") ||
                                                  (es.transactionId && String(es.transactionId).trim() !== "") ||
                                                  (parseFloat(stripCurrency(es.amount)) || 0) > 0
                                                );
                                                const isOverridden = Boolean(mr.isRevOverridden || mr.isDcOverridden);
                                                const stLabel = realInvs.length > 0 ? "Invoiced" : (isOverridden ? "Overridden" : "Base forecast");
                                                const stStyle = realInvs.length > 0
                                                  ? { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" }
                                                  : isOverridden
                                                    ? { background: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }
                                                    : { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
                                                const mrRevLink = mr.externalSheetLinks?.revenue || null;
                                                const mrDcLink = mr.externalSheetLinks?.directCosts || null;
                                                const mrRevLinked = Boolean(mrRevLink?.spreadsheetId);
                                                const mrDcLinked = Boolean(mrDcLink?.spreadsheetId);
                                                const varSeriesAnyLinked = (job.varSeriesMonths || []).some((m) =>
                                                  Boolean(m.externalSheetLinks?.revenue?.spreadsheetId || m.externalSheetLinks?.directCosts?.spreadsheetId)
                                                );
                                                const revAllowedExt = !isFieldLockedForJob(job, "revenue", false);
                                                const dcAllowedExt = !isFieldLockedForJob(job, "directCosts", false);
                                                const showMrSyncBase = Boolean(
                                                  externalSheetLinkingEnabled &&
                                                  !job.isJobCosting &&
                                                  !auth?.user?.isReadOnly &&
                                                  (Boolean(externalLinkToggleByKey[jobKey]) || varSeriesAnyLinked)
                                                );
                                                const showMrRevSync = showMrSyncBase && revAllowedExt;
                                                const showMrDcSync = showMrSyncBase && dcAllowedExt;
                                                return (
                                                  <tr key={mr.rowNum || mIdx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                                    <td style={{ padding: "7px 8px", fontWeight: "600", color: "#1e293b", whiteSpace: "nowrap" }}>
                                                      {mLabel}
                                                      {isSysAdmin && <span style={{ color: "#94a3b8", fontWeight: "400", marginLeft: "6px" }}>#{mr.rowNum}</span>}
                                                    </td>
                                                    <td style={{ padding: "7px 8px", whiteSpace: "nowrap" }}>
                                                      <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "999px", fontWeight: "600", ...stStyle }}>
                                                        {stLabel}
                                                      </span>
                                                    </td>
                                                    <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600" }}>
                                                      <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "5px" }}>
                                                        <span>{formatCurrency(mr.revenue) || "£0.00"}</span>
                                                        {showMrRevSync && (
                                                          <button
                                                            type="button"
                                                            onClick={(e) => {
                                                              e.stopPropagation();
                                                              setExtLinkModalTarget({
                                                                jobUuid: mr.jobUuid || null,
                                                                tabName,
                                                                rowNum: mr.rowNum,
                                                                jobLabel: `${parentRow.client || job.client || ""} — ${parentRow.jobName || job.jobName || ""} (${mLabel})`,
                                                                fieldType: "revenue",
                                                                currentLink: mrRevLink,
                                                                jobKey,
                                                              });
                                                            }}
                                                            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", display: "inline-flex" }}
                                                            title={
                                                              mrRevLinked
                                                                ? (mrRevLink.lastStatus === "error"
                                                                  ? `External sheet sync error: ${mrRevLink.lastError || "Unable to read cell"}`
                                                                  : `Synced with Google Sheet (${mrRevLink.sheetName}!${mrRevLink.cellRef})`)
                                                                : "Link revenue to external Google Sheet"
                                                            }
                                                          >
                                                            <ExternalSheetSyncIcon
                                                              size={11}
                                                              status={mrRevLinked ? (mrRevLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                                            />
                                                          </button>
                                                        )}
                                                      </div>
                                                    </td>
                                                    <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                                                      <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "5px" }}>
                                                        <span>{formatCurrency(mr.directCosts) || "£0.00"}</span>
                                                        {showMrDcSync && (
                                                          <button
                                                            type="button"
                                                            onClick={(e) => {
                                                              e.stopPropagation();
                                                              setExtLinkModalTarget({
                                                                jobUuid: mr.jobUuid || null,
                                                                tabName,
                                                                rowNum: mr.rowNum,
                                                                jobLabel: `${parentRow.client || job.client || ""} — ${parentRow.jobName || job.jobName || ""} (${mLabel})`,
                                                                fieldType: "directCosts",
                                                                currentLink: mrDcLink,
                                                                jobKey,
                                                              });
                                                            }}
                                                            style={{ background: "none", border: "none", padding: 0, cursor: "pointer", display: "inline-flex" }}
                                                            title={
                                                              mrDcLinked
                                                                ? (mrDcLink.lastStatus === "error"
                                                                  ? `External sheet sync error: ${mrDcLink.lastError || "Unable to read cell"}`
                                                                  : `Synced with Google Sheet (${mrDcLink.sheetName}!${mrDcLink.cellRef})`)
                                                                : "Link direct costs to external Google Sheet"
                                                            }
                                                          >
                                                            <ExternalSheetSyncIcon
                                                              size={11}
                                                              status={mrDcLinked ? (mrDcLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                                            />
                                                          </button>
                                                        )}
                                                      </div>
                                                    </td>
                                                    <td style={{ padding: "7px 8px" }}>
                                                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                                                        {(mr.invoiceSlots || [])
                                                          .filter((s) => (s.ref && String(s.ref).trim() !== "") || (parseFloat(stripCurrency(s.amount)) || 0) > 0)
                                                          .map((s) => {
                                                            const isPlace = isPlaceholderInvoice(s.ref, s.status);
                                                            return (
                                                              <button
                                                                key={`${s.rowNum || mr.rowNum}_${s.slotNum}`}
                                                                type="button"
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  setInvoicesEditSlot({
                                                                    rowNum: s.rowNum || mr.rowNum,
                                                                    slotNum: s.slotNum,
                                                                    slot: s,
                                                                    jobClient: mr.client || job.client,
                                                                    jobName: mr.jobName || job.jobName,
                                                                    slotLabel: s.ref ? `#${s.ref}` : "Placeholder",
                                                                    tabName: "Confirmed",
                                                                    jobUuid: mr.jobUuid || null,
                                                                    invoiceUuid: s.invoiceUuid || null,
                                                                    job: mrJobObj,
                                                                  });
                                                                }}
                                                                style={{
                                                                  fontSize: "10px",
                                                                  padding: "1px 6px",
                                                                  borderRadius: "6px",
                                                                  border: "1px solid #cbd5e1",
                                                                  background: isPlace ? "#faf5ff" : "#eff6ff",
                                                                  color: isPlace ? "#6b21a8" : "#1d4ed8",
                                                                  cursor: "pointer",
                                                                  fontWeight: "600"
                                                                }}
                                                              >
                                                                {isPlace ? "Forecast" : `#${s.ref}`} ({formatCurrency(s.amount)})
                                                              </button>
                                                            );
                                                          })}
                                                      </div>
                                                    </td>
                                                    <td style={{ padding: "7px 8px" }}>
                                                      {visibleExpSlots.length > 0 ? (
                                                        <div style={{ display: "flex", flexWrap: "wrap", gap: "4px" }}>
                                                          {visibleExpSlots.map((es, eIdx) => {
                                                            const isPlace = isPlaceholderExpense(es.transactionId, es.description, es.status);
                                                            const billLabel = isPlace
                                                              ? "Forecast"
                                                              : (es.description || es.transactionId || `Bill ${eIdx + 1}`);
                                                            return (
                                                              <button
                                                                key={`${es.rowNum || mr.rowNum}_${es.slotNum}_${eIdx}`}
                                                                type="button"
                                                                onClick={(e) => {
                                                                  e.stopPropagation();
                                                                  setDirectCostsEditSlot({
                                                                    rowNum: es.rowNum || mr.rowNum,
                                                                    slotNum: es.slotNum,
                                                                    slot: es,
                                                                    jobClient: mr.client || job.client,
                                                                    jobName: mr.jobName || job.jobName,
                                                                    slotLabel: billLabel,
                                                                    tabName: "Confirmed",
                                                                    jobUuid: mr.jobUuid || null,
                                                                    expenseUuid: es.expenseUuid || null,
                                                                    job: mrJobObj,
                                                                  });
                                                                }}
                                                                style={{
                                                                  fontSize: "10px",
                                                                  padding: "1px 6px",
                                                                  borderRadius: "6px",
                                                                  border: "1px solid #cbd5e1",
                                                                  background: isPlace ? "#faf5ff" : "#f0fdf4",
                                                                  color: isPlace ? "#6b21a8" : "#166534",
                                                                  cursor: "pointer",
                                                                  fontWeight: "600"
                                                                }}
                                                              >
                                                                {billLabel} ({formatCurrency(es.amount)})
                                                              </button>
                                                            );
                                                          })}
                                                        </div>
                                                      ) : (
                                                        <span style={{ color: "#94a3b8" }}>—</span>
                                                      )}
                                                    </td>
                                                    <td style={{ padding: "7px 8px", textAlign: "right", whiteSpace: "nowrap" }}>
                                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                                                        {hasAccountingIntegration && !auth?.user?.isReadOnly && (
                                                          <button
                                                            type="button"
                                                            onClick={(e) => {
                                                              e.stopPropagation();
                                                              setAssignModalConfig({
                                                                itemType: "directCost",
                                                                job: mrJobObj,
                                                                metrics: mrMetrics,
                                                                isRetainer: false,
                                                              });
                                                            }}
                                                            style={{
                                                              padding: "3px 8px",
                                                              borderRadius: "5px",
                                                              border: "1px solid #bfdbfe",
                                                              background: "#eff6ff",
                                                              color: "#1d4ed8",
                                                              fontSize: "11px",
                                                              fontWeight: "600",
                                                              cursor: "pointer",
                                                            }}
                                                          >
                                                            Assign direct cost
                                                          </button>
                                                        )}
                                                        <button
                                                          type="button"
                                                          onClick={(e) => {
                                                            e.stopPropagation();
                                                            const rawCode = String(mr.projectCode || job.projectCode || "").trim();
                                                            const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
                                                            setSelectedJobForDetail({
                                                              client: mr.client || job.client,
                                                              endClientName: mr.client || job.client,
                                                              jobName: mr.jobName || job.jobName,
                                                              projectCode: cleanCode,
                                                              jobUuid: mr.jobUuid || null,
                                                              rowNum: mr.rowNum,
                                                              tabName: "Confirmed",
                                                              clientId: jobsClient?.clientId,
                                                              clientName: jobsClient?.clientName,
                                                              crmTool: jobsClient?.crmTool,
                                                              crmDrives: jobsClient?.crmDrives,
                                                            });
                                                          }}
                                                          style={{
                                                            padding: "3px 8px",
                                                            borderRadius: "5px",
                                                            border: "1px solid #cbd5e1",
                                                            background: "#ffffff",
                                                            color: "#475569",
                                                            fontSize: "11px",
                                                            fontWeight: "600",
                                                            cursor: "pointer",
                                                          }}
                                                        >
                                                          Edit job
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
                                    </div>
                                  </td>
                                </tr>
                              )}
                              {isExpanded && !job.isVariableRetainerSeries && (
                                <tr>
                                  <td colSpan={12} style={{ padding: 0, borderBottom: "1px solid #e2e8f0" }}>
                                    <div
                                      className="jobs-expanded-panel-inner"
                                      style={{
                                        background: "#f8fafc",
                                        padding: "18px 24px 22px",
                                        borderTop: "1px solid #e2e8f0",
                                        boxShadow: "inset 0 2px 4px rgba(0,0,0,0.02)"
                                      }}
                                    >
                                      {/* CRM Sync Lock / Override Banner */}
                                      {isJobFromCrm && !isCrmUnlocked && (
                                        <div
                                          style={{
                                            background: "#f1f5f9",
                                            border: "1px solid #e2e8f0",
                                            borderRadius: "8px",
                                            padding: "10px 14px",
                                            marginBottom: "14px",
                                            color: "#475569",
                                            fontSize: "12px",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            flexWrap: "wrap",
                                            gap: "10px"
                                          }}
                                        >
                                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                            <CrmSyncIcon size={14} color="#475569" strokeWidth={2.2} />
                                            <span>
                                              <strong>Synced with {crmDisplayName}:</strong> CRM-mapped fields are locked; ignored or unmapped fields remain editable.
                                            </span>
                                          </div>
                                          {canOverrideCrm && !auth?.user?.isReadOnly && (
                                            <button
                                              type="button"
                                              onClick={() => handleRequestUnlockCrmJob(job)}
                                              style={{
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "5px",
                                                padding: "4px 10px",
                                                borderRadius: "5px",
                                                border: "1px solid #f59e0b",
                                                background: "#fffbeb",
                                                color: "#b45309",
                                                fontSize: "11.5px",
                                                fontWeight: "600",
                                                cursor: "pointer"
                                              }}
                                            >
                                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                              </svg>
                                              Unlock to edit
                                            </button>
                                          )}
                                        </div>
                                      )}
                                      {isJobFromCrm && isCrmUnlocked && (
                                        <div
                                          style={{
                                            background: "#fffbeb",
                                            border: "1px solid #fde68a",
                                            borderRadius: "8px",
                                            padding: "10px 14px",
                                            marginBottom: "14px",
                                            color: "#92400e",
                                            fontSize: "12px",
                                            display: "flex",
                                            alignItems: "center",
                                            justifyContent: "space-between",
                                            flexWrap: "wrap",
                                            gap: "10px"
                                          }}
                                        >
                                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                                            <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                                              <line x1="12" y1="9" x2="12" y2="13" />
                                              <line x1="12" y1="17" x2="12.01" y2="17" />
                                            </svg>
                                            <span>
                                              <strong>Manual override active:</strong> Synced with {crmDisplayName}. Edits hold for 14 days until {crmDisplayName} catches up.
                                            </span>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => handleRelockCrmJob(job)}
                                            style={{
                                              padding: "4px 10px",
                                              borderRadius: "5px",
                                              border: "1px solid #d97706",
                                              background: "#ffffff",
                                              color: "#92400e",
                                              fontSize: "11.5px",
                                              fontWeight: "600",
                                              cursor: "pointer"
                                            }}
                                          >
                                            Re-lock
                                          </button>
                                        </div>
                                      )}
                                      {jobOverride && (Object.keys(jobOverride.fieldOverrides || {}).length > 0 || jobOverride.stageOverride?.forcedStage || jobOverride.conflictState?.kind) && (() => {
                                        const fieldList = Object.entries(jobOverride.fieldOverrides || {});
                                        const stageOv = jobOverride.stageOverride;
                                        const conflict = jobOverride.conflictState;
                                        const codeKey = normalizeOverrideProjectCode(projectCodeVal || job.projectCode);
                                        const isBusy = resolvingOverrideCode && resolvingOverrideCode === codeKey;
                                        return (
                                          <div
                                            style={{
                                              background: conflict?.kind ? "#fef2f2" : "#fffbeb",
                                              border: `1px solid ${conflict?.kind ? "#fecaca" : "#fde68a"}`,
                                              borderRadius: "8px",
                                              padding: "10px 14px",
                                              marginBottom: "14px",
                                              fontSize: "12px",
                                              color: conflict?.kind ? "#991b1b" : "#92400e",
                                              display: "flex",
                                              flexDirection: "column",
                                              gap: "6px",
                                            }}
                                          >
                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                              <strong>
                                                {conflict?.kind
                                                  ? `CRM conflict — overridden in Pulse awaiting ${crmDisplayName} update`
                                                  : `Overridden in Pulse — awaiting ${crmDisplayName} update`}
                                              </strong>
                                              {canOverrideCrm && typeof handleQuickResolveCrmOverride === "function" && (
                                                <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                                                  {(fieldList.length > 0 || stageOv?.forcedStage) && (
                                                    <button
                                                      type="button"
                                                      disabled={Boolean(isBusy)}
                                                      onClick={() => handleQuickResolveCrmOverride(job, { mode: "extend", includeStage: Boolean(stageOv?.forcedStage) })}
                                                      style={{ padding: "3px 9px", borderRadius: "5px", border: "1px solid #d97706", background: "#ffffff", color: "#b45309", fontSize: "11px", fontWeight: "600", cursor: isBusy ? "wait" : "pointer" }}
                                                    >
                                                      {isBusy ? "Updating..." : "Extend 14 days"}
                                                    </button>
                                                  )}
                                                  {conflict?.kind !== "delete_blocked_actuals" && (
                                                    <button
                                                      type="button"
                                                      disabled={Boolean(isBusy)}
                                                      onClick={() => handleQuickResolveCrmOverride(job, { mode: "revert", fieldKey: "ALL", includeStage: Boolean(stageOv?.forcedStage), clearConflict: true })}
                                                      style={{ padding: "3px 9px", borderRadius: "5px", border: "1px solid #fecaca", background: "#ffffff", color: "#b91c1c", fontSize: "11px", fontWeight: "600", cursor: isBusy ? "wait" : "pointer" }}
                                                    >
                                                      Revert to CRM
                                                    </button>
                                                  )}
                                                </div>
                                              )}
                                            </div>
                                            {stageOv?.forcedStage && (
                                              <div>
                                                Stage forced to <strong>{stageOv.forcedStage === "confirmed" ? "Confirmed" : "Pipeline"}</strong> ({stageOv.isStale ? "overdue" : `${stageOv.daysRemaining}d left`})
                                                {stageOv.note ? ` — "${stageOv.note}"` : ""}
                                              </div>
                                            )}
                                            {fieldList.map(([fk, fv]) => (
                                              <div key={fk}>
                                                <strong>{fv.fieldLabel || fk}:</strong> {String(fv.forcedValue ?? "—")} (was {String(fv.crmBaselineValue ?? "—")} in {crmDisplayName}, {fv.isStale ? "overdue" : `${fv.daysRemaining}d left`})
                                                {fv.note ? ` — "${fv.note}"` : ""}
                                              </div>
                                            ))}
                                          </div>
                                        );
                                      })()}

                                      {/* Sub-grid of cards */}
                                      <div className="jobs-expanded-subgrid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.2fr) minmax(0, 1.4fr) minmax(0, 1.4fr)", gap: "16px", marginBottom: "16px" }}>
                                        {/* Card 1: Additional Job Details */}
                                        <div
                                          id={`pma-job-card-${jobKey}-details`}
                                          style={{
                                            background: "#ffffff",
                                            borderRadius: "8px",
                                            border: "1px solid #e2e8f0",
                                            padding: "14px 16px",
                                            boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                          }}
                                        >
                                          <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px" }}>
                                            Additional Information
                                          </div>

                                          <div className="jobs-expanded-addl-grid" style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) minmax(0, 1fr)", gap: "10px" }}>
                                            {/* Date Confirmed / Date Added */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                {isConfirmed ? "Date confirmed" : "Date added"}
                                              </label>
                                              {(() => {
                                                const isDateConfLocked = isFieldLockedForJob(job, "dateConf", isCrmUnlocked);
                                                return (
                                              <JobDateInput
                                                value={dateConfVal}
                                                onChange={(val) => handleDraftFieldChange(job, "dateConf", val)}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "dateConf")}
                                                isDirty={isDirty && draftEdits[jobKey]?.dateConf !== undefined}
                                                disabled={isDateConfLocked}
                                                readOnly={isDateConfLocked}
                                                title={isDateConfLocked ? lockTooltip : undefined}
                                                defaultBorder={isDateConfLocked ? "1px solid #e2e8f0" : "1px solid #cbd5e1"}
                                                defaultBg={isDateConfLocked ? "#f8fafc" : "#ffffff"}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  boxSizing: "border-box",
                                                  ...(isDateConfLocked ? { cursor: "not-allowed", color: "#64748b" } : {})
                                                }}
                                              />
                                                );
                                              })()}
                                            </div>

                                            {/* % Likelihood */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                % Likelihood {isConfirmed ? "(100% = Confirmed)" : ""} {isJobFromCrm ? `(${crmDisplayName} synced)` : ""}
                                              </label>
                                              {(() => {
                                                const isLikExpLocked = isFieldLockedForJob(job, "likelihood", isCrmUnlocked);
                                                return (
                                              <input
                                                type="text"
                                                value={likelihoodVal !== undefined && likelihoodVal !== "" ? likelihoodVal : (isConfirmed ? "100%" : "")}
                                                onChange={(e) => handleDraftFieldChange(job, "likelihood", e.target.value)}
                                                onBlur={(e) => {
                                                  if (draftEdits[jobKey]?.likelihood !== undefined) {
                                                    const fmt = normalizeLikelihoodInput(e.target.value);
                                                    if (fmt && fmt !== draftEdits[jobKey].likelihood) {
                                                      handleDraftFieldChange(job, "likelihood", fmt);
                                                    }
                                                  }
                                                }}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "likelihood")}
                                                placeholder={isConfirmed ? "100%" : "50%"}
                                                disabled={isLikExpLocked}
                                                readOnly={isLikExpLocked}
                                                title={isLikExpLocked ? lockTooltip : (isConfirmed ? "Confirmed (100%). Change to <100% and save to unconfirm." : "Pipeline likelihood. Change to 100% and save to confirm.")}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  borderRadius: "5px",
                                                  border: isDirty && draftEdits[jobKey]?.likelihood !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  fontWeight: "600",
                                                  background: isLikExpLocked ? "#f8fafc" : "#ffffff",
                                                  color: isLikExpLocked ? "#64748b" : (isConfirmed && (draftEdits[jobKey]?.likelihood === undefined || draftEdits[jobKey]?.likelihood === "100%") ? "#15803d" : "#0369a1"),
                                                  cursor: isLikExpLocked ? "not-allowed" : "text",
                                                  outline: "none",
                                                  boxSizing: "border-box"
                                                }}
                                              />
                                                );
                                              })()}
                                            </div>

                                            {/* Lead Source */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                Lead Source
                                              </label>
                                              {(() => {
                                                const isLeadLocked = isFieldLockedForJob(job, "leadSrc", isCrmUnlocked);
                                                return (
                                              <select
                                                value={leadSrcVal || ""}
                                                onChange={(e) => handleDraftFieldChange(job, "leadSrc", e.target.value)}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "leadSrc")}
                                                disabled={isLeadLocked}
                                                title={isLeadLocked ? lockTooltip : undefined}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  borderRadius: "5px",
                                                  border: isDirty && draftEdits[jobKey]?.leadSrc !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  outline: "none",
                                                  background: isLeadLocked ? "#f8fafc" : "#ffffff",
                                                  color: isLeadLocked ? "#64748b" : "inherit",
                                                  cursor: isLeadLocked ? "not-allowed" : "pointer",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                <option value="">Select Lead Source...</option>
                                                {lsOptions.map((opt) => (
                                                  <option key={opt} value={opt}>{opt}</option>
                                                ))}
                                              </select>
                                                );
                                              })()}
                                            </div>

                                            {/* Product Line */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                Product Line
                                              </label>
                                              {(() => {
                                                const isProdLocked = isFieldLockedForJob(job, "prodLine", isCrmUnlocked);
                                                return (
                                              <select
                                                value={prodLineVal || ""}
                                                onChange={(e) => handleDraftFieldChange(job, "prodLine", e.target.value)}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "prodLine")}
                                                disabled={isProdLocked}
                                                title={isProdLocked ? lockTooltip : undefined}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  borderRadius: "5px",
                                                  border: isDirty && draftEdits[jobKey]?.prodLine !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  outline: "none",
                                                  background: isProdLocked ? "#f8fafc" : "#ffffff",
                                                  color: isProdLocked ? "#64748b" : "inherit",
                                                  cursor: isProdLocked ? "not-allowed" : "pointer",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                <option value="">Select Product Line...</option>
                                                {plOptions.map((opt) => (
                                                  <option key={opt} value={opt}>{opt}</option>
                                                ))}
                                              </select>
                                                );
                                              })()}
                                            </div>

                                            {/* VAT Status */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                VAT Applicable?
                                              </label>
                                              {(() => {
                                                const isVatLocked = isFieldLockedForJob(job, "vat", isCrmUnlocked);
                                                return (
                                              <select
                                                value={vatVal}
                                                onChange={(e) => handleDraftFieldChange(job, "vat", e.target.value)}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "vat")}
                                                disabled={isVatLocked}
                                                title={isVatLocked ? lockTooltip : undefined}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  borderRadius: "5px",
                                                  border: isDirty && draftEdits[jobKey]?.vat !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  outline: "none",
                                                  background: isVatLocked ? "#f8fafc" : "#ffffff",
                                                  color: isVatLocked ? "#64748b" : "inherit",
                                                  cursor: isVatLocked ? "not-allowed" : "pointer",
                                                  boxSizing: "border-box"
                                                }}
                                              >
                                                <option value="Yes">Yes</option>
                                                <option value="No">No</option>
                                              </select>
                                                );
                                              })()}
                                            </div>

                                            {/* Project Code */}
                                            <div>
                                              <label style={{ display: "block", fontSize: "11px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>
                                                Project Code {isJobFromCrm ? `(${crmDisplayName} ID)` : ""}
                                              </label>
                                              {(() => {
                                                const isCodeLocked = isFieldLockedForJob(job, "projectCode", isCrmUnlocked);
                                                return (
                                              <input
                                                type="text"
                                                value={projectCodeVal || ""}
                                                onChange={(e) => !isCodeLocked && handleDraftFieldChange(job, "projectCode", e.target.value)}
                                                onKeyDown={(e) => handleFieldKeyDown(e, job, "projectCode")}
                                                placeholder="e.g. PRJ-2026-01"
                                                disabled={isCodeLocked}
                                                readOnly={isCodeLocked}
                                                title={isCodeLocked ? lockTooltip : undefined}
                                                style={{
                                                  width: "100%",
                                                  padding: "5px 7px",
                                                  borderRadius: "5px",
                                                  border: isDirty && draftEdits[jobKey]?.projectCode !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                  fontSize: "12px",
                                                  outline: "none",
                                                  boxSizing: "border-box",
                                                  background: isCodeLocked ? "#f1f5f9" : "#ffffff",
                                                  color: isCodeLocked ? "#64748b" : "inherit",
                                                  cursor: isCodeLocked ? "not-allowed" : "text"
                                                }}
                                              />
                                                );
                                              })()}
                                              {isJobFromCrm && isCrmUnlocked && (
                                                <div style={{ marginTop: "3px", fontSize: "10.5px", color: "#b45309", lineHeight: "1.25" }}>
                                                  {crmDisplayName || "CRM"} deal ID — changing this may break sync matching.
                                                </div>
                                              )}
                                              {searchQuery.trim() && (searchScope === "all" || searchScope === "core") && textMatchesQuery(projectCodeVal, searchQuery) && (
                                                <div style={{ fontSize: "11px", color: "#a16207", marginTop: "2px" }}>
                                                  Match: <HighlightText text={projectCodeVal} query={searchQuery} />
                                                </div>
                                              )}
                                            </div>

                                            {/* Recharged expenses (Confirmed only) */}
                                            {isConfirmed && (() => {
                                              const rechNum = parseFloat(String(rechVal || "0").replace(/[£$€,\s]/g, "")) || 0;
                                              const isRechOpen = Boolean(rechargedToggleByKey[jobKey]) || rechNum > 0;
                                              return (
                                                <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                                                    <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "11px", fontWeight: "700", color: "#334155", cursor: "pointer", margin: 0 }}>
                                                      <input
                                                        type="checkbox"
                                                        checked={isRechOpen}
                                                        onChange={(e) => {
                                                          const checked = e.target.checked;
                                                          setRechargedToggleByKey((prev) => ({ ...prev, [jobKey]: checked }));
                                                          if (!checked) {
                                                            handleDraftFieldChange(job, "rechargedExpenses", "");
                                                          }
                                                        }}
                                                      />
                                                      Recharged expenses?
                                                    </label>
                                                    {isRechOpen && (
                                                      <span style={{ fontSize: "11px", color: "#475569", fontWeight: "600" }}>
                                                        Total billable: {formatCurrency(metrics.totalBillable)}
                                                      </span>
                                                    )}
                                                  </div>
                                                  {isRechOpen && (
                                                    <div style={{ marginTop: "6px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                      <label style={{ fontSize: "11px", fontWeight: "600", color: "#64748b", whiteSpace: "nowrap" }}>
                                                        Recharged expenses (excl. VAT)
                                                      </label>
                                                      <input
                                                        type="text"
                                                        value={rechVal ?? ""}
                                                        onChange={(e) => handleDraftFieldChange(job, "rechargedExpenses", e.target.value)}
                                                        onKeyDown={(e) => handleFieldKeyDown(e, job, "rechargedExpenses")}
                                                        placeholder="0.00"
                                                        style={{
                                                          width: "120px",
                                                          padding: "4px 7px",
                                                          borderRadius: "5px",
                                                          border: isDirty && draftEdits[jobKey]?.rechargedExpenses !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                          fontSize: "12px",
                                                          outline: "none",
                                                          background: "#ffffff",
                                                          textAlign: "right",
                                                          boxSizing: "border-box"
                                                        }}
                                                      />
                                                    </div>
                                                  )}
                                                </div>
                                              );
                                            })()}

                                            {/* Link to external Google Sheet (Confirmed & Pipeline when enabled in client settings) */}
                                            {externalSheetLinkingEnabled && !job.isJobCosting && (() => {
                                              const extLinks = job.externalSheetLinks || parentRow.externalSheetLinks || null;
                                              const hasAnyExtLink = Boolean(extLinks?.revenue?.spreadsheetId || extLinks?.directCosts?.spreadsheetId);
                                              const hasSplit = String(unevenSplitVal || "").trim().toLowerCase().startsWith("[split]");
                                              const revAllowedExt = !isFieldLockedForJob(job, "revenue", false);
                                              const dcAllowedExt = !isFieldLockedForJob(job, "directCosts", false);
                                              const crmBlocksAllExt = Boolean(isJobFromCrm && !revAllowedExt && !dcAllowedExt);
                                              const extLinkDisabled = Boolean(auth?.user?.isReadOnly || crmBlocksAllExt || hasSplit || unlinkingExtKeys.has(jobKey));
                                              const extChecked = hasAnyExtLink || Boolean(externalLinkToggleByKey[jobKey]);
                                              const extDisableReason = crmBlocksAllExt
                                                ? `External sheet linking is disabled for CRM-synced jobs (${crmDisplayName})`
                                                : hasSplit
                                                  ? "External sheet linking is disabled when uneven revenue split is active"
                                                  : auth?.user?.isReadOnly
                                                    ? "Read-only session"
                                                    : "Show sync icons next to revenue and direct costs to link external Google Sheet cells";

                                              return (
                                                <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                                    <label
                                                      title={extDisableReason}
                                                      style={{
                                                        display: "inline-flex",
                                                        alignItems: "center",
                                                        gap: "6px",
                                                        fontSize: "11px",
                                                        fontWeight: "700",
                                                        color: extLinkDisabled ? "#94a3b8" : "#334155",
                                                        cursor: extLinkDisabled ? "not-allowed" : "pointer",
                                                        margin: 0,
                                                      }}
                                                    >
                                                      <input
                                                        type="checkbox"
                                                        checked={extChecked}
                                                        disabled={extLinkDisabled}
                                                        onChange={async (e) => {
                                                          const checked = e.target.checked;
                                                          if (!checked && hasAnyExtLink) {
                                                            const ok = window.confirm("Remove external Google Sheet link(s) from this job? The current numeric amounts will be kept.");
                                                            if (!ok) return;
                                                            setUnlinkingExtKeys((prev) => new Set(prev).add(jobKey));
                                                            try {
                                                              const resp = await fetch("/api/pma/external-sheet-link", {
                                                                method: "POST",
                                                                headers: { "Content-Type": "application/json" },
                                                                body: JSON.stringify({
                                                                  action: "unlink",
                                                                  clientName: jobsClient?.clientName || "",
                                                                  clientId: jobsClient?.clientId || "",
                                                                  jobUuid: job.jobUuid || parentRow.jobUuid || null,
                                                                  tabName,
                                                                  rowNum: parentRow.rowNum || job.rowNum,
                                                                  jobLabel: `${parentRow.client || job.client || ""} — ${parentRow.jobName || job.jobName || ""}`,
                                                                  fieldType: "all",
                                                                }),
                                                              });
                                                              const resData = await resp.json();
                                                              if (!resp.ok || !resData?.success) {
                                                                alert(resData?.error || "Failed to remove external sheet links.");
                                                                return;
                                                              }
                                                              setExternalLinkToggleByKey((prev) => ({ ...prev, [jobKey]: false }));
                                                              if (jobsClient?.clientId) {
                                                                outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
                                                              }
                                                              invalidateClientJobCaches();
                                                              await loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true);
                                                            } catch (err) {
                                                              alert(err?.message || "Failed to remove external sheet links.");
                                                            } finally {
                                                              setUnlinkingExtKeys((prev) => {
                                                                const next = new Set(prev);
                                                                next.delete(jobKey);
                                                                return next;
                                                              });
                                                            }
                                                            return;
                                                          }
                                                          setExternalLinkToggleByKey((prev) => ({ ...prev, [jobKey]: checked }));
                                                        }}
                                                      />
                                                      Link to external sheet
                                                    </label>
                                                    {hasAnyExtLink && (
                                                      <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: "600" }}>
                                                        Synced with Google Sheet
                                                      </span>
                                                    )}
                                                  </div>
                                                </div>
                                              );
                                            })()}

                                            {/* Uneven Revenue Split */}
                                            {(splitEnabled || String(unevenSplitVal).toLowerCase().startsWith("[split]")) && (() => {
                                              const extLinksForSplit = job.externalSheetLinks || parentRow.externalSheetLinks || null;
                                              const hasAnyExtLinkForSplit = Boolean(extLinksForSplit?.revenue?.spreadsheetId || extLinksForSplit?.directCosts?.spreadsheetId);
                                              const isRevSplitLocked = typeof isFieldLockedForJob === "function" ? isFieldLockedForJob(job, "revenue", isCrmUnlocked) : isJobLocked;
                                              const splitBtnDisabled = Boolean(isRevSplitLocked || hasAnyExtLinkForSplit);
                                              return (
                                                <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "8px 10px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                    <div>
                                                      <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155" }}>Revenue split</div>
                                                      <div style={{ fontSize: "11px", color: "#64748b" }}>
                                                        {isRetainer
                                                          ? "Even monthly (Retainer)"
                                                          : String(unevenSplitVal).toLowerCase().startsWith("[split]")
                                                            ? "Custom uneven split active"
                                                            : "Even monthly distribution"}
                                                      </div>
                                                    </div>
                                                    {!isRetainer && (
                                                      <button
                                                        type="button"
                                                        disabled={splitBtnDisabled}
                                                        title={isRevSplitLocked ? lockTooltip : (hasAnyExtLinkForSplit ? "Remove external Google Sheet links before configuring an uneven split" : undefined)}
                                                        onClick={() => {
                                                          if (splitBtnDisabled) return;
                                                          const currentDraft = draftEdits[jobKey] || {};
                                                          const mergedJobRow = {
                                                            ...parentRow,
                                                            ...currentDraft,
                                                            startDate: currentDraft.startDate !== undefined ? currentDraft.startDate : parentRow.startDate,
                                                            endDate: currentDraft.endDate !== undefined ? currentDraft.endDate : parentRow.endDate,
                                                            revenue: currentDraft.revenue !== undefined ? currentDraft.revenue : parentRow.revenue,
                                                            client: currentDraft.client !== undefined ? currentDraft.client : parentRow.client,
                                                            jobName: currentDraft.jobName !== undefined ? currentDraft.jobName : parentRow.jobName,
                                                            hasDraftDates: Boolean(currentDraft.startDate !== undefined || currentDraft.endDate !== undefined),
                                                            hasDraftRevenue: Boolean(currentDraft.revenue !== undefined),
                                                            jobKey
                                                          };
                                                          setJobsEditSplit({ jobRow: mergedJobRow, tabName, crmOverride: isCrmUnlocked });
                                                        }}
                                                        style={{
                                                          padding: "4px 9px",
                                                          borderRadius: "5px",
                                                          border: "1px solid #cbd5e1",
                                                          background: splitBtnDisabled ? "#f1f5f9" : (String(unevenSplitVal).toLowerCase().startsWith("[split]") ? "#0284c7" : "#ffffff"),
                                                          color: splitBtnDisabled ? "#94a3b8" : (String(unevenSplitVal).toLowerCase().startsWith("[split]") ? "#ffffff" : "#0284c7"),
                                                          fontSize: "11px",
                                                          fontWeight: "600",
                                                          cursor: splitBtnDisabled ? "not-allowed" : "pointer"
                                                        }}
                                                      >
                                                        Configure split
                                                      </button>
                                                    )}
                                                  </div>
                                                </div>
                                              );
                                            })()}

                                            {/* Job costing breakdown (Confirmed & Pipeline when client uses Job Costing) */}
                                            {effectiveIsJobCosting && jcInfo && (() => {
                                              const {
                                                fixedVariableVal,
                                                contractorCostsVal,
                                                externalCostsVal,
                                                propSuccFeePctVal,
                                                propSuccFeeRecVal,
                                                jcTotals,
                                              } = jcInfo;
                                              const existingFeePctNum = parseFloat(String(propSuccFeePctVal ?? "").replace(/[%,\s]/g, "")) || 0;
                                              const showLegacyPropSuccFee = !effectiveCommissionsEnabled || existingFeePctNum > 0;
                                              const jcLocked = (key) => isFieldLockedForJob(job, key, isCrmUnlocked);
                                              const getJcTitle = (locked) => (
                                                locked
                                                  ? (auth?.user?.isReadOnly
                                                    ? "Read-only session"
                                                    : `Locked — syncing with ${crmDisplayName}${canOverrideCrm ? ". Click unlock to edit." : ""}`)
                                                  : undefined
                                              );
                                              return (
                                                <div style={{ gridColumn: "span 2", marginTop: "4px", padding: "10px 12px", background: "#f8fafc", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                                                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", gap: "8px", flexWrap: "wrap" }}>
                                                    <div style={{ fontSize: "11px", fontWeight: "700", color: "#334155" }}>Job costing breakdown</div>
                                                    <div style={{ fontSize: "11px", fontWeight: "700", color: "#0f172a" }}>
                                                      Total direct costs (excl. VAT): {jcTotals.totalDcFormatted}
                                                    </div>
                                                  </div>
                                                  <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
                                                    <div>
                                                      <label style={{ display: "block", fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Fixed or variable</label>
                                                      <select
                                                        value={fixedVariableVal || "Fixed"}
                                                        disabled={jcLocked("fixedVariable")}
                                                        title={getJcTitle(jcLocked("fixedVariable"))}
                                                        onChange={(e) => handleDraftFieldChange(job, "fixedVariable", e.target.value)}
                                                        style={{
                                                          width: "100%",
                                                          padding: "4px 6px",
                                                          borderRadius: "4px",
                                                          border: draftEdits[jobKey]?.fixedVariable !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                          fontSize: "12px",
                                                          color: jcLocked("fixedVariable") ? "#64748b" : "#1e293b",
                                                          background: jcLocked("fixedVariable") ? "#f8fafc" : "#ffffff",
                                                          cursor: jcLocked("fixedVariable") ? "not-allowed" : "pointer",
                                                          outline: "none",
                                                          boxSizing: "border-box"
                                                        }}
                                                      >
                                                        <option value="Fixed">Fixed</option>
                                                        <option value="Variable">Variable</option>
                                                      </select>
                                                    </div>
                                                    <div>
                                                      <label style={{ display: "block", fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Contractor costs (override)</label>
                                                      <input
                                                        type="text"
                                                        value={contractorCostsVal}
                                                        disabled={jcLocked("contractorCosts")}
                                                        readOnly={jcLocked("contractorCosts")}
                                                        title={getJcTitle(jcLocked("contractorCosts"))}
                                                        placeholder={`Auto (${jcTotals.equivDaysFormatted}d · ${jcTotals.equivContractorFormatted})`}
                                                        onChange={(e) => handleDraftFieldChange(job, "contractorCosts", e.target.value)}
                                                        onBlur={(e) => {
                                                          if (!jcLocked("contractorCosts") && draftEdits[jobKey]?.contractorCosts !== undefined && String(e.target.value || "").trim() !== "") {
                                                            const fmt = formatCurrency(e.target.value);
                                                            if (fmt && fmt !== draftEdits[jobKey].contractorCosts) {
                                                              handleDraftFieldChange(job, "contractorCosts", fmt);
                                                            }
                                                          }
                                                        }}
                                                        style={{
                                                          width: "100%",
                                                          padding: "4px 6px",
                                                          borderRadius: "4px",
                                                          border: draftEdits[jobKey]?.contractorCosts !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                          fontSize: "12px",
                                                          color: jcLocked("contractorCosts") ? "#64748b" : "#1e293b",
                                                          background: jcLocked("contractorCosts") ? "#f8fafc" : "#ffffff",
                                                          cursor: jcLocked("contractorCosts") ? "not-allowed" : "text",
                                                          outline: "none",
                                                          boxSizing: "border-box"
                                                        }}
                                                      />
                                                      {isConfirmed && !isRetainer && !Boolean(job.isVariableRetainerSeries || job.isVariableRetainer) && (() => {
                                                        const persistedMatch = Boolean(job?.matchContractorToBills || parentRow?.matchContractorToBills);
                                                        const effMatch = draftEdits[jobKey]?.matchContractorToBills !== undefined
                                                          ? Boolean(draftEdits[jobKey].matchContractorToBills)
                                                          : persistedMatch;
                                                        const ccDisabled = jcLocked("contractorCosts");
                                                        const curContractorNum = String(contractorCostsVal ?? "").trim() !== ""
                                                          ? (parseFloat(String(stripCurrency(contractorCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0)
                                                          : jcTotals.equivContractorCosts;
                                                        const matchTarget = computeMatchBilledContractorCostsTarget({
                                                          isConfirmed,
                                                          isRetainer,
                                                          isVariableRetainer: Boolean(job.isVariableRetainerSeries || job.isVariableRetainer),
                                                          isJobCostingStyle: true,
                                                          contractorCosts: curContractorNum,
                                                          externalCosts: jcTotals.extCostsNum,
                                                          legacyPropSuccFeeAmt: jcTotals.propSuccFeeAmt,
                                                          realAttachedBills: metrics.realCostsReceived,
                                                          isContractorCostsBlank: String(contractorCostsVal ?? "").trim() === "",
                                                          isDisabled: ccDisabled,
                                                        });
                                                        return (
                                                          <div style={{ marginTop: "4px", display: "flex", flexDirection: "column", gap: "4px" }}>
                                                            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "11px", fontWeight: "600", color: ccDisabled ? "#94a3b8" : "#334155", cursor: ccDisabled ? "not-allowed" : "pointer" }}>
                                                              <input
                                                                type="checkbox"
                                                                checked={effMatch}
                                                                disabled={ccDisabled}
                                                                onChange={(e) => {
                                                                  if (ccDisabled) return;
                                                                  handleDraftFieldChange(job, "matchContractorToBills", e.target.checked);
                                                                }}
                                                              />
                                                              Auto-match attached bills
                                                            </label>
                                                            <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                                              {!effMatch && matchTarget && !ccDisabled && (
                                                                <button
                                                                  type="button"
                                                                  onClick={() => handleDraftFieldChange(job, "contractorCosts", formatCurrency(matchTarget.targetContractorCosts))}
                                                                  title={`Set contractor costs to ${formatCurrency(matchTarget.targetContractorCosts)} so total direct costs match ${formatCurrency(matchTarget.realAttachedBills)} in attached bills`}
                                                                  style={{
                                                                    padding: "1px 6px",
                                                                    borderRadius: "5px",
                                                                    border: "1px solid #93c5fd",
                                                                    background: "#eff6ff",
                                                                    color: "#1d4ed8",
                                                                    fontSize: "10px",
                                                                    fontWeight: "600",
                                                                    cursor: "pointer",
                                                                    whiteSpace: "nowrap",
                                                                  }}
                                                                >
                                                                  Match billed ({formatCurrency(matchTarget.targetContractorCosts)})
                                                                </button>
                                                              )}
                                                              {!ccDisabled && (String(contractorCostsVal || "").trim() !== "" || effMatch) && (
                                                                <button
                                                                  type="button"
                                                                  onClick={() => {
                                                                    handleDraftFieldChange(job, "contractorCosts", "");
                                                                    if (effMatch) handleDraftFieldChange(job, "matchContractorToBills", false);
                                                                  }}
                                                                  style={{
                                                                    padding: "1px 6px",
                                                                    borderRadius: "5px",
                                                                    border: "1px solid #cbd5e1",
                                                                    background: "#ffffff",
                                                                    color: "#475569",
                                                                    fontSize: "10px",
                                                                    fontWeight: "600",
                                                                    cursor: "pointer",
                                                                    whiteSpace: "nowrap",
                                                                  }}
                                                                >
                                                                  Reset to day-rate
                                                                </button>
                                                              )}
                                                            </div>
                                                          </div>
                                                        );
                                                      })()}
                                                    </div>
                                                    <div style={!showLegacyPropSuccFee ? { gridColumn: "span 2" } : undefined}>
                                                      <label style={{ display: "block", fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>External costs</label>
                                                      <input
                                                        type="text"
                                                        value={externalCostsVal}
                                                        disabled={jcLocked("externalCosts")}
                                                        readOnly={jcLocked("externalCosts")}
                                                        title={getJcTitle(jcLocked("externalCosts"))}
                                                        placeholder="£0.00"
                                                        onChange={(e) => handleDraftFieldChange(job, "externalCosts", e.target.value)}
                                                        onBlur={(e) => {
                                                          if (!jcLocked("externalCosts") && draftEdits[jobKey]?.externalCosts !== undefined && String(e.target.value || "").trim() !== "") {
                                                            const fmt = formatCurrency(e.target.value);
                                                            if (fmt && fmt !== draftEdits[jobKey].externalCosts) {
                                                              handleDraftFieldChange(job, "externalCosts", fmt);
                                                            }
                                                          }
                                                        }}
                                                        style={{
                                                          width: "100%",
                                                          padding: "4px 6px",
                                                          borderRadius: "4px",
                                                          border: draftEdits[jobKey]?.externalCosts !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                          fontSize: "12px",
                                                          color: jcLocked("externalCosts") ? "#64748b" : "#1e293b",
                                                          background: jcLocked("externalCosts") ? "#f8fafc" : "#ffffff",
                                                          cursor: jcLocked("externalCosts") ? "not-allowed" : "text",
                                                          outline: "none",
                                                          boxSizing: "border-box"
                                                        }}
                                                      />
                                                    </div>
                                                    {showLegacyPropSuccFee && (
                                                      <>
                                                        <div>
                                                          <label style={{ display: "block", fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>% prop. success fee</label>
                                                          <input
                                                            type="text"
                                                            value={propSuccFeePctVal}
                                                            disabled={jcLocked("propSuccFeePct")}
                                                            readOnly={jcLocked("propSuccFeePct")}
                                                            title={getJcTitle(jcLocked("propSuccFeePct"))}
                                                            placeholder="0%"
                                                            onChange={(e) => handleDraftFieldChange(job, "propSuccFeePct", e.target.value)}
                                                            style={{
                                                              width: "100%",
                                                              padding: "4px 6px",
                                                              borderRadius: "4px",
                                                              border: draftEdits[jobKey]?.propSuccFeePct !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                              fontSize: "12px",
                                                              color: jcLocked("propSuccFeePct") ? "#64748b" : "#1e293b",
                                                              background: jcLocked("propSuccFeePct") ? "#f8fafc" : "#ffffff",
                                                              cursor: jcLocked("propSuccFeePct") ? "not-allowed" : "text",
                                                              outline: "none",
                                                              boxSizing: "border-box"
                                                            }}
                                                          />
                                                        </div>
                                                        <div style={{ gridColumn: "span 2" }}>
                                                          <label style={{ display: "block", fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "3px" }}>Prop. success fee rec.</label>
                                                          <input
                                                            type="text"
                                                            value={propSuccFeeRecVal}
                                                            disabled={jcLocked("propSuccFeeRec")}
                                                            readOnly={jcLocked("propSuccFeeRec")}
                                                            title={getJcTitle(jcLocked("propSuccFeeRec"))}
                                                            placeholder="Recipient name"
                                                            onChange={(e) => handleDraftFieldChange(job, "propSuccFeeRec", e.target.value)}
                                                            style={{
                                                              width: "100%",
                                                              padding: "4px 6px",
                                                              borderRadius: "4px",
                                                              border: draftEdits[jobKey]?.propSuccFeeRec !== undefined ? "1px solid #f59e0b" : "1px solid #cbd5e1",
                                                              fontSize: "12px",
                                                              color: jcLocked("propSuccFeeRec") ? "#64748b" : "#1e293b",
                                                              background: jcLocked("propSuccFeeRec") ? "#f8fafc" : "#ffffff",
                                                              cursor: jcLocked("propSuccFeeRec") ? "not-allowed" : "text",
                                                              outline: "none",
                                                              boxSizing: "border-box"
                                                            }}
                                                          />
                                                          {jcTotals.propSuccFeeAmt > 0 && (
                                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "3px" }}>
                                                              Fee: {jcTotals.propSuccFeeAmtFormatted}
                                                            </div>
                                                          )}
                                                        </div>
                                                      </>
                                                    )}
                                                  </div>
                                                </div>
                                              );
                                            })()}
                                          </div>
                                        </div>

                                        {/* Card 2: Invoices */}
                                        {(() => {
                                          const invoiceItems = groupSlotItemsForDisplay(getJobInvoiceItems(effectiveJobForDisplay, isRetainer), "invoice");
                                          return (
                                            <div
                                              id={`pma-job-card-${jobKey}-invoices`}
                                              style={{
                                                background: "#ffffff",
                                                borderRadius: "8px",
                                                border: "1px solid #e2e8f0",
                                                padding: "14px 16px",
                                                boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                display: "flex",
                                                flexDirection: "column"
                                              }}
                                            >
                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                                                <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                                  Invoices ({invoiceItems.length})
                                                </div>
                                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                                  {isConfirmed && (metrics.revenue > 0 || metrics.rechargedExpenses > 0) && (
                                                    metrics.leftToInvoice > 0 ? (
                                                      <span
                                                        style={{
                                                          fontSize: "11px",
                                                          padding: "3px 9px",
                                                          borderRadius: "12px",
                                                          fontWeight: "600",
                                                          background: "#fef3c7",
                                                          color: "#92400e",
                                                          border: "1px solid #fde68a",
                                                          display: "inline-flex",
                                                          alignItems: "center",
                                                          gap: "4px"
                                                        }}
                                                        title={
                                                          isRetainer
                                                            ? `Prior month unbilled revenue: ${formatCurrency(metrics.leftToInvoice)} (${metrics.priorMonthsUninvoicedCount} prior month${metrics.priorMonthsUninvoicedCount === 1 ? "" : "s"} uninvoiced) · Real invoiced to date: ${formatCurrency(metrics.realInvoiced)}`
                                                            : `${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · Real invoiced: ${formatCurrency(metrics.realInvoiced)} · Left to invoice: ${formatCurrency(metrics.leftToInvoice)}${metrics.draftInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.draftInvoiced)} in draft invoices` : ""}${metrics.placeholderInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderInvoiced)} in gap placeholders` : ""}`
                                                        }
                                                      >
                                                        <span>⚠️</span> Left to invoice: {formatCurrency(metrics.leftToInvoice)}
                                                      </span>
                                                    ) : (
                                                      !isRetainer && (
                                                        <span
                                                          style={{
                                                            fontSize: "11px",
                                                            padding: "3px 9px",
                                                            borderRadius: "12px",
                                                            fontWeight: "600",
                                                            background: "#dcfce7",
                                                            color: "#166534",
                                                            border: "1px solid #bbf7d0",
                                                            display: "inline-flex",
                                                            alignItems: "center",
                                                            gap: "4px"
                                                          }}
                                                          title={`${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · 100% invoiced (${formatCurrency(metrics.realInvoiced)})`}
                                                        >
                                                          <span>✓</span> Fully invoiced
                                                        </span>
                                                      )
                                                    )
                                                  )}
                                                  {isConfirmed && hasAccountingIntegration && !auth?.user?.isReadOnly && (
                                                    <button
                                                      type="button"
                                                      onClick={() => setAssignModalConfig({ itemType: "invoice", job: effectiveJobForDisplay, metrics, isRetainer })}
                                                      style={{
                                                        padding: "3px 9px",
                                                        borderRadius: "5px",
                                                        border: "1px solid #bfdbfe",
                                                        background: "#eff6ff",
                                                        color: "#1d4ed8",
                                                        fontSize: "11px",
                                                        fontWeight: "600",
                                                        cursor: "pointer",
                                                      }}
                                                    >
                                                      Assign invoice
                                                    </button>
                                                  )}
                                                </div>
                                              </div>

                                              <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "380px", overflowY: "auto", paddingRight: "4px" }}>
                                                {invoiceItems.length === 0 ? (
                                                  <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic", padding: "8px 0" }}>
                                                    No invoices found.
                                                  </div>
                                                ) : (
                                                  invoiceItems.map((item) => {
                                                    if (item.isComposite) {
                                                      return (
                                                        <div
                                                          key={item.id}
                                                          onClick={() => {
                                                            const targetSlotItem = item.balanceTranche || item.receivedTranches[0] || item;
                                                            setInvoicesEditSlot({
                                                              rowNum: targetSlotItem.rowNum,
                                                              slotNum: targetSlotItem.slotNum,
                                                              slot: targetSlotItem.slot,
                                                              jobClient: targetSlotItem.row?.client || parentRow.client || job.client,
                                                              jobName: targetSlotItem.row?.jobName || parentRow.jobName || job.jobName,
                                                              slotLabel: item.label,
                                                              tabName: item.row?.tabName || parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
                                                              job,
                                                            });
                                                          }}
                                                          style={{
                                                            padding: "9px 12px",
                                                            borderRadius: "7px",
                                                            border: "1px solid #bfdbfe",
                                                            background: "#ffffff",
                                                            cursor: "pointer",
                                                            transition: "all 0.15s ease",
                                                            boxSizing: "border-box",
                                                            maxWidth: "100%",
                                                            overflow: "hidden",
                                                            flexShrink: 0,
                                                            display: "flex",
                                                            flexDirection: "column",
                                                            gap: "5px"
                                                          }}
                                                          title="Part-paid invoice. Click to view or edit balance payment terms."
                                                          onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                                          onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#bfdbfe"; e.currentTarget.style.background = "#ffffff"; }}
                                                        >
                                                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                                                #{item.slot.ref}
                                                              </span>
                                                              <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: item.isFullyPaid ? "#dcfce7" : "#eff6ff", color: item.isFullyPaid ? "#166534" : "#1d4ed8", border: item.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe" }}>
                                                                {item.isFullyPaid ? `Paid in full (${item.receivedTranches.length} payments)` : `Part-paid (${item.percentPaid.toFixed(1)}%)`}
                                                              </span>
                                                              {hasAccountingIntegration && item.slot.ref && (
                                                                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                                                  <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                                  <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                                                </svg>
                                                              )}
                                                              {isRetainer && item.row && (
                                                                <span style={{ fontSize: "10px", color: "#64748b" }}>
                                                                  ({getRetainerRowMonthLabel(item.row, 0, effectiveJobForDisplay)})
                                                                </span>
                                                              )}
                                                            </div>
                                                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                                              Total: {formatCurrency(item.totalAmount)}
                                                            </div>
                                                          </div>

                                                          <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                                            <div
                                                              style={{
                                                                width: `${Math.min(100, Math.max(0, item.percentPaid))}%`,
                                                                height: "100%",
                                                                background: "#10b981",
                                                                borderRadius: "2px",
                                                              }}
                                                            />
                                                          </div>

                                                          {item.isFullyPaid ? (
                                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                                              {item.receivedTranches.map((t, tIdx) => (
                                                                <div key={tIdx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                  <span style={{ color: "#166534", fontWeight: "600" }}>
                                                                    ✓ Payment {tIdx + 1}: {formatCurrency(parseFloat(stripCurrency(t.slot?.amount)) || 0)}
                                                                  </span>
                                                                  <span style={{ color: "#64748b" }}>
                                                                    {t.slot?.sentDate ? `Sent: ${t.slot.sentDate}` : ""}
                                                                    {t.slot?.daysToPay ? ` · Paid: ${t.slot.daysToPay}d` : ""}
                                                                  </span>
                                                                </div>
                                                              ))}
                                                            </div>
                                                          ) : (
                                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                <span style={{ color: "#166534", fontWeight: "600" }}>
                                                                  ✓ {formatCurrency(item.receivedAmount)} received
                                                                </span>
                                                                <span style={{ color: "#64748b" }}>
                                                                  {item.receivedTranches[0]?.slot?.sentDate ? `Sent: ${item.receivedTranches[0].slot.sentDate}` : ""}
                                                                  {item.receivedTranches[0]?.slot?.daysToPay ? ` · Paid: ${item.receivedTranches[0].slot.daysToPay}d` : ""}
                                                                </span>
                                                              </div>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                <span style={{ color: "#b45309", fontWeight: "600" }}>
                                                                  ⏳ {formatCurrency(item.balanceAmount)} balance
                                                                </span>
                                                                <span style={{ color: "#64748b" }}>
                                                                  {item.balanceTranche?.slot?.sentDate && calculatePaymentDate(item.balanceTranche.slot.sentDate, item.balanceTranche.slot.daysToPay || 30) ? (
                                                                    `Due: ${calculatePaymentDate(item.balanceTranche.slot.sentDate, item.balanceTranche.slot.daysToPay || 30)} (${item.balanceTranche.slot.daysToPay || 30}d)`
                                                                  ) : (
                                                                    item.balanceTranche ? `${item.balanceTranche.slot?.daysToPay || 30} days` : "Fully paid"
                                                                  )}
                                                                </span>
                                                              </div>
                                                            </div>
                                                          )}
                                                        </div>
                                                      );
                                                    }

                                                    const slot = item.slot;
                                                    const isPendingPlaceholder = Boolean(item.row?.isOptimisticPlaceholder || item.rowNum < 0);
                                                    const hasData = Boolean((slot.ref && String(slot.ref).trim() !== "") || (slot.amount && String(slot.amount).trim() !== ""));
                                                    const isPlaceholder = isPlaceholderInvoice(slot.ref, slot.status);
                                                    const pillStyle = getStatusPill(slot.status);
                                                    const isPaid = String(slot.status || "").trim().toLowerCase() === "paid";
                                                    const isInvoiceMatched = Boolean(searchQuery.trim() && (searchScope === "all" || searchScope === "invoices") && (textMatchesQuery(slot.ref, searchQuery) || textMatchesQuery(slot.note, searchQuery) || textMatchesQuery(slot.status, searchQuery)));
                                                    return (
                                                      <div
                                                        key={item.id}
                                                        onClick={isPendingPlaceholder ? undefined : () => {
                                                          setInvoicesEditSlot({
                                                            rowNum: item.rowNum,
                                                            slotNum: item.slotNum,
                                                            slot,
                                                            jobClient: item.row.client || parentRow.client || job.client,
                                                            jobName: item.row.jobName || parentRow.jobName || job.jobName,
                                                            slotLabel: slot.ref ? `#${slot.ref}` : (isPlaceholder ? "Placeholder" : (isAdmin ? `Slot ${item.slotNum}` : `Invoice ${item.slotNum}`)),
                                                            tabName: item.row.tabName || parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
                                                            job,
                                                          });
                                                        }}
                                                        style={{
                                                          padding: "9px 12px",
                                                          borderRadius: "7px",
                                                          border: isInvoiceMatched ? "1px solid #fde047" : (isPendingPlaceholder ? "1px dashed #93c5fd" : "1px solid #e2e8f0"),
                                                          background: isInvoiceMatched ? "#fefce8" : (isPendingPlaceholder ? "#f8fafc" : "#ffffff"),
                                                          cursor: isPendingPlaceholder ? "default" : "pointer",
                                                          transition: "all 0.15s ease",
                                                          boxSizing: "border-box",
                                                          maxWidth: "100%",
                                                          overflow: "hidden",
                                                          flexShrink: 0,
                                                          display: "flex",
                                                          flexDirection: "column",
                                                          gap: "5px",
                                                          boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                                        }}
                                                        title={
                                                          isPendingPlaceholder
                                                            ? (isSaving ? "Syncing retainer schedule in background..." : "Save job changes before editing this placeholder")
                                                            : (hasAccountingIntegration && !isPlaceholder && slot.ref && String(slot.ref).trim() !== ""
                                                              ? (isConfirmed
                                                                ? "Synced from accounting software. Click to view or edit days to pay or recharged expenses."
                                                                : "Synced from accounting software. Click to view or edit days to pay.")
                                                              : "Click to edit invoice")
                                                        }
                                                        onMouseEnter={(e) => { if (!isPendingPlaceholder) { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; } }}
                                                        onMouseLeave={(e) => { if (!isPendingPlaceholder) { e.currentTarget.style.borderColor = isInvoiceMatched ? "#fde047" : "#e2e8f0"; e.currentTarget.style.background = isInvoiceMatched ? "#fefce8" : "#ffffff"; } }}
                                                      >
                                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                            {isPlaceholder ? (
                                                              <PlaceholderPill isAuto={isAutoPlaceholder(slot.ref)} size="sm" />
                                                            ) : slot.ref ? (
                                                              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                                                #<HighlightText text={slot.ref} query={searchQuery} />
                                                              </span>
                                                            ) : (
                                                              <span style={{ fontSize: "12px", fontWeight: "600", color: "#475569" }}>
                                                                Invoice
                                                              </span>
                                                            )}

                                                            {isPendingPlaceholder && (
                                                              <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" }}>
                                                                {isSaving ? "Syncing..." : "Preview"}
                                                              </span>
                                                            )}

                                                            {hasData && slot.status && (
                                                              <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", ...pillStyle }}>
                                                                <HighlightText text={slot.status} query={searchQuery} />
                                                              </span>
                                                            )}

                                                            {hasAccountingIntegration && !isPlaceholder && slot.ref && String(slot.ref).trim() !== "" && (
                                                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                                              </svg>
                                                            )}

                                                            {!isPendingPlaceholder && (
                                                              <NoteIndicatorButton
                                                                size="sm"
                                                                note={slot.note || ""}
                                                                onClick={() => openSlotNoteModal({ item, type: "invoice", job })}
                                                                title={slot.note ? `Invoice note: ${slot.note}` : "Add note to invoice"}
                                                              />
                                                            )}

                                                            {isRetainer && item.row && (
                                                              <span style={{ fontSize: "10px", color: "#64748b" }}>
                                                                ({getRetainerRowMonthLabel(item.row, 0, effectiveJobForDisplay)})
                                                              </span>
                                                            )}
                                                          </div>

                                                          <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                                            {formatCurrency(slot.amount)}
                                                          </span>
                                                        </div>

                                                        {isConfirmed && (parseFloat(String(slot.ofWhichRechgd || "0").replace(/[£$€,\s]/g, "")) || 0) > 0 && (
                                                          <div style={{ fontSize: "10px", fontWeight: "600", color: "#0369a1" }}>
                                                            incl. {formatCurrency(slot.ofWhichRechgd)} recharged
                                                            {slot.costMonth
                                                              ? ` (${String(slot.costMonth).trim().startsWith("[Split]") ? "split" : slot.costMonth})`
                                                              : ""}
                                                          </div>
                                                        )}

                                                        {/* Progress bar (100% green if Paid) */}
                                                        {isPaid && (
                                                          <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                                            <div style={{ width: "100%", height: "100%", background: "#10b981", borderRadius: "2px" }} />
                                                          </div>
                                                        )}

                                                        {hasData && (
                                                          isPaid ? (
                                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                                              <span style={{ color: "#166534", fontWeight: 600 }}>
                                                                ✓ {formatCurrency(slot.amount)} paid
                                                              </span>
                                                              <span style={{ color: "#64748b" }}>
                                                                {slot.sentDate ? <span>Sent: <HighlightText text={toSheetDateFormat(slot.sentDate)} query={searchQuery} /></span> : ""}
                                                                {slot.daysToPay ? ` · Paid: ${slot.daysToPay}d` : ""}
                                                              </span>
                                                            </div>
                                                          ) : (
                                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                                              <span style={{ color: "#b45309", fontWeight: 600 }}>
                                                                {calculatePaymentDate(slot.sentDate, slot.daysToPay || 30) ? (
                                                                  `Due: ${calculatePaymentDate(slot.sentDate, slot.daysToPay || 30)}`
                                                                ) : (
                                                                  `Expected in ${slot.daysToPay || 30}d`
                                                                )}
                                                              </span>
                                                              <span style={{ color: "#64748b" }}>
                                                                {slot.sentDate ? <span>Sent: <HighlightText text={toSheetDateFormat(slot.sentDate)} query={searchQuery} /> ({slot.daysToPay || 30}d)</span> : `Terms: ${slot.daysToPay || 30}d`}
                                                              </span>
                                                            </div>
                                                          )
                                                        )}

                                                        {slot.note && isInvoiceMatched && textMatchesQuery(slot.note, searchQuery) && (
                                                          <div style={{ fontSize: "10px", color: "#a16207", marginTop: "2px" }}>
                                                            Note: <HighlightText text={slot.note} query={searchQuery} />
                                                          </div>
                                                        )}
                                                      </div>
                                                    );
                                                  })
                                                )}
                                                <button
                                                  type="button"
                                                  onClick={() => handleAddNewInvoicePlaceholder(job)}
                                                  style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    justifyContent: "center",
                                                    gap: "6px",
                                                    padding: "8px 12px",
                                                    borderRadius: "6px",
                                                    border: "1px dashed #cbd5e1",
                                                    background: "#f8fafc",
                                                    color: "#475569",
                                                    fontSize: "12px",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    transition: "all 0.15s ease",
                                                    marginTop: "2px"
                                                  }}
                                                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#94a3b8"; e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.color = "#0f172a"; }}
                                                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#cbd5e1"; e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.color = "#475569"; }}
                                                >
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                    <line x1="12" y1="5" x2="12" y2="19" />
                                                    <line x1="5" y1="12" x2="19" y2="12" />
                                                  </svg>
                                                  Add new
                                                </button>
                                              </div>
                                            </div>
                                          );
                                        })()}

                                        {/* Card 3: Direct Costs / Expenses */}
                                        {(() => {
                                          const expenseItems = groupSlotItemsForDisplay(getJobExpenseItems(job, isRetainer), "expense");
                                          return (
                                            <div
                                              id={`pma-job-card-${jobKey}-expenses`}
                                              style={{
                                                background: "#ffffff",
                                                borderRadius: "8px",
                                                border: "1px solid #e2e8f0",
                                                padding: "14px 16px",
                                                boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                                display: "flex",
                                                flexDirection: "column"
                                              }}
                                            >
                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "12px", borderBottom: "1px solid #f1f5f9", paddingBottom: "6px", gap: "8px", flexWrap: "wrap" }}>
                                                <div style={{ fontSize: "12px", fontWeight: "700", color: "#0f172a", textTransform: "uppercase", letterSpacing: "0.03em" }}>
                                                  Direct Costs ({expenseItems.length})
                                                </div>
                                                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                                  {isConfirmed && metrics.directCosts > 0 && (
                                                    metrics.costsLeftToReceive > 0 ? (
                                                      <span
                                                        style={{
                                                          fontSize: "11px",
                                                          padding: "3px 9px",
                                                          borderRadius: "12px",
                                                          fontWeight: "600",
                                                          background: "#fef3c7",
                                                          color: "#92400e",
                                                          border: "1px solid #fde68a",
                                                          display: "inline-flex",
                                                          alignItems: "center",
                                                          gap: "4px"
                                                        }}
                                                        title={
                                                          isRetainer
                                                            ? `Prior month unreceived costs: ${formatCurrency(metrics.costsLeftToReceive)} (${metrics.priorMonthsUnreceivedCount} prior month${metrics.priorMonthsUnreceivedCount === 1 ? "" : "s"} unreceived) · Real costs to date: ${formatCurrency(metrics.realCostsReceived)}`
                                                            : `Costs budget: ${formatCurrency(metrics.directCosts)} · Real received: ${formatCurrency(metrics.realCostsReceived)} · Left to receive: ${formatCurrency(metrics.costsLeftToReceive)}${metrics.draftCosts > 0 ? ` · Excludes ${formatCurrency(metrics.draftCosts)} in draft costs` : ""}${metrics.placeholderCosts > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderCosts)} in gap placeholders` : ""}`
                                                        }
                                                      >
                                                        <span>⚠️</span> Left to receive: {formatCurrency(metrics.costsLeftToReceive)}
                                                      </span>
                                                    ) : (
                                                      !isRetainer && (
                                                        <span
                                                          style={{
                                                            fontSize: "11px",
                                                            padding: "3px 9px",
                                                            borderRadius: "12px",
                                                            fontWeight: "600",
                                                            background: "#dcfce7",
                                                            color: "#166534",
                                                            border: "1px solid #bbf7d0",
                                                            display: "inline-flex",
                                                            alignItems: "center",
                                                            gap: "4px"
                                                          }}
                                                          title={`Costs budget: ${formatCurrency(metrics.directCosts)} · 100% received (${formatCurrency(metrics.realCostsReceived)})`}
                                                        >
                                                          <span>✓</span> Fully received
                                                        </span>
                                                      )
                                                    )
                                                  )}
                                                  {isConfirmed && hasAccountingIntegration && !auth?.user?.isReadOnly && (
                                                    <button
                                                      type="button"
                                                      onClick={() => setAssignModalConfig({ itemType: "directCost", job: effectiveJobForDisplay, metrics, isRetainer })}
                                                      style={{
                                                        padding: "3px 9px",
                                                        borderRadius: "5px",
                                                        border: "1px solid #bfdbfe",
                                                        background: "#eff6ff",
                                                        color: "#1d4ed8",
                                                        fontSize: "11px",
                                                        fontWeight: "600",
                                                        cursor: "pointer",
                                                      }}
                                                    >
                                                      Assign direct cost
                                                    </button>
                                                  )}
                                                </div>
                                              </div>

                                              <div style={{ display: "flex", flexDirection: "column", gap: "8px", maxHeight: "380px", overflowY: "auto", paddingRight: "4px" }}>
                                                {expenseItems.length === 0 ? (
                                                  <div style={{ fontSize: "12px", color: "#94a3b8", fontStyle: "italic", padding: "8px 0" }}>
                                                    No direct costs found.
                                                  </div>
                                                ) : (
                                                  expenseItems.map((item) => {
                                                    if (item.isComposite) {
                                                      return (
                                                        <div
                                                          key={item.id}
                                                          onClick={() => {
                                                            const targetSlotItem = item.balanceTranche || item.receivedTranches[0] || item;
                                                            setDirectCostsEditSlot({
                                                              rowNum: targetSlotItem.rowNum,
                                                              slotNum: targetSlotItem.slotNum,
                                                              slot: targetSlotItem.slot,
                                                              jobName: targetSlotItem.row?.jobName || parentRow.jobName || job.jobName,
                                                              jobClient: targetSlotItem.row?.client || parentRow.client || job.client,
                                                              slotLabel: item.label,
                                                              tabName: item.row?.tabName || parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
                                                              jobUuid: parentRow.jobUuid || job.jobUuid || null,
                                                              expenseUuid: targetSlotItem.slot?.expenseUuid || null,
                                                              job,
                                                            });
                                                          }}
                                                          style={{
                                                            padding: "9px 12px",
                                                            borderRadius: "7px",
                                                            border: "1px solid #bfdbfe",
                                                            background: "#ffffff",
                                                            cursor: "pointer",
                                                            transition: "all 0.15s ease",
                                                            boxSizing: "border-box",
                                                            maxWidth: "100%",
                                                            overflow: "hidden",
                                                            flexShrink: 0,
                                                            display: "flex",
                                                            flexDirection: "column",
                                                            gap: "5px"
                                                          }}
                                                          title="Part-paid expense. Click to view or edit balance payment terms."
                                                          onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                                          onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#bfdbfe"; e.currentTarget.style.background = "#ffffff"; }}
                                                        >
                                                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                                            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                                                {item.slot.description || item.slot.transactionId || "Expense"}
                                                              </span>
                                                              <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", background: item.isFullyPaid ? "#dcfce7" : "#eff6ff", color: item.isFullyPaid ? "#166534" : "#1d4ed8", border: item.isFullyPaid ? "1px solid #bbf7d0" : "1px solid #bfdbfe" }}>
                                                                {item.isFullyPaid ? `Paid in full (${item.receivedTranches.length} payments)` : `Part-paid (${item.percentPaid.toFixed(1)}%)`}
                                                              </span>
                                                            </div>
                                                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                                              {formatCurrency(item.totalAmount)}
                                                            </div>
                                                          </div>

                                                          <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                                            <div
                                                              style={{
                                                                width: `${Math.min(100, Math.max(0, item.percentPaid))}%`,
                                                                height: "100%",
                                                                background: "#10b981",
                                                                borderRadius: "2px",
                                                              }}
                                                            />
                                                          </div>

                                                          {item.isFullyPaid ? (
                                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                                              {item.receivedTranches.map((t, tIdx) => (
                                                                <div key={tIdx} style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                  <span style={{ color: "#166534", fontWeight: "600" }}>
                                                                    ✓ Payment {tIdx + 1}: {formatCurrency(parseFloat(stripCurrency(t.slot?.amount)) || 0)}
                                                                  </span>
                                                                  <span style={{ color: "#64748b" }}>
                                                                    {t.slot?.date ? `Date: ${toSheetDateFormat(t.slot.date)}` : ""}
                                                                    {t.slot?.daysToPay ? ` · Paid: ${t.slot.daysToPay}d` : ""}
                                                                  </span>
                                                                </div>
                                                              ))}
                                                            </div>
                                                          ) : (
                                                            <div style={{ display: "flex", flexDirection: "column", gap: "2px", marginTop: "1px", fontSize: "10px", color: "#475569" }}>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                <span style={{ color: "#166534", fontWeight: "600" }}>
                                                                  ✓ {formatCurrency(item.receivedAmount)} paid
                                                                </span>
                                                                <span style={{ color: "#64748b" }}>
                                                                  {item.receivedTranches[0]?.slot?.date ? `Date: ${toSheetDateFormat(item.receivedTranches[0].slot.date)}` : ""}
                                                                  {item.receivedTranches[0]?.slot?.daysToPay ? ` · Paid: ${item.receivedTranches[0].slot.daysToPay}d` : ""}
                                                                </span>
                                                              </div>
                                                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                                                                <span style={{ color: "#b45309", fontWeight: "600" }}>
                                                                  ⏳ {formatCurrency(item.balanceAmount)} balance
                                                                </span>
                                                                <span style={{ color: "#64748b" }}>
                                                                  {item.balanceTranche?.slot?.date && calculatePaymentDate(item.balanceTranche.slot.date, item.balanceTranche.slot.daysToPay || 30) ? (
                                                                    `Due: ${calculatePaymentDate(item.balanceTranche.slot.date, item.balanceTranche.slot.daysToPay || 30)} (${item.balanceTranche.slot.daysToPay || 30}d)`
                                                                  ) : (
                                                                    item.balanceTranche ? `${item.balanceTranche.slot?.daysToPay || 30} days` : "Fully paid"
                                                                  )}
                                                                </span>
                                                              </div>
                                                            </div>
                                                          )}
                                                        </div>
                                                      );
                                                    }

                                                    const slot = item.slot;
                                                    const hasData = Boolean((slot.description && String(slot.description).trim() !== "") || (slot.amount && String(slot.amount).trim() !== ""));
                                                    const isPlaceholder = isPlaceholderExpense(slot);
                                                    const pillStyle = getStatusPill(slot.status);
                                                    const isPaid = String(slot.status || "").trim().toLowerCase() === "paid";
                                                    const isExpenseMatched = Boolean(searchQuery.trim() && (searchScope === "all" || searchScope === "expenses") && (textMatchesQuery(slot.description, searchQuery) || textMatchesQuery(slot.transactionId, searchQuery) || textMatchesQuery(slot.note, searchQuery) || textMatchesQuery(slot.status, searchQuery)));
                                                    return (
                                                      <div
                                                        key={item.id}
                                                        onClick={() => {
                                                          setDirectCostsEditSlot({
                                                            rowNum: item.rowNum,
                                                            slotNum: item.slotNum,
                                                            slot,
                                                            jobName: item.row?.jobName || parentRow.jobName || job.jobName,
                                                            jobClient: item.row?.client || parentRow.client || job.client,
                                                            slotLabel: item.label,
                                                            tabName: item.row?.tabName || parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
                                                            jobUuid: parentRow.jobUuid || job.jobUuid || null,
                                                            expenseUuid: slot?.expenseUuid || null,
                                                            job,
                                                          });
                                                        }}
                                                        style={{
                                                          padding: "9px 12px",
                                                          borderRadius: "7px",
                                                          border: isExpenseMatched ? "1px solid #fde047" : "1px solid #e2e8f0",
                                                          background: isExpenseMatched ? "#fefce8" : "#ffffff",
                                                          cursor: "pointer",
                                                          transition: "all 0.15s ease",
                                                          boxSizing: "border-box",
                                                          maxWidth: "100%",
                                                          overflow: "hidden",
                                                          flexShrink: 0,
                                                          display: "flex",
                                                          flexDirection: "column",
                                                          gap: "5px",
                                                          boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                                                        }}
                                                        title={
                                                          hasAccountingIntegration && !isPlaceholder && slot.transactionId && String(slot.transactionId).trim() !== ""
                                                            ? "Synced from accounting software. Click to view or edit days to pay."
                                                            : "Click to edit direct cost slot"
                                                        }
                                                        onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#60a5fa"; e.currentTarget.style.background = "#eff6ff"; }}
                                                        onMouseLeave={(e) => { e.currentTarget.style.borderColor = isExpenseMatched ? "#fde047" : "#e2e8f0"; e.currentTarget.style.background = isExpenseMatched ? "#fefce8" : "#ffffff"; }}
                                                      >
                                                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                                                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                            {isPlaceholder ? (
                                                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                                {slot.description && !String(slot.description).trim().toUpperCase().startsWith("PLACE") && (
                                                                  <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                                                    <HighlightText text={slot.description} query={searchQuery} />
                                                                  </span>
                                                                )}
                                                                <PlaceholderPill isAuto={isAutoPlaceholder(slot.transactionId || slot.description)} size="sm" />
                                                              </div>
                                                            ) : (
                                                              <span style={{ fontSize: "13px", fontWeight: "700", color: "#0047AB" }}>
                                                                <HighlightText text={slot.description || (slot.transactionId ? `#${slot.transactionId}` : "Expense")} query={searchQuery} />
                                                              </span>
                                                            )}

                                                            {hasData && slot.status && (
                                                              <span style={{ fontSize: "10px", padding: "1px 6px", borderRadius: "8px", fontWeight: "600", ...pillStyle }}>
                                                                <HighlightText text={slot.status} query={searchQuery} />
                                                              </span>
                                                            )}

                                                            {hasAccountingIntegration && !isPlaceholder && slot.transactionId && String(slot.transactionId).trim() !== "" && (
                                                              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#64748b" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                                                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                                              </svg>
                                                            )}

                                                            <NoteIndicatorButton
                                                              size="sm"
                                                              note={slot.note || ""}
                                                              onClick={() => openSlotNoteModal({ item, type: "expense", job })}
                                                              title={slot.note ? `Cost note: ${slot.note}` : "Add note to direct cost slot"}
                                                            />

                                                            {isRetainer && item.row && (
                                                              <span style={{ fontSize: "10px", color: "#64748b" }}>
                                                                ({getRetainerRowMonthLabel(item.row, 0, job)})
                                                              </span>
                                                            )}
                                                          </div>

                                                          <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>
                                                            {formatCurrency(slot.amount)}
                                                          </span>
                                                        </div>

                                                        {/* Progress bar (100% green if Paid) */}
                                                        {isPaid && (
                                                          <div style={{ width: "100%", height: "4px", background: "#f1f5f9", borderRadius: "2px", overflow: "hidden" }}>
                                                            <div style={{ width: "100%", height: "100%", background: "#10b981", borderRadius: "2px" }} />
                                                          </div>
                                                        )}

                                                        {hasData && (
                                                          isPaid ? (
                                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                                              <span style={{ color: "#166534", fontWeight: 600 }}>
                                                                ✓ {formatCurrency(slot.amount)} paid
                                                              </span>
                                                              <span style={{ color: "#64748b" }}>
                                                                {slot.date ? <span>Date: <HighlightText text={toSheetDateFormat(slot.date)} query={searchQuery} /></span> : ""}
                                                                {slot.daysToPay ? ` · Paid: ${slot.daysToPay}d` : ""}
                                                                {slot.vat ? ` · VAT: ${slot.vat}` : ""}
                                                              </span>
                                                            </div>
                                                          ) : (
                                                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "10px", color: "#475569" }}>
                                                              <span style={{ color: "#b45309", fontWeight: 600 }}>
                                                                {calculatePaymentDate(slot.date, slot.daysToPay || 30) ? (
                                                                  `Due: ${calculatePaymentDate(slot.date, slot.daysToPay || 30)}`
                                                                ) : (
                                                                  `Expected in ${slot.daysToPay || 30}d`
                                                                )}
                                                              </span>
                                                              <span style={{ color: "#64748b" }}>
                                                                {slot.date ? <span>Date: <HighlightText text={toSheetDateFormat(slot.date)} query={searchQuery} /> ({slot.daysToPay || 30}d)</span> : `Terms: ${slot.daysToPay || 30}d`}
                                                                {slot.vat ? ` · VAT: ${slot.vat}` : ""}
                                                              </span>
                                                            </div>
                                                          )
                                                        )}

                                                        {slot.transactionId && slot.description && isExpenseMatched && textMatchesQuery(slot.transactionId, searchQuery) && (
                                                          <div style={{ fontSize: "10px", color: "#a16207", marginTop: "1px" }}>
                                                            ID: <HighlightText text={slot.transactionId} query={searchQuery} />
                                                          </div>
                                                        )}

                                                        {slot.note && isExpenseMatched && textMatchesQuery(slot.note, searchQuery) && (
                                                          <div style={{ fontSize: "10px", color: "#a16207", marginTop: "1px" }}>
                                                            Note: <HighlightText text={slot.note} query={searchQuery} />
                                                          </div>
                                                        )}
                                                      </div>
                                                    );
                                                  })
                                                )}
                                                <button
                                                  type="button"
                                                  onClick={() => handleAddNewExpensePlaceholder(job)}
                                                  style={{
                                                    display: "flex",
                                                    alignItems: "center",
                                                    justifyContent: "center",
                                                    gap: "6px",
                                                    padding: "8px 12px",
                                                    borderRadius: "6px",
                                                    border: "1px dashed #cbd5e1",
                                                    background: "#f8fafc",
                                                    color: "#475569",
                                                    fontSize: "12px",
                                                    fontWeight: "600",
                                                    cursor: "pointer",
                                                    transition: "all 0.15s ease",
                                                    marginTop: "2px"
                                                  }}
                                                  onMouseEnter={(e) => { e.currentTarget.style.borderColor = "#94a3b8"; e.currentTarget.style.background = "#f1f5f9"; e.currentTarget.style.color = "#0f172a"; }}
                                                  onMouseLeave={(e) => { e.currentTarget.style.borderColor = "#cbd5e1"; e.currentTarget.style.background = "#f8fafc"; e.currentTarget.style.color = "#475569"; }}
                                                >
                                                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                                                    <line x1="12" y1="5" x2="12" y2="19" />
                                                    <line x1="5" y1="12" x2="19" y2="12" />
                                                  </svg>
                                                  Add new
                                                </button>
                                              </div>
                                            </div>
                                          );
                                        })()}
                                      </div>

                                      {/* Bottom Save Bar for Expanded Row */}
                                      {!auth?.user?.isReadOnly && (
                                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderTop: "1px solid #e2e8f0", paddingTop: "12px", flexWrap: "wrap", gap: "10px" }}>
                                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                          <button
                                            type="button"
                                            onClick={() => setDeletingJob({ ...job, tabName })}
                                            disabled={isSaving || isConfirming || markingAlreadyConfirmedKeys.has(jobKey) || deletingJobKeys.has(jobKey)}
                                            style={{
                                              background: "#ffffff",
                                              border: "1px solid #fecaca",
                                              color: "#dc2626",
                                              padding: "6px 12px",
                                              borderRadius: "6px",
                                              fontSize: "12px",
                                              fontWeight: "600",
                                              cursor: "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "5px",
                                              transition: "all 0.15s ease"
                                            }}
                                            onMouseEnter={(e) => { e.currentTarget.style.background = "#fef2f2"; }}
                                            onMouseLeave={(e) => { e.currentTarget.style.background = "#ffffff"; }}
                                            title="Delete job entirely"
                                          >
                                            <span>🗑️ Delete job</span>
                                          </button>

                                          {/* Mark job as already confirmed (Pipeline only) - sits next to Delete job */}
                                          {!isConfirmed && (!isJobFromCrm || isCrmUnlocked) && (
                                            <button
                                              type="button"
                                              onClick={() => handleMarkAlreadyConfirmed(job)}
                                              disabled={isSaving || isConfirming || markingAlreadyConfirmedKeys.has(jobKey) || deletingJobKeys.has(jobKey)}
                                              style={{
                                                background: "#f0f7ff",
                                                border: "1px solid #bae6fd",
                                                color: "#0369a1",
                                                padding: "6px 12px",
                                                borderRadius: "6px",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: markingAlreadyConfirmedKeys.has(jobKey) ? "wait" : "pointer",
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "6px",
                                                opacity: markingAlreadyConfirmedKeys.has(jobKey) ? 0.7 : 1,
                                                transition: "all 0.15s ease"
                                              }}
                                              onMouseEnter={(e) => { e.currentTarget.style.background = "#e0f2fe"; }}
                                              onMouseLeave={(e) => { e.currentTarget.style.background = "#f0f7ff"; }}
                                              title={isAdmin ? "Sets likelihood to 100% and puts Yes into 'Copied to confirmed tab' column" : "Marks pipeline opportunity as won (100% likelihood) and promotes to Confirmed jobs"}
                                            >
                                              {markingAlreadyConfirmedKeys.has(jobKey) ? <Spinner size={12} color="#0369a1" /> : null}
                                              <span>{markingAlreadyConfirmedKeys.has(jobKey) ? "Marking..." : "Mark job as already confirmed"}</span>
                                            </button>
                                          )}

                                          {/* Commissions button */}
                                          {(jobDealTarget?.jobId || jobDealTarget?.retainerSeriesId) && (
                                            <button
                                              type="button"
                                              onClick={() => setCommissionsModalDeal?.(jobDealTarget)}
                                              style={{
                                                background: "#eef2ff",
                                                border: "1px solid #c7d2fe",
                                                color: "#3730a3",
                                                padding: "6px 12px",
                                                borderRadius: "6px",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: "pointer",
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "5px",
                                              }}
                                              title="Manage commissions attached to this job"
                                            >
                                              <span>
                                                {commissionsAgreementsCount > 0
                                                  ? `Commissions (${commissionsAgreementsCount} · ${formatCurrency(commissionsSummary?.totalUnweightedCommission || 0)})`
                                                  : "Add commission"}
                                              </span>
                                            </button>
                                          )}

                                          {/* Duplicate job button */}
                                          <button
                                            type="button"
                                            onClick={() => handleDuplicateJobClick(job)}
                                            disabled={isSaving || isConfirming || deletingJobKeys.has(jobKey)}
                                            style={{
                                              background: "#ffffff",
                                              border: "1px solid #cbd5e1",
                                              color: "#334155",
                                              padding: "6px 12px",
                                              borderRadius: "6px",
                                              fontSize: "12px",
                                              fontWeight: "600",
                                              cursor: isSaving || isConfirming || deletingJobKeys.has(jobKey) ? "not-allowed" : "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "5px",
                                              transition: "all 0.15s ease"
                                            }}
                                            onMouseEnter={(e) => { e.currentTarget.style.background = "#f8fafc"; }}
                                            onMouseLeave={(e) => { e.currentTarget.style.background = "#ffffff"; }}
                                            title="Create a new job based on the details in this job"
                                          >
                                            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                                            </svg>
                                            <span>Duplicate job</span>
                                          </button>

                                          {/* Add renewal in pipeline (Retainers only) */}
                                          {isRetainer && (() => {
                                            const hasNoEndDate = Boolean(!endDateVal || isNoEndDateSentinel(endDateVal));
                                            return (
                                              <button
                                                type="button"
                                                onClick={hasNoEndDate ? undefined : () => handleRenewalJobClick(job)}
                                                disabled={isSaving || isConfirming || deletingJobKeys.has(jobKey) || hasNoEndDate}
                                                style={{
                                                  background: hasNoEndDate ? "#f8fafc" : "#ffffff",
                                                  border: `1px solid ${hasNoEndDate ? "#e2e8f0" : "#cbd5e1"}`,
                                                  color: hasNoEndDate ? "#94a3b8" : "#334155",
                                                  padding: "6px 12px",
                                                  borderRadius: "6px",
                                                  fontSize: "12px",
                                                  fontWeight: "600",
                                                  cursor: hasNoEndDate ? "not-allowed" : (isSaving || isConfirming || deletingJobKeys.has(jobKey) ? "not-allowed" : "pointer"),
                                                  display: "inline-flex",
                                                  alignItems: "center",
                                                  gap: "5px",
                                                  opacity: hasNoEndDate ? 0.7 : 1,
                                                  transition: "all 0.15s ease"
                                                }}
                                                onMouseEnter={(e) => { if (!hasNoEndDate) e.currentTarget.style.background = "#f8fafc"; }}
                                                onMouseLeave={(e) => { if (!hasNoEndDate) e.currentTarget.style.background = "#ffffff"; }}
                                                title={hasNoEndDate ? "Pipeline renewals can only be created for jobs that have an end date" : "Create a new pipeline job for a potential contract renewal"}
                                              >
                                                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                                  <path d="M21.5 2v6h-6M21.34 15.57a10 10 0 1 1-.57-8.38l5.67-5.67" />
                                                </svg>
                                                <span>Add renewal in pipeline</span>
                                              </button>
                                            );
                                          })()}
                                        </div>

                                        <div style={{ display: "flex", gap: "10px", alignItems: "center", flexWrap: "wrap" }}>
                                          <div style={{ fontSize: "12px", color: isDirty ? "#b45309" : "#64748b", fontWeight: isDirty ? "600" : "400" }}>
                                            {isDirty ? "⚠️ Unsaved changes to this job." : "✓ All job details saved"}
                                          </div>

                                          {/* Confirm / Unconfirm Button */}
                                          {isConfirmed ? (() => {
                                            const hasActuals = jobHasActualInvoicesOrExpenses(job);
                                            const isUnconfirmDisabled = Boolean(hasActuals || isJobLocked);
                                            return (
                                              <div style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                                                <button
                                                  type="button"
                                                  onClick={() => !isUnconfirmDisabled && handleUnconfirmJob(job, draftEdits[jobKey]?.likelihood)}
                                                  disabled={isSaving || isConfirming || isUnconfirmDisabled}
                                                  style={{
                                                    background: isUnconfirmDisabled ? "#f1f5f9" : "#fffbeb",
                                                    border: `1px solid ${isUnconfirmDisabled ? "#cbd5e1" : "#f59e0b"}`,
                                                    color: isUnconfirmDisabled ? "#94a3b8" : "#b45309",
                                                    padding: "6px 14px",
                                                    borderRadius: "6px",
                                                    fontSize: "12px",
                                                    fontWeight: "600",
                                                    cursor: isUnconfirmDisabled ? "not-allowed" : (isConfirming ? "wait" : "pointer"),
                                                    display: "inline-flex",
                                                    alignItems: "center",
                                                    gap: "6px",
                                                    opacity: isConfirming ? 0.7 : 1
                                                  }}
                                                  title={
                                                    hasActuals
                                                      ? "Cannot unconfirm a job that has actual invoices or expenses assigned to it. Reassign or remove them before moving this job back to the pipeline."
                                                      : isJobLocked
                                                        ? lockTooltip
                                                        : "Move job from confirmed back to pipeline"
                                                  }
                                                >
                                                  {isConfirming ? <Spinner size={12} color="#b45309" /> : null}
                                                  <span>{isConfirming ? "Unconfirming..." : "Unconfirm job"}</span>
                                                </button>
                                                {hasActuals && (
                                                  <span style={{ fontSize: "10.5px", color: "#64748b", maxWidth: "260px", lineHeight: "1.25" }}>
                                                    Cannot be unconfirmed while actual invoices or expenses are assigned.
                                                  </span>
                                                )}
                                              </div>
                                            );
                                          })() : (isJobFromCrm && !isCrmUnlocked) ? null : (
                                            <button
                                              type="button"
                                              onClick={() => handleConfirmJob(job)}
                                              disabled={isSaving || isConfirming}
                                              style={{
                                                background: "#16a34a",
                                                border: "none",
                                                color: "#ffffff",
                                                padding: "6px 14px",
                                                borderRadius: "6px",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: isConfirming ? "wait" : "pointer",
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "6px",
                                                opacity: isConfirming ? 0.7 : 1,
                                                boxShadow: "0 1px 2px rgba(0, 0, 0, 0.05)"
                                              }}
                                              title="Mark job as 100% confirmed and move to Confirmed"
                                            >
                                              {isConfirming ? <Spinner size={12} color="#ffffff" /> : null}
                                              <span>{isConfirming ? "Confirming..." : "Confirm job"}</span>
                                            </button>
                                          )}

                                          {isDirty && (
                                            <button
                                              type="button"
                                              onClick={() => handleDiscardChanges(job)}
                                              disabled={isSaving || isConfirming}
                                              style={{
                                                padding: "6px 14px",
                                                borderRadius: "6px",
                                                border: "1px solid #cbd5e1",
                                                background: "#ffffff",
                                                color: "#475569",
                                                fontSize: "12px",
                                                fontWeight: "600",
                                                cursor: isSaving || isConfirming ? "not-allowed" : "pointer"
                                              }}
                                            >
                                              Discard Changes
                                            </button>
                                          )}
                                          <button
                                            type="button"
                                            onClick={() => handleSaveJob(job)}
                                            disabled={!isDirty || isSaving || isConfirming}
                                            style={{
                                              padding: "6px 16px",
                                              borderRadius: "6px",
                                              border: "none",
                                              background: isDirty && !isSaving && !isConfirming ? "#16a34a" : "#cbd5e1",
                                              color: "#ffffff",
                                              fontSize: "12px",
                                              fontWeight: "600",
                                              cursor: !isDirty || isSaving || isConfirming ? "not-allowed" : "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "6px"
                                            }}
                                          >
                                            {isSaving || isConfirming ? <><Spinner size={12} color="#ffffff" /> Saving...</> : "💾 Save Job"}
                                          </button>
                                        </div>
                                      </div>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )}
    </>
  );
}
