import React from "react";

export const POST_TAX_PROFIT_BAR_BG = "#0f4c81";
export const POST_TAX_PROFIT_ACCENT = "#0f4c81";

/**
 * Subtle bottom-right "+" / "−" toggle pinned neatly under performance and budget
 * P&L tables so the "Below operating profit" section (non-operating items,
 * corporation tax, and post-tax profit) stays collapsed by default.
 */
export default function BelowOperatingProfitToggle({
  expanded = false,
  onToggle,
  hasActualBill = false,
  style = null,
  className = "",
}) {
  if (typeof onToggle !== "function") return null;

  const title = expanded
    ? "Hide post-tax profit"
    : hasActualBill
      ? "Show corporation tax (modelled and actual) and post-tax profit"
      : "Show corporation tax and post-tax profit";

  return (
    <div
      className={className || undefined}
      style={{
        display: "flex",
        justifyContent: "flex-end",
        alignItems: "center",
        padding: "3px 6px",
        background: "#ffffff",
        borderTop: expanded ? "1px solid #e2e8f0" : "none",
        ...(style || {}),
      }}
    >
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={Boolean(expanded)}
        aria-label={title}
        title={title}
        data-below-op-toggle="true"
        style={{
          width: "20px",
          height: "20px",
          padding: 0,
          borderRadius: "4px",
          border: "1px solid #e2e8f0",
          background: expanded ? "#eff6ff" : "#f8fafc",
          color: expanded ? "#0047AB" : "#94a3b8",
          fontSize: "var(--pma-text-base, 13px)",
          fontWeight: 700,
          lineHeight: 1,
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          cursor: "pointer",
          transition: "all 0.15s ease",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.color = "#0047AB";
          e.currentTarget.style.borderColor = "#93c5fd";
          e.currentTarget.style.background = "#eff6ff";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.color = expanded ? "#0047AB" : "#94a3b8";
          e.currentTarget.style.borderColor = "#e2e8f0";
          e.currentTarget.style.background = expanded ? "#eff6ff" : "#f8fafc";
        }}
      >
        {expanded ? "−" : "+"}
      </button>
    </div>
  );
}
