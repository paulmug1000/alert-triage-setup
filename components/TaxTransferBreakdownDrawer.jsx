import React from "react";

function formatGBP(num, currencySymbol = "£") {
  if (num == null || Number.isNaN(Number(num))) return `${currencySymbol}0.00`;
  const n = Number(num);
  const sign = n < 0 ? "-" : "";
  return `${sign}${currencySymbol}${Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

const TAX_CATEGORY_BADGES = {
  transfer: { bg: "#e2e8f0", color: "#475569", border: "#94a3b8" },
  corpTax: { bg: "#fee2e2", color: "#991b1b", border: "#fca5a5" },
  vat: { bg: "#ffedd5", color: "#9a3412", border: "#fdba74" },
};

export default function TaxTransferBreakdownDrawer({
  taxBreakdown,
  onClose,
  txnsListOpen = false,
  onToggleTxnsList,
  gridRow = "5",
  compact = false,
  currencySymbol = "£",
}) {
  if (!taxBreakdown) return null;

  const { hasDetailedInOut, rows = [], total, transactions = [] } = taxBreakdown;

  return (
    <div
      style={{
        gridColumn: "1 / -1",
        gridRow,
        borderTop: "1px solid #bae6fd",
        background: "#f8fafc",
        padding: compact ? "10px 14px" : "12px 18px",
      }}
    >
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "700", color: "#0f172a" }}>
            Tax transactions breakdown
          </span>
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
            (Transfer, Corporation tax, VAT)
          </span>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            style={{
              border: "none",
              background: "none",
              fontSize: "var(--pma-text-xs, 11px)",
              color: "#64748b",
              cursor: "pointer",
              fontWeight: "600",
            }}
          >
            Close ✕
          </button>
        )}
      </div>

      <div
        style={{
          background: "#ffffff",
          borderRadius: "6px",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
        }}
      >
        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11px)" }}>
          <thead>
            <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
              <th style={{ textAlign: "left", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Category</th>
              <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Txns</th>
              <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>In</th>
              <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Out</th>
              <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Net (In - Out)</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const isZero = Math.abs(row.net || 0) < 0.005;
              return (
                <tr
                  key={row.key}
                  style={{
                    borderBottom: "1px solid #f1f5f9",
                    background: "#ffffff",
                  }}
                >
                  <td style={{ padding: "6px 10px", color: "#0f172a" }}>
                    <div style={{ fontWeight: "600" }}>{row.label}</div>
                    {row.subLabel && (
                      <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", color: "#94a3b8" }}>{row.subLabel}</div>
                    )}
                  </td>
                  <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                    {hasDetailedInOut ? row.count : "—"}
                  </td>
                  <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: hasDetailedInOut && row.inTotal > 0 ? "#15803d" : "#94a3b8" }}>
                    {hasDetailedInOut ? formatGBP(row.inTotal, currencySymbol) : "—"}
                  </td>
                  <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: hasDetailedInOut && row.outTotal > 0 ? "#b91c1c" : "#94a3b8" }}>
                    {hasDetailedInOut ? formatGBP(row.outTotal, currencySymbol) : "—"}
                  </td>
                  <td
                    style={{
                      padding: "6px 10px",
                      textAlign: "right",
                      fontVariantNumeric: "tabular-nums",
                      fontWeight: "600",
                      color: isZero ? "#94a3b8" : "#0f172a",
                    }}
                  >
                    {formatGBP(row.net, currencySymbol)}
                  </td>
                </tr>
              );
            })}
            {total && (
              <tr style={{ background: "#f0f9ff", fontWeight: "700", borderTop: "1px solid #bae6fd" }}>
                <td style={{ padding: "6px 10px", color: "#0f172a" }}>{total.label}</td>
                <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#0f172a" }}>
                  {hasDetailedInOut ? total.count : "—"}
                </td>
                <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: hasDetailedInOut && total.inTotal > 0 ? "#15803d" : "#64748b" }}>
                  {hasDetailedInOut ? formatGBP(total.inTotal, currencySymbol) : "—"}
                </td>
                <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: hasDetailedInOut && total.outTotal > 0 ? "#b91c1c" : "#64748b" }}>
                  {hasDetailedInOut ? formatGBP(total.outTotal, currencySymbol) : "—"}
                </td>
                <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#0f172a" }}>
                  {formatGBP(total.net, currencySymbol)}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>

      <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#64748b", marginTop: "6px", lineHeight: 1.4 }}>
        Tax total sums signed net movements (In - Out) across Transfer, Corporation tax, and VAT, so transfers back from a tax account automatically offset direct tax payments.
      </div>

      {transactions.length > 0 && (
        <div style={{ marginTop: "10px", borderTop: "1px solid #e2e8f0", paddingTop: "8px" }}>
          <button
            type="button"
            onClick={onToggleTxnsList}
            style={{
              border: "none",
              background: "none",
              color: "#0369a1",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              padding: "0",
            }}
          >
            <span>
              {txnsListOpen
                ? "▴ Hide included bank transactions"
                : `▾ View included bank transactions (${transactions.length})`}
            </span>
          </button>

          {txnsListOpen && (
            <div
              style={{
                marginTop: "8px",
                background: "#ffffff",
                borderRadius: "6px",
                border: "1px solid #e2e8f0",
                maxHeight: "220px",
                overflowY: "auto",
              }}
            >
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
                <thead>
                  <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0", position: "sticky", top: 0 }}>
                    <th style={{ textAlign: "left", padding: "5px 8px", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>Date</th>
                    <th style={{ textAlign: "left", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Payee / details</th>
                    <th style={{ textAlign: "left", padding: "5px 8px", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>Category</th>
                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>In</th>
                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>Out</th>
                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569", whiteSpace: "nowrap" }}>Net</th>
                  </tr>
                </thead>
                <tbody>
                  {transactions.map((tx) => {
                    const badge = TAX_CATEGORY_BADGES[tx.categoryKey] || TAX_CATEGORY_BADGES.transfer;
                    const primaryText = tx.payee || tx.particulars || "—";
                    const showSubText = Boolean(tx.particulars && tx.particulars !== primaryText);
                    return (
                      <tr key={tx.id} style={{ borderBottom: "1px solid #f1f5f9" }}>
                        <td style={{ padding: "5px 8px", color: "#475569", whiteSpace: "nowrap" }}>
                          {tx.date || "—"}
                        </td>
                        <td style={{ padding: "5px 8px", color: "#0f172a" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                            <span style={{ fontWeight: "500" }}>{primaryText}</span>
                            {!tx.isReconciled && (
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 9px)",
                                  fontWeight: "600",
                                  padding: "1px 4px",
                                  borderRadius: "3px",
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fde68a",
                                }}
                              >
                                Unreconciled
                              </span>
                            )}
                          </div>
                          {showSubText && (
                            <div style={{ fontSize: "var(--pma-text-2xs, 9.5px)", color: "#64748b" }}>{tx.particulars}</div>
                          )}
                        </td>
                        <td style={{ padding: "5px 8px", whiteSpace: "nowrap" }}>
                          <span
                            style={{
                              display: "inline-block",
                              padding: "1px 6px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-2xs, 9.5px)",
                              fontWeight: "600",
                              background: badge.bg,
                              color: badge.color,
                              border: `1px solid ${badge.border}`,
                            }}
                          >
                            {tx.categoryLabel}
                          </span>
                        </td>
                        <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: tx.inAmount > 0 ? "#15803d" : "#94a3b8", whiteSpace: "nowrap" }}>
                          {tx.inAmount > 0 ? formatGBP(tx.inAmount, currencySymbol) : "—"}
                        </td>
                        <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: tx.outAmount > 0 ? "#b91c1c" : "#94a3b8", whiteSpace: "nowrap" }}>
                          {tx.outAmount > 0 ? formatGBP(tx.outAmount, currencySymbol) : "—"}
                        </td>
                        <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "700", color: "#0f172a", whiteSpace: "nowrap" }}>
                          {formatGBP(tx.netAmount, currencySymbol)}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
