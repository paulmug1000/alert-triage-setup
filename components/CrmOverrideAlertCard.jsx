import React from "react";
import Spinner from "./Spinner";
import TruncatedCode from "./TruncatedCode";

export default function CrmOverrideAlertCard({
  alert,
  alertKey,
  styles,
  busyMode = null,
  feedback = null,
  canAct = true,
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
              <strong>Previous manual override:</strong> {String(supersededEvent.forcedValue ?? "—")}
            </div>
            <div>
              <strong>New {crmTool} value:</strong> {String(supersededEvent.newCrmValue ?? "—")} (was{" "}
              {String(supersededEvent.crmBaselineValue ?? "—")})
            </div>
          </div>
        )}

        {isStale && (
          <div
            style={{
              backgroundColor: "#fffbeb",
              border: "1px solid #fde68a",
              borderRadius: "6px",
              padding: "8px 10px",
              fontSize: "var(--pma-text-sm, 12px)",
              color: "#78350f",
              display: "flex",
              flexDirection: "column",
              gap: "3px",
              marginTop: "2px",
            }}
          >
            {staleStage && (
              <div>
                <strong>Stage override:</strong> Forced to{" "}
                {staleStage.forcedStage === "confirmed" ? "Confirmed" : "Pipeline"} ({crmTool} still{" "}
                {staleStage.crmBaselineStatus || "unchanged"}, {staleStage.daysOverdue}d overdue)
              </div>
            )}
            {staleFields.map((sf) => (
              <div key={sf.fieldKey}>
                <strong>{sf.fieldLabel}:</strong> Pulse = {String(sf.forcedValue ?? "—")} vs {crmTool} ={" "}
                {String(sf.crmBaselineValue ?? "—")} ({sf.daysOverdue}d overdue)
              </div>
            ))}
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
