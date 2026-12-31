import React from "react";
import { buildProactiveFinancialImpactNote } from "../../utils/proactiveFinancialImpact";

/**
 * Calm, plain-English callout rendered on financial proactive alert cards
 * summarising how P&L revenue, profit, and cashflow are currently affected.
 */
export default function ProactiveFinancialImpactNote({ alert }) {
  const note = buildProactiveFinancialImpactNote(alert);
  if (!note) return null;

  return (
    <div
      role="note"
      style={{
        marginTop: "6px",
        marginBottom: "2px",
        padding: "7px 10px",
        borderRadius: "6px",
        backgroundColor: "#ffffff",
        border: "1px solid #e2e8f0",
        fontSize: "var(--pma-text-xs, 11.5px)",
        lineHeight: "1.45",
        color: "#475569",
        display: "flex",
        flexDirection: "column",
        gap: "1px",
      }}
    >
      <div
        style={{
          fontWeight: "600",
          color: "#334155",
        }}
      >
        {note.headline}
      </div>
      <div>{note.detail}</div>
    </div>
  );
}
