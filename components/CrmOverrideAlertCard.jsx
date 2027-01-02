import React from "react";
import Spinner from "./Spinner";
import TruncatedCode from "./TruncatedCode";
import { formatMoney, parseMoney } from "../utils/formatMoney";
import { NO_END_DATE_DISPLAY_LABEL, isNoEndDateSentinel, toSheetDateFormat } from "../utils/helpers";

const MONEY_FIELD_KEYS = new Set([
  "revenue",
  "directCosts",
  "externalCosts",
  "contractorCosts",
  "directContractorCosts",
  "directPassthroughCosts",
]);
const DATE_FIELD_KEYS = new Set(["startDate", "endDate", "dateConf"]);

function formatOverrideFieldValue(fieldKey, rawVal, currencySymbol = "£", thousandsSeparator = ",") {
  if (rawVal === null || rawVal === undefined || rawVal === "") return "—";
  if (MONEY_FIELD_KEYS.has(fieldKey)) {
    const num = typeof rawVal === "number" ? rawVal : parseMoney(rawVal, thousandsSeparator);
    if (Number.isFinite(num)) {
      return formatMoney(num, 2, currencySymbol, thousandsSeparator);
    }
  }
  if (DATE_FIELD_KEYS.has(fieldKey)) {
    return isNoEndDateSentinel(rawVal)
      ? NO_END_DATE_DISPLAY_LABEL
      : toSheetDateFormat(rawVal) || String(rawVal);
  }
  if (fieldKey === "likelihood") {
    const rawStr = String(rawVal).trim();
    const num = Number(rawStr.replace(/%/g, ""));
    if (Number.isFinite(num)) {
      const pct = rawStr.includes("%") || num > 1 ? Math.round(num) : Math.round(num * 100);
      return `${pct}%`;
    }
  }
  return String(rawVal);
}

