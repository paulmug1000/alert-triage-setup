import React, { useEffect, useState } from "react";
import { sanitizeSpreadsheetTerms, formatSignedGbp } from "../../utils/helpers";

/**
 * Inline quick-actions for overdue contractor gaps and unreceived month-end
 * contractor placeholders (`stale_unrecon_gap`).
 */
export default function OutgoingsGapQuickActions({
  alert,
  clientName = "",
  clientId = "",
  sessionId = "",
  isAdmin = false,
  user = null,
  onResolved,
  onUpdated = undefined,
}) {
  const m = alert?.metadata || {};
  const isReadOnly = Boolean(user?.isReadOnly);

  const realReceivedTotal = Math.max(
    0,
    parseFloat(m.realReceivedTotal ?? alert?.realReceivedTotal ?? 0) || 0
  );
  const gapAmount = Math.max(0, parseFloat(m.amount ?? alert?.amount ?? 0) || 0);
  const cellBudgetTotal = Math.max(
    realReceivedTotal + gapAmount,
    parseFloat(m.cellBudgetTotal ?? alert?.cellBudgetTotal ?? 0) || 0
  );
  const monthLabel = String(m.month || alert?.month || "this month").trim();

  const [customTotalInput, setCustomTotalInput] = useState(() => realReceivedTotal.toFixed(2));
  const [busyMode, setBusyMode] = useState("");
  const [statusMsg, setStatusMsg] = useState(null);

  useEffect(() => {
    setCustomTotalInput(realReceivedTotal.toFixed(2));
  }, [alert?.alertKey, realReceivedTotal]);

  if (isReadOnly) return null;
  if (alert?.alertType !== "stale_unrecon_gap") return null;

  const submitAdjustment = async ({ mode, newMonthTotal = undefined }) => {
    setBusyMode(mode);
    setStatusMsg(null);
    const payload = {
      action: "quick_adjust_outgoings_gap",
      ...(clientId ? { clientId } : {}),
      clientName: alert?.clientName || clientName,
      outgoingItemUuid: m.outgoingItemUuid || alert?.outgoingItemUuid || undefined,
      rowNum: m.rowNum || alert?.rowNum || undefined,
      contractor: m.contractor || alert?.contractor || m.jobName || alert?.jobName || "",
      periodYm: m.periodYm || alert?.periodYm || "",
      month: m.month || alert?.month || "",
      cellCoord: m.cellCoord || alert?.cellCoord || "",
      appId: m.appId || alert?.appId || "",
      mode,
      ...(mode === "custom_month_total" ? { newMonthTotal } : {}),
      sessionId: sessionId || undefined,
      alertKey: alert?.alertKey || undefined,
      fingerprintHash: alert?.fingerprintHash || undefined,
    };

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        const errText = data?.error || "Failed to update contractor balance.";
        throw new Error(isAdmin ? errText : sanitizeSpreadsheetTerms(errText));
      }
      const okMsg = isAdmin
        ? data.message || "Contractor month updated."
        : sanitizeSpreadsheetTerms(data.message || "Contractor month updated.");
      setStatusMsg({ type: "success", text: okMsg });
      if (data.resolved) {
        if (alert?.alertKey) {
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "resolve_proactive_alert",
              alertKey: alert.alertKey,
              rowIndex: alert.rowIndex,
              alertData: alert,
              ...(clientId ? { clientId } : {}),
              clientName: alert?.clientName || clientName,
              sessionId: sessionId || "",
              resolution: okMsg,
            }),
          }).catch(() => {});
          if (sessionId) {
            fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "remove_alert",
                sessionId,
                alertId: alert.alertKey,
              }),
            }).catch(() => {});
          }
        }
        setTimeout(() => {
          onResolved?.(alert, data);
        }, 220);
      } else {
        onUpdated?.(alert, data);
      }
    } catch (err) {
      setStatusMsg({
        type: "error",
        text: err?.message || "Failed to update contractor balance.",
      });
    } finally {
      setBusyMode("");
    }
  };

  const isBusy = Boolean(busyMode);

  return (
    <div
      style={{
        marginTop: "6px",
        padding: "8px 10px",
        backgroundColor: "#f8fafc",
        border: "1px solid #e2e8f0",
        borderRadius: "6px",
        display: "flex",
        flexDirection: "column",
        gap: "7px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
        <button
          type="button"
          className="triage-btn"
          disabled={isBusy}
          onClick={() => submitAdjustment({ mode: "cap_to_received" })}
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: "600",
            padding: "4px 10px",
            backgroundColor: "#2563eb",
            color: "#ffffff",
            border: "1px solid #1d4ed8",
            borderRadius: "5px",
            cursor: isBusy ? "wait" : "pointer",
            opacity: isBusy ? 0.7 : 1,
          }}
        >
          {busyMode === "cap_to_received"
            ? "Updating..."
            : realReceivedTotal > 0.01
              ? `Cap ${monthLabel} at received (${formatSignedGbp(realReceivedTotal, { useCommas: true })})`
              : `Set ${monthLabel} budget to £0.00`}
        </button>

        {cellBudgetTotal > realReceivedTotal + 0.01 && (
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
            Budget: {formatSignedGbp(cellBudgetTotal, { useCommas: true })} · Received:{" "}
            {formatSignedGbp(realReceivedTotal, { useCommas: true })}
          </span>
        )}
      </div>

      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
        <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569", fontWeight: "500" }}>
          Custom {monthLabel} total:
        </span>
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            border: "1px solid #cbd5e1",
            borderRadius: "5px",
            backgroundColor: "#ffffff",
            padding: "0 6px",
          }}
        >
          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginRight: "2px" }}>£</span>
          <input
            type="number"
            step="0.01"
            min="0"
            value={customTotalInput}
            onChange={(e) => setCustomTotalInput(e.target.value)}
            disabled={isBusy}
            style={{
              width: "80px",
              border: "none",
              outline: "none",
              fontSize: "var(--pma-text-sm, 11.5px)",
              padding: "3px 2px",
              backgroundColor: "transparent",
            }}
          />
        </div>
        <button
          type="button"
          className="triage-btn"
          disabled={isBusy}
          onClick={() =>
            submitAdjustment({ mode: "custom_month_total", newMonthTotal: customTotalInput })
          }
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: "600",
            padding: "4px 10px",
            backgroundColor: "#0f766e",
            color: "#ffffff",
            border: "1px solid #115e59",
            borderRadius: "5px",
            cursor: isBusy ? "wait" : "pointer",
            opacity: isBusy ? 0.7 : 1,
          }}
        >
          {busyMode === "custom_month_total" ? "Saving..." : `Apply to ${monthLabel}`}
        </button>
      </div>

      {statusMsg && (
        <div
          style={{
            fontSize: "var(--pma-text-xs, 11px)",
            color: statusMsg.type === "error" ? "#b91c1c" : "#15803d",
            fontWeight: "600",
          }}
        >
          {statusMsg.text}
        </div>
      )}
    </div>
  );
}
