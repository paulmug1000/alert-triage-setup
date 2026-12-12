import React from "react";

function fmtGbp(val) {
  const num = Number(val);
  if (!Number.isFinite(num)) return "£0.00";
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Compact structured financial comparison table rendered on job proactive alert cards
 * (`revenue_mismatch`, `direct_costs_mismatch`, `uninvoiced_revenue`, `unreceived_expenses`).
 */
export default function ProactiveFinancialComparisonTable({ alertType, rows = [], actualsHeader = "Actuals", diffHeader = "Difference" }) {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  return (
    <div style={{ marginTop: "6px", marginBottom: "6px", border: "1px solid #e2e8f0", borderRadius: "6px", overflow: "hidden", backgroundColor: "#ffffff" }}>
      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px", fontVariantNumeric: "tabular-nums" }}>
        <thead>
          <tr style={{ backgroundColor: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", textAlign: "left" }}>
            <th style={{ padding: "5px 8px", fontWeight: "700" }}>Category</th>
            <th style={{ padding: "5px 8px", fontWeight: "700", textAlign: "right" }}>Budget</th>
            <th style={{ padding: "5px 8px", fontWeight: "700", textAlign: "right" }}>{actualsHeader}</th>
            <th style={{ padding: "5px 8px", fontWeight: "700", textAlign: "right" }}>{diffHeader}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row, idx) => {
            const isTotal = Boolean(row.isTotal);
            const hasDiff = Math.abs(Number(row.diff || 0)) > 0.01;
            const diffNum = Number(row.diff || 0);
            const diffPrefix = row.signedDiff && diffNum > 0.005 ? "+" : "";
            return (
              <tr
                key={`${alertType || "fin"}-${row.label}-${idx}`}
                style={{
                  borderTop: idx > 0 ? "1px solid #f1f5f9" : "none",
                  backgroundColor: isTotal ? "#f8fafc" : "#ffffff",
                  fontWeight: isTotal ? "700" : "500",
                }}
              >
                <td style={{ padding: "5px 8px", color: "#334155" }}>{row.label}</td>
                <td style={{ padding: "5px 8px", textAlign: "right", color: "#0f172a" }}>{fmtGbp(row.budget)}</td>
                <td style={{ padding: "5px 8px", textAlign: "right", color: "#0f172a" }}>{fmtGbp(row.actuals)}</td>
                <td style={{ padding: "5px 8px", textAlign: "right", fontWeight: "700", color: hasDiff ? "#b91c1c" : "#15803d" }}>
                  {hasDiff ? `${diffPrefix}${fmtGbp(row.diff)}` : "£0.00"}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
