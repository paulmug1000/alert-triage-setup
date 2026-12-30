import React, { useState, useEffect } from "react";
import DateInput from "./DateInput";
import Spinner from "./Spinner";
import TruncatedCode from "./TruncatedCode";
import { NO_END_DATE_SHEET_VALUE, isNoEndDateSentinel, validateDateRange, sanitizeSpreadsheetTerms } from "../utils/helpers";

export default function CrmDataCorrectionAlertCard({
  alert,
  alertKey,
  styles,
  busyMode = null,
  feedback = null,
  canAct = true,
  isSysAdmin = false,
  currencySymbol = "£",
  thousandsSeparator,
  onResolve,
}) {
  const cleanMsg = (txt) => (isSysAdmin ? String(txt ?? "") : sanitizeSpreadsheetTerms(String(txt ?? "")));
  const m = alert?.metadata || {};
  const crmTool = m.crmTool || alert?.crmTool || "CRM";
  const endClientName = m.endClientName || alert?.endClientName || "";
  const jobName = m.jobName || alert?.jobName || "";
  const projectCode = m.projectCode || alert?.projectCode || "";
  const stage = m.stage || alert?.stage || "Pipeline";
  const status = m.status || alert?.status || "auto_corrected";
  const confidence = m.confidence || alert?.confidence || "high";
  const issues = Array.isArray(m.issues) ? m.issues : (Array.isArray(alert?.issues) ? alert.issues : []);
  const rawValues = m.rawValues || alert?.rawValues || {};
  const appliedValues = m.appliedValues || alert?.appliedValues || {};
  const existingValues = m.existingValues || alert?.existingValues || null;
  const proposedValues = m.proposedValues || alert?.proposedValues || null;
  const closedMonthLabel = m.closedMonthLabel || alert?.closedMonthLabel || null;
  const alternatives = Array.isArray(m.alternatives) ? m.alternatives : (Array.isArray(alert?.alternatives) ? alert.alternatives : []);
  const reason = m.reason || alert?.detail || "";

  const isPausedClosed = status === "paused_closed_month";
  const isLowConf = confidence === "low";
  const hasDateIssue = issues.some((i) =>
    i === "end_before_start" ||
    i === "derived_start_after_end" ||
    i === "unparseable_date" ||
    i === "missing_year" ||
    i === "closed_month_guard"
  ) || isPausedClosed;

  const initialStart = (isPausedClosed ? proposedValues?.startIso : appliedValues?.startIso) || appliedValues?.startIso || "";
  const initialEndRaw = (isPausedClosed ? proposedValues?.endIso : appliedValues?.endIso) || appliedValues?.endIso || "";
  const initialNoEnd = isNoEndDateSentinel(initialEndRaw);

  const [editingDates, setEditingDates] = useState(false);
  const [startIso, setStartIso] = useState(initialStart);
  const [endIso, setEndIso] = useState(initialNoEnd ? "" : initialEndRaw);
  const [useNoEndDate, setUseNoEndDate] = useState(initialNoEnd);
  const [localError, setLocalError] = useState("");
  const [confirmApplyPaused, setConfirmApplyPaused] = useState(false);

  useEffect(() => {
    setStartIso(initialStart);
    setEndIso(initialNoEnd ? "" : initialEndRaw);
    setUseNoEndDate(initialNoEnd);
  }, [alertKey, initialStart, initialEndRaw, initialNoEnd]);

  const badgeStyle = isPausedClosed
    ? { background: "#fef2f2", color: "#991b1b", border: "1px solid #fecaca" }
    : isLowConf
      ? { background: "#fffbeb", color: "#92400e", border: "1px solid #fde68a" }
      : { background: "#eff6ff", color: "#1e40af", border: "1px solid #bfdbfe" };

  const badgeText = isPausedClosed
    ? `Paused — ${closedMonthLabel || "closed month"}`
    : isLowConf
      ? "Low confidence — review recommended"
      : "Auto-corrected";

  const formatRawDateDisplay = (val) => {
    if (val === "" || val === null || val === undefined) return "—";
    if (isNoEndDateSentinel(val)) return "No end date";
    const trimmed = String(val).trim().replace(/^'+/, "");
    if (!trimmed) return "—";
    if (/^\d{5}(\.\d+)?$/.test(trimmed)) {
      const num = Math.floor(Number(trimmed));
      if (num === 55153) return "No end date";
      if (num >= 20000 && num <= 65000) {
        const dt = new Date((num - 25569) * 86400000);
        const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
        return `${dt.getUTCDate()}-${months[dt.getUTCMonth()]}-${String(dt.getUTCFullYear()).slice(-2)}`;
      }
    }
    return String(val);
  };

  const formatMoney = (val) => {
    if (val === "" || val === null || val === undefined) return "—";
    const num = Number(val);
    if (!Number.isFinite(num)) return String(val);
    const sep = thousandsSeparator || (currencySymbol === "€" ? "." : ",");
    const locale = sep === "." ? "de-DE" : "en-GB";
    return `${num < 0 ? "-" : ""}${currencySymbol}${Math.abs(num).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  const formatLike = (val) => {
    if (val === "" || val === null || val === undefined) return "—";
    const num = Number(val);
    if (!Number.isFinite(num)) return String(val);
    const pct = num <= 1 && num >= 0 ? Math.round(num * 100) : Math.round(num);
    return `${pct}%`;
  };

  const handleSelectAlt = (alt) => {
    setLocalError("");
    setStartIso(alt.startIso || "");
    if (isNoEndDateSentinel(alt.endIso) || alt.endDisplay === "No end date") {
      setUseNoEndDate(true);
      setEndIso("");
    } else {
      setUseNoEndDate(false);
      setEndIso(alt.endIso || "");
    }
  };

  const submitAlternativeDates = (confirmClosed = false) => {
    const targetEnd = useNoEndDate ? NO_END_DATE_SHEET_VALUE : endIso;
    const check = validateDateRange(startIso, targetEnd, {
      allowNoEndDate: useNoEndDate,
      requireStart: true,
      requireEnd: true,
    });
    if (!check.valid) {
      setLocalError(check.error || "Please enter valid start and end dates.");
      return;
    }
    setLocalError("");
    onResolve(alert, {
      mode: "use_alternative_dates",
      startDate: startIso,
      endDate: targetEnd,
      confirmClosedMonth: confirmClosed,
    });
  };

  const displayEndApplied = appliedValues?.endDisplay || (isNoEndDateSentinel(appliedValues?.endIso) ? "No end date" : appliedValues?.endIso) || "—";

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px", marginBottom: "4px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        <span style={{ ...badgeStyle, borderRadius: "999px", padding: "2px 9px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600" }}>
          {badgeText}
        </span>
        <span style={{ background: "#f1f5f9", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "999px", padding: "2px 8px", fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600" }}>
          {stage}
        </span>
      </div>

      <div style={{ display: "flex", flexWrap: "wrap", gap: "12px" }}>
        <div><strong>CRM source:</strong> {crmTool}</div>
        {(endClientName || jobName) && (
          <div><strong>Job:</strong> {[endClientName, jobName].filter(Boolean).join(" | ")}</div>
        )}
        {projectCode && (
          <div><strong>Project code:</strong> <TruncatedCode code={projectCode} /></div>
        )}
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(210px, 100%), 1fr))", gap: "8px", marginTop: "2px", minWidth: 0, maxWidth: "100%" }}>
        <div style={{ background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px", minWidth: 0, overflowWrap: "anywhere" }}>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: "#64748b", marginBottom: "4px" }}>Received from {crmTool}</div>
          {(hasDateIssue || rawValues.startDate || rawValues.endDate) && (
            <div><strong>Dates:</strong> {formatRawDateDisplay(rawValues.startDate)} to {formatRawDateDisplay(rawValues.endDate)}</div>
          )}
          {issues.includes("negative_revenue") && (
            <div><strong>Revenue:</strong> {String(rawValues.revenue ?? "—")}</div>
          )}
          {issues.includes("negative_direct_costs") && (
            <div><strong>Direct costs:</strong> {String(rawValues.directCosts ?? "—")}</div>
          )}
          {issues.includes("likelihood_out_of_range") && (
            <div><strong>Likelihood:</strong> {String(rawValues.likelihood ?? "—")}</div>
          )}
        </div>

        <div style={{ background: isPausedClosed ? "#fef2f2" : "#f0f9ff", border: `1px solid ${isPausedClosed ? "#fecaca" : "#bae6fd"}`, borderRadius: "6px", padding: "8px 10px", minWidth: 0, overflowWrap: "anywhere" }}>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", color: isPausedClosed ? "#991b1b" : "#0369a1", marginBottom: "4px" }}>
            {isPausedClosed
              ? (existingValues ? "Kept in Pulse (paused)" : "Proposed dates (paused)")
              : "Applied in Pulse"}
          </div>
          {isPausedClosed ? (
            <>
              {existingValues ? (
                <>
                  <div><strong>Current Pulse dates:</strong> {existingValues.startDisplay} to {existingValues.endDisplay}</div>
                  {proposedValues && (
                    <div><strong>CRM / suggested dates:</strong> {proposedValues.startDisplay} to {proposedValues.endDisplay}</div>
                  )}
                </>
              ) : (
                <div><strong>Paused dates:</strong> {proposedValues?.startDisplay || appliedValues?.startDisplay || "—"} to {proposedValues?.endDisplay || displayEndApplied}</div>
              )}
            </>
          ) : (
            <>
              {hasDateIssue && (
                <div><strong>Dates:</strong> {appliedValues?.startDisplay || "—"} to {displayEndApplied}</div>
              )}
              {issues.includes("negative_revenue") && (
                <div><strong>Revenue:</strong> {formatMoney(appliedValues?.revenue)}</div>
              )}
              {issues.includes("negative_direct_costs") && (
                <div><strong>Direct costs:</strong> {formatMoney(appliedValues?.directCosts)}</div>
              )}
              {issues.includes("likelihood_out_of_range") && (
                <div><strong>Likelihood:</strong> {formatLike(appliedValues?.likelihood)}</div>
              )}
            </>
          )}
        </div>
      </div>

      {reason && (
        <div style={{
          padding: "7px 10px",
          borderRadius: "6px",
          background: isPausedClosed ? "#fff1f2" : "#fffbeb",
          border: `1px solid ${isPausedClosed ? "#fecdd3" : "#fde68a"}`,
          color: isPausedClosed ? "#9f1239" : "#92400e",
          lineHeight: "1.45",
        }}>
          {cleanMsg(reason)} Update the deal in {crmTool} when possible so both systems stay aligned.
        </div>
      )}

      {(localError || feedback?.text) && (
        <div style={{
          padding: "7px 10px",
          borderRadius: "6px",
          background: (localError || feedback?.type === "error") ? "#fef2f2" : "#fffbeb",
          border: `1px solid ${(localError || feedback?.type === "error") ? "#fecaca" : "#fde68a"}`,
          color: (localError || feedback?.type === "error") ? "#991b1b" : "#92400e",
          lineHeight: "1.4",
        }}>
          {cleanMsg(localError || feedback?.text)}
        </div>
      )}

      {feedback?.requiresClosedMonthConfirm && (
        <div style={{
          padding: "8px 10px",
          borderRadius: "6px",
          background: "#fffbeb",
          border: "1px solid #fde68a",
          display: "flex",
          alignItems: "center",
          gap: "8px",
          flexWrap: "wrap",
        }}>
          <span style={{ color: "#92400e", fontWeight: "500" }}>
            Proceed with dates inside closed month {feedback.closedMonthLabel}?
          </span>
          <button
            type="button"
            className="triage-btn"
            disabled={!!busyMode}
            onClick={() => submitAlternativeDates(true)}
            style={{ padding: "5px 11px", background: "#b45309", color: "#fff", border: "none", borderRadius: "5px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}
          >
            {busyMode ? <><Spinner size={12} color="#fff" /> Applying...</> : "Confirm closed-month change"}
          </button>
          <button
            type="button"
            className="triage-btn"
            disabled={!!busyMode}
            onClick={() => setEditingDates(false)}
            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 10px" }}
          >
            Cancel
          </button>
        </div>
      )}

      {hasDateIssue && editingDates && (
        <div style={{
          marginTop: "2px",
          padding: "10px 12px",
          background: "#f8fafc",
          border: "1px solid #cbd5e1",
          borderRadius: "6px",
          display: "flex",
          flexDirection: "column",
          gap: "8px",
        }}>
          {alternatives.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
              <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "600", color: "#475569" }}>Suggested alternatives</div>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {alternatives.map((alt) => {
                  const isSelected =
                    alt.startIso === startIso &&
                    ((useNoEndDate && isNoEndDateSentinel(alt.endIso)) || (!useNoEndDate && alt.endIso === endIso));
                  return (
                    <button
                      key={alt.id || `${alt.startIso}-${alt.endIso}`}
                      type="button"
                      disabled={!!busyMode}
                      onClick={() => handleSelectAlt(alt)}
                      style={{
                        padding: "4px 9px",
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        borderRadius: "999px",
                        border: isSelected ? "1px solid #0284c7" : "1px solid #cbd5e1",
                        background: isSelected ? "#e0f2fe" : "#ffffff",
                        color: isSelected ? "#0369a1" : "#334155",
                        fontWeight: isSelected ? "600" : "500",
                        cursor: busyMode ? "default" : "pointer",
                      }}
                    >
                      {alt.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: "flex", alignItems: "flex-end", gap: "10px", flexWrap: "wrap" }}>
            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#334155" }}>
              Start date
              <DateInput
                value={startIso}
                outputFormat="iso"
                disabled={!!busyMode}
                onChange={(_e, val) => { setLocalError(""); setStartIso(val || ""); }}
                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: "#fff" }}
              />
            </label>
            <label style={{ display: "flex", flexDirection: "column", gap: "3px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: "600", color: "#334155" }}>
              End date
              <DateInput
                value={useNoEndDate ? "" : endIso}
                outputFormat="iso"
                disabled={!!busyMode || useNoEndDate}
                onChange={(_e, val) => { setLocalError(""); setEndIso(val || ""); }}
                style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", background: useNoEndDate ? "#f1f5f9" : "#fff" }}
              />
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", paddingBottom: "6px", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={useNoEndDate}
                disabled={!!busyMode}
                onChange={(e) => {
                  setLocalError("");
                  setUseNoEndDate(e.target.checked);
                }}
              />
              No end date
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              className="triage-btn"
              disabled={!!busyMode}
              onClick={() => submitAlternativeDates(false)}
              style={{ ...styles.buttonPrimary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 12px", display: "inline-flex", alignItems: "center", gap: "5px", opacity: busyMode ? 0.65 : 1 }}
            >
              {busyMode === "use_alternative_dates" ? <><Spinner size={12} color="#fff" /> Applying...</> : "Apply selected dates"}
            </button>
            <button
              type="button"
              className="triage-btn"
              disabled={!!busyMode}
              onClick={() => { setEditingDates(false); setLocalError(""); }}
              style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 10px" }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {canAct && (hasDateIssue || isPausedClosed) && (
      <div style={{ marginTop: "4px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        {hasDateIssue && !editingDates && (
          <button
            type="button"
            className="triage-btn"
            disabled={!!busyMode}
            onClick={() => { setEditingDates(true); setConfirmApplyPaused(false); setLocalError(""); }}
            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 12px", opacity: busyMode ? 0.65 : 1 }}
          >
            Use alternative dates instead
          </button>
        )}

        {isPausedClosed && existingValues && (
          <button
            type="button"
            className="triage-btn"
            disabled={!!busyMode}
            onClick={() => onResolve(alert, { mode: "keep_existing_dates" })}
            style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "5px 12px", opacity: busyMode ? 0.65 : 1 }}
          >
            {busyMode === "keep_existing_dates" ? <><Spinner size={12} /> Saving...</> : "Keep current dates"}
          </button>
        )}

        {isPausedClosed && !confirmApplyPaused && (
          <button
            type="button"
            className="triage-btn"
            disabled={!!busyMode}
            onClick={() => setConfirmApplyPaused(true)}
            style={{ padding: "5px 12px", background: "#d97706", color: "#fff", border: "none", borderRadius: "6px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", opacity: busyMode ? 0.65 : 1 }}
          >
            Apply CRM dates anyway
          </button>
        )}

        {isPausedClosed && confirmApplyPaused && (
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "6px 10px" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", fontWeight: "500" }}>
              Apply dates in closed month {closedMonthLabel}?
            </span>
            <button
              type="button"
              className="triage-btn"
              disabled={!!busyMode}
              onClick={() => onResolve(alert, {
                mode: "apply_paused_dates",
                startDate: proposedValues?.startIso || appliedValues?.startIso || "",
                endDate: proposedValues?.endIso || appliedValues?.endIso || "",
                confirmClosedMonth: true,
              })}
              style={{ padding: "4px 11px", background: "#b45309", color: "#fff", border: "none", borderRadius: "5px", cursor: busyMode ? "default" : "pointer", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}
            >
              {busyMode === "apply_paused_dates" ? <><Spinner size={12} color="#fff" /> Applying...</> : "Confirm apply"}
            </button>
            <button
              type="button"
              className="triage-btn"
              disabled={!!busyMode}
              onClick={() => setConfirmApplyPaused(false)}
              style={{ ...styles.buttonSecondary, fontSize: "var(--pma-text-sm, 12px)", padding: "4px 10px" }}
            >
              Cancel
            </button>
          </div>
        )}
      </div>
      )}
    </div>
  );
}
