import React from "react";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatMoney as formatMoneyBase } from "../../utils/formatMoney";

function formatMoney(val, currencySymbol = "£", thousandsSeparator = ",") {
  return formatMoneyBase(val, 2, currencySymbol, thousandsSeparator);
}

export default function ClosedMonthDateChangeAlertCard({
  alert,
  busyMode = null,
  feedback = null,
  canAct = true,
  isSysAdmin = false,
  currencySymbol = undefined,
  thousandsSeparator = undefined,
  onResolve,
}) {
  const m = alert?.metadata || {};
  const endClientName = m.endClientName || alert?.endClientName || "";
  const jobName = m.jobName || alert?.jobName || "";
  const projectCode = m.projectCode || alert?.projectCode || "";
  const prevStartDate = m.prevStartDate || "";
  const prevEndDate = m.prevEndDate || "";
  const appliedStartDate = m.appliedStartDate || "";
  const appliedEndDate = m.appliedEndDate || "";
  const reconciledThroughLabel = m.reconciledThroughLabel || m.reconciledThroughYm || "";
  const affectedMonths = Array.isArray(m.affectedClosedMonths) ? m.affectedClosedMonths : [];
  const evenAll = m.evenAllPreview || {};
  const lockClosed = m.lockClosedPreview || {};
  const canLockClosed = Boolean(m.canLockClosed ?? lockClosed.canLockClosed);
  const disabledReason =
    m.lockClosedDisabledReason ||
    lockClosed.disabledReason ||
    "All months in the new date range are already closed, so no open months remain.";
  const isBusy = Boolean(busyMode);

  const feedbackText = feedback?.text
    ? isSysAdmin
      ? feedback.text
      : sanitizeSpreadsheetTerms(feedback.text)
    : "";

  return (
    <div
      style={{
        marginTop: "8px",
        padding: "12px 14px",
        borderRadius: "8px",
        border: "1px solid #bfdbfe",
        background: "#f8fafc",
        fontSize: "var(--pma-text-sm, 12.5px)",
        color: "#0f172a",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px 16px", marginBottom: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
        {(endClientName || jobName) && (
          <span>
            <strong style={{ color: "#334155" }}>Project:</strong>{" "}
            {[endClientName, jobName].filter(Boolean).join(" — ")}
            {projectCode ? ` [${projectCode}]` : ""}
          </span>
        )}
        {prevStartDate && appliedStartDate && (
          <span>
            <strong style={{ color: "#334155" }}>Dates:</strong> {prevStartDate} – {prevEndDate} to{" "}
            <strong>{appliedStartDate} – {appliedEndDate}</strong>
          </span>
        )}
        {reconciledThroughLabel && (
          <span>
            <strong style={{ color: "#334155" }}>Closed through:</strong> {reconciledThroughLabel}
          </span>
        )}
      </div>

      <div
        style={{
          padding: "8px 10px",
          borderRadius: "6px",
          background: "#eff6ff",
          border: "1px solid #dbeafe",
          color: "#1e3a8a",
          fontSize: "var(--pma-text-sm, 12px)",
          lineHeight: 1.45,
          marginBottom: "10px",
        }}
      >
        Currently spreading evenly across all {m.totalMonthsCount || evenAll.totalMonthsCount || 0} months (approx.{" "}
        {formatMoney(evenAll.monthlyRevenue)}/month) based on the new dates until you choose an option below.
      </div>

      {affectedMonths.length > 0 && (
        <div
          style={{
            marginBottom: "10px",
            padding: "8px 10px",
            borderRadius: "6px",
            border: "1px solid #e2e8f0",
            background: "#ffffff",
            fontSize: "var(--pma-text-sm, 12px)",
          }}
        >
          <div style={{ fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
            Closed-month comparison
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            {affectedMonths.slice(0, 6).map((row) => (
              <div
                key={row.periodYm}
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "4px 12px",
                  color: "#475569",
                  fontVariantNumeric: "tabular-nums",
                }}
              >
                <span style={{ fontWeight: 600, color: "#0f172a" }}>{row.label || row.periodYm}</span>
                <span>
                  Previous: {formatMoney(row.prevRevenue)} · Current even spread: {formatMoney(row.evenRevenue)}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexWrap: "wrap", gap: "8px", alignItems: "center" }}>
        <button
          type="button"
          disabled={!canAct || isBusy}
          onClick={() => onResolve?.(alert, { mode: "even_all" })}
          style={{
            padding: "6px 12px",
            borderRadius: "6px",
            border: "none",
            background: "#0047AB",
            color: "#ffffff",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: !canAct || isBusy ? "not-allowed" : "pointer",
            opacity: !canAct || isBusy ? 0.65 : 1,
          }}
        >
          {busyMode === "even_all"
            ? "Confirming..."
            : "Keep even spread across all months (including closed)"}
        </button>

        <button
          type="button"
          disabled={!canAct || isBusy || !canLockClosed}
          title={!canLockClosed ? disabledReason : undefined}
          onClick={() => onResolve?.(alert, { mode: "lock_closed" })}
          style={{
            padding: "6px 12px",
            borderRadius: "6px",
            border: "1px solid #cbd5e1",
            background: "#ffffff",
            color: "#0f172a",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: !canAct || isBusy || !canLockClosed ? "not-allowed" : "pointer",
            opacity: !canAct || isBusy || !canLockClosed ? 0.55 : 1,
          }}
        >
          {busyMode === "lock_closed"
            ? "Locking..."
            : "Lock closed months and spread remainder across open months"}
        </button>
      </div>

      {canLockClosed && (
        <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
          If locked: closed months stay at {formatMoney(lockClosed.closedPinnedRevenueSum)} and remaining{" "}
          {formatMoney(lockClosed.openRemainingRevenue)} spreads evenly across {lockClosed.openMonthsCount} open month
          {lockClosed.openMonthsCount === 1 ? "" : "s"} (approx. {formatMoney(lockClosed.openMonthlyRevenue)}/month).
        </div>
      )}

      {!canLockClosed && (
        <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#b45309" }}>
          {disabledReason}
        </div>
      )}

      {feedbackText && (
        <div
          style={{
            marginTop: "8px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            color: feedback?.type === "error" ? "#b91c1c" : "#15803d",
          }}
        >
          {feedbackText}
        </div>
      )}
    </div>
  );
}
