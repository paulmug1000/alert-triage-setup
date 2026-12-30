import React from "react";
import { formatMoney } from "../../utils/formatMoney";

function fmtGbp(val, currencySymbol, thousandsSeparator) {
  return formatMoney(val, 2, currencySymbol, thousandsSeparator);
}

/**
 * Compact structured financial comparison table rendered on job proactive alert cards
 * (`revenue_mismatch`, `direct_costs_mismatch`, `uninvoiced_revenue`, `unreceived_expenses`).
 */
export default function ProactiveFinancialComparisonTable({ alertType, rows = [], actualsHeader = "Actuals", diffHeader = "Difference", currencySymbol, thousandsSeparator }) {
  if (!Array.isArray(rows) || rows.length === 0) return null;

  return (
    <div
      className="pma-proactive-fin-table-wrap"
      style={{
        marginTop: "6px",
        marginBottom: "6px",
        border: "1px solid #e2e8f0",
        borderRadius: "6px",
        overflowX: "auto",
        WebkitOverflowScrolling: "touch",
        backgroundColor: "#ffffff",
        width: "fit-content",
        minWidth: 0,
        maxWidth: "100%",
        boxSizing: "border-box",
        alignSelf: "flex-start",
      }}
    >
      <table className="pma-proactive-fin-table" style={{ width: "auto", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11.5px)", fontVariantNumeric: "tabular-nums" }}>
        <thead>
          <tr style={{ backgroundColor: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", textAlign: "left" }}>
            <th style={{ padding: "5px 12px", fontWeight: "700", whiteSpace: "nowrap" }}>Category</th>
            <th style={{ padding: "5px 12px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>Budget</th>
            <th style={{ padding: "5px 12px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>{actualsHeader}</th>
            <th style={{ padding: "5px 12px", fontWeight: "700", textAlign: "right", whiteSpace: "nowrap" }}>{diffHeader}</th>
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
                <td style={{ padding: "5px 12px", color: "#334155", whiteSpace: "nowrap", verticalAlign: "top" }}>{row.label}</td>
                <td style={{ padding: "5px 12px", textAlign: "right", color: "#0f172a", whiteSpace: "nowrap", verticalAlign: "top" }}>{fmtGbp(row.budget, currencySymbol, thousandsSeparator)}</td>
                <td style={{ padding: "5px 12px", textAlign: "right", color: "#0f172a", whiteSpace: "nowrap", verticalAlign: "top" }}>
                  <div>{fmtGbp(row.actuals, currencySymbol, thousandsSeparator)}</div>
                  {row.actualsNote && (
                    <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: "500", color: "#b45309", marginTop: "2px", whiteSpace: "normal" }}>
                      {row.actualsNote}
                    </div>
                  )}
                </td>
                <td style={{ padding: "5px 12px", textAlign: "right", fontWeight: "700", color: hasDiff ? "#b91c1c" : "#15803d", whiteSpace: "nowrap", verticalAlign: "top" }}>
                  {hasDiff ? `${diffPrefix}${fmtGbp(row.diff, currencySymbol, thousandsSeparator)}` : fmtGbp(0, currencySymbol, thousandsSeparator)}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
