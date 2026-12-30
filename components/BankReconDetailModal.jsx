import React from "react";
import Spinner from "./Spinner";
import { useModalScrollLock } from "../hooks/useModalScrollLock";
import { useModalEscape } from "../hooks/useModalEscape";

export function formatReconMoney(val, symbol = "£", thousandsSeparator) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const sep = thousandsSeparator || (symbol === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  const n = Math.round(Number(val) * 100) / 100;
  const abs = Math.abs(n).toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${n < 0 ? "-" : ""}${symbol || "£"}${abs}`;
}

export function formatReconSignedMoney(val, symbol = "£", thousandsSeparator) {
  if (val === null || val === undefined || !Number.isFinite(Number(val))) return "—";
  const sep = thousandsSeparator || (symbol === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  const n = Math.round(Number(val) * 100) / 100;
  const abs = Math.abs(n).toLocaleString(locale, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const sign = n > 0 ? "+" : n < 0 ? "-" : "";
  return `${sign}${symbol || "£"}${abs}`;
}

export function formatReconMonthLabel(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || "";
  const [y, m] = monthKey.split("-").map(Number);
  return new Date(y, m - 1, 1).toLocaleDateString("en-GB", {
    month: "long",
    year: "numeric",
  });
}

export function formatReconDate(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}/.test(String(iso))) return iso || "—";
  const [y, m, d] = String(iso).slice(0, 10).split("-").map(Number);
  return new Date(y, m - 1, d).toLocaleDateString("en-GB", {
    day: "2-digit",
    month: "short",
    year: "numeric",
  });
}

/**
 * Compact status pill summarizing Xero or QuickBooks bank reconciliation state.
 */
export function BankReconStatusBadge({
  result = null,
  loading = false,
  showAmount = false,
  compact = false,
  onClick = null,
}) {
  if (loading) {
    return (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          padding: compact ? "1px 7px" : "2px 9px",
          borderRadius: "999px",
          fontSize: "11px",
          fontWeight: 600,
          background: "#f8fafc",
          color: "#64748b",
          border: "1px solid #cbd5e1",
          whiteSpace: "nowrap",
        }}
      >
        <Spinner size={10} color="#64748b" />
        <span>Checking...</span>
      </span>
    );
  }

  if (!result) return null;

  const status = result.reconStatus || result.status || "error";
  const sym = result.currencySymbol || "£";
  const count = Number(result.unreconciledCount || 0);
  const absTotal = Number(result.unreconciledAbsTotal || 0);
  const hasBankDiff = Boolean(result.hasBankVsLedgerDiff && result.bankVsLedgerDiff !== null && Math.abs(Number(result.bankVsLedgerDiff)) > 0.01);
  const bankDiff = hasBankDiff ? Number(result.bankVsLedgerDiff) : 0;
  const isLocked = Boolean(result.isLockedForMonth);

  let label = "";
  let palette = { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };

  if (status === "reconciled") {
    palette = { bg: "#dcfce7", color: "#166534", border: "#86efac" };
    const parts = ["Reconciled"];
    if (isLocked) parts.push("Locked");
    label = parts.join(" · ");
    if (showAmount && Number.isFinite(Number(result.suggestedTotal ?? result.ledgerTotal))) {
      label += ` (${formatReconMoney(result.suggestedTotal ?? result.ledgerTotal, sym)})`;
    }
  } else if (status === "unreconciled") {
    const isLargeDiff = Math.abs(bankDiff) >= 500 || absTotal >= 500;
    palette = isLargeDiff
      ? { bg: "#fef2f2", color: "#b91c1c", border: "#fecaca" }
      : { bg: "#fef3c7", color: "#92400e", border: "#fcd34d" };
    if (count > 0 && hasBankDiff) {
      label = `${count} unreconciled ledger (${formatReconMoney(absTotal, sym)}) · ${formatReconMoney(Math.abs(bankDiff), sym)} bank diff`;
    } else if (count > 0) {
      label = `${count} unreconciled ledger (${formatReconMoney(absTotal, sym)})`;
    } else if (hasBankDiff) {
      label = `Bank vs ledger diff (${formatReconSignedMoney(bankDiff, sym)})`;
    } else {
      label = `Unreconciled (${formatReconMoney(Math.abs(Number(result.unreconciledTotal || 0)), sym)})`;
    }
  } else if (status === "ledger_clean") {
    if (isLocked) {
      palette = { bg: "#e0f2fe", color: "#0369a1", border: "#7dd3fc" };
      label = "Ledger clean · Locked";
    } else {
      palette = { bg: "#f1f5f9", color: "#334155", border: "#cbd5e1" };
      label = compact && showAmount ? "Ledger clean" : "Ledger clean — verify statement";
    }
    if (showAmount && Number.isFinite(Number(result.ledgerTotal))) {
      label += ` (${formatReconMoney(result.ledgerTotal, sym)})`;
    }
  } else if (status === "no_integration") {
    palette = { bg: "#f8fafc", color: "#64748b", border: "#e2e8f0" };
    label = "No accounting link";
  } else {
    palette = { bg: "#fee2e2", color: "#991b1b", border: "#fecaca" };
    label = "Check failed";
  }

  const commonStyle = {
    display: "inline-flex",
    alignItems: "center",
    gap: "4px",
    padding: compact ? "1px 7px" : "2px 9px",
    borderRadius: "999px",
    fontSize: "11px",
    fontWeight: 600,
    background: palette.bg,
    color: palette.color,
    border: `1px solid ${palette.border}`,
    whiteSpace: "nowrap",
    lineHeight: 1.4,
  };

  if (typeof onClick === "function") {
    return (
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onClick(e);
        }}
        title={result.statusSummary || result.note || "View bank reconciliation details"}
        style={{
          ...commonStyle,
          cursor: "pointer",
          fontFamily: "inherit",
        }}
      >
        {label}
      </button>
    );
  }

  return (
    <span
      title={result.statusSummary || result.note || ""}
      style={commonStyle}
    >
      {label}
    </span>
  );
}

/**
 * Modal displaying per-account balances, lock dates, QuickBooks cleared/reconciled counts,
 * and itemized unreconciled ledger transactions for a single client and month.
 */
export default function BankReconDetailModal({
  isOpen = false,
  onClose,
  clientName = "",
  monthKey = "",
  result = null,
  loading = false,
  onRefresh = null,
}) {
  useModalScrollLock();
  useModalEscape(Boolean(isOpen), () => onClose?.());

  if (!isOpen) return null;

  const sym = result?.currencySymbol || "£";
  const tool = result?.accountingTool || "None";
  const isQb = tool === "QuickBooks";
  const accounts = (Array.isArray(result?.accounts) ? result.accounts : []).filter((a) => a.included !== false);
  const items = Array.isArray(result?.unreconciledItems) ? result.unreconciledItems : [];
  const warnings = Array.isArray(result?.warnings) ? result.warnings : [];
  const monthLabel = formatReconMonthLabel(monthKey || result?.monthKey);

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`Bank reconciliation details for ${clientName}`}
      onClick={() => onClose?.()}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        backdropFilter: "blur(2px)",
        zIndex: 1200,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: "880px",
          maxHeight: "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 24px 48px rgba(15, 23, 42, 0.25)",
          border: "1px solid #cbd5e1",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "16px 20px",
            borderBottom: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                {clientName} — bank reconciliation
              </h3>
              {tool !== "None" && (
                <span
                  style={{
                    padding: "2px 8px",
                    borderRadius: "6px",
                    fontSize: "11px",
                    fontWeight: 600,
                    background: "#eff6ff",
                    color: "#1d4ed8",
                    border: "1px solid #bfdbfe",
                  }}
                >
                  {tool}
                </span>
              )}
            </div>
            <div style={{ fontSize: "12px", color: "#64748b" }}>
              {monthLabel || monthKey}{result?.asOfLabel ? ` · As of ${result.asOfLabel}` : ""}
            </div>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {typeof onRefresh === "function" && (
              <button
                type="button"
                onClick={() => onRefresh()}
                disabled={loading}
                style={{
                  padding: "6px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: loading ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {loading && <Spinner size={12} color="#334155" />}
                <span>{loading ? "Refreshing..." : "Refresh"}</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => onClose?.()}
              aria-label="Close modal"
              style={{
                background: "none",
                border: "none",
                fontSize: "20px",
                lineHeight: 1,
                color: "#64748b",
                cursor: "pointer",
                padding: "4px 6px",
              }}
            >
              ×
            </button>
          </div>
        </div>

        {/* Body */}
        <div style={{ padding: "18px 20px", overflowY: "auto", flex: 1 }}>
          {loading && !result ? (
            <div style={{ padding: "40px 20px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
              <Spinner size={24} color="#0047AB" />
              <div style={{ marginTop: "10px" }}>Checking {tool !== "None" ? tool : "accounting"} reconciliation status...</div>
            </div>
          ) : !result ? (
            <div style={{ padding: "24px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
              No reconciliation data loaded for this period yet.
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
              {/* 4-Card Summary Grid */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: "12px" }}>
                {/* Card 1: Status */}
                <div style={{ padding: "12px 14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#f8fafc" }}>
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", marginBottom: "6px" }}>
                    Overall status
                  </div>
                  <BankReconStatusBadge result={result} />
                  {result.statusSummary && (
                    <div style={{ marginTop: "8px", fontSize: "11.5px", color: "#475569", lineHeight: 1.45 }}>
                      {result.statusSummary}
                    </div>
                  )}
                </div>

                {/* Card 2: Unreconciled ledger items */}
                <div style={{ padding: "12px 14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#ffffff" }}>
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", marginBottom: "6px" }}>
                    {tool !== "None" ? `Unreconciled ${tool} ledger items` : "Unreconciled ledger items"}
                  </div>
                  <div style={{ fontSize: "18px", fontWeight: 700, color: (result.unreconciledCount || 0) > 0 ? "#b45309" : "#166534" }}>
                    {result.unreconciledCount || 0} item{(result.unreconciledCount || 0) === 1 ? "" : "s"}
                  </div>
                  <div style={{ marginTop: "4px", fontSize: "12px", color: "#475569" }}>
                    Gross total: <strong>{formatReconMoney(result.unreconciledAbsTotal || 0, sym)}</strong>
                    {Number.isFinite(Number(result.unreconciledNetTotal)) &&
                      Math.abs(Number(result.unreconciledNetTotal) - Number(result.unreconciledAbsTotal || 0)) > 0.01 &&
                      (result.unreconciledCount || 0) > 0 && (
                        <span> (net {formatReconSignedMoney(result.unreconciledNetTotal, sym)})</span>
                      )}
                  </div>
                  {(result.unreconciledCount || 0) === 0 && result.hasBankVsLedgerDiff && (
                    <div style={{ marginTop: "6px", fontSize: "11px", color: "#64748b", lineHeight: 1.4 }}>
                      Untouched bank feed lines are not exposed by the API — see closing bank vs ledger.
                    </div>
                  )}
                  {isQb && result.qbBreakdown && (
                    <div style={{ marginTop: "6px", fontSize: "11px", color: "#64748b" }}>
                      Cleared: {result.qbBreakdown.clearedCount} · Reconciled: {result.qbBreakdown.reconciledCount}
                    </div>
                  )}
                </div>

                {/* Card 3: Closing bank vs ledger */}
                <div style={{ padding: "12px 14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#ffffff" }}>
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", marginBottom: "6px" }}>
                    Closing bank vs ledger
                  </div>
                  <div style={{ fontSize: "12px", color: "#475569", display: "flex", justifyContent: "space-between", marginBottom: "3px" }}>
                    <span>{tool !== "None" ? `${tool} ledger` : "Ledger"}:</span>
                    <strong>{formatReconMoney(result.ledgerTotal, sym)}</strong>
                  </div>
                  <div style={{ fontSize: "12px", color: "#475569", display: "flex", justifyContent: "space-between", marginBottom: "4px" }}>
                    <span>Pulse closing cash:</span>
                    <strong>{result.hasPulseClosingBalance ? formatReconMoney(result.pulseClosingTotal, sym) : "Not entered"}</strong>
                  </div>
                  <div style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    paddingTop: "4px",
                    borderTop: "1px solid #f1f5f9",
                    display: "flex",
                    justifyContent: "space-between",
                    color: !result.hasPulseClosingBalance
                      ? "#64748b"
                      : result.hasBankVsLedgerDiff
                        ? "#b91c1c"
                        : "#166534",
                  }}>
                    <span>Difference:</span>
                    <span>{result.hasPulseClosingBalance ? formatReconSignedMoney(result.bankVsLedgerDiff, sym) : "—"}</span>
                  </div>
                </div>

                {/* Card 4: Period lock */}
                <div style={{ padding: "12px 14px", borderRadius: "8px", border: "1px solid #e2e8f0", background: "#ffffff" }}>
                  <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", marginBottom: "6px" }}>
                    {isQb ? "Book close date" : "Period lock"}
                  </div>
                  <div style={{
                    fontSize: "14px",
                    fontWeight: 700,
                    color: result.isLockedForMonth ? "#166534" : "#475569",
                  }}>
                    {result.lockDate ? formatReconDate(result.lockDate) : "Not locked"}
                  </div>
                  <div style={{ marginTop: "4px", fontSize: "11.5px", color: result.isLockedForMonth ? "#166534" : "#64748b" }}>
                    {result.isLockedForMonth
                      ? "Month is covered by lock date"
                      : result.lockDate
                        ? "Month is after current lock date"
                        : "No period lock set"}
                  </div>
                  {!isQb && result.endOfYearLockDate && (
                    <div style={{ marginTop: "4px", fontSize: "11px", color: "#64748b" }}>
                      Year-end lock: {formatReconDate(result.endOfYearLockDate)}
                    </div>
                  )}
                </div>
              </div>

              {warnings.length > 0 && (
                <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", fontSize: "12px", color: "#92400e" }}>
                  {warnings.join(" ")}
                </div>
              )}

              {/* Bank Accounts Breakdown */}
              <div>
                <h4 style={{ margin: "0 0 8px", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                  Tracked bank accounts ({accounts.length})
                </h4>
                {accounts.length === 0 ? (
                  <div style={{ padding: "14px", border: "1px solid #e2e8f0", borderRadius: "8px", fontSize: "12px", color: "#64748b" }}>
                    {result.note || "No tracked bank accounts returned."}
                  </div>
                ) : (
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                          <th style={{ padding: "8px 12px", fontWeight: 700 }}>Bank account</th>
                          <th style={{ padding: "8px 12px", fontWeight: 700, textAlign: "right" }}>Ledger balance</th>
                          <th style={{ padding: "8px 12px", fontWeight: 700, textAlign: "right" }}>Pulse balance</th>
                          <th style={{ padding: "8px 12px", fontWeight: 700, textAlign: "right" }}>Bank vs ledger</th>
                          <th style={{ padding: "8px 12px", fontWeight: 700, textAlign: "right" }}>Unreconciled ledger items</th>
                          {isQb && (
                            <th style={{ padding: "8px 12px", fontWeight: 700, textAlign: "right" }}>Cleared / reconciled</th>
                          )}
                        </tr>
                      </thead>
                      <tbody>
                        {accounts.map((acc, idx) => {
                          const hasAccDiff = acc.bankVsLedgerDiff !== null && acc.bankVsLedgerDiff !== undefined && Math.abs(Number(acc.bankVsLedgerDiff)) > 0.01;
                          return (
                            <tr key={acc.accountId || acc.accountName || idx} style={{ borderTop: idx > 0 ? "1px solid #f1f5f9" : "none" }}>
                              <td style={{ padding: "8px 12px", fontWeight: 600, color: "#0f172a" }}>{acc.accountName}</td>
                              <td style={{ padding: "8px 12px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {formatReconMoney(acc.closingXeroBalance, sym)}
                              </td>
                              <td style={{ padding: "8px 12px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: acc.pulseBalance !== null && acc.pulseBalance !== undefined ? "#0f172a" : "#94a3b8" }}>
                                {acc.pulseBalance !== null && acc.pulseBalance !== undefined ? formatReconMoney(acc.pulseBalance, sym) : "—"}
                              </td>
                              <td style={{
                                padding: "8px 12px",
                                textAlign: "right",
                                fontVariantNumeric: "tabular-nums",
                                fontWeight: 600,
                                color: acc.bankVsLedgerDiff === null || acc.bankVsLedgerDiff === undefined
                                  ? "#94a3b8"
                                  : hasAccDiff
                                    ? "#b91c1c"
                                    : "#166534",
                              }}>
                                {acc.bankVsLedgerDiff !== null && acc.bankVsLedgerDiff !== undefined
                                  ? formatReconSignedMoney(acc.bankVsLedgerDiff, sym)
                                  : "—"}
                              </td>
                              <td style={{
                                padding: "8px 12px",
                                textAlign: "right",
                                fontWeight: 600,
                                color: (acc.unreconciledCount || 0) > 0 ? "#b45309" : "#166534",
                              }}>
                                {(acc.unreconciledCount || 0) > 0
                                  ? `${acc.unreconciledCount} (${formatReconMoney(acc.unreconciledAbsTotal, sym)})`
                                  : "0"}
                              </td>
                              {isQb && (
                                <td style={{ padding: "8px 12px", textAlign: "right", color: "#475569" }}>
                                  {acc.qbClearedCount ?? 0} cleared · {acc.qbReconciledCount ?? 0} reconciled
                                </td>
                              )}
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* Unreconciled Ledger Transactions */}
              <div>
                <h4 style={{ margin: "0 0 8px", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                  {tool !== "None" ? `Unreconciled ${tool} ledger transactions` : "Unreconciled ledger transactions"} ({result.unreconciledCount || items.length})
                </h4>
                {items.length === 0 ? (
                  <div
                    style={
                      result.hasBankVsLedgerDiff
                        ? { padding: "12px 14px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "8px", fontSize: "12.5px", color: "#475569" }
                        : { padding: "12px 14px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "8px", fontSize: "12.5px", color: "#166534" }
                    }
                  >
                    {result.hasBankVsLedgerDiff
                      ? `No unreconciled ${tool !== "None" ? `${tool} ` : ""}ledger transactions found for ${monthLabel || monthKey}. The bank vs ledger difference is likely due to untouched bank feed lines or an earlier period balance.`
                      : `No unreconciled ${tool !== "None" ? `${tool} ` : ""}ledger transactions found for ${monthLabel || monthKey}.`}
                  </div>
                ) : (
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflowX: "auto", maxHeight: "280px", overflowY: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "left" }}>
                      <thead style={{ position: "sticky", top: 0, background: "#f8fafc", zIndex: 1 }}>
                        <tr style={{ borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                          <th style={{ padding: "8px 10px", fontWeight: 700 }}>Date</th>
                          <th style={{ padding: "8px 10px", fontWeight: 700 }}>Bank account</th>
                          <th style={{ padding: "8px 10px", fontWeight: 700 }}>Type</th>
                          <th style={{ padding: "8px 10px", fontWeight: 700 }}>Contact / payee</th>
                          <th style={{ padding: "8px 10px", fontWeight: 700 }}>Description / reference</th>
                          <th style={{ padding: "8px 10px", fontWeight: 700, textAlign: "right" }}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {items.map((it, idx) => (
                          <tr key={it.id || idx} style={{ borderTop: idx > 0 ? "1px solid #f1f5f9" : "none" }}>
                            <td style={{ padding: "7px 10px", whiteSpace: "nowrap", color: "#334155" }}>{formatReconDate(it.date)}</td>
                            <td style={{ padding: "7px 10px", fontWeight: 600, color: "#0f172a" }}>{it.accountName || "—"}</td>
                            <td style={{ padding: "7px 10px", color: "#475569" }}>{it.typeLabel || "Transaction"}</td>
                            <td style={{ padding: "7px 10px", color: "#0f172a" }}>{it.contact || "—"}</td>
                            <td style={{ padding: "7px 10px", color: "#475569" }}>
                              {it.description || "—"}
                              {it.reference && it.description !== it.reference ? ` (${it.reference})` : ""}
                            </td>
                            <td style={{
                              padding: "7px 10px",
                              textAlign: "right",
                              fontWeight: 600,
                              fontVariantNumeric: "tabular-nums",
                              color: it.direction === "out" ? "#b91c1c" : "#166534",
                            }}>
                              {formatReconSignedMoney(it.signedAmount, sym)}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
                {result.unreconciledItemsTruncated && (
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "#64748b" }}>
                    Showing the first {items.length} unreconciled ledger items for this period.
                  </div>
                )}
              </div>

              {/* Scope Note */}
              <div style={{ padding: "10px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", fontSize: "11.5px", color: "#64748b", lineHeight: 1.5 }}>
                Xero and QuickBooks APIs report unreconciled ledger transactions, lock dates, and closing ledger balances, not untouched bank feed lines. Entering the actual month-end bank balance in EoM cash balances verifies full bank-to-ledger alignment.
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