export default function CrmOverrideAlertCard({
  alert,
  alertKey,
  styles,
  busyMode = null,
  feedback = null,
  canAct = true,
  currencySymbol = undefined,
  thousandsSeparator = undefined,
  onResolve,
}) {
  const m = alert?.metadata || {};
  const alertType = alert?.alertType || "";
  const crmTool = m.crmTool || alert?.crmTool || "CRM";
  const endClientName = m.endClientName || alert?.endClientName || "";
  const jobName = m.jobName || alert?.jobName || "";
  const projectCode = m.projectCode || alert?.projectCode || "";
  const forcedBy = m.forcedBy || "";
  const note = m.note || "";
  const staleFields = Array.isArray(m.staleFields) ? m.staleFields : [];
  const staleStage = m.staleStage || null;
  const supersededEvent = m.event || null;
  const conflict = m.conflict || null;
  const effCurrency = currencySymbol || m.currencySymbol || alert?.currencySymbol || "£";
  const effSep = thousandsSeparator || m.thousandsSeparator || alert?.thousandsSeparator || ",";
  const totalInvoicedRaw = m.totalInvoiced ?? alert?.totalInvoiced;
  const hasTotalInvoiced = totalInvoicedRaw !== undefined && totalInvoicedRaw !== null && totalInvoicedRaw !== "";
  const jobRevenueRaw = m.jobRevenue ?? alert?.jobRevenue;
  const hasJobRevenue = jobRevenueRaw !== undefined && jobRevenueRaw !== null && jobRevenueRaw !== "";
  const hasStaleRevenueField = staleFields.some((sf) => sf.fieldKey === "revenue");
  const hasStaleJobTypeField = staleFields.some((sf) => sf.fieldKey === "projectRetainer");
  const hasStaleStartDateField = staleFields.some((sf) => sf.fieldKey === "startDate");
  const hasStaleEndDateField = staleFields.some((sf) => sf.fieldKey === "endDate");
  const hasStaleLikelihoodField = staleFields.some((sf) => sf.fieldKey === "likelihood");
  const rawStage = String(
    m.jobStage || alert?.jobStage || (m.tabName === "Confirmed" || m.tabName === "Pipeline" ? m.tabName : "")
  ).trim();
  const rawLik = m.jobLikelihoodPct ?? alert?.jobLikelihoodPct;
  const likNum = rawLik !== undefined && rawLik !== null && rawLik !== "" ? Number(rawLik) : NaN;
  const stageDisplay = rawStage
    ? rawStage === "Pipeline" && Number.isFinite(likNum) && !hasStaleLikelihoodField
      ? `Pipeline (${Math.round(likNum)}%)`
      : rawStage
    : "";
  const jobTypeDisplay = String(
    m.jobType ||
      alert?.jobType ||
      (m.isRetainer === true || alert?.isRetainer === true
        ? "Retainer"
        : m.isRetainer === false || alert?.isRetainer === false
          ? "Project"
          : "")
  ).trim();
  const rawStart = m.jobStartDate || alert?.jobStartDate || m.startDate || alert?.startDate || "";
  const startDateDisplay = rawStart ? toSheetDateFormat(rawStart) || String(rawStart) : "";
  const rawEnd = m.jobEndDate || alert?.jobEndDate || m.endDate || alert?.endDate || "";
  const isNoEnd = Boolean(m.jobNoEndDate ?? alert?.jobNoEndDate) || isNoEndDateSentinel(rawEnd);
  const endDateDisplay = isNoEnd
    ? NO_END_DATE_DISPLAY_LABEL
    : rawEnd
      ? toSheetDateFormat(rawEnd) || String(rawEnd)
      : "";

  const isConflict = alertType === "crm_override_conflict";
  const isSuperseded = alertType === "crm_override_superseded";
  const isStale = alertType === "crm_override_stale";

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginTop: "4px", width: "100%" }}>
      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "3px" }}>
        {(endClientName || jobName) && (
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span>
              <strong>Job:</strong> {[endClientName, jobName].filter(Boolean).join(" — ")}
            </span>
            {projectCode && (
              <TruncatedCode code={projectCode} />
            )}
          </div>
        )}
        {alert?.detail && (
          <div style={{ color: isConflict ? "#991b1b" : "#475569" }}>{alert.detail}</div>
        )}

        {isSuperseded && supersededEvent && (
          <div
            style={{
              backgroundColor: "#eff6ff",
              border: "1px solid #bfdbfe",
              borderRadius: "6px",
              padding: "8px 10px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#1e3a8a",
              marginTop: "2px",
            }}
          >
            <div>
              <strong>Field:</strong> {supersededEvent.fieldLabel || supersededEvent.fieldKey}
            </div>
            <div>
              <strong>Previous manual override:</strong>{" "}
              {formatOverrideFieldValue(supersededEvent.fieldKey, supersededEvent.forcedValue, effCurrency, effSep)}
            </div>
            <div>
              <strong>New {crmTool} value:</strong>{" "}
              {formatOverrideFieldValue(supersededEvent.fieldKey, supersededEvent.newCrmValue, effCurrency, effSep)} (was{" "}
              {formatOverrideFieldValue(supersededEvent.fieldKey, supersededEvent.crmBaselineValue, effCurrency, effSep)})
            </div>
          </div>
        )}

        {isStale && (
          <div
            style={{
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#475569",
              display: "flex",
              flexDirection: "column",
              gap: "3px",
              marginTop: "2px",
            }}
          >
            {!staleStage && stageDisplay && (
              <div>
                <strong>Stage:</strong> {stageDisplay}
              </div>
            )}
            {!hasStaleJobTypeField && jobTypeDisplay && (
              <div>
                <strong>Job type:</strong> {jobTypeDisplay}
              </div>
            )}
            {!hasStaleStartDateField && startDateDisplay && (
              <div>
                <strong>Start date:</strong> {startDateDisplay}
              </div>
            )}
            {!hasStaleEndDateField && endDateDisplay && (
              <div>
                <strong>End date:</strong> {endDateDisplay}
              </div>
            )}
            {staleStage && (
              <div>
                <strong>Stage override:</strong> Forced to{" "}
                {staleStage.forcedStage === "confirmed" ? "Confirmed" : "Pipeline"} ({crmTool} still{" "}
                {staleStage.crmBaselineStatus || "unchanged"}, {staleStage.daysOverdue}d overdue)
              </div>
            )}
            {staleFields.map((sf) => (
              <React.Fragment key={sf.fieldKey}>
                <div>
                  <strong>{sf.fieldLabel}:</strong> Pulse ={" "}
                  {formatOverrideFieldValue(sf.fieldKey, sf.forcedValue, effCurrency, effSep)} vs {crmTool} ={" "}
                  {formatOverrideFieldValue(sf.fieldKey, sf.crmBaselineValue, effCurrency, effSep)} ({sf.daysOverdue}d overdue)
                </div>
                {sf.fieldKey === "revenue" && hasTotalInvoiced && (
                  <div>
                    <strong>Total invoiced:</strong>{" "}
                    {formatMoney(totalInvoicedRaw, 2, effCurrency, effSep)}
                  </div>
                )}
              </React.Fragment>
            ))}
            {!hasStaleRevenueField && hasJobRevenue && (
              <div>
                <strong>Revenue:</strong> {formatMoney(jobRevenueRaw, 2, effCurrency, effSep)}
              </div>
            )}
            {!hasStaleRevenueField && hasTotalInvoiced && (
              <div>
                <strong>Total invoiced:</strong> {formatMoney(totalInvoicedRaw, 2, effCurrency, effSep)}
              </div>
            )}
          </div>
        )}

        {forcedBy && (
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
            Overridden by {forcedBy}
            {note ? ` — "${note}"` : ""}
          </div>
        )}
      </div>

      {canAct && typeof onResolve === "function" && (
        <div style={{ display: "flex", gap: "8px", flexWrap: "wrap", alignItems: "center" }}>
          {isStale && (
            <>
              <button
                type="button"
                className="triage-btn"
                disabled={!!busyMode}
                onClick={() =>
                  onResolve(alert, {
                    mode: "extend",
                    includeStage: Boolean(staleStage),
                  })
                }
                style={{
                  ...styles.buttonPrimary,
                  fontSize: "var(--pma-text-sm, 12px)",
                  padding: "5px 12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  opacity: busyMode ? 0.65 : 1,
                }}
              >
                {busyMode === "extend" ? <><Spinner size={12} color="#fff" /> Extending...</> : "Extend 14 days"}
              </button>
              <button
                type="button"
                className="triage-btn"
                disabled={!!busyMode}
                onClick={() =>
                  onResolve(alert, {
                    mode: "revert",
                    fieldKey: "ALL",
                    includeStage: Boolean(staleStage),
                    clearConflict: true,
                  })
                }
                style={{
                  ...styles.buttonSecondary,
                  fontSize: "var(--pma-text-sm, 12px)",
                  padding: "5px 12px",
                  color: "#b91c1c",
                  borderColor: "#fecaca",
                  opacity: busyMode ? 0.65 : 1,
                }}
              >
                {busyMode === "revert" ? <><Spinner size={12} /> Reverting...</> : "Revert to CRM"}
              </button>
            </>
          )}

          {isSuperseded && (
            <button
              type="button"
              className="triage-btn"
              disabled={!!busyMode}
              onClick={() =>
                onResolve(alert, {
                  mode: "accept_superseded",
                  eventId: supersededEvent?.id || null,
                })
              }
              style={{
                ...styles.buttonPrimary,
                fontSize: "var(--pma-text-sm, 12px)",
                padding: "5px 12px",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                opacity: busyMode ? 0.65 : 1,
              }}
            >
              {busyMode === "accept_superseded" ? <><Spinner size={12} color="#fff" /> Saving...</> : "Accept CRM value"}
            </button>
          )}

          {isConflict && (
            <>
              <button
                type="button"
                className="triage-btn"
                disabled={!!busyMode}
                onClick={() =>
                  onResolve(alert, {
                    mode: "keep_in_pulse",
                    clearConflict: true,
                  })
                }
                style={{
                  ...styles.buttonPrimary,
                  fontSize: "var(--pma-text-sm, 12px)",
                  padding: "5px 12px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  opacity: busyMode ? 0.65 : 1,
                }}
              >
                {busyMode === "keep_in_pulse" ? <><Spinner size={12} color="#fff" /> Saving...</> : "Keep job in Pulse"}
              </button>
              {conflict?.kind !== "delete_blocked_actuals" && (
                <button
                  type="button"
                  className="triage-btn"
                  disabled={!!busyMode}
                  onClick={() =>
                    onResolve(alert, {
                      mode: "revert",
                      fieldKey: "stage",
                      includeStage: true,
                      clearConflict: true,
                    })
                  }
                  style={{
                    ...styles.buttonSecondary,
                    fontSize: "var(--pma-text-sm, 12px)",
                    padding: "5px 12px",
                    color: "#b91c1c",
                    borderColor: "#fecaca",
                    opacity: busyMode ? 0.65 : 1,
                  }}
                >
                  {busyMode === "revert" ? <><Spinner size={12} /> Reverting...</> : "Revert to pipeline"}
                </button>
              )}
            </>
          )}
        </div>
      )}

      {feedback?.text && (
        <div
          style={{
            fontSize: "var(--pma-text-sm, 12px)",
            color: feedback.type === "error" ? "#b91c1c" : "#065f46",
            backgroundColor: feedback.type === "error" ? "#fef2f2" : "#ecfdf5",
            border: `1px solid ${feedback.type === "error" ? "#fecaca" : "#a7f3d0"}`,
            borderRadius: "6px",
            padding: "6px 10px",
          }}
        >
          {feedback.text}
        </div>
      )}
    </div>
  );
}
