import React from "react";

export default function PerformanceKpiCard({ card }) {
  if (!card) return null;

  return (
    <div
      className="portal-kpi-card"
      style={{
        background: "#ffffff",
        border: `1px solid ${card.borderColor || "#e2e8f0"}`,
        borderRadius: "10px",
        padding: "10px 14px",
        boxSizing: "border-box",
        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
        display: "flex",
        flexDirection: "column",
        gap: "2px",
        minWidth: 0,
      }}
    >
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "8px",
          lineHeight: "16px",
        }}
      >
        <span
          style={{
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 700,
            color: "#475569",
            whiteSpace: "nowrap",
            overflow: "hidden",
            textOverflow: "ellipsis",
          }}
        >
          {card.title}
        </span>
        {card.periodBadge ? (
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              color: "#64748b",
              fontWeight: 600,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
          >
            {card.periodBadge}
          </span>
        ) : null}
      </div>

      <div
        className="portal-kpi-value"
        style={{
          display: "flex",
          alignItems: "center",
          gap: "6px",
          fontSize: "1.3rem",
          fontWeight: 800,
          color: card.valueColor || "#0f172a",
          lineHeight: 1.15,
          fontVariantNumeric: "tabular-nums",
          whiteSpace: "nowrap",
          overflow: "hidden",
          minWidth: 0,
        }}
      >
        <span
          style={{
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
        >
          {card.value}
        </span>
        {card.inlinePill ? (
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: 700,
              padding: "1px 6px",
              borderRadius: "4px",
              background: card.inlinePill.bg,
              color: card.inlinePill.color,
              lineHeight: "16px",
              flexShrink: 0,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {card.inlinePill.text}
          </span>
        ) : null}
        {card.inlineSuffix ? (
          <span
            style={{
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontWeight: 600,
              color: "#64748b",
              whiteSpace: "nowrap",
              flexShrink: 0,
              fontVariantNumeric: "tabular-nums",
            }}
          >
            {card.inlineSuffix}
          </span>
        ) : null}
      </div>

      <div
        title={card.subtitleTitle || card.subtitle || ""}
        style={{
          fontSize: "var(--pma-text-sm, 12px)",
          color: "#64748b",
          lineHeight: "16px",
          whiteSpace: "nowrap",
          overflow: "hidden",
          textOverflow: "ellipsis",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {card.subtitle}
      </div>
    </div>
  );
}
