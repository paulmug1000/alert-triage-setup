import React, { useState, useEffect, useMemo } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";
import DeferredSearchInput from "./DeferredSearchInput";
import JobMatchCard from "./JobMatchCard";
import ExpenseDetailsModal from "./ExpenseDetailsModal";
import { useModalEscape } from "../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { isPlaceholderInvoice, isDraftInvoice, toSheetDateFormat, getStatusPill, isCreditNoteAlert, formatSignedGbp } from "../utils/helpers";
import { PushedDateRange, PushedDateText } from "./PushedDateIndicator";
import { buildPushedDateTooltip, resolveJobDisplayDates } from "../utils/pipelineDateShiftHelpers";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";

export default function ExploreJobsModal({
  isOpen,
  onClose,
  clientId,
  clientName,
  mode = "invoice", // "invoice" | "expense"
  alertItem,
  onSelectSlot,
  onViewJob,
  isAdmin = false,
  stagedNewJobs = [],
  onSelectStagedNewJob = null,
  allowPipelinePromotion = false,
  onSelectPipelineJob = null,
  initialTab = "Confirmed",
  initialSearchQuery = "",
}) {
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [jobs, setJobs] = useState([]);
  const [crmMeta, setCrmMeta] = useState({ crmTool: "None", crmDrives: "NA", crmFieldLocks: null });
  const [activeTab, setActiveTab] = useState(() =>
    allowPipelinePromotion && initialTab === "Pipeline" ? "Pipeline" : "Confirmed"
  );
  const [searchQuery, setSearchQuery] = useState(() => initialSearchQuery || "");
  const [viewingExpenseDetails, setViewingExpenseDetails] = useState(null);

  useEffect(() => {
    if (!isOpen) return;
    setActiveTab(allowPipelinePromotion && initialTab === "Pipeline" ? "Pipeline" : "Confirmed");
    setSearchQuery(initialSearchQuery || "");
  }, [isOpen, allowPipelinePromotion, initialTab, initialSearchQuery]);

  useEffect(() => {
    if (!isOpen || !clientId) {
      setJobs([]);
      setError(null);
      setSearchQuery("");
      return;
    }

    let isMounted = true;
    const fetchJobs = async () => {
      setLoading(true);
      setError(null);
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "get_all_client_jobs",
            clientId,
            tabName: activeTab,
          })
        });
        const data = await res.json();
        if (!data.success) throw new Error(data.error || "Failed to load jobs");
        if (isMounted) {
          setJobs(data.jobs || []);
          setCrmMeta({
            crmTool: data.crmTool || "None",
            crmDrives: data.crmDrives || "NA",
            crmFieldLocks: data.crmFieldLocks || null,
          });
        }
      } catch (err) {
        if (isMounted) setError(isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message));
      } finally {
        if (isMounted) setLoading(false);
      }
    };

    fetchJobs();

    return () => {
      isMounted = false;
    };
  }, [isOpen, clientId, activeTab, isAdmin]);

  useModalEscape(Boolean(isOpen), onClose);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));

  // Prioritize jobs with uninvoiced revenue at the top of the list, then filter by search
  const sortedAndFilteredJobs = useMemo(() => {
    if (!jobs || jobs.length === 0) return [];

    const parseSheetDate = (d) => {
      if (!d) return 0;
      const m = String(d).match(/^(\d{1,2})[-/ ]([A-Za-z]{3})[-/ ](\d{2,4})$/);
      if (!m) return 0;
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const mIdx = months[m[2].toLowerCase()];
      if (mIdx === undefined) return 0;
      const yr = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
      return new Date(yr, mIdx, parseInt(m[1], 10)).getTime();
    };

    const enriched = jobs.map((j) => {
      const isRet = String(j.projectRetainer || j.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");
      const pRow = j.rows?.[0] || {};
      const isVarRet = Boolean(j.isVariableRetainer || pRow.isVariableRetainer);
      const isFixedRet = isRet && !isVarRet;
      const revNum = parseFloat(String(j.revenue || pRow.revenue || "0").replace(/[£$€,\s]/g, "")) || 0;

      let realInvoicedTotal = 0;
      let hasUnallocatedSlot = false;
      for (const jr of (j.rows || [])) {
        for (const slot of (jr.invoiceSlots || [])) {
          const ref = String(slot.ref || "").trim();
          const isReal = ref && !isPlaceholderInvoice(ref, slot.status) && !isDraftInvoice(ref, slot.status);
          if (isReal) {
            realInvoicedTotal += parseFloat(String(slot.amount || "").replace(/[£$€,\s]/g, "")) || 0;
          } else if (slot.slotNum === 1 || (slot.amount && parseFloat(String(slot.amount).replace(/[£$€,\s]/g, "")) > 0)) {
            hasUnallocatedSlot = true;
          }
        }
      }

      // Check sheet's Column BV (leftToInvoice) if present
      const sheetLeftToInv = parseFloat(String(pRow.leftToInvoice || "").replace(/[£$€,\s]/g, "")) || 0;

      let uninvoicedAmount = 0;
      let hasUninvoiced = false;

      if (isFixedRet) {
        hasUninvoiced = hasUnallocatedSlot || sheetLeftToInv > 0;
        uninvoicedAmount = sheetLeftToInv > 0 ? sheetLeftToInv : (hasUnallocatedSlot ? revNum : 0);
      } else {
        uninvoicedAmount = sheetLeftToInv > 0 ? sheetLeftToInv : Math.max(0, revNum - realInvoicedTotal);
        hasUninvoiced = uninvoicedAmount > 0.01 || (isVarRet && hasUnallocatedSlot);
      }

      return {
        ...j,
        _hasUninvoiced: hasUninvoiced,
        _uninvoicedAmount: uninvoicedAmount,
      };
    });

    enriched.sort((a, b) => {
      // 1. Jobs with uninvoiced revenue come first
      if (a._hasUninvoiced && !b._hasUninvoiced) return -1;
      if (!a._hasUninvoiced && b._hasUninvoiced) return 1;
      // 2. Most recent start date first
      const da = parseSheetDate(resolveJobDisplayDates(a).displayStartDate);
      const db = parseSheetDate(resolveJobDisplayDates(b).displayStartDate);
      return db - da;
    });

    const parsedSearch = compileSearchQuery(searchQuery);
    if (parsedSearch.isEmpty) return enriched;
    return enriched.filter((j) =>
      matchesCompiledSearchQuery([j.client, j.jobName, j.projectCode], parsedSearch)
    );
  }, [jobs, searchQuery]);

  if (!isOpen) return null;

  const summary = alertItem?.summary || {};
  const acc = alertItem?.data?.accounting || [];

  const isExpense = mode === "expense";
  const invNo = !isExpense
    ? String(summary.invoiceNo || summary.reference || alertItem?.invoiceNo || alertItem?.reference || acc[5] || "").trim()
    : "";
  const expRef = isExpense
    ? String(summary.transactionId || summary.reference || alertItem?.transactionId || alertItem?.reference || alertItem?.appId || acc[3] || "").trim()
    : "";
  const rawAmt = isExpense
    ? (summary.amount ?? alertItem?.amount ?? acc[2] ?? 0)
    : (summary.amount ?? alertItem?.amount ?? acc[3] ?? acc[2] ?? 0);
  const vatNum = parseFloat(
    String(
      (isExpense ? (summary.vatAmount ?? alertItem?.vatAmount) : (summary.vatIncluded ?? alertItem?.vatIncluded ?? acc[4])) ?? 0
    ).replace(/[£$€,\s]/g, "")
  ) || 0;
  const vatSuffix = Math.abs(vatNum) > 0.005 ? " +VAT" : (!isExpense ? " (no VAT)" : "");
  const isCreditNote = !isExpense && isCreditNoteAlert({
    ...(alertItem || {}),
    invoiceNo: invNo,
    amount: rawAmt,
  });

  const itemClient = !isExpense
    ? String(summary.client || alertItem?.client || alertItem?.endClientName || acc[0] || "").trim()
    : "";
  const itemDesc = isExpense
    ? String(summary.description || alertItem?.description || alertItem?.vendor || acc[1] || "").trim()
    : String(summary.job || summary.description || alertItem?.job || alertItem?.description || acc[1] || "").trim();
  const itemCategory = isExpense
    ? String(summary.accountName || alertItem?.accountName || acc[4] || "").trim()
    : "";
  const rawDate = isExpense
    ? (summary.date || alertItem?.date || alertItem?.recDate || acc[0] || "")
    : (summary.sentDate || alertItem?.sentDate || acc[6] || "");
  const formattedDate = rawDate ? toSheetDateFormat(rawDate) : "";
  const rawDueDate = !isExpense ? (acc[7] || alertItem?.dueDate || "") : "";
  const formattedDueDate = rawDueDate ? toSheetDateFormat(rawDueDate) : "";
  const rawPaidDate = summary.datePaid || alertItem?.datePaid || (!isExpense ? acc[8] : alertItem?.payDate) || "";
  const formattedPaidDate = rawPaidDate ? toSheetDateFormat(rawPaidDate) : "";
  const itemStatus = String(summary.status || alertItem?.status || (isExpense ? acc[5] : acc[9]) || "").trim();

  const itemTitle = isExpense
    ? `Expense: ${formatSignedGbp(rawAmt)}${vatSuffix}${itemDesc ? ` — ${itemDesc}` : ""}${expRef ? ` (#${expRef})` : ""}`
    : `${isCreditNote ? "Credit note" : "Invoice"}: ${invNo ? `#${invNo.replace(/^#/, "")}` : "Unnumbered"} (${formatSignedGbp(rawAmt)}${vatSuffix})`;

  const modalContent = (
    <div
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.65)",
        backdropFilter: "blur(4px)",
        zIndex: 1050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 20), boxSizing: "border-box"
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: "min(96vw, 880px)",
          maxHeight: mobileViewport ? "100%" : "min(88vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
          overflow: "hidden"
        }}
      >
        {/* Modal Header */}
        <div style={{
          padding: "18px 24px",
          borderBottom: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center"
        }}>
          <div style={{ flex: 1, minWidth: 0, paddingRight: "16px" }}>
            <h2 style={{ fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0f172a", margin: 0 }}>
              {activeTab === "Pipeline" ? "Search pipeline jobs (confirm & assign)" : "Search & explore all confirmed jobs"}
            </h2>
            <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#475569", marginTop: "4px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span>
                Placing <strong style={{ color: isExpense ? "#059669" : "#ea580c" }}>{itemTitle}</strong>
              </span>
              {itemStatus && (
                <span style={{
                  ...getStatusPill(itemStatus),
                  padding: "1px 8px",
                  borderRadius: "999px",
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: "600"
                }}>
                  {itemStatus}
                </span>
              )}
              {isExpense && (expRef || itemDesc) && (
                <button
                  type="button"
                  onClick={() =>
                    setViewingExpenseDetails({
                      expenseId: expRef || "",
                      reference: String(summary.reference || alertItem?.reference || "").trim(),
                      description: itemDesc || "",
                      clientId,
                      clientName,
                      surface: "pma",
                      fallbackSummary: {
                        description: itemDesc || "",
                        accountName: itemCategory || "",
                        amount: parseFloat(String(rawAmt || 0).replace(/[£$€,\s]/g, "")) || 0,
                        vatAmount: vatNum,
                        date: formattedDate || "",
                        datePaid: formattedPaidDate || "",
                        status: itemStatus || "",
                      },
                    })
                  }
                  style={{
                    padding: "2px 8px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "var(--pma-text-xs, 11px)",
                    fontWeight: "600",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  View details
                </button>
              )}
            </div>
            {(itemClient || itemDesc || itemCategory || formattedDate || formattedDueDate || formattedPaidDate) && (
              <div style={{
                marginTop: "6px",
                display: "flex",
                flexWrap: "wrap",
                gap: "6px 16px",
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#334155",
                background: "#ffffff",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                padding: "6px 10px"
              }}>
                {itemClient && (
                  <div><strong style={{ color: "#64748b" }}>Client:</strong> {itemClient}</div>
                )}
                {itemDesc && (
                  <div><strong style={{ color: "#64748b" }}>{isExpense ? "Description:" : "Description / job:"}</strong> {itemDesc}</div>
                )}
                {itemCategory && (
                  <div><strong style={{ color: "#64748b" }}>Category:</strong> {itemCategory}</div>
                )}
                {formattedDate && (
                  <div><strong style={{ color: "#64748b" }}>{isExpense ? "Date:" : (isCreditNote ? "Issue date:" : "Sent date:")}</strong> {formattedDate}</div>
                )}
                {formattedDueDate && (
                  <div><strong style={{ color: "#64748b" }}>Due date:</strong> {formattedDueDate}</div>
                )}
                {formattedPaidDate && (
                  <div><strong style={{ color: "#64748b" }}>Paid date:</strong> {formattedPaidDate}</div>
                )}
              </div>
            )}
          </div>
          <button
            type="button"
            className="triage-btn"
            onClick={onClose}
            style={{
              padding: "6px 12px",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              color: "#475569",
              cursor: "pointer"
            }}
          >
            ✕ Close
          </button>
        </div>

        {/* Search Bar */}
        <div style={{ padding: "14px 24px", borderBottom: "1px solid #f1f5f9", background: "#ffffff" }}>
          {allowPipelinePromotion && (
            <div style={{ display: "flex", gap: "8px", marginBottom: "10px", flexWrap: "wrap" }}>
              <button
                type="button"
                className="triage-btn"
                onClick={() => setActiveTab("Confirmed")}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  border: activeTab === "Confirmed" ? "1px solid #0284c7" : "1px solid #cbd5e1",
                  background: activeTab === "Confirmed" ? "#e0f2fe" : "#f8fafc",
                  color: activeTab === "Confirmed" ? "#0369a1" : "#475569",
                }}
              >
                Confirmed jobs
              </button>
              <button
                type="button"
                className="triage-btn"
                onClick={() => setActiveTab("Pipeline")}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: "600",
                  cursor: "pointer",
                  border: activeTab === "Pipeline" ? "1px solid #d97706" : "1px solid #cbd5e1",
                  background: activeTab === "Pipeline" ? "#fef3c7" : "#f8fafc",
                  color: activeTab === "Pipeline" ? "#92400e" : "#475569",
                }}
              >
                Pipeline jobs (confirm & assign)
              </button>
            </div>
          )}
          <div style={{ position: "relative" }}>
            <span style={{ position: "absolute", left: "12px", top: "50%", transform: "translateY(-50%)", display: "inline-flex", color: "#94a3b8", pointerEvents: "none" }}>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <circle cx="11" cy="11" r="8" />
                <line x1="21" y1="21" x2="16.65" y2="16.65" />
              </svg>
            </span>
            <DeferredSearchInput
              bare
              type="text"
              autoFocus
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter by client name, job title, or project code..."
              showClearButton
              spinnerSize={13}
              spinnerRight="10px"
              style={{
                width: "100%",
                padding: "9px 48px 9px 36px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                outline: "none",
                boxSizing: "border-box"
              }}
            />
          </div>
        </div>

        {/* Modal Body / Jobs List */}
        <div style={{ flex: 1, overflowY: "auto", padding: "18px 24px", background: "#f8fafc" }}>
          {activeTab === "Confirmed" && stagedNewJobs.length > 0 && typeof onSelectStagedNewJob === "function" && (
            <div style={{ marginBottom: "16px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "8px", padding: "12px 14px" }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "700", color: "#1e3a8a", marginBottom: "8px" }}>
                Staged new jobs on this invoice
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                {stagedNewJobs.map((snj) => (
                  <div
                    key={snj.stagedId}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                      flexWrap: "wrap",
                      background: "#ffffff",
                      border: "1px solid #dbeafe",
                      borderRadius: "6px",
                      padding: "8px 12px",
                    }}
                  >
                    <div style={{ minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0f172a" }}>{snj.jobName}</span>
                        {snj.projectCode && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", background: "#e0f2fe", color: "#0369a1" }}>
                            {snj.projectCode}
                          </span>
                        )}
                        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                          {snj.projectType || "Project"}
                        </span>
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", marginTop: "2px" }}>
                        Currently staged: {formatSignedGbp(snj.stagedAmount || 0)}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="triage-btn"
                      onClick={() => onSelectStagedNewJob(snj)}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #2563eb",
                        background: "#2563eb",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Attach line to this new job
                    </button>
                  </div>
                ))}
              </div>
            </div>
          )}

          {loading && (
            <div style={{ padding: "40px", textAlign: "center", color: "#64748b" }}>
              <Spinner color="#3b82f6" />
              <div style={{ marginTop: "12px", fontSize: "var(--pma-text-md, 14px)" }}>
                {activeTab === "Pipeline" ? "Loading pipeline jobs..." : "Loading confirmed jobs..."}
              </div>
            </div>
          )}

          {error && !loading && (
            <div style={{ padding: "16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", color: "#991b1b", fontSize: "var(--pma-text-base, 13px)" }}>
              {error}
            </div>
          )}

          {!loading && !error && sortedAndFilteredJobs.length === 0 && (
            <div style={{ padding: "40px", textAlign: "center", color: "#64748b", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: "var(--pma-text-lg, 15px)", fontWeight: "600", color: "#334155" }}>No matching jobs found</div>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", marginTop: "4px" }}>
                {searchQuery
                  ? `No jobs match "${searchQuery}". Try a different keyword.`
                  : activeTab === "Pipeline"
                    ? "No pipeline jobs found for this client."
                    : "No confirmed jobs found for this client."}
              </div>
            </div>
          )}

          {!loading && !error && activeTab === "Confirmed" && sortedAndFilteredJobs.map((job) => (
            <JobMatchCard
              key={job.jobUuid || job.id || `explore-job-${job.rows?.[0]?.rowNum || job.jobName}`}
              job={job}
              mode={mode}
              isAdmin={isAdmin}
              onPlaceSlot={(j, slotNum, slot, rowNum, createNewRow, customLabel) => {
                if (onSelectSlot) {
                  onSelectSlot(j, slotNum, slot, rowNum, createNewRow, customLabel);
                }
              }}
              onViewJob={(j) => {
                if (onViewJob) {
                  onViewJob({
                    clientId,
                    clientName,
                    endClientName: j.client || "",
                    jobName: j.jobName,
                    rowNum: j.rows?.[0]?.rowNum || j.rowNum,
                    jobUuid: j.jobUuid || null,
                    tabName: j.tabName || "Confirmed"
                  });
                }
              }}
            />
          ))}

          {!loading && !error && activeTab === "Pipeline" && sortedAndFilteredJobs.map((job) => {
            const pRow = job.rows?.[0] || {};
            const rowNum = pRow.rowNum || job.rowNum;
            const revVal = parseFloat(String(pRow.revenue || job.revenue || "0").replace(/[£$€,\s]/g, "")) || 0;
            const effDates = resolveJobDisplayDates(job);
            const startD = effDates.displayStartDate || "";
            const endD = effDates.displayEndDate || "";
            const jobType = pRow.projectRetainer || job.projectRetainer || "Project";
            return (
              <div
                key={job.jobUuid || job.id || `explore-pipe-${rowNum || job.jobName}`}
                style={{
                  background: "#ffffff",
                  border: "1px solid #fcd34d",
                  borderLeft: "4px solid #d97706",
                  borderRadius: "8px",
                  padding: "12px 14px",
                  marginBottom: "10px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "12px",
                  flexWrap: "wrap",
                }}
              >
                <div style={{ minWidth: 0, flex: "1 1 260px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <span style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: "700", color: "#0f172a" }}>
                      {formatClientNameDisplay(job.client)} - {job.jobName}
                    </span>
                    {job.projectCode && (
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "4px", background: "#e0f2fe", color: "#0369a1" }}>
                        {job.projectCode}
                      </span>
                    )}
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", padding: "1px 6px", borderRadius: "10px", background: "#fef3c7", color: "#92400e" }}>
                      Pipeline · {jobType}
                    </span>
                    {isAdmin && rowNum && (
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Row {rowNum}</span>
                    )}
                  </div>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", marginTop: "4px", display: "flex", gap: "12px", flexWrap: "wrap" }}>
                    <span>Revenue: <strong>{formatSignedGbp(revVal)}</strong></span>
                    {(startD || endD) && (
                      <span>
                        {"Dates: "}
                        {endD ? (
                          <PushedDateRange
                            startText={startD || "?"}
                            endText={endD}
                            separator=" to "
                            isStartPushed={effDates.isStartDatePushed}
                            isEndPushed={effDates.isEndDatePushed}
                            iconSize={10}
                            tooltip={buildPushedDateTooltip({
                              kind: "range",
                              rawStartFormatted: effDates.rawStartDate,
                              rawEndFormatted: effDates.rawEndDate,
                              isEndPushed: effDates.isEndDatePushed,
                            })}
                          />
                        ) : (
                          <PushedDateText
                            isPushed={effDates.isStartDatePushed}
                            iconSize={10}
                            tooltip={buildPushedDateTooltip({
                              kind: "single",
                              rawDateFormatted: effDates.rawStartDate,
                            })}
                          >
                            {startD || "?"}
                          </PushedDateText>
                        )}
                      </span>
                    )}
                    {pRow.likelihood && <span>Likelihood: {pRow.likelihood}</span>}
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  {onViewJob && (
                    <button
                      type="button"
                      className="triage-btn"
                      onClick={() => onViewJob({
                        clientId,
                        clientName,
                        endClientName: job.client || "",
                        jobName: job.jobName,
                        projectCode: job.projectCode || "",
                        rowNum,
                        jobUuid: job.jobUuid || null,
                        tabName: "Pipeline",
                      })}
                      style={{
                        padding: "6px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#334155",
                        fontSize: "var(--pma-text-sm, 12px)",
                        fontWeight: "600",
                        cursor: "pointer",
                      }}
                    >
                      View job
                    </button>
                  )}
                  <button
                    type="button"
                    className="triage-btn"
                    onClick={() => onSelectPipelineJob?.(job, crmMeta)}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "6px",
                      border: "1px solid #b45309",
                      background: "#d97706",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: "600",
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Confirm job & assign
                  </button>
                </div>
              </div>
            );
          })}

        </div>
      </div>

      {viewingExpenseDetails && (
        <ExpenseDetailsModal
          isOpen={Boolean(viewingExpenseDetails)}
          target={viewingExpenseDetails}
          surface="pma"
          isAdmin={isAdmin}
          onClose={() => setViewingExpenseDetails(null)}
        />
      )}
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
