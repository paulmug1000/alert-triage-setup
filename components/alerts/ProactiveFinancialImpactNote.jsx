import React from "react";
import { buildProactiveFinancialImpactNote } from "../../utils/proactiveFinancialImpact";

/**
 * Compact plain-English callout rendered on financial proactive alert cards
 * explaining whether P&L revenue/profit and cashflow are currently recognised
 * correctly, overstated, understated, ignored, or double-counted.
 */
export default function ProactiveFinancialImpactNote({ alert }) {
  const note = buildProactiveFinancialImpactNote(alert);
  if (!note) return null;

  const isWarning = note.severity === "warning";

  return (
    <div
      role="note"
      style={{
        marginTop: "6px",
        marginBottom: "2px",
        padding: "7px 10px",
        borderRadius: "6px",
        backgroundColor: isWarning ? "#fffbeb" : "#f0f9ff",
        border: `1px solid ${isWarning ? "#fde68a" : "#bae6fd"}`,
        borderLeft: `3px solid ${isWarning ? "#d97706" : "#0284c7"}`,
        fontSize: "var(--pma-text-xs, 11.5px)",
        lineHeight: "1.45",
        color: isWarning ? "#78350f" : "#0c4a6e",
        display: "flex",
        flexDirection: "column",
        gap: "2px",
      }}
    >
      <div
        style={{
          fontWeight: "700",
          color: isWarning ? "#92400e" : "#075985",
        }}
      >
        {note.headline}
      </div>
      <div>{note.detail}</div>
    </div>
  );
}
