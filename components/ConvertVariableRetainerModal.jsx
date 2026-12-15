import React from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import {
  stripCurrency,
  validateDateRange,
  toInputDateFormat,
  isNoEndDateSentinel,
  NO_END_DATE_SHEET_VALUE,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers";

function isoToFullSheetDate(iso) {
  if (!iso) return "";
  const [y, m, d] = String(iso).split("-").map(Number);
  if (!y || !m || !d) return "";
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d}-${months[m - 1]}-${y}`;
}

export default function ConvertVariableRetainerModal({
  job,
  tabName = "Confirmed",
  draft = {},
  clientName = "",
  clientId = "",
  eligibility = null,
  isAdmin = true,
  onClose,
  onConverted,
}) {
  const parentRow = job?.rows?.[0] || job || {};
  const isPipeline = String(tabName || "").trim().toLowerCase() === "pipeline";
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = React.useRef(null);

  const initialClient = String(draft.client !== undefined ? draft.client : (parentRow.client || job?.client || "")).trim();
  const initialJobName = String(draft.jobName !== undefined ? draft.jobName : (parentRow.jobName || job?.jobName || "")).trim();
  const initialType = String(parentRow.projectRetainer || job?.projectRetainer || "Project").trim();
  const wasProject = !initialType.toLowerCase().includes("retainer");
  const initialRevRaw = draft.revenue !== undefined ? draft.revenue : (parentRow.revenue !== undefined ? parentRow.revenue : job?.revenue);
  const initialDcRaw = draft.directCosts !== undefined ? draft.directCosts : (parentRow.directCosts !== undefined ? parentRow.directCosts : job?.directCosts);
  const initialVat = String(draft.vat !== undefined ? draft.vat : (parentRow.vat || job?.vat || "Yes")).trim() || "Yes";
  const initialStartRaw = draft.startDate !== undefined ? draft.startDate : (parentRow.startDate || job?.startDate || "");
  const initialEndRaw = draft.endDate !== undefined ? draft.endDate : (parentRow.endDate || job?.endDate || "");
  const initialNoEnd = Boolean(isNoEndDateSentinel(initialEndRaw) || draft.noEndDate || job?.noEndDate);

  const [endClientName, setEndClientName] = React.useState(initialClient);
  const [jobName, setJobName] = React.useState(initialJobName);
  const [baseRevenue, setBaseRevenue] = React.useState(() => {
    const clean = stripCurrency(initialRevRaw);
    return clean !== "" ? clean : "";
  });
  const [baseDirectCosts, setBaseDirectCosts] = React.useState(() => {
    const clean = stripCurrency(initialDcRaw);
    return clean !== "" ? clean : "0";
  });
  const [vat, setVat] = React.useState(initialVat === "No" ? "No" : "Yes");
  const [startDate, setStartDate] = React.useState(() => toInputDateFormat(initialStartRaw));
  const [endDate, setEndDate] = React.useState(() => (initialNoEnd ? "" : toInputDateFormat(initialEndRaw)));
  const [noEndDate, setNoEndDate] = React.useState(initialNoEnd);
  const [invoiceSendDay, setInvoiceSendDay] = React.useState("28");
  const [saving, setSaving] = React.useState(false);
  const [error, setError] = React.useState("");

  const close = () => {
    if (!saving && typeof onClose === "function") onClose();
  };

  const initialConvertRef = React.useRef({
    endClientName: initialClient,
    jobName: initialJobName,
    baseRevenue: (() => {
      const clean = stripCurrency(initialRevRaw);
      return clean !== "" ? clean : "";
    })(),
    baseDirectCosts: (() => {
      const clean = stripCurrency(initialDcRaw);
      return clean !== "" ? clean : "0";
    })(),
    vat: initialVat === "No" ? "No" : "Yes",
    startDate: toInputDateFormat(initialStartRaw),
    endDate: initialNoEnd ? "" : toInputDateFormat(initialEndRaw),
    noEndDate: initialNoEnd,
    invoiceSendDay: "28",
  });

  const hasUnsavedChanges =
    endClientName !== initialConvertRef.current.endClientName ||
    jobName !== initialConvertRef.current.jobName ||
    baseRevenue !== initialConvertRef.current.baseRevenue ||
    baseDirectCosts !== initialConvertRef.current.baseDirectCosts ||
    vat !== initialConvertRef.current.vat ||
    startDate !== initialConvertRef.current.startDate ||
    endDate !== initialConvertRef.current.endDate ||
    noEndDate !== initialConvertRef.current.noEndDate ||
    invoiceSendDay !== initialConvertRef.current.invoiceSendDay;

  useModalEscape(true, close, {
    isSaving: Boolean(saving),
    hasUnsavedChanges,
  });

  const inputStyle = {
    width: "100%",
    padding: "7px 9px",
    border: "1px solid #cbd5e1",
    borderRadius: "6px",
    fontSize: "14px",
    boxSizing: "border-box",
    background: "#ffffff",
  };
  const labelStyle = {
    display: "block",
    fontSize: "11px",
    fontWeight: "600",
    color: "#475569",
    marginBottom: "4px",
  };

  const invCount = Number(eligibility?.realInvoiceCount) || 0;
  const expCount = Number(eligibility?.realExpenseCount) || 0;
  const hasActuals = invCount > 0 || expCount > 0;
  const actualsMonthLabel = eligibility?.actualMonthLabel || "";

  const actualsSummaryParts = [];
  if (invCount > 0) actualsSummaryParts.push(`${invCount} ${invCount === 1 ? "invoice" : "invoices"}`);
  if (expCount > 0) actualsSummaryParts.push(`${expCount} ${expCount === 1 ? "expense" : "expenses"}`);

  const handleConvert = async () => {
    setError("");
    if (eligibility && eligibility.eligible === false) {
      setError(eligibility.reason || "This job cannot be converted to a variable-rate retainer.");
      return;
    }
    if (!endClientName.trim()) {
      setError("Please enter the end client name.");
      return;
    }
    if (!jobName.trim()) {
      setError("Please enter a job name.");
      return;
    }
    const revNum = parseFloat(baseRevenue);
    if (!baseRevenue || isNaN(revNum) || revNum <= 0) {
      setError("Please enter a base monthly revenue greater than zero.");
      return;
    }
    const dcNum = baseDirectCosts === "" ? 0 : parseFloat(baseDirectCosts);
    if (isNaN(dcNum) || dcNum < 0) {
      setError("Base monthly direct costs must be zero or a positive number.");
      return;
    }
    const dateCheck = validateDateRange(startDate, endDate, {
      allowNoEndDate: noEndDate,
      requireStart: true,
      requireEnd: !noEndDate,
    });
    if (!dateCheck.valid) {
      setError(noEndDate ? "Please enter a valid start date." : (dateCheck.error || "Please enter valid dates."));
      return;
    }
    const parsedDay = parseInt(invoiceSendDay, 10);
    if (isNaN(parsedDay) || parsedDay < 1 || parsedDay > 28) {
      setError("Please enter an invoice send day between 1 and 28.");
      return;
    }

    setSaving(true);
    try {
      const payload = {
        action: "convert_job_to_variable_retainer",
        clientId,
        clientName,
        tabName: isPipeline ? "Pipeline" : "Confirmed",
        rowNum: parentRow.rowNum || job?.parentRowNum || job?.rowNum,
        ...(parentRow.jobUuid || job?.jobUuid ? { jobUuid: parentRow.jobUuid || job?.jobUuid } : {}),
        expectedClient: parentRow.client || job?.client || "",
        expectedJobName: parentRow.jobName || job?.jobName || "",
        expectedProjectCode: parentRow.projectCode || job?.projectCode || "",
        client: endClientName.trim(),
        jobName: jobName.trim(),
        projectCode: draft.projectCode !== undefined ? draft.projectCode : (parentRow.projectCode || job?.projectCode || ""),
        leadSource: draft.leadSrc !== undefined ? draft.leadSrc : (parentRow.leadSrc || job?.leadSrc || ""),
        productLine: draft.prodLine !== undefined ? draft.prodLine : (parentRow.prodLine || job?.prodLine || ""),
        vat,
        baseRevenue: revNum,
        baseDirectCosts: dcNum,
        startDate: isoToFullSheetDate(startDate),
        endDate: noEndDate ? NO_END_DATE_SHEET_VALUE : isoToFullSheetDate(endDate),
        noEndDate,
        invoiceSendDay: parsedDay,
        ...(draft.dateConf !== undefined ? { dateConfirmed: draft.dateConf } : {}),
        ...(isPipeline && draft.likelihood !== undefined ? { likelihood: draft.likelihood } : {}),
      };

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!data.success) {
        const rawErr = data.error || "Failed to convert job to variable-rate retainer.";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setSaving(false);
        return;
      }
      if (typeof onConverted === "function") {
        await onConverted(data);
      }
      if (typeof onClose === "function") {
        onClose();
      }
    } catch (err) {
      const rawMsg = err?.message || "Failed to convert job to variable-rate retainer.";
      setError(isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg));
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Convert to variable-rate retainer"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 1200,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport ? "8px" : "16px",
        boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div
        className="convert-var-retainer-modal-card"
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 540px)",
          maxWidth: mobileViewport ? "100%" : "540px",
          maxHeight: mobileViewport ? "100%" : "min(90dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
        }}
      >
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "18px 24px 12px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <h3 style={{ margin: 0, fontSize: "15.5px", fontWeight: "700", color: "#0f172a" }}>
            Convert to variable-rate retainer
          </h3>
          {!saving && (
            <button
              type="button"
              onClick={close}
              aria-label="Close"
              style={{ background: "none", border: "none", fontSize: "20px", cursor: "pointer", color: "#64748b", padding: "2px 6px" }}
            >
              ×
            </button>
          )}
        </div>

        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px 18px" : "16px 24px 22px",
            overscrollBehavior: "contain",
          }}
        >
        {saving ? (
          <div style={{ padding: "32px 12px", display: "flex", flexDirection: "column", alignItems: "center", gap: "12px", textAlign: "center" }}>
            <Spinner size={32} color="#0284c7" />
            <div style={{ fontSize: "14px", fontWeight: "600", color: "#0369a1" }}>
              Converting to variable-rate retainer...
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              Please wait while the retainer schedule is created.
            </div>
          </div>
        ) : (
          <>
            <div
              style={{
                background: "#f0f9ff",
                border: "1px solid #bae6fd",
                borderRadius: "8px",
                padding: "10px 12px",
                fontSize: "12px",
                color: "#0369a1",
                lineHeight: 1.45,
                marginBottom: "14px",
              }}
            >
              {isPipeline ? (
                <div>
                  This pipeline job will be marked as a variable-rate retainer and will generate monthly variable entries automatically when confirmed.
                </div>
              ) : (
                <div>
                  This confirmed job will be converted into monthly variable-rate retainer entries using your base revenue and direct costs.
                </div>
              )}
              {hasActuals && (
                <div style={{ marginTop: "6px", fontWeight: "600" }}>
                  Existing assigned items{actualsMonthLabel ? ` for ${actualsMonthLabel}` : ""} ({actualsSummaryParts.join(", ")}) will be preserved on the {actualsMonthLabel || "corresponding"} month.
                </div>
              )}
            </div>

            <div style={{ display: "grid", gap: "12px" }}>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>End client name</label>
                  <input
                    type="text"
                    style={inputStyle}
                    value={endClientName}
                    onChange={(e) => setEndClientName(e.target.value)}
                  />
                </div>
                <div>
                  <label style={labelStyle}>Job name</label>
                  <input
                    type="text"
                    style={inputStyle}
                    value={jobName}
                    onChange={(e) => setJobName(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Base monthly revenue (£)</label>
                  <input
                    type="number"
                    step="0.01"
                    style={inputStyle}
                    value={baseRevenue}
                    onChange={(e) => setBaseRevenue(e.target.value)}
                  />
                  {wasProject && (
                    <div style={{ fontSize: "11px", color: "#64748b", marginTop: "3px" }}>
                      Enter the monthly base forecast (project revenue is often a multi-month total).
                    </div>
                  )}
                </div>
                <div>
                  <label style={labelStyle}>Base monthly direct costs (£)</label>
                  <input
                    type="number"
                    step="0.01"
                    style={inputStyle}
                    value={baseDirectCosts}
                    onChange={(e) => setBaseDirectCosts(e.target.value)}
                    placeholder="0"
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>VAT?</label>
                  <select style={inputStyle} value={vat} onChange={(e) => setVat(e.target.value)}>
                    <option value="Yes">Yes</option>
                    <option value="No">No</option>
                  </select>
                </div>
                <div>
                  <label style={labelStyle}>Invoice send day (1–28)</label>
                  <input
                    type="number"
                    min="1"
                    max="28"
                    style={inputStyle}
                    value={invoiceSendDay}
                    onChange={(e) => setInvoiceSendDay(e.target.value)}
                  />
                </div>
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <div>
                  <label style={labelStyle}>Start date</label>
                  <DateInput
                    outputFormat="iso"
                    style={inputStyle}
                    value={startDate}
                    onChange={(e) => setStartDate(e.target.value)}
                    max={noEndDate ? undefined : (endDate || undefined)}
                  />
                </div>
                <div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "4px" }}>
                    <label style={{ ...labelStyle, marginBottom: 0 }}>End date</label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", fontWeight: "600", color: "#475569", cursor: "pointer", userSelect: "none" }}>
                      <input
                        type="checkbox"
                        checked={noEndDate}
                        onChange={(e) => setNoEndDate(e.target.checked)}
                        style={{ margin: 0, cursor: "pointer" }}
                      />
                      No end date
                    </label>
                  </div>
                  {noEndDate ? (
                    <input
                      type="text"
                      style={{ ...inputStyle, background: "#f8fafc", color: "#64748b", cursor: "not-allowed" }}
                      value="No end date"
                      disabled
                    />
                  ) : (
                    <DateInput
                      outputFormat="iso"
                      style={inputStyle}
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      min={startDate || undefined}
                    />
                  )}
                </div>
              </div>
            </div>

            {error && (
              <div style={{ fontSize: "12px", color: "#dc2626", background: "#fef2f2", border: "1px solid #fecaca", padding: "8px 10px", borderRadius: "6px", marginTop: "12px" }}>
                {error}
              </div>
            )}

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "18px" }}>
              <button
                type="button"
                onClick={close}
                style={{
                  padding: "8px 16px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "13px",
                  fontWeight: "500",
                  color: "#334155",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleConvert}
                style={{
                  padding: "8px 18px",
                  background: "#0284c7",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  cursor: "pointer",
                  fontSize: "13px",
                  fontWeight: "600",
                }}
              >
                Convert to variable rate
              </button>
            </div>
          </>
        )}
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
