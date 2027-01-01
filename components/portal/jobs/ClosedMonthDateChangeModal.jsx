import React from "react";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../../hooks/useModalEscape";
import { formatMoney as universalFormatMoney } from "../../../services/deepDiveHelper";

function formatMoney(val, currencySymbol = "£", thousandsSeparator = ",") {
  return universalFormatMoney(val, 2, currencySymbol, thousandsSeparator);
}

export default function ClosedMonthDateChangeModal({
  prompt,
  isSaving = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  zIndex = 10050,
  onSelectMode,
  onCancel,
  onConfirm,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  useModalEscape(
    Boolean(prompt),
    () => {
      if (!isSaving) onCancel?.();
    },
    { priority: MODAL_ESCAPE_PRIORITY.CONFIRM, isSaving, label: "closed-month date change dialog" }
  );

  if (!prompt) return null;

  const impact = prompt.impact || {};
  const selectedMode = prompt.selectedMode === "lock_closed" ? "lock_closed" : "even_all";
  const evenAll = impact.evenAll || {};
  const lockClosed = impact.lockClosed || {};
  const canLockClosed = Boolean(lockClosed.canLockClosed);
  const affectedMonths = Array.isArray(impact.affectedClosedMonths)
    ? impact.affectedClosedMonths
    : [];

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: overlayZIndex,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
      role="dialog"
      aria-modal="true"
      aria-labelledby="closed-month-date-change-title"
    >
      <div
        style={{
          width: "100%",
          maxWidth: "560px",
          maxHeight: "min(90dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          background: "#ffffff",
          borderRadius: "10px",
          border: "1px solid #cbd5e1",
          boxShadow: "0 20px 50px rgba(15, 23, 42, 0.25)",
          overflow: "hidden",
          color: "#0f172a",
        }}
      >
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <h3
            id="closed-month-date-change-title"
            style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a" }}
          >
            Closed-month date change
          </h3>
          <p style={{ margin: "6px 0 0", fontSize: "var(--pma-text-sm, 12.5px)", lineHeight: 1.45, color: "#475569" }}>
            Changing dates from <strong>{impact.prevStartDate} – {impact.prevEndDate}</strong> to{" "}
            <strong>{impact.nextStartDate} – {impact.nextEndDate}</strong> affects reconciled months up to{" "}
            <strong>{impact.reconciledThroughLabel || impact.reconciledThroughYm}</strong>. Choose how revenue
            and direct costs should be spread.
          </p>
        </div>

        <div style={{ padding: "16px 20px", display: "flex", flexDirection: "column", gap: "12px", flex: "1 1 auto", minHeight: 0, overflowY: "auto", WebkitOverflowScrolling: "touch" }}>
          {affectedMonths.length > 0 && (
            <div
              style={{
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                background: "#f8fafc",
                padding: "10px 12px",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              <div style={{ fontWeight: 600, color: "#334155", marginBottom: "6px" }}>
                Affected closed months ({affectedMonths.length})
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "4px", maxHeight: "120px", overflowY: "auto" }}>
                {affectedMonths.map((m) => (
                  <div
                    key={m.periodYm}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "12px",
                      color: "#475569",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    <span style={{ fontWeight: 600, color: "#0f172a" }}>{m.label || m.periodYm}</span>
                    <span>
                      Previous: {formatMoney(m.prevRevenue, currencySymbol, thousandsSeparator)} · Even spread:{" "}
                      {formatMoney(m.evenRevenue, currencySymbol, thousandsSeparator)}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          )}

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "10px",
              padding: "12px",
              borderRadius: "8px",
              border: selectedMode === "even_all" ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
              background: selectedMode === "even_all" ? "#eff6ff" : "#ffffff",
              cursor: isSaving ? "not-allowed" : "pointer",
            }}
          >
            <input
              type="radio"
              name="closedMonthSpreadMode"
              checked={selectedMode === "even_all"}
              disabled={isSaving}
              onChange={() => onSelectMode?.("even_all")}
              style={{ marginTop: "2px" }}
            />
            <div style={{ flex: 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                  Spread evenly across all months (including closed)
                </span>
                <span
                  style={{
                    fontSize: "var(--pma-text-2xs, 10.5px)",
                    fontWeight: 700,
                    color: "#1d4ed8",
                    background: "#dbeafe",
                    padding: "1px 7px",
                    borderRadius: "999px",
                  }}
                >
                  Default
                </span>
              </div>
              <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45, color: "#475569" }}>
                Spreads {formatMoney(impact.totalRevenue, currencySymbol, thousandsSeparator)} revenue
                {Number(impact.totalDirectCosts) > 0
                  ? ` and ${formatMoney(impact.totalDirectCosts, currencySymbol, thousandsSeparator)} direct costs`
                  : ""}{" "}
                evenly across all {impact.totalMonthsCount || evenAll.totalMonthsCount || 0} months (approx.{" "}
                {formatMoney(evenAll.monthlyRevenue, currencySymbol, thousandsSeparator)}/month), updating closed and open months alike.
              </div>
            </div>
          </label>

          <label
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: "10px",
              padding: "12px",
              borderRadius: "8px",
              border:
                selectedMode === "lock_closed" && canLockClosed
                  ? "1.5px solid #0047AB"
                  : "1px solid #cbd5e1",
              background: !canLockClosed
                ? "#f8fafc"
                : selectedMode === "lock_closed"
                  ? "#eff6ff"
                  : "#ffffff",
              opacity: canLockClosed ? 1 : 0.65,
              cursor: !canLockClosed || isSaving ? "not-allowed" : "pointer",
            }}
          >
            <input
              type="radio"
              name="closedMonthSpreadMode"
              checked={selectedMode === "lock_closed"}
              disabled={!canLockClosed || isSaving}
              onChange={() => onSelectMode?.("lock_closed")}
              style={{ marginTop: "2px" }}
            />
            <div style={{ flex: 1 }}>
              <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
                Lock closed months and spread remainder evenly across remaining months
              </div>
              {canLockClosed ? (
                <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45, color: "#475569" }}>
                  Keeps closed months up to {impact.reconciledThroughLabel || impact.reconciledThroughYm} locked at{" "}
                  {formatMoney(lockClosed.closedPinnedRevenueSum, currencySymbol, thousandsSeparator)} and spreads the remaining{" "}
                  {formatMoney(lockClosed.openRemainingRevenue, currencySymbol, thousandsSeparator)} evenly across{" "}
                  {lockClosed.openMonthsCount} open month{lockClosed.openMonthsCount === 1 ? "" : "s"} (approx.{" "}
                  {formatMoney(lockClosed.openMonthlyRevenue, currencySymbol, thousandsSeparator)}/month).
                </div>
              ) : (
                <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45, color: "#b45309" }}>
                  {lockClosed.disabledReason ||
                    "All months in the new date range are already closed, so no open months remain to spread the difference across."}
                </div>
              )}
            </div>
          </label>
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "flex-end",
            gap: "8px",
            flexShrink: 0,
          }}
        >
          <button
            type="button"
            disabled={isSaving}
            onClick={onCancel}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: isSaving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isSaving || (selectedMode === "lock_closed" && !canLockClosed)}
            onClick={() => onConfirm?.(selectedMode)}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "none",
              background: "#0047AB",
              color: "#ffffff",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: isSaving ? "not-allowed" : "pointer",
              opacity: isSaving ? 0.7 : 1,
            }}
          >
            {isSaving ? "Saving..." : "Apply choice and save"}
          </button>
        </div>
      </div>
    </div>
  );
}
