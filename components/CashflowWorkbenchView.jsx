import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import TaxTransferBreakdownDrawer from "./TaxTransferBreakdownDrawer";
import DeferredSearchInput from "./DeferredSearchInput";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { performTransactionsUpdate } from "../services/reconTransactionsMerge";
import {
  formatDateDMmmYy,
  buildAlignedComparison,
  summarizeSettlementVariances,
  buildCombinedTaxBreakdown,
  formatTaxTotalTooltip,
  getPulseCardDisplay,
  formatPulseRefLabel,
} from "../utils/cashflowComparisonHelpers";
export { buildAlignedComparison, summarizeSettlementVariances };

const TX_SEARCH_META_CACHE = new WeakMap();

export const VALID_RECON_CATEGORIES = [
  "Revenue",
  "Outgoings",
  "Contractors",
  "Direct costs",
  "Dividends",
  "Salaries",
  "PAYE",
  "Pension",
  "Transfer",
  "Corp tax",
  "VAT",
  "Non-operating income",
  "Non-operating expenses",
  "Other"
];

const CATEGORY_COLORS = {
  Revenue: { bg: "#dcfce7", color: "#166534", border: "#86efac" },
  Contractors: { bg: "#dbeafe", color: "#1e40af", border: "#93c5fd" },
  "Direct costs": { bg: "#fef3c7", color: "#92400e", border: "#fde68a" },
  Salaries: { bg: "#f3e8ff", color: "#6b21a8", border: "#d8b4fe" },
  PAYE: { bg: "#ede9fe", color: "#5b21b6", border: "#c4b5fd" },
  Pension: { bg: "#e0e7ff", color: "#3730a3", border: "#a5b4fc" },
  Dividends: { bg: "#fae8ff", color: "#86198f", border: "#f0abfc" },
  Outgoings: { bg: "#f1f5f9", color: "#334155", border: "#cbd5e1" },
  Transfer: { bg: "#e2e8f0", color: "#475569", border: "#94a3b8" },
  "Corp tax": { bg: "#fee2e2", color: "#991b1b", border: "#fca5a5" },
  VAT: { bg: "#ffedd5", color: "#9a3412", border: "#fdba74" },
  "Non-operating income": { bg: "#ecfdf5", color: "#065f46", border: "#a7f3d0" },
  "Non-operating expenses": { bg: "#fef2f2", color: "#991b1b", border: "#fecaca" },
  Other: { bg: "#f3f4f6", color: "#374151", border: "#d1d5db" },
};

export function formatGBP(val) {
  if (val == null || val === "" || isNaN(Number(val))) return "£0.00";
  const num = Number(val);
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatAmountGBP(val, isNegative = false) {
  if (val == null || val === "") return "";
  const s = String(val).trim();
  const clean = s.replace(/[£,\s]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return s;
  const isNeg = num < 0 || isNegative || s.startsWith("-") || s.includes("-");
  const abs = Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return isNeg ? `-£${abs}` : `£${abs}`;
}

export function parseAmount(val) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const clean = String(val).replace(/[£,\s]/g, "");
  const num = parseFloat(clean);
  return isNaN(num) ? 0 : num;
}

export function formatAmount2DP(val) {
  if (val == null || val === "") return "";
  const num = parseAmount(val);
  if (num === 0 && (val === 0 || val === "0" || val === "0.00" || val === "£0.00")) return "£0.00";
  if (num === 0) return "£0.00";
  const sign = num < 0 ? "-" : "";
  return `${sign}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Renders a side-by-side comparison for Revenue, Contractors, or Direct costs.
 * Matches are aligned horizontally on the exact same row, with unmatched items
 * organized cleanly underneath on their respective sides.
 */
function AlignedBreakdownView({
  type = "revenue",
  bankItems = [],
  pulseItems = [],
  comparison: externalComparison = null,
  title = "Revenue matching",
  subtitle = "Bank deposits tagged as revenue vs paid invoices in Pulse:"
}) {
  const comparison = useMemo(() => {
    return externalComparison || buildAlignedComparison(bankItems, pulseItems, { type });
  }, [externalComparison, bankItems, pulseItems, type]);

  const { matchedPairs, unmatchedBank, unmatchedPulse, variancePairs = [], totalCashVariance = 0 } = comparison;

  const isCredit = type === "revenue";
  const bankTheme = isCredit
    ? { title: "Bank deposits (revenue)", bg: "#f0fdf4", border: "#bbf7d0", text: "#166534" }
    : {
      title: `Bank debits (${type === "contractors" ? "contractors" : "direct costs"})`,
      bg: type === "contractors" ? "#fff7ed" : "#fefce8",
      border: type === "contractors" ? "#fed7aa" : "#fef08a",
      text: type === "contractors" ? "#c2410c" : "#a16207"
    };

  const pulseTheme = {
    title:
      type === "revenue"
        ? "Pulse invoices paid in month"
        : type === "contractors"
          ? "Pulse contractors paid"
          : "Pulse direct costs in month",
    bg: "#eff6ff",
    border: "#bfdbfe",
    text: "#1e40af"
  };

  const getBankAmt = (b) => {
    const inVal = parseAmount(b?.inAmt);
    const outVal = parseAmount(b?.outAmt);
    if (isCredit) {
      if (inVal > 0) return inVal;
      if (outVal > 0) return -outVal;
      return b?.amount || 0;
    }
    if (outVal > 0) return outVal;
    if (inVal > 0) return -inVal;
    return b?.amount || 0;
  };

  const renderBankStatusBadge = (pair, isSum = false) => {
    if (pair.hasVariance) {
      return (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "3px",
            padding: "2px 6px",
            background: "#fef3c7",
            color: "#92400e",
            borderRadius: "4px",
            fontSize: "10px",
            fontWeight: "700",
            border: "1px solid #fde68a"
          }}
        >
          ✓ Matched • FX / fee variance
        </span>
      );
    }
    return (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "3px",
          padding: "2px 6px",
          background: "#dcfce7",
          color: "#166534",
          borderRadius: "4px",
          fontSize: "10px",
          fontWeight: "700",
          border: "1px solid #86efac"
        }}
      >
        {isSum ? "✓ Matched sum" : "✓ Matched"}
      </span>
    );
  };

  const renderPulseStatusBadge = (pair, isSum = false) => {
    if (pair.hasVariance) {
      const impactStr = `${pair.cashImpact >= 0 ? "+" : ""}${formatGBP(pair.cashImpact)}`;
      const pctStr = `${pair.variancePct >= 0 ? "+" : ""}${pair.variancePct.toFixed(1)}%`;
      return (
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: "3px",
            padding: "2px 6px",
            background: "#fef3c7",
            color: "#92400e",
            borderRadius: "4px",
            fontSize: "10px",
            fontWeight: "700",
            border: "1px solid #fde68a"
          }}
          title="Permanent settlement difference absorbed in this month's cashflow adjustment"
        >
          Cash impact: {impactStr} ({pctStr})
        </span>
      );
    }
    return (
      <span
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "3px",
          padding: "2px 6px",
          background: "#dcfce7",
          color: "#166534",
          borderRadius: "4px",
          fontSize: "10px",
          fontWeight: "700",
          border: "1px solid #86efac"
        }}
      >
        {isSum ? "✓ Matched sum" : "✓ Matched"}
      </span>
    );
  };

  return (
    <div>
      <div
        style={{
          marginBottom: "12px",
          fontSize: "12px",
          color: "#475569",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "8px"
        }}
      >
        <span>
          <strong>{title}:</strong> {subtitle}
        </span>
        <div style={{ display: "flex", gap: "8px", fontSize: "11px", flexWrap: "wrap" }}>
          <span style={{ padding: "2px 8px", background: "#dcfce7", color: "#166534", borderRadius: "10px", fontWeight: "600" }}>
            ✓ {matchedPairs.length} matched
          </span>
          {variancePairs.length > 0 && (
            <span style={{ padding: "2px 8px", background: "#fef3c7", color: "#92400e", borderRadius: "10px", fontWeight: "600", border: "1px solid #fde68a" }}>
              {variancePairs.length} FX / settlement variance ({totalCashVariance >= 0 ? "+" : ""}{formatGBP(totalCashVariance)})
            </span>
          )}
          {(unmatchedBank.length > 0 || unmatchedPulse.length > 0) && (
            <span style={{ padding: "2px 8px", background: "#fee2e2", color: "#991b1b", borderRadius: "10px", fontWeight: "600" }}>
              ⚠️ {unmatchedBank.length + unmatchedPulse.length} unmatched ({unmatchedBank.length} bank, {unmatchedPulse.length} Pulse)
            </span>
          )}
        </div>
      </div>

      {variancePairs.length > 0 && (
        <div
          style={{
            marginBottom: "12px",
            padding: "9px 12px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: "6px",
            fontSize: "11.5px",
            color: "#92400e",
            lineHeight: "1.45"
          }}
        >
          <strong>FX / settlement variance ({totalCashVariance >= 0 ? "+" : ""}{formatGBP(totalCashVariance)} cash impact across {variancePairs.length} settled {variancePairs.length === 1 ? "item" : "items"}):</strong>{" "}
          Absorbed permanently via the category adjustment in Cashflow finalisation — do not carry over to next month.
        </div>
      )}

      {/* Column Headers */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "8px" }}>
        <div style={{ fontWeight: "700", fontSize: "12px", color: bankTheme.text, padding: "5px 10px", background: bankTheme.bg, borderRadius: "6px", border: `1px solid ${bankTheme.border}` }}>
          {bankTheme.title} ({bankItems.length})
        </div>
        <div style={{ fontWeight: "700", fontSize: "12px", color: pulseTheme.text, padding: "5px 10px", background: pulseTheme.bg, borderRadius: "6px", border: `1px solid ${pulseTheme.border}` }}>
          {pulseTheme.title} ({pulseItems.length})
        </div>
      </div>

      {/* SECTION 1: Matched Pairs (Aligned Vertically Side-by-Side) */}
      {matchedPairs.length > 0 && (
        <div style={{ marginBottom: "18px" }}>
          <div
            style={{
              fontSize: "11px",
              fontWeight: "700",
              color: "#166534",
              letterSpacing: "0.3px",
              marginBottom: "8px",
              display: "flex",
              alignItems: "center",
              gap: "6px"
            }}
          >
            <span>✓ Matched pairs ({matchedPairs.length})</span>
            <div style={{ flex: 1, height: "1px", background: "#bbf7d0" }} />
          </div>

          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            {matchedPairs.map((pair, idx) => {
              const isMultiBank = pair.isMultiBank && Array.isArray(pair.bank);
              const isMultiPulse = pair.isMultiPulse && Array.isArray(pair.pulse);
              const totalBank = isMultiBank
                ? pair.bank.reduce((acc, b) => acc + parseAmount(getBankAmt(b)), 0)
                : parseAmount(getBankAmt(pair.bank));
              const totalPulse = isMultiPulse
                ? pair.pulse.reduce((acc, p) => acc + parseAmount(p.amount), 0)
                : parseAmount(pair.pulse?.amount);
              const bankCardBorder = pair.hasVariance ? "#fcd34d" : bankTheme.border;
              const pulseCardBorder = pair.hasVariance ? "#fcd34d" : pulseTheme.border;

              return (
                <div key={idx} style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", alignItems: "stretch" }}>
                  {/* Left: Bank Item(s) */}
                  <div
                    style={{
                      padding: "8px 10px",
                      background: bankTheme.bg,
                      border: `1px solid ${bankCardBorder}`,
                      borderRadius: "6px",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                    }}
                  >
                    {isMultiBank ? (
                      <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                          <div>
                            <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b" }}>
                              {pair.bank[0]?.payee || "Multiple deposits"}
                            </span>
                            <span style={{ display: "inline-block", marginLeft: "6px", fontSize: "10px", background: "#e0e7ff", color: "#3730a3", padding: "1px 5px", borderRadius: "4px", fontWeight: "700" }}>
                              {pair.bank.length} deposits
                            </span>
                          </div>
                          <span style={{ fontWeight: "700", fontSize: "12px", color: bankTheme.text, whiteSpace: "nowrap" }}>
                            £{totalBank.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                          </span>
                        </div>
                        <div style={{ display: "flex", flexDirection: "column", gap: "3px", background: "rgba(255,255,255,0.7)", padding: "4px 6px", borderRadius: "4px", border: "1px solid rgba(0,0,0,0.06)" }}>
                          {pair.bank.map((b, bIdx) => (
                            <div key={bIdx} style={{ display: "flex", justifyContent: "space-between", fontSize: "11px", color: "#475569" }}>
                              <span>{formatDateDMmmYy(b.date) || "Date"}: {b.particulars || b.ref || "Payment"}</span>
                              <strong style={{ color: "#1e293b" }}>{formatAmount2DP(getBankAmt(b)) || "£0.00"}</strong>
                            </div>
                          ))}
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "2px", gap: "6px", flexWrap: "wrap" }}>
                          <span>
                            Combined match to {formatPulseRefLabel(
                              Array.isArray(pair.pulse) ? pair.pulse[0] : pair.pulse,
                              type,
                              Array.isArray(pair.pulse) ? "Pulse items" : "Pulse item"
                            )}
                          </span>
                          {renderBankStatusBadge(pair, true)}
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                          <div style={{ display: "flex", flexDirection: "column" }}>
                            <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b", wordBreak: "break-word" }}>
                              {pair.bank.payee || pair.bank.particulars || "Deposit"}
                            </span>
                            {pair.bank.payee && pair.bank.particulars && pair.bank.particulars !== pair.bank.payee && (
                              <span style={{ fontSize: "11px", color: "#64748b", marginTop: "1px" }}>
                                {pair.bank.particulars}
                              </span>
                            )}
                          </div>
                          <span style={{ fontWeight: "700", fontSize: "12px", color: bankTheme.text, whiteSpace: "nowrap" }}>
                            {formatAmount2DP(getBankAmt(pair.bank)) || "£0.00"}
                          </span>
                        </div>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "4px", gap: "6px", flexWrap: "wrap" }}>
                          <span>{formatDateDMmmYy(pair.bank.date) || "No date"}{pair.bank.ref ? ` • ${pair.bank.ref}` : ""}</span>
                          {renderBankStatusBadge(pair, false)}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* Right: Pulse Item(s) */}
                  <div
                    style={{
                      padding: "8px 10px",
                      background: pulseTheme.bg,
                      border: `1px solid ${pulseCardBorder}`,
                      borderRadius: "6px",
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                    }}
                  >
                    {isMultiPulse ? (() => {
                      const groupHeader = getPulseCardDisplay(pair.pulse[0], type).header || "Multiple items";
                      const multiFooterFallback = type === "contractors"
                        ? "Combined contractor bill"
                        : type === "direct_costs"
                          ? "Combined direct costs"
                          : "Combined Pulse items";
                      const multiFooterStatus = pair.pulse[0]?.status || (type === "revenue" ? "Paid" : "");
                      return (
                        <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                            <div>
                              <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b" }}>
                                {groupHeader}
                              </span>
                              <span style={{ display: "inline-block", marginLeft: "6px", fontSize: "10px", background: "#dbeafe", color: "#1e40af", padding: "1px 5px", borderRadius: "4px", fontWeight: "700" }}>
                                {pair.pulse.length} items
                              </span>
                            </div>
                            <span style={{ fontWeight: "700", fontSize: "12px", color: pulseTheme.text, whiteSpace: "nowrap" }}>
                              £{totalPulse.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </span>
                          </div>
                          <div style={{ display: "flex", flexDirection: "column", gap: "4px", background: "rgba(255,255,255,0.7)", padding: "5px 6px", borderRadius: "4px", border: "1px solid rgba(0,0,0,0.06)" }}>
                            {pair.pulse.map((p, pIdx) => {
                              const itemDisplay = getPulseCardDisplay(p, type);
                              let lineLabel = "";
                              if (type === "contractors") {
                                lineLabel = itemDisplay.header && itemDisplay.header !== groupHeader
                                  ? [itemDisplay.header, itemDisplay.subtext || itemDisplay.context].filter(Boolean).join(" — ")
                                  : (itemDisplay.subtext || itemDisplay.context || itemDisplay.header);
                              } else if (type === "direct_costs") {
                                const parts = [];
                                if (itemDisplay.header && itemDisplay.header !== groupHeader) parts.push(itemDisplay.header);
                                if (itemDisplay.subtext) parts.push(itemDisplay.subtext);
                                if (itemDisplay.context) parts.push(itemDisplay.context);
                                lineLabel = parts.filter(Boolean).join(" — ") || itemDisplay.header || p.job || formatPulseRefLabel(p, type, "Direct cost");
                              } else {
                                lineLabel = p.job || p.description || formatPulseRefLabel(p, type, "Pulse item");
                              }
                              return (
                                <div key={pIdx} style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", fontSize: "11px", color: "#475569" }}>
                                  <span style={{ wordBreak: "break-word", marginRight: "8px" }} title={lineLabel}>
                                    {lineLabel}
                                  </span>
                                  <strong style={{ color: "#1e293b", whiteSpace: "nowrap" }}>{formatAmount2DP(p.amount) || "£0.00"}</strong>
                                </div>
                              );
                            })}
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "2px", gap: "6px", flexWrap: "wrap" }}>
                            <span>
                              {formatPulseRefLabel(pair.pulse[0], type, multiFooterFallback)}{multiFooterStatus ? ` • ${multiFooterStatus}` : ""}
                            </span>
                            {renderPulseStatusBadge(pair, true)}
                          </div>
                        </div>
                      );
                    })() : (() => {
                      const display = getPulseCardDisplay(pair.pulse, type);
                      const singleFooterFallback = type === "contractors"
                        ? "Contractor bill"
                        : type === "direct_costs"
                          ? "Direct cost"
                          : "Pulse item";
                      const singleFooterStatus = pair.pulse.status || (type === "revenue" ? "Paid" : "");
                      return (
                        <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                            <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                              <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b", wordBreak: "break-word" }}>
                                {display.header}
                              </span>
                              {display.subtext && (
                                <span style={{ fontSize: "11px", color: "#475569", marginTop: "1px", wordBreak: "break-word" }}>
                                  {display.subtext}
                                </span>
                              )}
                              {display.context && (
                                <span style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px", wordBreak: "break-word" }}>
                                  Job: {display.context}
                                </span>
                              )}
                            </div>
                            <span style={{ fontWeight: "700", fontSize: "12px", color: pulseTheme.text, whiteSpace: "nowrap" }}>
                              {formatAmount2DP(pair.pulse.amount) || "£0.00"}
                            </span>
                          </div>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "4px", gap: "6px", flexWrap: "wrap" }}>
                            <span>
                              {formatPulseRefLabel(pair.pulse, type, singleFooterFallback)}{singleFooterStatus ? ` • ${singleFooterStatus}` : ""}
                            </span>
                            {renderPulseStatusBadge(pair, false)}
                          </div>
                        </div>
                      );
                    })()}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* SECTION 2: Unmatched Items (Organized side-by-side below matched pairs) */}
      {unmatchedBank.length > 0 || unmatchedPulse.length > 0 ? (
        <div>
          <div
            style={{
              fontSize: "11px",
              fontWeight: "700",
              color: "#b91c1c",
              textTransform: "uppercase",
              letterSpacing: "0.3px",
              marginBottom: "8px",
              display: "flex",
              alignItems: "center",
              gap: "6px"
            }}
          >
            <span>⚠️ Unmatched items (pending resolution)</span>
            <div style={{ flex: 1, height: "1px", background: "#fecaca" }} />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", alignItems: "flex-start" }}>
            {/* Unmatched Bank Items */}
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div style={{ fontSize: "11px", fontWeight: "600", color: "#64748b" }}>
                Unmatched bank ({unmatchedBank.length})
              </div>
              {unmatchedBank.length === 0 ? (
                <div style={{ padding: "12px", background: "#f8fafc", borderRadius: "6px", border: "1px dashed #cbd5e1", fontSize: "11px", color: "#94a3b8", textAlign: "center" }}>
                  ✓ All bank items matched
                </div>
              ) : (
                unmatchedBank.map((b, i) => {
                  const signedAmt = parseAmount(getBankAmt(b));
                  const isOppositeDirection = signedAmt < 0;
                  return (
                    <div key={i} style={{ padding: "8px 10px", background: "#fff1f2", border: "1px solid #fecdd3", borderRadius: "6px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start" }}>
                        <div style={{ display: "flex", flexDirection: "column" }}>
                          <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b" }}>
                            {b.payee || b.particulars || "Deposit"}
                          </span>
                          {b.payee && b.particulars && b.particulars !== b.payee && (
                            <span style={{ fontSize: "11px", color: "#64748b", marginTop: "1px" }}>
                              {b.particulars}
                            </span>
                          )}
                        </div>
                        <span style={{ fontWeight: "700", fontSize: "12px", color: "#e11d48" }}>
                          {formatAmount2DP(signedAmt) || "£0.00"}
                        </span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "6px", flexWrap: "wrap", gap: "4px" }}>
                        <span>{formatDateDMmmYy(b.date) || "No date"}{b.ref ? ` • ${b.ref}` : ""}</span>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          {isOppositeDirection && (
                            <span style={{ padding: "2px 6px", background: "#fef3c7", color: "#b45309", borderRadius: "4px", fontSize: "10px", fontWeight: "700", border: "1px solid #fde68a" }}>
                              {isCredit ? "Outflow tagged as Revenue" : "Inflow tagged as expense"}
                            </span>
                          )}
                          <span style={{ padding: "2px 6px", background: "#fee2e2", color: "#991b1b", borderRadius: "4px", fontSize: "10px", fontWeight: "700", border: "1px solid #fca5a5" }}>
                            Unmatched
                          </span>
                        </div>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Unmatched Pulse Items */}
            <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
              <div style={{ fontSize: "11px", fontWeight: "600", color: "#64748b" }}>
                Unmatched Pulse ({unmatchedPulse.length})
              </div>
              {unmatchedPulse.length === 0 ? (
                <div style={{ padding: "12px", background: "#f8fafc", borderRadius: "6px", border: "1px dashed #cbd5e1", fontSize: "11px", color: "#94a3b8", textAlign: "center" }}>
                  ✓ All pulse items matched
                </div>
              ) : (
                unmatchedPulse.map((p, i) => {
                  const display = getPulseCardDisplay(p, type);
                  const unmatchedFooterFallback = type === "contractors"
                    ? "Contractor bill"
                    : type === "direct_costs"
                      ? "Direct cost"
                      : "Invoice";
                  const unmatchedFooterStatus = p.status || (type === "revenue" ? "Paid" : "");
                  return (
                    <div key={i} style={{ padding: "8px 10px", background: "#fff1f2", border: "1px solid #fecdd3", borderRadius: "6px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                        <div style={{ display: "flex", flexDirection: "column", minWidth: 0 }}>
                          <span style={{ fontWeight: "700", fontSize: "12px", color: "#1e293b", wordBreak: "break-word" }}>
                            {display.header}
                          </span>
                          {display.subtext && (
                            <span style={{ fontSize: "11px", color: "#475569", marginTop: "1px", wordBreak: "break-word" }}>
                              {display.subtext}
                            </span>
                          )}
                          {display.context && (
                            <span style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px", wordBreak: "break-word" }}>
                              Job: {display.context}
                            </span>
                          )}
                        </div>
                        <span style={{ fontWeight: "700", fontSize: "12px", color: "#e11d48", whiteSpace: "nowrap" }}>
                          {formatAmount2DP(p.amount) || "£0.00"}
                        </span>
                      </div>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", fontSize: "11px", color: "#64748b", marginTop: "6px" }}>
                        <span>{formatPulseRefLabel(p, type, unmatchedFooterFallback)}{unmatchedFooterStatus ? ` • ${unmatchedFooterStatus}` : ""}</span>
                        <span style={{ padding: "2px 6px", background: "#fee2e2", color: "#991b1b", borderRadius: "4px", fontSize: "10px", fontWeight: "700", border: "1px solid #fca5a5" }}>
                          Unmatched
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>
        </div>
      ) : matchedPairs.length === 0 ? (
        <div style={{ padding: "40px 20px", textAlign: "center", color: "#94a3b8", fontSize: "12px", background: "#f8fafc", borderRadius: "8px", border: "1px dashed #cbd5e1" }}>
          No comparison items found for this category.
        </div>
      ) : null}
    </div>
  );
}

export { performTransactionsUpdate };


export default function CashflowWorkbenchView({
  reconData,
  selectedClient,
  clientInfo,
  eomMonthKey,
  effectiveMonthKey,
  automationCommanderSheetId,
  onRefresh,
  onTabCreated,
  isAdmin = false,
  isReadOnly = false,
  groupedElements = [],
  targetCol = null,
  nextCol = null,
  isCombinedTransferMode = false,
  combinedTransferTxVal = null,
  getCategoryTxAmount,
  isReconUsedForRow,
  isReconUsedForTransfer,
  onUseReconFigures,
  onUseCombinedTransferRecon,
  onStartEdit,
  onToggleResolved,
  onOpenNote,
  onOpenOffsetModal,
  onRequestMatchAll,
  onSwitchToMatrix,
  onRegisterActions,
  onLiveSignedActualsChange,
  onLiveUnreconItemsChange,
  onLiveSettlementVariancesChange,
  onLiveTaxBreakdownChange,
  onApplyVarianceNote,
  applyingRecon = false,
  applyingReconRow = null,
  resolvingCellKey = null,
  matchingActuals = false
}) {
  const [bankTxns, setBankTxns] = useState([]);
  const [unreconItems, setUnreconItems] = useState([]);
  const [filterCategory, setFilterCategory] = useState("ALL");
  const [filterAccount, setFilterAccount] = useState("ALL");
  const [groupByAccount, setGroupByAccount] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [activeRightTab, setActiveRightTab] = useState("variance");
  const [selectedUploadAccount, setSelectedUploadAccount] = useState(reconData?.trackedBankAccounts?.[0] || "");

  // Ingestion & Sync states
  const [fetchingApi, setFetchingApi] = useState(false);
  const [updatingTxns, setUpdatingTxns] = useState(false);
  const [apiMsg, setApiMsg] = useState("");
  const [syncing, setSyncing] = useState(false);
  const [syncMsg, setSyncMsg] = useState("");
  const [autoSaveStatus, setAutoSaveStatus] = useState("saved"); // "saved" | "saving" | "error"
  const autoSaveTimerRef = useRef(null);
  const saveQueueRef = useRef(Promise.resolve());
  const pendingSaveCountRef = useRef(0);
  const needsRefreshAfterQueueRef = useRef(false);
  const pendingDebounceArgsRef = useRef(null);
  const onRefreshRef = useRef(onRefresh);
  onRefreshRef.current = onRefresh;
  const lastBankTxnsMutationWasUserEditRef = useRef(false);

  const [creatingTab, setCreatingTab] = useState(false);
  const [tabError, setTabError] = useState("");
  const [localHasTargetTab, setLocalHasTargetTab] = useState(null);
  const [customModal, setCustomModal] = useState(null); // { title: string, message: string, type: 'success' | 'error' | 'info' }
  const [updatingDa1, setUpdatingDa1] = useState(false);
  const [dismissingNew, setDismissingNew] = useState(false);
  const da1Platform = reconData?.accountingPlatform || reconData?.da1Platform || "Xero";

  // Guided Setup Flow states
  const [isGuidedSetupOpen, setIsGuidedSetupOpen] = useState(false);
  const [guidedStep, setGuidedStep] = useState(1); // 1: import, 2: unreconciled accounts, 3: verify unreconciled, 4: review categories
  const [guidedCashAccountIdx, setGuidedCashAccountIdx] = useState(0);
  const [showSetupCompletePopup, setShowSetupCompletePopup] = useState(false);
  const [guidedReviewSearch, setGuidedReviewSearch] = useState("");
  const [isFinishingGuided, setIsFinishingGuided] = useState(false);

  const handleUpdateDa1Platform = async (newPlatform) => {
    if (isReadOnly || !clientInfo?.reconSheetId || !reconData?.reconTabName) return;
    setUpdatingDa1(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_recon_da1_platform",
          reconSheetId: clientInfo.reconSheetId,
          tabName: reconData.reconTabName,
          platform: newPlatform,
          clientName: selectedClient
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || (isAdmin ? "Failed to update platform in DA1" : "Failed to update statement platform"));
      setApiMsg(`✓ Statement platform set to ${data.platform}${isAdmin ? " in DA1" : ""}`);
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Error setting DA1 platform:", err);
      setApiMsg(`⚠️ ${err.message}`);
    } finally {
      setUpdatingDa1(false);
    }
  };

  // Paste / Upload Modal states
  const [showPasteModal, setShowPasteModal] = useState(false);
  const [uploadMode, setUploadMode] = useState("file"); // "file" | "paste"
  const [pasteRawText, setPasteRawText] = useState("");
  const [pasteParsing, setPasteParsing] = useState(false);
  const [parsedPreview, setParsedPreview] = useState(null);
  const [parsedItems, setParsedItems] = useState([]);
  const [showSkippedAccordion, setShowSkippedAccordion] = useState(false);
  const [isDragOver, setIsDragOver] = useState(false);
  const [filterOnlyUnreconSection, setFilterOnlyUnreconSection] = useState(true);
  const [salariesDrawerOpen, setSalariesDrawerOpen] = useState(false);
  const [staffBreakdownOpen, setStaffBreakdownOpen] = useState(false);
  const [taxDrawerOpen, setTaxDrawerOpen] = useState(false);
  const [taxTxnsListOpen, setTaxTxnsListOpen] = useState(false);
  const [copiedNote, setCopiedNote] = useState(false);
  const [applyingSalariesNote, setApplyingSalariesNote] = useState(false);

  const handleApplySalariesNote = async () => {
    if (isReadOnly || !reconData?.generatedSalariesNote || !clientInfo?.clientSheetId) return;
    const salariesRowObj = (reconData?.rows || []).find(r => r.mappedItemType === "salaries");
    const targetAdjRow = salariesRowObj?.targetAdjustmentRow || 9;
    if (!targetCol) return;

    setApplyingSalariesNote(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientSheetId: clientInfo.clientSheetId,
          cashTabSheetId: reconData.cashTabSheetId,
          sheetRow: targetAdjRow,
          colIdx: targetCol.colIdx,
          note: reconData.generatedSalariesNote,
          clientName: selectedClient,
          automationCommanderSheetId
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save note");

      setApiMsg("✓ Salaries explanation note saved to cashflow adjustment.");
      if (onRefresh) onRefresh();
    } catch (err) {
      setApiMsg(`⚠️ ${err.message || "Failed to save salaries note"}`);
    } finally {
      setApplyingSalariesNote(false);
    }
  };

  // Default primary account derived from trackedBankAccounts
  const defaultAccount = useMemo(() => {
    return (reconData?.trackedBankAccounts || []).find(a => a.toLowerCase().includes("primary")) || reconData?.trackedBankAccounts?.[0] || "";
  }, [reconData?.trackedBankAccounts]);

  // Cash bank accounts
  const cashAccounts = useMemo(() => {
    const tracked = (reconData?.trackedBankAccounts || []).filter(Boolean);
    if (tracked.length > 0) return tracked;
    return [defaultAccount || "Primary bank account"];
  }, [reconData?.trackedBankAccounts, defaultAccount]);

  // Non-cash bank accounts (e.g. corporate credit cards — P&L additions only, excluded from cashflow totals)
  const nonCashAccounts = useMemo(() => {
    return (reconData?.trackedNonCashBankAccounts || [])
      .map(a => String(a?.name || a || "").trim())
      .filter(Boolean);
  }, [reconData?.trackedNonCashBankAccounts]);

  const nonCashAccountSet = useMemo(() => {
    return new Set(nonCashAccounts.map(a => a.toLowerCase()));
  }, [nonCashAccounts]);

  const isNonCashAccountName = useCallback((accName) => {
    const clean = String(accName || "").trim().toLowerCase();
    return Boolean(clean && nonCashAccountSet.has(clean));
  }, [nonCashAccountSet]);

  const guidedUnreconAccounts = useMemo(() => {
    return [
      ...cashAccounts.map(name => ({ name, isNonCash: false })),
      ...nonCashAccounts.map(name => ({ name, isNonCash: true }))
    ];
  }, [cashAccounts, nonCashAccounts]);

  const nonCashUnreconItems = useMemo(() => {
    return (unreconItems || []).filter(u => Boolean(u.isNonCash || isNonCashAccountName(u.accountName)));
  }, [unreconItems, isNonCashAccountName]);

  const cashUnreconItems = useMemo(() => {
    return (unreconItems || []).filter(u => !Boolean(u.isNonCash || isNonCashAccountName(u.accountName)));
  }, [unreconItems, isNonCashAccountName]);

  // Brand new recon sheet check (no bank transactions and no unreconciled additions; stay on Get Started while Guided Setup is open)
  const hasStartedRecon = !isGuidedSetupOpen && ((bankTxns && bankTxns.length > 0) || (unreconItems && unreconItems.length > 0));

  // Tab check
  const hasTargetTab = localHasTargetTab !== null ? localHasTargetTab : Boolean(reconData?.hasTargetTab);
  const tabName = reconData?.reconTabName || "";

  // Silently ensure month workspace is created in background
  const autoProvisionAttemptedKeyRef = useRef("");
  const provisionKey = `${selectedClient || ""}::${tabName || effectiveMonthKey || ""}`;

  const handleCreateTab = useCallback(async () => {
    if (isReadOnly) return;
    if (!clientInfo?.reconSheetId && !clientInfo?.reconSheetUrl) {
      setTabError("No reconciliation configuration found for this client.");
      return;
    }
    autoProvisionAttemptedKeyRef.current = provisionKey;
    setCreatingTab(true);
    setTabError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ensure_recon_tab",
          reconSheetId: clientInfo.reconSheetId,
          reconSheetUrl: clientInfo.reconSheetUrl,
          tabName,
          targetMonthKey: reconData?.targetMonthKey || effectiveMonthKey,
          targetDateInput: reconData?.targetMonthKey ? `${reconData.targetMonthKey}-01` : (effectiveMonthKey ? `${effectiveMonthKey}-01` : new Date().toISOString()),
          clientName: selectedClient
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok || !data?.success) throw new Error(data?.error || "Failed to initialize month workspace");

      setLocalHasTargetTab(true);
      if (onTabCreated) onTabCreated(data.tabName);
      else if (onRefresh) onRefresh();
    } catch (err) {
      console.warn("Month preparation error:", err.message);
      setTabError(err.message || "Failed to initialize month workspace");
    } finally {
      setCreatingTab(false);
    }
  }, [clientInfo, tabName, reconData, effectiveMonthKey, selectedClient, provisionKey, onTabCreated, onRefresh, isReadOnly]);

  // Auto-provision month if missing in recon sheet (at most once per client/month selection)
  useEffect(() => {
    if (
      reconData &&
      reconData.hasTargetTab === false &&
      !creatingTab &&
      !tabError &&
      autoProvisionAttemptedKeyRef.current !== provisionKey
    ) {
      handleCreateTab();
    }
  }, [reconData, creatingTab, tabError, provisionKey, handleCreateTab]);

  // Sync state with incoming reconData.bankTransactions / reconData.unreconciledItems
  // (Only depend on the transaction arrays so optimistic Cash table updates in CashflowReconTab never overwrite local transaction edits)
  useEffect(() => {
    if (isGuidedSetupOpen) return;
    if (reconData?.bankTransactions || reconData?.unreconciledItems) {
      const rawBankTxns = reconData.bankTransactions || [];
      const rawUnreconItems = (reconData.unreconciledItems || []).map((item, idx) => {
        const itemIsNonCash = Boolean(item.isNonCash || isNonCashAccountName(item.accountName));
        const rawCat = String(item.category || "").trim();
        const resolvedPl = item.plCategory || (rawCat && rawCat !== "Outgoings" && rawCat !== "Revenue" ? rawCat : "");
        return {
          ...item,
          id: item.id || (item.rowNum ? `unrec_${item.rowNum}` : `unrec_${idx}_${Date.now()}`),
          accountName: item.accountName || (itemIsNonCash ? "" : defaultAccount),
          isNonCash: itemIsNonCash,
          ...(itemIsNonCash ? { cashflowCategory: "", plCategory: resolvedPl } : {}),
          vatApplies: item.vatApplies || "No",
          isReconciled: false
        };
      });

      // Match rawBankTxns with cash-only rawUnreconItems to identify which bank transactions are unreconciled
      const unreconMatchedIndices = new Set();
      const mappedBankTxns = rawBankTxns.map((tx, idx) => {
        const txOut = Math.abs(parseAmount(tx.outAmount || tx.outAmt));
        const txIn = Math.abs(parseAmount(tx.inAmount || tx.inAmt));
        const txAbsAmt = txOut > 0 ? txOut : txIn;
        const txNormDate = formatDateDMmmYy(tx.date);

        const unrecIdx = rawUnreconItems.findIndex((u, uIdx) => {
          if (unreconMatchedIndices.has(uIdx)) return false;
          if (u.isNonCash) return false;
          const uRawAmt = parseAmount(u.amount || u.outAmount);
          const uAbsAmt = Math.abs(uRawAmt);
          const amtMatch = Math.abs(txAbsAmt - uAbsAmt) < 0.01;
          const uNormDate = formatDateDMmmYy(u.date);
          const dateMatch = (txNormDate && uNormDate) ? (txNormDate === uNormDate) : true;
          const payeeMatch = (tx.payee && u.payee) ? (tx.payee.toLowerCase().includes(u.payee.toLowerCase()) || u.payee.toLowerCase().includes(tx.payee.toLowerCase())) : false;
          return amtMatch && (dateMatch || payeeMatch);
        });

        if (unrecIdx !== -1) {
          unreconMatchedIndices.add(unrecIdx);
          const matchedUn = rawUnreconItems[unrecIdx];
          const rawCat = String(matchedUn.category || "").trim();
          const isKnownCashflow = VALID_RECON_CATEGORIES.some(c => c.toLowerCase() === rawCat.toLowerCase() && c.toLowerCase() !== "outgoings");
          const resolvedCat = isKnownCashflow
            ? (VALID_RECON_CATEGORIES.find(c => c.toLowerCase() === rawCat.toLowerCase()) || rawCat)
            : (rawCat.toLowerCase() === "outgoings" ? "Outgoings" : (tx.category || tx.suggestedCategory || (txIn > 0 ? "Revenue" : "Outgoings")));
          const resolvedPl = isKnownCashflow || rawCat.toLowerCase() === "outgoings" ? "" : rawCat;

          return {
            ...tx,
            id: tx.id || (tx.rowNum ? `row_${tx.rowNum}` : (matchedUn.id || `unrec_${matchedUn.rowNum || idx}`)),
            accountName: tx.accountName || matchedUn.accountName || defaultAccount,
            category: resolvedCat,
            suggestedCategory: resolvedCat,
            cashflowCategory: resolvedCat,
            plCategory: resolvedPl,
            vatApplies: matchedUn.vatApplies || "No",
            isReconciled: false,
            isNew: Boolean(tx.isNew)
          };
        }

        return {
          ...tx,
          id: tx.id || (tx.rowNum ? `row_${tx.rowNum}` : `bt_${idx}_${Date.now()}`),
          accountName: tx.accountName || defaultAccount,
          category: tx.category || tx.suggestedCategory || (txIn > 0 ? "Revenue" : "Outgoings"),
          suggestedCategory: tx.suggestedCategory || tx.category || (txIn > 0 ? "Revenue" : "Outgoings"),
          isNew: Boolean(tx.isNew),
          isReconciled: tx.isReconciled !== undefined ? tx.isReconciled : true
        };
      });

      // Add any cash unreconciled items that were not present in rawBankTxns (non-cash items stay in unreconItems only)
      rawUnreconItems.forEach((u, uIdx) => {
        if (!unreconMatchedIndices.has(uIdx) && !u.isNonCash) {
          const rawUAmt = parseAmount(u.amount);
          const isNeg = u.isNegative !== undefined ? u.isNegative : (rawUAmt < 0 || String(u.amount || "").includes("-"));
          const absAmt = Math.abs(rawUAmt);
          const rawCat = String(u.category || "").trim();
          const isKnownCashflow = VALID_RECON_CATEGORIES.some(c => c.toLowerCase() === rawCat.toLowerCase() && c.toLowerCase() !== "outgoings");
          const assignedCat = isKnownCashflow
            ? (VALID_RECON_CATEGORIES.find(c => c.toLowerCase() === rawCat.toLowerCase()) || rawCat)
            : (rawCat ? "Outgoings" : (isNeg ? "Outgoings" : "Revenue"));
          const assignedPl = isKnownCashflow || rawCat.toLowerCase() === "outgoings" ? "" : rawCat;

          mappedBankTxns.push({
            id: u.id || `unrec_only_${u.rowNum || uIdx}`,
            unreconRowNum: u.rowNum,
            date: u.date || "",
            payee: u.payee || "",
            particulars: u.particulars || "",
            reference: u.reference || "",
            outAmount: isNeg ? absAmt : 0,
            inAmount: !isNeg ? absAmt : 0,
            amount: absAmt,
            accountName: u.accountName || defaultAccount,
            plCategory: assignedPl,
            category: assignedCat,
            suggestedCategory: assignedCat,
            cashflowCategory: assignedCat,
            vatApplies: u.vatApplies || "No",
            isReconciled: false,
            isNew: false,
            source: "unreconciled_pasted"
          });
        }
      });

      lastBankTxnsMutationWasUserEditRef.current = false;
      setBankTxns(mappedBankTxns);
      setUnreconItems(rawUnreconItems);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reconData?.bankTransactions, reconData?.unreconciledItems, defaultAccount, isNonCashAccountName]);

  useEffect(() => {
    if (reconData?.hasTargetTab !== undefined) {
      setLocalHasTargetTab(Boolean(reconData.hasTargetTab));
    }
    if (reconData?.trackedBankAccounts?.length) {
      setSelectedUploadAccount(prev => prev || reconData.trackedBankAccounts[0]);
    }
  }, [reconData?.hasTargetTab, reconData?.trackedBankAccounts]);

  const assignReconciledRowNums = useCallback((list = []) => {
    let reconIdx = 0;
    return (list || []).map((t) => {
      if (t && t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted") {
        const assigned = { ...t, rowNum: reconIdx + 3 };
        reconIdx++;
        return assigned;
      }
      return t;
    });
  }, []);

  const enqueueReconWrite = useCallback((taskFn) => {
    pendingSaveCountRef.current += 1;
    setAutoSaveStatus("saving");
    const run = saveQueueRef.current.then(
      () => taskFn(),
      () => taskFn()
    );
    const settled = run
      .then(
        () => {},
        () => {}
      )
      .finally(() => {
        pendingSaveCountRef.current = Math.max(0, pendingSaveCountRef.current - 1);
        if (pendingSaveCountRef.current === 0 && needsRefreshAfterQueueRef.current) {
          needsRefreshAfterQueueRef.current = false;
          setTimeout(() => {
            onRefreshRef.current?.();
          }, 0);
        }
      });
    saveQueueRef.current = settled;
    return run;
  }, []);

  // Background Auto-Save to Recon Sheet (Do not save during Guided Setup unless explicitly forced upon completion)
  const triggerAutoSync = useCallback((txnsToSave, unreconToSave, options = {}) => {
    if (isGuidedSetupOpen && !options.force) return Promise.resolve();
    if (!clientInfo?.reconSheetId || !tabName) return Promise.resolve();
    return enqueueReconWrite(async () => {
      try {
        // 1. Sync bank transactions (Filter to only reconciled bank transactions)
        if (!options.unreconOnly) {
          const reconciledOnly = (txnsToSave || []).filter(t => t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted");
          const txResp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "sync_recon_bank_transactions",
              reconSheetId: clientInfo.reconSheetId,
              tabName,
              transactions: reconciledOnly,
              clientName: selectedClient
            })
          });
          const txData = await txResp.json();
          if (!txData.success) throw new Error(txData.error || "Failed to auto-sync transactions");

          // Assign rowNum (idx + 3) in memory ONLY for reconciled bank transactions
          if (Array.isArray(reconciledOnly) && reconciledOnly.length > 0) {
            setBankTxns(prev => assignReconciledRowNums(prev));
          }
        }

        // 2. Sync unreconciled items if present (including empty array when all items are cleared)
        if (Array.isArray(unreconToSave)) {
          const unrecResp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "sync_recon_unreconciled_items",
              reconSheetId: clientInfo.reconSheetId,
              tabName,
              unreconciledItems: unreconToSave,
              clientName: selectedClient
            })
          });
          const unrecData = await unrecResp.json();
          if (!unrecData.success) throw new Error(unrecData.error || "Failed to auto-sync unreconciled items");
        }
        if (pendingSaveCountRef.current <= 1) {
          setAutoSaveStatus("saved");
        }
      } catch (err) {
        console.warn("Background auto-sync error:", err);
        setAutoSaveStatus("error");
      }
    });
  }, [clientInfo, tabName, selectedClient, isGuidedSetupOpen, enqueueReconWrite, assignReconciledRowNums]);

  // Count of newly imported bank transactions
  const newTxnsCount = useMemo(() => {
    return (bankTxns || []).filter(t => t.isNew).length;
  }, [bankTxns]);

  // Dismiss "new" transaction highlights on Recon Sheet (resets background to white)
  const handleDismissAllNew = async (silent = false) => {
    if (isReadOnly) return;
    if (!clientInfo?.reconSheetId || !tabName || dismissingNew) return;
    if (newTxnsCount === 0) {
      if (!silent) setApiMsg("No new transactions to dismiss");
      return;
    }
    setDismissingNew(true);
    try {
      await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss_new_bank_transactions",
          reconSheetId: clientInfo.reconSheetId,
          tabName,
          clientName: selectedClient,
          automationCommanderSheetId
        })
      });
      setBankTxns(prev => prev.map(t => ({ ...t, isNew: false })));
      if (!silent) setApiMsg("✓ New transaction highlights marked as reviewed");
    } catch (err) {
      if (!silent) {
        console.warn("Failed to dismiss new transaction highlights:", err);
      }
    } finally {
      setDismissingNew(false);
    }
  };

  const triggerDebouncedAutoSync = useCallback((txnsToSave, unreconToSave, options = {}) => {
    if (isGuidedSetupOpen && !options.force) return;
    setAutoSaveStatus("saving");
    pendingDebounceArgsRef.current = { txnsToSave, unreconToSave, options };
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      const args = pendingDebounceArgsRef.current;
      pendingDebounceArgsRef.current = null;
      if (args) {
        triggerAutoSync(args.txnsToSave, args.unreconToSave, args.options);
      }
    }, 1200);
  }, [triggerAutoSync, isGuidedSetupOpen]);

  const flushPendingWrites = useCallback(async () => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
      const args = pendingDebounceArgsRef.current;
      pendingDebounceArgsRef.current = null;
      if (args) {
        await triggerAutoSync(args.txnsToSave, args.unreconToSave, args.options).catch(() => {});
      }
    }
    await saveQueueRef.current;
  }, [triggerAutoSync]);

  useEffect(() => {
    setTaxDrawerOpen(false);
    setTaxTxnsListOpen(false);
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    pendingDebounceArgsRef.current = null;
    needsRefreshAfterQueueRef.current = false;
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
    };
  }, [selectedClient, tabName]);

  // Standardized category resolution with canonical casing
  const getResolvedCategory = useCallback((tx) => {
    const raw = tx.category || tx.suggestedCategory || (parseAmount(tx.inAmount || tx.inAmt) > 0 ? "Revenue" : "Outgoings");
    const str = String(raw || "").trim();
    const match = VALID_RECON_CATEGORIES.find(c => c.toLowerCase() === str.toLowerCase());
    return match || str || "Outgoings";
  }, []);

  // Live Category Totals calculated from bankTxns in memory
  const liveCategoryTotals = useMemo(() => {
    const totals = {
      Revenue: 0,
      Contractors: 0,
      "Direct costs": 0,
      Salaries: 0,
      PAYE: 0,
      Pension: 0,
      Dividends: 0,
      Outgoings: 0,
      Transfer: 0,
      "Corp tax": 0,
      VAT: 0,
      "Non-operating income": 0,
      "Non-operating expenses": 0,
      Other: 0
    };

    (bankTxns || []).forEach(tx => {
      const cat = getResolvedCategory(tx);
      const inVal = parseAmount(tx.inAmount || tx.inAmt);
      const outVal = parseAmount(tx.outAmount || tx.outAmt);
      let canonicalKey = cat;
      const lower = (cat || "").toLowerCase();
      if (lower.includes("corp")) canonicalKey = "Corp tax";
      else if (lower === "vat" || lower.includes("vat")) canonicalKey = "VAT";
      else if (lower === "transfer" || lower.includes("transfer")) canonicalKey = "Transfer";
      else if (lower === "salaries" || lower === "salary") canonicalKey = "Salaries";
      else if (lower === "paye") canonicalKey = "PAYE";
      else if (lower === "pension") canonicalKey = "Pension";
      else if (lower === "dividends" || lower === "dividend") canonicalKey = "Dividends";
      else if (lower === "contractors" || lower === "contractor") canonicalKey = "Contractors";
      else if (lower === "direct costs" || lower === "direct cost") canonicalKey = "Direct costs";
      else if (lower === "outgoings" || lower === "outgoing") canonicalKey = "Outgoings";
      else if (lower.includes("non-operating income")) canonicalKey = "Non-operating income";
      else if (lower.includes("non-operating expense")) canonicalKey = "Non-operating expenses";
      else if (lower === "revenue") canonicalKey = "Revenue";

      if (canonicalKey === "Revenue" || canonicalKey === "Non-operating income") {
        totals[canonicalKey] = (totals[canonicalKey] || 0) + inVal;
      } else {
        totals[canonicalKey] = (totals[canonicalKey] || 0) + outVal;
      }
    });

    return totals;
  }, [bankTxns, getResolvedCategory]);

  // Live signed cashflow actuals (In - Out) matching Recon Sheet U3:X16 Column X & Cash tab sign convention
  const liveSignedActuals = useMemo(() => {
    if (!bankTxns || bankTxns.length === 0) return null;
    let revenue = 0, salaries = 0, dividends = 0, contractors = 0, directCosts = 0, outgoings = 0, vat = 0, corpTax = 0, transfer = 0, nonOperatingIncome = 0, nonOperatingExpenses = 0, other = 0;

    bankTxns.forEach(tx => {
      const cat = getResolvedCategory(tx).toLowerCase();
      let inVal = parseAmount(tx.inAmount || tx.inAmt);
      let outVal = parseAmount(tx.outAmount || tx.outAmt);
      if (inVal === 0 && outVal === 0 && tx.amount !== undefined && tx.amount !== "") {
        const rawAmt = parseAmount(tx.amount);
        const isNeg = tx.isNegative !== undefined ? tx.isNegative : (rawAmt < 0);
        if (isNeg) outVal = Math.abs(rawAmt);
        else inVal = Math.abs(rawAmt);
      }
      const netVal = inVal - outVal; // Positive for inflows, negative for outflows

      if (cat.includes("non-operating income")) nonOperatingIncome += netVal;
      else if (cat.includes("non-operating expense")) nonOperatingExpenses += netVal;
      else if (cat === "revenue") revenue += netVal;
      else if (cat === "salaries" || cat === "salary" || cat === "paye" || cat === "pension" || cat === "payroll" || cat === "wages") salaries += netVal;
      else if (cat === "dividends" || cat === "dividend") dividends += netVal;
      else if (cat === "contractors" || cat === "contractor") contractors += netVal;
      else if (cat === "direct costs" || cat === "direct cost") directCosts += netVal;
      else if (cat === "outgoings" || cat === "outgoing") outgoings += netVal;
      else if (cat === "vat" || cat.includes("vat")) vat += netVal;
      else if (cat === "corp tax" || cat === "corporation tax" || cat.includes("corp")) corpTax += netVal;
      else if (cat === "transfer" || cat.includes("transfer")) transfer += netVal;
      else if (cat === "other" || cat.includes("other")) other += netVal;
    });

    return {
      revenue,
      salaries,
      dividends,
      contractors,
      directCosts,
      outgoings,
      vat,
      corpTax,
      transfer,
      nonOperatingIncome,
      nonOperatingExpenses,
      other
    };
  }, [bankTxns, getResolvedCategory]);

  // Salaries Breakdown Elements (Wages, PAYE/HMRC, Pension) for Option B expandable drawer
  const salariesBreakdown = useMemo(() => {
    const comps = reconData?.cashflowComparisons || [];

    const wagesItem = comps.find(c => {
      const l = (c.label || "").toLowerCase();
      return l.includes("payroll") || (l.includes("salar") && !l.includes("total"));
    });
    const payeItem = comps.find(c => (c.label || "").toLowerCase().includes("paye"));
    const pensionItem = comps.find(c => (c.label || "").toLowerCase().includes("pension"));

    const parseOrZero = (str) => {
      if (!str && str !== 0) return 0;
      if (typeof str === "number") return isNaN(str) ? 0 : str;
      const clean = String(str).replace(/[£,\s]/g, "");
      const n = parseFloat(clean);
      return isNaN(n) ? 0 : n;
    };

    const wagesPulse = parseOrZero(wagesItem?.cashflow);
    const payePulse = parseOrZero(payeItem?.cashflow);
    const pensionPulse = parseOrZero(pensionItem?.cashflow);

    const wagesTx = liveCategoryTotals?.Salaries !== undefined
      ? Math.abs(liveCategoryTotals.Salaries)
      : Math.abs(parseOrZero(wagesItem?.bankRecon || wagesItem?.outAmount));

    const payeTx = liveCategoryTotals?.PAYE !== undefined
      ? Math.abs(liveCategoryTotals.PAYE)
      : Math.abs(parseOrZero(payeItem?.bankRecon || payeItem?.outAmount));

    const pensionTx = liveCategoryTotals?.Pension !== undefined
      ? Math.abs(liveCategoryTotals.Pension)
      : Math.abs(parseOrZero(pensionItem?.bankRecon || pensionItem?.outAmount));

    const wagesDiff = wagesTx - wagesPulse;
    const payeDiff = payeTx - payePulse;
    const pensionDiff = pensionTx - pensionPulse;

    const totalPulse = wagesPulse + payePulse + pensionPulse;
    const totalTx = wagesTx + payeTx + pensionTx;
    const totalDiff = totalTx - totalPulse;

    return [
      {
        key: "wages",
        label: "Wages / Net payroll",
        subLabel: "Staff bank payments",
        pulse: wagesPulse,
        tx: wagesTx,
        diff: wagesDiff
      },
      {
        key: "paye",
        label: "PAYE / HMRC",
        subLabel: "PAYE & National Insurance (NICs)",
        pulse: payePulse,
        tx: payeTx,
        diff: payeDiff
      },
      {
        key: "pension",
        label: "Pension",
        subLabel: "Pension provider contributions",
        pulse: pensionPulse,
        tx: pensionTx,
        diff: pensionDiff
      },
      {
        key: "total",
        label: "Total salaries",
        isTotal: true,
        pulse: totalPulse,
        tx: totalTx,
        diff: totalDiff
      }
    ];
  }, [reconData?.cashflowComparisons, liveCategoryTotals]);

  // Direct local getters for Cashflow finalisation sub-tab so transaction list edits reflect in 0ms on the same render pass
  const localCombinedTransferTxVal = useMemo(() => {
    if (liveSignedActuals) {
      return (liveSignedActuals.transfer || 0) + (liveSignedActuals.corpTax || 0) + (liveSignedActuals.vat || 0);
    }
    return combinedTransferTxVal;
  }, [liveSignedActuals, combinedTransferTxVal]);

  const taxBreakdown = useMemo(() => {
    return buildCombinedTaxBreakdown({
      bankTxns,
      reconActuals: liveSignedActuals || reconData?.reconActuals || null,
      resolveCategory: getResolvedCategory,
    });
  }, [bankTxns, liveSignedActuals, reconData?.reconActuals, getResolvedCategory]);

  useEffect(() => {
    if (onLiveTaxBreakdownChange && !isGuidedSetupOpen) {
      onLiveTaxBreakdownChange(taxBreakdown);
    }
  }, [taxBreakdown, onLiveTaxBreakdownChange, isGuidedSetupOpen]);

  const localGetCategoryTxAmount = useCallback((itemType, rowLabel = "") => {
    const recon = liveSignedActuals || reconData?.reconActuals;
    if (!recon) {
      return getCategoryTxAmount ? getCategoryTxAmount(itemType, rowLabel) : null;
    }
    if (itemType === "tax_transfer") return localCombinedTransferTxVal ?? 0;
    if (itemType === "confirmed_cash") return recon.revenue ?? 0;
    if (itemType === "salaries") return recon.salaries ?? 0;
    if (itemType === "dividends") return recon.dividends ?? 0;
    if (itemType === "contractors") return recon.contractors ?? 0;
    if (itemType === "direct_costs") return recon.directCosts ?? 0;
    if (itemType === "other_expenses") return recon.outgoings ?? 0;
    if (itemType === "corporation_tax") return recon.corpTax ?? 0;
    if (itemType === "vat") return recon.vat ?? 0;
    if (itemType === "non_operating_income") return recon.nonOperatingIncome ?? 0;
    if (itemType === "non_operating_expenses") return recon.nonOperatingExpenses ?? 0;
    if (itemType === "other_cash_movements") return recon.other ?? 0;

    const l = (rowLabel || "").toLowerCase();
    if (l.includes("revenue") || l.includes("confirmed cash") || l.includes("incoming cash")) return recon.revenue ?? 0;
    if (l.includes("salar") || l.includes("payroll") || l.includes("paye") || l.includes("pension")) return recon.salaries ?? 0;
    if (l.includes("dividend")) return recon.dividends ?? 0;
    if (l.includes("contractor")) return recon.contractors ?? 0;
    if (l.includes("direct cost")) return recon.directCosts ?? 0;
    if (l.includes("other expense") || l.includes("outgoing") || l.includes("overhead")) return recon.outgoings ?? 0;
    if (l.includes("corp")) return recon.corpTax ?? 0;
    if (l.includes("vat")) return recon.vat ?? 0;
    if (l.includes("non-operating income")) return recon.nonOperatingIncome ?? 0;
    if (l.includes("non-operating expense")) return recon.nonOperatingExpenses ?? 0;
    if (l.includes("other cash movement")) return recon.other ?? 0;

    return getCategoryTxAmount ? getCategoryTxAmount(itemType, rowLabel) : null;
  }, [liveSignedActuals, reconData?.reconActuals, localCombinedTransferTxVal, getCategoryTxAmount]);

  useEffect(() => {
    if (onLiveSignedActualsChange && !isGuidedSetupOpen) {
      onLiveSignedActualsChange(liveSignedActuals, { fromUserEdit: lastBankTxnsMutationWasUserEditRef.current });
    }
  }, [liveSignedActuals, onLiveSignedActualsChange, isGuidedSetupOpen]);

  useEffect(() => {
    if (onLiveUnreconItemsChange && !isGuidedSetupOpen) {
      onLiveUnreconItemsChange(cashUnreconItems);
    }
  }, [cashUnreconItems, onLiveUnreconItemsChange, isGuidedSetupOpen]);

  // Matches a cashflow comparison label to liveCategoryTotals
  const getLiveBankActual = useCallback((c) => {
    if (!c?.label) return null;
    const l = c.label.toLowerCase().trim();

    // 1. Direct check on non-operating items FIRST to prevent false match with generic "income" or "expense"
    if (l.includes("non-operating income")) {
      return liveCategoryTotals["Non-operating income"] ?? 0;
    }
    if (l.includes("non-operating expense")) {
      return liveCategoryTotals["Non-operating expenses"] ?? 0;
    }

    // 2. Direct match on standard categories (matching U3:X18)
    const exact = VALID_RECON_CATEGORIES.find(k => k.toLowerCase() === l);
    if (exact) {
      return liveCategoryTotals[exact] ?? 0;
    }

    // 3. Summary/total rows
    if (l.includes("total outgoing") || l.includes("total cost") || l.includes("total expense") || l.includes("total payment")) {
      let sum = 0;
      Object.keys(liveCategoryTotals).forEach(k => {
        if (k !== "Revenue" && k !== "Non-operating income") sum += (liveCategoryTotals[k] || 0);
      });
      return sum;
    }
    if (l.includes("net cash") || l.includes("net movement") || l.includes("net cashflow")) {
      let outSum = 0;
      Object.keys(liveCategoryTotals).forEach(k => {
        if (k !== "Revenue" && k !== "Non-operating income") outSum += (liveCategoryTotals[k] || 0);
      });
      return ((liveCategoryTotals.Revenue || 0) + (liveCategoryTotals["Non-operating income"] || 0)) - outSum;
    }
    if (l.includes("total revenue") || l.includes("total receipts")) {
      return liveCategoryTotals.Revenue || 0;
    }

    let catKey = null;
    if (l.includes("revenue") || (l.includes("income") && !l.includes("non-operating")) || l.includes("sales")) catKey = "Revenue";
    else if (l.includes("contractor")) catKey = "Contractors";
    else if (l.includes("direct cost")) catKey = "Direct costs";
    else if (l.includes("salar") || l.includes("wages") || l.includes("payroll")) catKey = "Salaries";
    else if (l.includes("outgoing") || l.includes("other exp") || l.includes("overheads")) catKey = "Outgoings";
    else if (l.includes("vat")) catKey = "VAT";
    else if (l.includes("corp")) catKey = "Corp tax";
    else if (l.includes("dividend")) catKey = "Dividends";
    else if (l.includes("paye")) catKey = "PAYE";
    else if (l.includes("pension")) catKey = "Pension";
    else if (l.includes("transfer")) catKey = "Transfer";

    if (!catKey) return null;
    return liveCategoryTotals[catKey] ?? 0;
  }, [liveCategoryTotals]);

  // Live items for Revenue, Contractors, Direct costs derived directly from bankTxns in memory
  const liveRevenueBankItems = useMemo(() => {
    if (!bankTxns || bankTxns.length === 0) {
      return (reconData?.revenueBreakdown?.bankItems || []).filter(b => {
        if (String(b.date || "").startsWith("#") || String(b.payee || "").startsWith("#")) return false;
        return parseAmount(b.inAmt) > 0 || parseAmount(b.outAmt) > 0 || parseAmount(b.amount) > 0;
      });
    }
    return bankTxns
      .filter(t => {
        const cat = t.category || t.suggestedCategory;
        const inAmt = parseAmount(t.inAmount || t.inAmt);
        const outAmt = parseAmount(t.outAmount || t.outAmt);
        const rawAmt = parseAmount(t.amount);
        if (inAmt === 0 && outAmt === 0 && rawAmt === 0) return false;
        return cat === "Revenue" || (inAmt > 0 && !cat);
      })
      .map(t => ({
        id: t.id,
        rowNum: t.rowNum,
        date: t.date,
        payee: t.payee,
        particulars: t.particulars,
        ref: t.reference,
        outAmt: t.outAmount || t.outAmt || "",
        inAmt: t.inAmount || t.inAmt || t.amount || "",
        matched: t.matched || ""
      }));
  }, [bankTxns, reconData?.revenueBreakdown?.bankItems]);

  const liveContractorsBankItems = useMemo(() => {
    if (!bankTxns || bankTxns.length === 0) {
      return (reconData?.contractorsBreakdown?.bankItems || []).filter(b => {
        if (String(b.date || "").startsWith("#") || String(b.payee || "").startsWith("#")) return false;
        return parseAmount(b.outAmt) > 0 || parseAmount(b.inAmt) > 0 || parseAmount(b.amount) > 0;
      });
    }
    return bankTxns
      .filter(t => {
        if ((t.category || t.suggestedCategory) !== "Contractors") return false;
        return parseAmount(t.outAmount || t.outAmt) > 0 || parseAmount(t.inAmount || t.inAmt) > 0 || parseAmount(t.amount) > 0;
      })
      .map(t => ({
        id: t.id,
        rowNum: t.rowNum,
        date: t.date,
        payee: t.payee,
        particulars: t.particulars,
        ref: t.reference,
        outAmt: t.outAmount || t.outAmt || t.amount || "",
        inAmt: t.inAmount || t.inAmt || "",
        matched: t.matched || ""
      }));
  }, [bankTxns, reconData?.contractorsBreakdown?.bankItems]);

  const liveDirectCostsBankItems = useMemo(() => {
    if (!bankTxns || bankTxns.length === 0) {
      return (reconData?.directCostsBreakdown?.bankItems || []).filter(b => {
        if (String(b.date || "").startsWith("#") || String(b.payee || "").startsWith("#")) return false;
        return parseAmount(b.outAmt) > 0 || parseAmount(b.inAmt) > 0 || parseAmount(b.amount) > 0;
      });
    }
    return bankTxns
      .filter(t => {
        if ((t.category || t.suggestedCategory) !== "Direct costs") return false;
        return parseAmount(t.outAmount || t.outAmt) > 0 || parseAmount(t.inAmount || t.inAmt) > 0 || parseAmount(t.amount) > 0;
      })
      .map(t => ({
        id: t.id,
        rowNum: t.rowNum,
        date: t.date,
        payee: t.payee,
        particulars: t.particulars,
        ref: t.reference,
        outAmt: t.outAmount || t.outAmt || t.amount || "",
        inAmt: t.inAmount || t.inAmt || "",
        matched: t.matched || ""
      }));
  }, [bankTxns, reconData?.directCostsBreakdown?.bankItems]);

  const sanitizedPulseInvoices = useMemo(() => {
    return (reconData?.revenueBreakdown?.pulseInvoices || []).filter(p => !String(p.client || "").startsWith("#") && !String(p.amount || "").startsWith("#"));
  }, [reconData?.revenueBreakdown?.pulseInvoices]);

  const sanitizedPulseContractors = useMemo(() => {
    return (reconData?.contractorsBreakdown?.pulseContractors || []).filter(p => !String(p.client || "").startsWith("#") && !String(p.amount || "").startsWith("#"));
  }, [reconData?.contractorsBreakdown?.pulseContractors]);

  const sanitizedPulseDirectCosts = useMemo(() => {
    return (reconData?.directCostsBreakdown?.pulseDirectCosts || []).filter(p => !String(p.client || "").startsWith("#") && !String(p.amount || "").startsWith("#"));
  }, [reconData?.directCostsBreakdown?.pulseDirectCosts]);

  const revenueComparison = useMemo(() => {
    return buildAlignedComparison(liveRevenueBankItems, sanitizedPulseInvoices, { type: "revenue" });
  }, [liveRevenueBankItems, sanitizedPulseInvoices]);

  const contractorsComparison = useMemo(() => {
    return buildAlignedComparison(liveContractorsBankItems, sanitizedPulseContractors, { type: "contractors" });
  }, [liveContractorsBankItems, sanitizedPulseContractors]);

  const directCostsComparison = useMemo(() => {
    return buildAlignedComparison(liveDirectCostsBankItems, sanitizedPulseDirectCosts, { type: "direct_costs" });
  }, [liveDirectCostsBankItems, sanitizedPulseDirectCosts]);

  const liveSettlementVariances = useMemo(() => {
    return {
      confirmed_cash: summarizeSettlementVariances(revenueComparison, "revenue"),
      contractors: summarizeSettlementVariances(contractorsComparison, "contractors"),
      direct_costs: summarizeSettlementVariances(directCostsComparison, "direct_costs")
    };
  }, [revenueComparison, contractorsComparison, directCostsComparison]);

  useEffect(() => {
    if (onLiveSettlementVariancesChange && !isGuidedSetupOpen) {
      onLiveSettlementVariancesChange(liveSettlementVariances);
    }
  }, [liveSettlementVariances, onLiveSettlementVariancesChange, isGuidedSetupOpen]);

  // 1c. Confirmation Pop-up for Overwrite All
  const handleConfirmOverwriteAll = () => {
    if (isReadOnly) return;
    setCustomModal({
      title: "Confirm overwrite",
      message: "This will overwrite all existing transactions and categorisations — are you sure you want to do this?",
      type: "warning",
      isConfirm: true,
      confirmText: "Overwrite all",
      onConfirm: () => handleFetchApiTxns()
    });
  };

  // 2. Fetch API Transactions (Xero / QuickBooks)
  const handleFetchApiTxns = async () => {
    if (!clientInfo?.masterSheetId) {
      const errMsg = isAdmin ? "Missing Master Sheet ID for client." : "Client configuration is incomplete.";
      setCustomModal({
        title: "Configuration missing",
        message: errMsg,
        type: "error"
      });
      return { success: false, error: errMsg };
    }
    setFetchingApi(true);
    setApiMsg("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_api_bank_transactions",
          clientName: selectedClient,
          masterSheetId: clientInfo.masterSheetId,
          reconSheetId: clientInfo.reconSheetId,
          monthKey: reconData?.targetMonthKey || effectiveMonthKey
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to fetch transactions");

      if (data.transactions && data.transactions.length > 0) {
        const mapped = assignReconciledRowNums(data.transactions.map((tx, idx) => ({
          ...tx,
          id: tx.id || `api_${Date.now()}_${idx}`,
          accountName: tx.accountName || defaultAccount,
          category: tx.category || tx.suggestedCategory || (parseAmount(tx.inAmount) > 0 ? "Revenue" : "Outgoings"),
          suggestedCategory: tx.suggestedCategory || tx.category || (parseAmount(tx.inAmount) > 0 ? "Revenue" : "Outgoings")
        })));
        lastBankTxnsMutationWasUserEditRef.current = true;
        setBankTxns(mapped);
        setApiMsg(`✓ Fetched ${mapped.length} reconciled transactions via ${data.tool?.toUpperCase()} API for tracked accounts.`);
        // Automatically save to the Recon Sheet in the background
        triggerAutoSync(mapped, unreconItems && unreconItems.length > 0 ? unreconItems : undefined);
        return { success: true, count: mapped.length, tool: data.tool };
      } else {
        setApiMsg(`ℹ️ Connected ${data.tool?.toUpperCase()} returned 0 transactions for the tracked accounts in this month.`);
        return { success: true, count: 0, tool: data.tool };
      }
    } catch (err) {
      console.error("Error fetching API transactions:", err);
      setApiMsg(`⚠️ ${err.message}`);
      setCustomModal({
        title: "API download failed",
        message: err.message,
        type: "error"
      });
      return { success: false, error: err.message };
    } finally {
      setFetchingApi(false);
    }
  };

  // Restart Month Handler (clears all transactions & unreconciled lines, re-opens guided setup)
  const handleRestartMonth = () => {
    setCustomModal({
      title: "Restart month setup?",
      message: `Are you sure you want to restart this month? This will clear all bank transactions and unreconciled items for ${reconData?.targetMonthLabel || "this month"}, and restart the guided setup process from the beginning.`,
      type: "warning",
      isConfirm: true,
      confirmText: "Restart month",
      onConfirm: async () => {
        lastBankTxnsMutationWasUserEditRef.current = false;
        setBankTxns([]);
        setUnreconItems([]);
        await triggerAutoSync([], [], { force: true });
        setGuidedStep(1);
        setGuidedCashAccountIdx(0);
        setIsGuidedSetupOpen(true);
        setApiMsg("Month reset. Guided setup started.");
      }
    });
  };

  const unassignedOutgoingsCount = useMemo(() => {
    const unassignedCashCount = bankTxns.filter(t => {
      if (t.isReconciled !== false) return false;
      const cat = t.category || t.suggestedCategory || (parseAmount(t.outAmount) > 0 ? "Outgoings" : "Revenue");
      return cat === "Outgoings" && (!t.plCategory || !t.plCategory.trim());
    }).length;
    const unassignedNonCashCount = nonCashUnreconItems.filter(u => !u.plCategory || !u.plCategory.trim()).length;
    return unassignedCashCount + unassignedNonCashCount;
  }, [bankTxns, nonCashUnreconItems]);

  // Finish Guided Setup Handler
  const handleFinishGuidedSetup = async () => {
    if (unassignedOutgoingsCount > 0) {
      setCustomModal({
        title: "Category required",
        message: `Please select a P&L category for each unassigned unreconciled item (${unassignedOutgoingsCount} remaining) and then confirm.`,
        type: "warning"
      });
      return;
    }
    setIsFinishingGuided(true);
    try {
      await triggerAutoSync(bankTxns, unreconItems, { force: true });
      setIsGuidedSetupOpen(false);
      setShowSetupCompletePopup(true);
    } catch (err) {
      console.error("Finish guided setup error:", err);
      setCustomModal({
        title: "Save failed",
        message: err.message,
        type: "error"
      });
    } finally {
      setIsFinishingGuided(false);
    }
  };

  // 2b. Intelligent Delta Update for Bank Transactions
  const handleUpdateBankTransactions = async () => {
    if (isReadOnly) return;
    if (!clientInfo?.masterSheetId) {
      setCustomModal({
        title: "Configuration missing",
        message: isAdmin ? "Missing Master Sheet ID for client." : "Client configuration is incomplete.",
        type: "error"
      });
      return;
    }
    setUpdatingTxns(true);
    setApiMsg("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_api_bank_transactions",
          clientName: selectedClient,
          masterSheetId: clientInfo.masterSheetId,
          reconSheetId: clientInfo.reconSheetId,
          monthKey: reconData?.targetMonthKey || effectiveMonthKey
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to fetch live API transactions");

      const incomingTxns = data.transactions || [];

      // If no bank transactions or unreconciled items currently loaded, perform initial population
      if (bankTxns.length === 0 && unreconItems.length === 0) {
        const mapped = assignReconciledRowNums(incomingTxns.map((tx, idx) => ({
          ...tx,
          id: tx.id || `api_${Date.now()}_${idx}`,
          accountName: tx.accountName || defaultAccount,
          category: tx.category || tx.suggestedCategory || (parseAmount(tx.inAmount) > 0 ? "Revenue" : "Outgoings"),
          suggestedCategory: tx.suggestedCategory || tx.category || (parseAmount(tx.inAmount) > 0 ? "Revenue" : "Outgoings")
        })));
        lastBankTxnsMutationWasUserEditRef.current = true;
        setBankTxns(mapped);
        setApiMsg(`✓ Loaded ${mapped.length} reconciled transactions via ${data.tool?.toUpperCase()} API.`);
        triggerAutoSync(mapped, undefined);
        return;
      }

      // Perform intelligent delta reconciliation update
      const result = performTransactionsUpdate({
        currentBankTxns: bankTxns,
        currentUnreconItems: unreconItems,
        incomingApiTxns: incomingTxns,
        incomingNonCashTxns: data.nonCashTransactions || [],
        defaultAccount
      });

      const indexedNextBankTxns = assignReconciledRowNums(result.nextBankTxns);
      lastBankTxnsMutationWasUserEditRef.current = true;
      setBankTxns(indexedNextBankTxns);
      setUnreconItems(result.nextUnreconItems);

      // Auto-save updated state to Recon Sheet in background
      triggerAutoSync(indexedNextBankTxns, result.nextUnreconItems);

      const nonCashClearedText = result.matchedNonCashCount > 0 ? `, ${result.matchedNonCashCount} non-cash P&L addition${result.matchedNonCashCount === 1 ? "" : "s"} cleared` : "";
      const msg = `✓ Update complete: ${result.newAddedCount} new transaction${result.newAddedCount === 1 ? "" : "s"} added${result.matchedFromUnreconCount > 0 ? ` (${result.matchedFromUnreconCount} cash unreconciled matched)` : ""}${nonCashClearedText}, ${result.updatedCount} updated${result.deletedCount > 0 ? `, ${result.deletedCount} removed` : ""}.`;
      setApiMsg(msg);
      setCustomModal({
        title: "Bank transactions updated",
        message: msg,
        type: "success"
      });
    } catch (err) {
      console.error("Update transactions error:", err);
      setCustomModal({
        title: "Update failed",
        message: err.message,
        type: "error"
      });
    } finally {
      setUpdatingTxns(false);
    }
  };

  const handleOpenAddUnreconciled = useCallback(() => {
    setPasteRawText("");
    setParsedPreview(null);
    setParsedItems([]);
    setShowSkippedAccordion(false);
    setSelectedUploadAccount(prev => {
      if (prev) return prev;
      return nonCashAccounts[0] || cashAccounts[0] || "";
    });
    setShowPasteModal(true);
  }, [nonCashAccounts, cashAccounts]);

  // Register action triggers with parent header bar via always-fresh refs (prevents stale bankTxns=[] closures)
  const updateTxnsRef = useRef(handleUpdateBankTransactions);
  const restartMonthRef = useRef(handleRestartMonth);
  const addUnreconRef = useRef(handleOpenAddUnreconciled);
  const flushPendingWritesRef = useRef(flushPendingWrites);
  updateTxnsRef.current = handleUpdateBankTransactions;
  restartMonthRef.current = handleRestartMonth;
  addUnreconRef.current = handleOpenAddUnreconciled;
  flushPendingWritesRef.current = flushPendingWrites;

  useEffect(() => {
    if (onRegisterActions) {
      onRegisterActions({
        onUpdateBankTransactions: () => updateTxnsRef.current?.(),
        onRestartMonth: () => restartMonthRef.current?.(),
        onAddUnreconciled: () => addUnreconRef.current?.(),
        flushPendingWrites: () => flushPendingWritesRef.current?.(),
        canAddUnreconciled: hasStartedRecon,
        updatingTxns,
        fetchingApi,
        disabled: updatingTxns || fetchingApi
      });
    }
  }, [onRegisterActions, updatingTxns, fetchingApi, hasStartedRecon]);

  useEffect(() => {
    return () => {
      if (onRegisterActions) onRegisterActions(null);
    };
  }, [onRegisterActions]);

  // 3a. Helper to match unreconciled entries in the Bank Feed List
  const isSameUnreconEntry = (u, tx) => {
    if (u === tx) return true;
    if (tx.id && u.id && u.id === tx.id) return true;
    const txUnrecRow = tx.unreconRowNum ?? tx.rowNum;
    if (txUnrecRow != null && u.rowNum != null && txUnrecRow === u.rowNum) return true;
    const uPayee = String(u.payee || u.particulars || "").trim().toLowerCase();
    const txPayee = String(tx.payee || tx.particulars || "").trim().toLowerCase();
    const uDateNorm = formatDateDMmmYy(u.date);
    const txDateNorm = formatDateDMmmYy(tx.date);
    const uAbsAmt = Math.abs(parseAmount(u.amount));
    const txAbsAmt = Math.abs(parseAmount(tx.outAmount || tx.inAmount || tx.amount));
    return Boolean(uPayee && uPayee === txPayee && (uDateNorm === txDateNorm || u.date === tx.date) && Math.abs(uAbsAmt - txAbsAmt) < 0.01);
  };

  // 3. Category Change Handler (Guaranteed single-row isolation — never match by shared sourceId across bank transfer legs)
  const handleCategoryChange = async (tx, newCategory) => {
    if (isReadOnly) return;
    const isOutgoings = newCategory === "Outgoings";
    const previousCategory = getResolvedCategory(tx);
    const expectedTx = {
      date: tx.date || "",
      accountName: tx.accountName || "",
      payee: tx.payee || "",
      particulars: tx.particulars || "",
      reference: tx.reference || "",
      outAmount: tx.outAmount ?? tx.outAmt ?? "",
      inAmount: tx.inAmount ?? tx.inAmt ?? "",
      previousCategory
    };
    const updated = bankTxns.map((t) => {
      const isMatch = (t === tx) ||
        (tx.id && t.id && t.id === tx.id) ||
        (!tx.id && tx.rowNum != null && t.rowNum != null && t.rowNum === tx.rowNum && Boolean(t.isReconciled) === Boolean(tx.isReconciled));
      if (isMatch) {
        return {
          ...t,
          category: newCategory,
          suggestedCategory: newCategory,
          isCategorySuggested: false,
          cashflowCategory: newCategory,
          plCategory: isOutgoings ? (t.plCategory || "") : ""
        };
      }
      return t;
    });
    lastBankTxnsMutationWasUserEditRef.current = true;
    setBankTxns(updated);

    let updatedUnrecon = unreconItems;
    if (tx.isReconciled === false) {
      updatedUnrecon = unreconItems.map(u => {
        if (isSameUnreconEntry(u, tx)) {
          const nextPl = isOutgoings ? (u.plCategory || (u.category !== "Outgoings" && u.category !== "Revenue" ? u.category : "")) : "";
          const finalCat = isOutgoings ? nextPl : newCategory;
          return {
            ...u,
            cashflowCategory: newCategory,
            plCategory: nextPl,
            category: finalCat,
            isCategorySuggested: false
          };
        }
        return u;
      });
      setUnreconItems(updatedUnrecon);
    }

    // Do not save to the Recon Sheet while in Guided Setup (saved upon Finish Guided Setup)
    if (isGuidedSetupOpen) return;

    // If transaction has an active rowNum in the Recon sheet and wasn't an unreconciled P&L reset, update single row with identity check
    if (tx.rowNum && clientInfo?.reconSheetId && tabName && tx.isReconciled !== false) {
      await enqueueReconWrite(async () => {
        try {
          const resp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_recon_transaction_category",
              reconSheetId: clientInfo.reconSheetId,
              tabName,
              rowNum: tx.rowNum,
              category: newCategory,
              expectedTx,
              clientName: selectedClient,
              automationCommanderSheetId
            })
          });
          const resData = await resp.json().catch(() => null);
          if (!resp.ok || resData?.success === false) {
            setAutoSaveStatus("error");
            if (resp.status === 409 || resData?.code === "RECON_ROW_MISMATCH") {
              setApiMsg("⚠️ The transaction list changed in the background — refreshing transactions so your category change can be applied cleanly.");
            } else {
              setApiMsg("⚠️ Could not save category change — refreshing transactions.");
            }
            needsRefreshAfterQueueRef.current = true;
            return;
          }
          if (resData?.rowOrderChanged) {
            if (resData?.rowNum) {
              setBankTxns(prev => prev.map((t) => {
                const isMatch = (t === tx) || (tx.id && t.id && t.id === tx.id);
                return isMatch ? { ...t, rowNum: resData.rowNum } : t;
              }));
            }
            needsRefreshAfterQueueRef.current = true;
          }
          if (pendingSaveCountRef.current <= 1) {
            setAutoSaveStatus("saved");
          }
        } catch (e) {
          console.warn("Failed background category cell update:", e);
          setAutoSaveStatus("error");
          setApiMsg("⚠️ Could not save category change — refreshing transactions.");
          needsRefreshAfterQueueRef.current = true;
        }
      });
    } else {
      // If transactions haven't been written to sheet rows yet or unreconciled item changed category, debounced save
      triggerDebouncedAutoSync(updated, updatedUnrecon);
    }
  };

  const handleUnreconCategoryChange = (tx, newPlCategory) => {
    const updatedBank = bankTxns.map(t => {
      const isMatch = (t === tx) || (tx.id && t.id && t.id === tx.id) || (!tx.id && tx.rowNum != null && t.rowNum != null && t.rowNum === tx.rowNum);
      if (isMatch) {
        return {
          ...t,
          category: "Outgoings",
          cashflowCategory: "Outgoings",
          plCategory: newPlCategory,
          isPlSuggested: false
        };
      }
      return t;
    });
    const updatedUnrecon = unreconItems.map(u => {
      if (isSameUnreconEntry(u, tx)) {
        const itemIsNonCash = Boolean(u.isNonCash || isNonCashAccountName(u.accountName));
        return {
          ...u,
          category: newPlCategory,
          cashflowCategory: itemIsNonCash ? "" : "Outgoings",
          plCategory: newPlCategory,
          isPlSuggested: false
        };
      }
      return u;
    });
    lastBankTxnsMutationWasUserEditRef.current = true;
    setBankTxns(updatedBank);
    setUnreconItems(updatedUnrecon);
    triggerAutoSync(updatedBank, updatedUnrecon, { unreconOnly: true });
  };

  const handleUnreconVatToggle = (tx) => {
    const nextVat = (tx.vatApplies === "Yes") ? "No" : "Yes";
    const updatedBank = bankTxns.map(t => {
      const isMatch = (t === tx) || (tx.id && t.id && t.id === tx.id) || (!tx.id && tx.rowNum != null && t.rowNum != null && t.rowNum === tx.rowNum);
      if (isMatch) {
        return { ...t, vatApplies: nextVat };
      }
      return t;
    });
    const updatedUnrecon = unreconItems.map(u => {
      if (isSameUnreconEntry(u, tx)) {
        return { ...u, vatApplies: nextVat };
      }
      return u;
    });
    setBankTxns(updatedBank);
    setUnreconItems(updatedUnrecon);
    triggerAutoSync(updatedBank, updatedUnrecon, { unreconOnly: true });
  };

  const handleRemoveUnreconItem = (tx) => {
    const updatedBank = bankTxns.filter(t => !((t === tx) || (tx.id && t.id && t.id === tx.id) || (!tx.id && tx.rowNum != null && t.rowNum != null && t.rowNum === tx.rowNum)));
    const updatedUnrecon = unreconItems.filter(u => !isSameUnreconEntry(u, tx));
    lastBankTxnsMutationWasUserEditRef.current = true;
    setBankTxns(updatedBank);
    setUnreconItems(updatedUnrecon);
    triggerAutoSync(updatedBank, updatedUnrecon, { unreconOnly: true });
    setApiMsg(`✓ Cleared unreconciled item: ${tx.payee || tx.particulars || "Item"}`);
  };

  const handlePromptDeleteUnrecon = (tx) => {
    const desc = tx.payee || tx.particulars || "Transaction";
    const amtStr = formatAmount2DP(tx.outAmount || tx.inAmount || tx.amount);
    const dateStr = formatDateDMmmYy(tx.date);
    setCustomModal({
      title: "Remove unreconciled transaction",
      message: `Are you sure you want to remove this unreconciled transaction (${desc}, ${dateStr}${amtStr ? `, ${amtStr}` : ""})? This action cannot be undone.`,
      type: "warning",
      isConfirm: true,
      confirmText: "Remove item",
      onConfirm: () => {
        handleRemoveUnreconItem(tx);
      }
    });
  };

  // 3b. Recategorise All Handler
  const [recategorising, setRecategorising] = useState(false);
  const handleRecategoriseAll = async () => {
    if (isReadOnly) return;
    if (!bankTxns || bankTxns.length === 0) {
      setCustomModal({
        title: "No transactions",
        message: "There are no bank transactions loaded to recategorise.",
        type: "info"
      });
      return;
    }
    setRecategorising(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "recategorise_all_transactions",
          clientName: selectedClient,
          reconSheetId: clientInfo?.reconSheetId,
          transactions: bankTxns
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Failed to recategorise transactions");

      const updated = assignReconciledRowNums((data.transactions || []).map((t, idx) => ({
        ...t,
        id: t.id || `recat_${Date.now()}_${idx}`,
        accountName: t.accountName || defaultAccount
      })));
      lastBankTxnsMutationWasUserEditRef.current = true;
      setBankTxns(updated);
      setApiMsg(isAdmin
        ? `✓ Recategorised ${updated.length} bank transactions using historical learning from past Recon Sheet tabs.`
        : `✓ Recategorised ${updated.length} bank transactions using historical learning from past reconciliations.`);
      triggerAutoSync(updated, unreconItems);
    } catch (err) {
      console.error("Recategorise all error:", err);
      setCustomModal({
        title: "Recategorisation failed",
        message: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
        type: "error"
      });
    } finally {
      setRecategorising(false);
    }
  };

  // 4. File Upload & Parse (.xlsx, .xls, .csv)
  const processUploadedFile = async (file) => {
    if (!file) return;
    if (file.size > 15 * 1024 * 1024) {
      setCustomModal({
        title: "File too large",
        message: "Please upload an Excel or CSV file smaller than 15 MB.",
        type: "error"
      });
      return;
    }
    setPasteParsing(true);
    try {
      const data = await file.arrayBuffer();
      const XLSX = await import("xlsx");
      const workbook = XLSX.read(data, {
        type: "array",
        raw: true,
        cellFormula: false,
        cellHTML: false,
        sheetRows: 25000,
      });
      const firstSheetName = workbook.SheetNames[0];
      const worksheet = workbook.Sheets[firstSheetName];
      const rows = XLSX.utils.sheet_to_json(worksheet, { header: 1, defval: "" });

      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "parse_unreconciled_items",
          rows,
          monthKey: reconData?.targetMonthKey || effectiveMonthKey,
          clientName: selectedClient,
          reconSheetId: clientInfo?.reconSheetId,
          clientSheetId: clientInfo?.clientSheetId,
          plAccountOptions: reconData?.plAccountOptions || [],
          existingTransactions: bankTxns,
          knownContractors: reconData?.contractorsBreakdown?.pulseContractors || [],
          knownCustomers: reconData?.revenueBreakdown?.pulseInvoices || [],
          isNonCash: isNonCashAccountName(selectedUploadAccount)
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to parse file");
      setParsedPreview(res);
      setParsedItems(res.items || []);
    } catch (err) {
      setCustomModal({
        title: "File upload failed",
        message: err.message,
        type: "error"
      });
    } finally {
      setPasteParsing(false);
    }
  };

  const handleFileUpload = (e) => {
    const file = e.target.files?.[0];
    if (file) processUploadedFile(file);
  };

  const handleDropFile = (e) => {
    e.preventDefault();
    setIsDragOver(false);
    const file = e.dataTransfer?.files?.[0];
    if (file) processUploadedFile(file);
  };

  // 4b. Parse Unreconciled Text (Pasted)
  const handleParsePaste = async () => {
    if (!pasteRawText.trim()) return;
    setPasteParsing(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "parse_unreconciled_items",
          rawText: pasteRawText,
          monthKey: reconData?.targetMonthKey || effectiveMonthKey,
          clientName: selectedClient,
          reconSheetId: clientInfo?.reconSheetId,
          clientSheetId: clientInfo?.clientSheetId,
          plAccountOptions: reconData?.plAccountOptions || [],
          existingTransactions: bankTxns,
          knownContractors: reconData?.contractorsBreakdown?.pulseContractors || [],
          knownCustomers: reconData?.revenueBreakdown?.pulseInvoices || [],
          isNonCash: isNonCashAccountName(selectedUploadAccount)
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || "Parse failed");
      setParsedPreview(data);
      setParsedItems(data.items || []);
    } catch (err) {
      setCustomModal({
        title: "Error parsing text",
        message: err.message,
        type: "error"
      });
    } finally {
      setPasteParsing(false);
    }
  };

  // Checkbox selection controls
  const handleToggleItem = (id) => {
    setParsedItems(prev => prev.map(item => item.id === id ? { ...item, selected: !item.selected } : item));
  };

  const handleSelectInMonth = () => {
    setParsedItems(prev => prev.map(item => {
      if (filterOnlyUnreconSection && parsedPreview?.hasUnreconSection && item.isUnreconSection === false) {
        return item;
      }
      return { ...item, selected: Boolean(item.isInTargetMonth) };
    }));
  };

  const handleSelectAll = () => {
    setParsedItems(prev => prev.map(item => {
      if (filterOnlyUnreconSection && parsedPreview?.hasUnreconSection && item.isUnreconSection === false) {
        return item;
      }
      return { ...item, selected: true };
    }));
  };

  const handleDeselectAll = () => {
    setParsedItems(prev => prev.map(item => {
      if (filterOnlyUnreconSection && parsedPreview?.hasUnreconSection && item.isUnreconSection === false) {
        return item;
      }
      return { ...item, selected: false };
    }));
  };

  const handleApplyUnreconciled = () => {
    if (isReadOnly) return;
    const selectedItems = (parsedItems || []).filter(it => it.selected && (!filterOnlyUnreconSection || !parsedPreview?.hasUnreconSection || it.isUnreconSection !== false));
    if (selectedItems.length === 0) {
      setCustomModal({
        title: "No items selected",
        message: "Please select at least one transaction to add to the workbench register.",
        type: "info"
      });
      return;
    }
    const taggedBankItems = [];
    const taggedUnreconItems = [];
    const batchStamp = Date.now();
    let addedCashCount = 0;
    let addedNonCashCount = 0;

    selectedItems.forEach((it, idx) => {
      const targetAcc = selectedUploadAccount || it.accountName || defaultAccount;
      const itemIsNonCash = Boolean(isNonCashAccountName(targetAcc) || it.isNonCash);
      const itemId = it.id || `unrec_add_${batchStamp}_${idx}`;

      if (itemIsNonCash) {
        const resolvedPl = (it.plCategory && it.plCategory !== "Outgoings" && it.plCategory !== "Revenue")
          ? it.plCategory
          : "";
        taggedUnreconItems.push({
          ...it,
          id: itemId,
          date: formatDateDMmmYy(it.date || it.displayDate),
          accountName: targetAcc,
          isNonCash: true,
          isReconciled: false,
          vatApplies: it.vatApplies || "No",
          plCategory: resolvedPl,
          category: resolvedPl,
          suggestedCategory: "",
          cashflowCategory: "",
          isCategorySuggested: false,
          isPlSuggested: Boolean(it.isPlSuggested && resolvedPl),
          predictionSource: it.predictionSource || ""
        });
        addedNonCashCount++;
        return;
      }

      const fallbackCat = (it.outAmount > 0 || it.isNegative) ? "Outgoings" : "Revenue";
      const resolvedCat = it.category || it.suggestedCategory || fallbackCat;
      const resolvedPl = (resolvedCat === "Outgoings" && it.plCategory && it.plCategory !== "Outgoings" && it.plCategory !== "Revenue")
        ? it.plCategory
        : "";
      const baseItem = {
        ...it,
        id: itemId,
        date: formatDateDMmmYy(it.date || it.displayDate),
        accountName: targetAcc,
        isNonCash: false,
        isReconciled: false,
        vatApplies: it.vatApplies || "No",
        plCategory: resolvedPl,
        cashflowCategory: resolvedCat,
        isCategorySuggested: Boolean(it.isCategorySuggested),
        isPlSuggested: Boolean(it.isPlSuggested && resolvedPl),
        predictionSource: it.predictionSource || ""
      };
      taggedBankItems.push({
        ...baseItem,
        category: resolvedCat,
        suggestedCategory: it.suggestedCategory || resolvedCat
      });
      taggedUnreconItems.push({
        ...baseItem,
        category: resolvedPl,
        suggestedCategory: it.suggestedCategory || resolvedCat
      });
      addedCashCount++;
    });

    const nextUnrecon = [...unreconItems, ...taggedUnreconItems];
    const nextBankTxns = taggedBankItems.length > 0 ? [...bankTxns, ...taggedBankItems] : bankTxns;
    setUnreconItems(nextUnrecon);
    if (taggedBankItems.length > 0) {
      lastBankTxnsMutationWasUserEditRef.current = true;
      setBankTxns(nextBankTxns);
    }

    // Automatically background-sync unreconciled items (non-cash items stay excluded from cash transactions)
    triggerAutoSync(nextBankTxns, nextUnrecon, { unreconOnly: true });

    setShowPasteModal(false);
    setPasteRawText("");
    setParsedPreview(null);
    setParsedItems([]);

    if (!isGuidedSetupOpen) {
      // Find next bank account if any (cash accounts first, then non-cash)
      const cashAccs = reconData?.trackedBankAccounts || [];
      const nonCashAccs = (reconData?.trackedNonCashBankAccounts || []).map(a => a?.name || a);
      const allAccs = [...cashAccs, ...nonCashAccs];
      const currentIdx = allAccs.indexOf(selectedUploadAccount);
      const nextAcc = (currentIdx !== -1 && currentIdx + 1 < allAccs.length)
        ? allAccs[currentIdx + 1]
        : (allAccs.length > 0 ? allAccs[0] : "");

      const targetSummary = addedNonCashCount > 0 && addedCashCount === 0
        ? "non-cash P&L additions"
        : (addedNonCashCount > 0 ? "bank transactions and non-cash P&L additions" : "the bank transactions list");

      setCustomModal({
        title: "Unreconciled items added",
        message: `✓ Added ${selectedItems.length} unreconciled statement line${selectedItems.length > 1 ? "s" : ""} to ${targetSummary} and auto-saved.`,
        type: "success",
        secondaryAction: {
          label: "Add unreconciled items from another account",
          onClick: () => {
            if (nextAcc) {
              setSelectedUploadAccount(nextAcc);
            }
            setPasteRawText("");
            setParsedPreview(null);
            setParsedItems([]);
            setShowSkippedAccordion(false);
            setShowPasteModal(true);
          }
        },
        confirmText: "Done"
      });
    }
  };

  // Sort parsed statement lines: in-month & selected items first, then date descending
  const sortedParsedItems = useMemo(() => {
    if (!parsedItems || parsedItems.length === 0) return [];
    return [...parsedItems].sort((a, b) => {
      // 1. In target month first
      if (a.isInTargetMonth && !b.isInTargetMonth) return -1;
      if (!a.isInTargetMonth && b.isInTargetMonth) return 1;
      // 2. Selected (checked) items first
      if (a.selected && !b.selected) return -1;
      if (!a.selected && b.selected) return 1;
      // 3. Stable date order descending
      return (b.isoDate || b.date || "").localeCompare(a.isoDate || a.date || "");
    });
  }, [parsedItems]);

  const displayedParsedItems = useMemo(() => {
    if (!parsedPreview?.hasUnreconSection || !filterOnlyUnreconSection) {
      return sortedParsedItems;
    }
    return sortedParsedItems.filter(item => item.isUnreconSection !== false);
  }, [sortedParsedItems, parsedPreview, filterOnlyUnreconSection]);

  // Manual fallback sync if needed
  const handleSyncToRecon = async () => {
    if (isReadOnly || !clientInfo?.reconSheetId || !tabName) return;
    setSyncing(true);
    try {
      await triggerAutoSync(bankTxns, unreconItems);
      setSyncMsg(isAdmin
        ? `✓ Synchronized ${bankTxns.length} bank transactions to recon sheet '${tabName}'.`
        : `✓ Synchronized ${bankTxns.length} bank transactions for ${reconData?.targetMonthLabel || tabName}.`);
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Sync error:", err);
      setSyncMsg(`Sync failed: ${isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message)}`);
    } finally {
      setSyncing(false);
    }
  };

  // Distinct accounts discovered across tracked accounts & loaded transactions
  const distinctAccounts = useMemo(() => {
    const set = new Set();
    (reconData?.trackedBankAccounts || []).forEach(a => set.add(a));
    (bankTxns || []).forEach(t => {
      const acc = t.accountName || defaultAccount;
      if (acc) set.add(acc);
    });
    return Array.from(set).filter(Boolean);
  }, [reconData, bankTxns, defaultAccount]);

  // Filtered transactions for left pane
  const filteredTxns = useMemo(() => {
    const list = bankTxns.filter(tx => {
      const acc = tx.accountName || defaultAccount;
      // Account filter
      if (filterAccount !== "ALL") {
        if (acc !== filterAccount) return false;
      }
      // Category filter (normalized case-insensitive match)
      if (filterCategory !== "ALL") {
        if (filterCategory === "Unreconciled") {
          if (tx.isReconciled !== false) return false;
        } else {
          const txCat = getResolvedCategory(tx);
          if (txCat.toLowerCase() !== filterCategory.trim().toLowerCase()) return false;
        }
      }
      // Search filter
      if (searchTerm) {
        const q = searchTerm.toLowerCase().trim();
        const tokens = q.split(/\s+/).filter(Boolean);

        let meta = TX_SEARCH_META_CACHE.get(tx);
        if (!meta) {
          const outNum = parseAmount(tx.outAmount || tx.outAmt);
          const inNum = parseAmount(tx.inAmount || tx.inAmt);
          const outStr = outNum > 0 ? formatAmount2DP(outNum).toLowerCase() : "";
          const inStr = inNum > 0 ? formatAmount2DP(inNum).toLowerCase() : "";
          const outRaw = outNum > 0 ? String(outNum) : "";
          const inRaw = inNum > 0 ? String(inNum) : "";
          const plCat = String(tx.plCategory || "").toLowerCase();
          const dateFormatted = formatDateDMmmYy(tx.date).toLowerCase();
          const dateRaw = String(tx.date || "").toLowerCase();
          const payeeText = String(tx.payee || "").toLowerCase();
          const particularsText = String(tx.particulars || "").toLowerCase();
          const refText = String(tx.reference || "").toLowerCase();
          const txAccText = String(tx.accountName || "").toLowerCase();
          meta = {
            outNum,
            inNum,
            hasTxAccount: Boolean(tx.accountName),
            baseText: `${payeeText} ${particularsText} ${refText} ${plCat} ${dateFormatted} ${dateRaw} ${txAccText} ${outStr} ${inStr} ${outRaw} ${inRaw}`,
          };
          TX_SEARCH_META_CACHE.set(tx, meta);
        }

        const { outNum, inNum, hasTxAccount, baseText } = meta;
        const resolvedCat = getResolvedCategory(tx).toLowerCase();
        const accFallback = !hasTxAccount && defaultAccount ? String(defaultAccount).toLowerCase() : "";
        const searchableText = accFallback ? `${baseText} ${resolvedCat} ${accFallback}` : `${baseText} ${resolvedCat}`;

        const match = tokens.every(token => {
          // 1. Check text search in visible / relevant metadata
          if (searchableText.includes(token)) return true;

          // 2. Numeric / amount search (exact match on numeric value, not arbitrary substring)
          const cleanToken = token.replace(/[£,]/g, "");
          if (/^\d+(\.\d{1,2})?$/.test(cleanToken)) {
            const searchVal = parseFloat(cleanToken);
            if (!isNaN(searchVal)) {
              if (outNum > 0 && Math.abs(outNum - searchVal) < 0.009) return true;
              if (inNum > 0 && Math.abs(inNum - searchVal) < 0.009) return true;
            }
          }
          return false;
        });

        if (!match) return false;
      }
      return true;
    });

    if (groupByAccount) {
      return [...list].sort((a, b) => {
        const accA = a.accountName || defaultAccount || "Unassigned account";
        const accB = b.accountName || defaultAccount || "Unassigned account";
        const accCmp = accA.localeCompare(accB);
        if (accCmp !== 0) return accCmp;
        return (a.date || "").localeCompare(b.date || "");
      });
    }

    return list;
  }, [bankTxns, filterAccount, filterCategory, searchTerm, groupByAccount, defaultAccount, getResolvedCategory]);

  // Search-filtered non-cash P&L additions
  const filteredNonCashUnreconItems = useMemo(() => {
    if (!searchTerm) return nonCashUnreconItems;
    const q = searchTerm.toLowerCase().trim();
    const tokens = q.split(/\s+/).filter(Boolean);
    if (tokens.length === 0) return nonCashUnreconItems;

    return nonCashUnreconItems.filter(u => {
      const outNum = parseAmount(u.outAmount || u.outAmt);
      const inNum = parseAmount(u.inAmount || u.inAmt);
      const rawNum = parseAmount(u.amount);
      const displayNum = outNum || inNum || rawNum;
      const outStr = outNum > 0 ? formatAmount2DP(outNum).toLowerCase() : "";
      const inStr = inNum > 0 ? formatAmount2DP(inNum).toLowerCase() : "";
      const amtStr = displayNum > 0 ? formatAmount2DP(displayNum).toLowerCase() : "";
      const searchableText = [
        u.payee,
        u.particulars,
        u.reference,
        u.plCategory,
        u.category,
        u.accountName,
        formatDateDMmmYy(u.date),
        u.date,
        outStr,
        inStr,
        amtStr,
        outNum > 0 ? String(outNum) : "",
        inNum > 0 ? String(inNum) : "",
        displayNum > 0 ? String(displayNum) : "",
        "non-cash",
        "unreconciled",
        "p&l"
      ]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();

      return tokens.every(token => {
        if (searchableText.includes(token)) return true;
        const cleanToken = token.replace(/[£,]/g, "");
        if (/^\d+(\.\d{1,2})?$/.test(cleanToken)) {
          const searchVal = parseFloat(cleanToken);
          if (!isNaN(searchVal)) {
            if (outNum > 0 && Math.abs(outNum - searchVal) < 0.009) return true;
            if (inNum > 0 && Math.abs(inNum - searchVal) < 0.009) return true;
            if (displayNum > 0 && Math.abs(displayNum - searchVal) < 0.009) return true;
          }
        }
        return false;
      });
    });
  }, [nonCashUnreconItems, searchTerm]);

  // Dynamic Category Counts
  const catCounts = useMemo(() => {
    const counts = { ALL: bankTxns.length, Unreconciled: 0 };
    bankTxns.forEach(t => {
      const c = getResolvedCategory(t);
      counts[c] = (counts[c] || 0) + 1;
      if (t.isReconciled === false) counts.Unreconciled = (counts.Unreconciled || 0) + 1;
    });
    return counts;
  }, [bankTxns, getResolvedCategory]);

  // Options for the Cashflow category filter drop-down
  const categoryFilterOptions = useMemo(() => {
    const extras = Object.keys(catCounts).filter(
      k => k !== "ALL" && k !== "Unreconciled" && !VALID_RECON_CATEGORIES.includes(k) && catCounts[k] > 0
    );
    const list = [...VALID_RECON_CATEGORIES, ...extras];
    if ((catCounts.Unreconciled || 0) > 0) {
      list.push("Unreconciled");
    }
    return list;
  }, [catCounts]);

  // Review Transactions for Guided Setup Step 4
  const matchesReviewSearch = useCallback((t, q) => {
    if (!q) return true;
    const tokens = q.split(/\s+/).filter(Boolean);
    const outNum = parseAmount(t.outAmount || t.outAmt);
    const inNum = parseAmount(t.inAmount || t.inAmt);
    const outStr = outNum > 0 ? formatAmount2DP(outNum).toLowerCase() : "";
    const inStr = inNum > 0 ? formatAmount2DP(inNum).toLowerCase() : "";
    const outRaw = outNum > 0 ? String(outNum) : "";
    const inRaw = inNum > 0 ? String(inNum) : "";
    const resolvedCat = (t.category || t.suggestedCategory || (inNum > 0 ? "Revenue" : "Outgoings")).toLowerCase();
    const plCat = String(t.plCategory || "").toLowerCase();
    const dateFormatted = formatDateDMmmYy(t.date).toLowerCase();
    const dateRaw = String(t.date || "").toLowerCase();
    const payeeText = String(t.payee || "").toLowerCase();
    const particularsText = String(t.particulars || "").toLowerCase();
    const refText = String(t.reference || "").toLowerCase();
    const accText = String(t.accountName || defaultAccount || "").toLowerCase();

    const searchableText = `${payeeText} ${particularsText} ${refText} ${resolvedCat} ${plCat} ${dateFormatted} ${dateRaw} ${accText} ${outStr} ${inStr} ${outRaw} ${inRaw}`;

    return tokens.every(token => {
      if (searchableText.includes(token)) return true;
      const cleanToken = token.replace(/[£,]/g, "");
      if (/^\d+(\.\d{1,2})?$/.test(cleanToken)) {
        const searchVal = parseFloat(cleanToken);
        if (!isNaN(searchVal)) {
          if (outNum > 0 && Math.abs(outNum - searchVal) < 0.009) return true;
          if (inNum > 0 && Math.abs(inNum - searchVal) < 0.009) return true;
        }
      }
      return false;
    });
  }, [defaultAccount]);

  const reviewTxns = useMemo(() => {
    if (!guidedReviewSearch) return bankTxns;
    const q = guidedReviewSearch.toLowerCase().trim();
    return bankTxns.filter(t => matchesReviewSearch(t, q));
  }, [bankTxns, guidedReviewSearch, matchesReviewSearch]);

  const reviewNonCashItems = useMemo(() => {
    if (!guidedReviewSearch) return nonCashUnreconItems;
    const q = guidedReviewSearch.toLowerCase().trim();
    return nonCashUnreconItems.filter(t => matchesReviewSearch(t, q));
  }, [nonCashUnreconItems, guidedReviewSearch, matchesReviewSearch]);

  if (!hasTargetTab || creatingTab) {
    return (
      <div style={{
        textAlign: "center",
        padding: "90px 20px",
        background: "#ffffff",
        borderRadius: "12px",
        border: "1px solid #e2e8f0",
        boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
      }}>
        <Spinner size={36} />
        <h3 style={{ fontSize: "16px", fontWeight: "700", color: "#0f172a", marginTop: "16px", marginBottom: "6px" }}>
          Preparing month...
        </h3>
        <p style={{ fontSize: "13px", color: "#64748b", margin: 0 }}>
          Setting up {reconData?.targetMonthLabel || "the selected month"}.
        </p>
        {tabError && (
          <div style={{ marginTop: "16px", color: "#dc2626", fontSize: "13px", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
            <span>{tabError}</span>
            <button
              type="button"
              onClick={handleCreateTab}
              style={{ padding: "6px 14px", background: "#0066cc", color: "#ffffff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}
            >
              Try again
            </button>
          </div>
        )}
      </div>
    );
  }

  return (
    <div style={{ width: "100%", maxWidth: "100%", boxSizing: "border-box", display: "flex", flexDirection: "column", gap: "14px" }}>
      {/* Banner for new bank transactions */}
      {newTxnsCount > 0 && (
        <div style={{
          padding: "8px 14px",
          background: "#f0fdf4",
          border: "1px solid #86efac",
          borderRadius: "8px",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: "12px"
        }}>
          <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12px", color: "#166534", fontWeight: "600" }}>
            <span>✦</span>
            <span>{newTxnsCount} new bank transaction{newTxnsCount !== 1 ? "s" : ""} imported</span>
          </div>
          <button
            type="button"
            onClick={() => handleDismissAllNew(false)}
            disabled={dismissingNew}
            style={{
              padding: "4px 10px",
              background: "#ffffff",
              color: "#166534",
              border: "1px solid #86efac",
              borderRadius: "5px",
              fontSize: "11px",
              fontWeight: "700",
              cursor: dismissingNew ? "wait" : "pointer",
              display: "flex",
              alignItems: "center",
              gap: "4px"
            }}
          >
            {dismissingNew ? <Spinner size={11} /> : "✓"} Mark all as reviewed
          </button>
        </div>
      )}

      {!hasStartedRecon ? (
        <div style={{
          textAlign: "center",
          padding: "70px 24px",
          background: "#ffffff",
          borderRadius: "12px",
          border: "1px solid #cbd5e1",
          boxShadow: "0 1px 3px rgba(0,0,0,0.03)",
          maxWidth: "580px",
          margin: "40px auto",
          display: "flex",
          flexDirection: "column",
          alignItems: "center"
        }}>
          <h3 style={{ fontSize: "18px", fontWeight: "700", color: "#0f172a", margin: "0 0 8px" }}>
            Get started with {reconData?.targetMonthLabel || "this month"}
          </h3>
          <p style={{ fontSize: "13px", color: "#64748b", margin: "0 0 24px", lineHeight: "1.5", maxWidth: "420px" }}>
            This month does not have any bank transactions or unreconciled items yet. Click get started to launch the guided reconciliation setup.
          </p>
          <button
            type="button"
            onClick={() => {
              setGuidedStep(1);
              setGuidedCashAccountIdx(0);
              setIsGuidedSetupOpen(true);
            }}
            style={{
              padding: "10px 24px",
              background: "#0284c7",
              color: "#ffffff",
              border: "none",
              borderRadius: "8px",
              fontSize: "14px",
              fontWeight: "600",
              cursor: "pointer",
              boxShadow: "0 2px 4px rgba(2, 132, 199, 0.2)"
            }}
          >
            Get started
          </button>
        </div>
      ) : (
        <>
          {/* Messages */}
          {apiMsg && (
            <div style={{ padding: "8px 12px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", fontSize: "12px", color: "#166534", marginBottom: "10px" }}>
              {apiMsg}
            </div>
          )}
          {syncMsg && (
            <div style={{ padding: "8px 12px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", fontSize: "12px", color: "#166534", marginBottom: "10px" }}>
              {syncMsg}
            </div>
          )}
          {tabError && (
            <div style={{ padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", fontSize: "12px", color: "#991b1b", marginBottom: "10px" }}>
              ⚠️ {tabError}
            </div>
          )}

          {/* TWO-PANE WORKBENCH */}
          <div style={{
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "14px",
            minHeight: "680px",
            alignItems: "stretch"
          }}>
            {/* ========================================================================= */}
            {/* LEFT PANE: Bank Transactions Feed & Categorisation                       */}
            {/* ========================================================================= */}
            <div style={{ position: "relative", minWidth: 0, minHeight: "680px" }}>
              <div style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                background: "#ffffff",
                borderRadius: "10px",
                border: "1px solid #cbd5e1",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
                minWidth: 0,
                boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
              }}>
              {/* Header */}
              <div style={{ padding: "12px 14px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc" }}>
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "8px", flexWrap: "wrap", gap: "8px" }}>
                  <div style={{ fontWeight: "700", fontSize: "13px", color: "#1e293b", display: "flex", alignItems: "center", gap: "6px" }}>
                    <span>Bank transactions</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <select
                      value={filterCategory}
                      onChange={e => setFilterCategory(e.target.value)}
                      aria-label="Filter by cashflow category"
                      title="Filter transactions by cashflow category"
                      style={{
                        padding: "4px 8px",
                        fontSize: "11px",
                        fontWeight: "600",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#1e293b",
                        cursor: "pointer",
                        maxWidth: "170px"
                      }}
                    >
                      <option value="ALL">All categories ({bankTxns.length})</option>
                      {categoryFilterOptions.map(cat => (
                        <option key={cat} value={cat}>
                          {cat} ({catCounts[cat] || 0})
                        </option>
                      ))}
                    </select>
                    {distinctAccounts.length > 0 && (
                      <select
                        value={filterAccount}
                        onChange={e => setFilterAccount(e.target.value)}
                        style={{
                          padding: "4px 8px",
                          fontSize: "11px",
                          fontWeight: "600",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#1e293b",
                          cursor: "pointer",
                          maxWidth: "180px"
                        }}
                      >
                        <option value="ALL">All accounts ({bankTxns.length})</option>
                        {distinctAccounts.map(acc => {
                          const count = bankTxns.filter(t => (t.accountName || defaultAccount) === acc).length;
                          return (
                            <option key={acc} value={acc}>
                              {acc} ({count})
                            </option>
                          );
                        })}
                      </select>
                    )}
                    {distinctAccounts.length > 1 && filterAccount === "ALL" && (
                      <button
                        type="button"
                        onClick={() => setGroupByAccount(!groupByAccount)}
                        style={{
                          padding: "4px 8px",
                          fontSize: "10px",
                          fontWeight: "600",
                          borderRadius: "5px",
                          border: groupByAccount ? "1px solid #0284c7" : "1px solid #cbd5e1",
                          background: groupByAccount ? "#f0f9ff" : "#ffffff",
                          color: groupByAccount ? "#0284c7" : "#64748b",
                          cursor: "pointer"
                        }}
                        title="Divide and group bank transactions by account with sub-headers"
                      >
                        {groupByAccount ? "Grouped by account" : "Group by account"}
                      </button>
                    )}
                  </div>
                </div>

                {/* Search row (replacing category pills) */}
                <div>
                  <div style={{ position: "relative" }}>
                    <DeferredSearchInput
                      bare
                      type="text"
                      placeholder="Search payees, amounts, descriptions, categories..."
                      value={searchTerm}
                      onChange={e => setSearchTerm(e.target.value)}
                      showClearButton
                      spinnerSize={11}
                      spinnerRight="6px"
                      style={{
                        width: "100%",
                        boxSizing: "border-box",
                        padding: "6px 44px 6px 10px",
                        fontSize: "11px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff"
                      }}
                    />
                  </div>
                  {searchTerm && (
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "4px", fontSize: "10px", color: "#64748b" }}>
                      <span>
                        {nonCashUnreconItems.length > 0
                          ? `Showing ${filteredTxns.length} of ${bankTxns.length} transactions and ${filteredNonCashUnreconItems.length} of ${nonCashUnreconItems.length} non-cash additions for “${searchTerm}”`
                          : `Showing ${filteredTxns.length} of ${bankTxns.length} transactions for “${searchTerm}”`}
                      </span>
                      <button
                        type="button"
                        onClick={() => setSearchTerm("")}
                        style={{ background: "transparent", border: "none", color: "#0284c7", cursor: "pointer", padding: 0, fontSize: "10px", fontWeight: "600" }}
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {/* Table */}
              <div style={{ flex: 1, minHeight: 0, overflowY: "auto", overflowX: "hidden" }}>
                {filteredTxns.length === 0 ? (
                  filteredNonCashUnreconItems.length === 0 ? (
                    <div style={{ textAlign: "center", padding: "50px 20px", color: "#94a3b8", fontSize: "12px" }}>
                      No transactions match the selected filters.
                    </div>
                  ) : null
                ) : (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px", tableLayout: "fixed" }}>
                    <thead style={{ position: "sticky", top: 0, background: "#f1f5f9", zIndex: 1 }}>
                      <tr style={{ color: "#475569", borderBottom: "1px solid #cbd5e1" }}>
                        <th style={{ padding: "6px 6px", textAlign: "left", width: "65px" }}>Date</th>
                        <th style={{ padding: "6px 6px", textAlign: "left" }}>Payee & description</th>
                        <th style={{ padding: "6px 2px", width: "135px" }}></th>
                        <th style={{ padding: "6px 4px", textAlign: "right", width: "58px" }}>Out (£)</th>
                        <th style={{ padding: "6px 4px", textAlign: "right", width: "58px" }}>In (£)</th>
                        <th style={{ padding: "6px 4px", textAlign: "left", width: "95px" }}>Category</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredTxns.map((tx, idx) => {
                        const currentCat = getResolvedCategory(tx);
                        const catStyle = CATEGORY_COLORS[currentCat] || CATEGORY_COLORS.Outgoings;
                        const isUnrecon = tx.isReconciled === false;
                        const rowAccount = tx.accountName || defaultAccount;
                        const prevTx = idx > 0 ? filteredTxns[idx - 1] : null;
                        const prevAccount = prevTx ? (prevTx.accountName || defaultAccount) : null;
                        const showAccountHeader = groupByAccount && (idx === 0 || (rowAccount || "Unassigned account") !== (prevAccount || "Unassigned account"));
                        const groupCount = groupByAccount ? filteredTxns.filter(t => (t.accountName || defaultAccount || "Unassigned account") === (rowAccount || "Unassigned account")).length : 0;

                        return (
                          <React.Fragment key={tx.rowNum || tx.id || tx.sourceId || idx}>
                            {showAccountHeader && (
                              <tr style={{ background: "#f8fafc", borderTop: idx > 0 ? "2px solid #cbd5e1" : "none", borderBottom: "1px solid #e2e8f0" }}>
                                <td colSpan={6} style={{ padding: "6px 10px", fontWeight: "700", fontSize: "11px", color: "#334155" }}>
                                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px" }}>
                                    <span>{rowAccount || "Unassigned account"}</span>
                                    <span style={{ fontSize: "10px", fontWeight: "600", color: "#64748b", background: "#e2e8f0", padding: "1px 6px", borderRadius: "10px" }}>
                                      {groupCount} transaction{groupCount !== 1 ? "s" : ""}
                                    </span>
                                  </span>
                                </td>
                              </tr>
                            )}
                            <tr
                              style={{
                                borderBottom: "1px solid #f1f5f9",
                                background: tx.isNew ? "#f0fdf4" : (isUnrecon ? "#fffbeb" : (idx % 2 === 0 ? "#ffffff" : "#fafbfc"))
                              }}
                            >
                              <td style={{ padding: "6px 6px", color: "#64748b", whiteSpace: "nowrap", fontSize: "10px" }}>
                                <div>{formatDateDMmmYy(tx.date)}</div>
                                {isUnrecon && (
                                  <button
                                    type="button"
                                    onClick={() => handlePromptDeleteUnrecon(tx)}
                                    title="Remove unreconciled item"
                                    style={{
                                      marginTop: "2px",
                                      background: "transparent",
                                      border: "none",
                                      color: "#dc2626",
                                      cursor: "pointer",
                                      padding: "1px 4px",
                                      fontSize: "11px",
                                      fontWeight: "700",
                                      borderRadius: "3px",
                                      display: "inline-flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      lineHeight: 1
                                    }}
                                    onMouseEnter={e => e.currentTarget.style.backgroundColor = "#fee2e2"}
                                    onMouseLeave={e => e.currentTarget.style.backgroundColor = "transparent"}
                                  >
                                    ✕
                                  </button>
                                )}
                              </td>
                              <td style={{ padding: "6px 6px", color: "#1e293b", minWidth: 0, overflow: "hidden" }}>
                                <div
                                  title={tx.payee || tx.particulars || ""}
                                  style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {tx.payee || tx.particulars || "—"}
                                </div>
                                {tx.particulars && tx.particulars !== tx.payee && (
                                  <div
                                    title={tx.particulars}
                                    style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {tx.particulars}
                                  </div>
                                )}
                                {tx.reference && tx.reference !== tx.payee && tx.reference !== tx.particulars && (
                                  <div
                                    title={tx.reference}
                                    style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {tx.reference}
                                  </div>
                                )}
                                <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {tx.isNew && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#dcfce7", color: "#166534", borderRadius: "3px", fontWeight: "700", border: "1px solid #86efac" }}>
                                      new
                                    </span>
                                  )}
                                  {rowAccount && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#f1f5f9", color: "#475569", borderRadius: "3px", border: "1px solid #cbd5e1", fontWeight: "600" }}>
                                      {rowAccount}
                                    </span>
                                  )}
                                  {isUnrecon && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#fef3c7", color: "#b45309", borderRadius: "3px", fontWeight: "700", border: "1px solid #fde68a" }}>
                                      Unreconciled
                                    </span>
                                  )}
                                </div>
                              </td>
                              <td style={{ padding: "6px 2px", width: "135px" }}>
                                {isUnrecon && currentCat === "Outgoings" ? (
                                  <div style={{ display: "flex", alignItems: "center", gap: "3px" }}>
                                    <select
                                      value={tx.plCategory || ""}
                                      onChange={e => handleUnreconCategoryChange(tx, e.target.value)}
                                      title="Assign category"
                                      style={{
                                        flex: 1,
                                        minWidth: "75px",
                                        maxWidth: "85px",
                                        padding: "2px 3px",
                                        fontSize: "9px",
                                        borderRadius: "4px",
                                        border: `1px solid ${!tx.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                        background: tx.plCategory ? "#f0fdf4" : "#ffffff",
                                        color: tx.plCategory ? "#166534" : "#334155",
                                        fontWeight: tx.plCategory ? "600" : "400",
                                        cursor: "pointer",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        whiteSpace: "nowrap"
                                      }}
                                    >
                                      <option value=""></option>
                                      <option value="Not an expense">Not an expense</option>
                                      {Array.from(new Set([
                                        ...(reconData?.plAccountOptions || []).filter(c => c && c !== "Not an expense" && c !== "Outgoings"),
                                        ...(tx.plCategory && tx.plCategory !== "Not an expense" && tx.plCategory !== "Outgoings" ? [tx.plCategory] : [])
                                      ])).map(catOpt => (
                                        <option key={catOpt} value={catOpt}>{catOpt}</option>
                                      ))}
                                    </select>
                                    <button
                                      type="button"
                                      onClick={() => handleUnreconVatToggle(tx)}
                                      title="Toggle whether VAT applies to this expense"
                                      style={{
                                        padding: "2px 4px",
                                        fontSize: "8.5px",
                                        fontWeight: "700",
                                        borderRadius: "3px",
                                        border: "1px solid #cbd5e1",
                                        background: tx.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                        color: tx.vatApplies === "Yes" ? "#166534" : "#475569",
                                        cursor: "pointer",
                                        whiteSpace: "nowrap",
                                        flexShrink: 0
                                      }}
                                    >
                                      {tx.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                    </button>
                                  </div>
                                ) : (
                                  <span style={{ color: "#cbd5e1", fontSize: "11px", display: "inline-block", textAlign: "center", width: "100%" }}>—</span>
                                )}
                              </td>
                              <td style={{ padding: "6px 4px", textAlign: "right", color: "#b91c1c", fontWeight: parseAmount(tx.outAmount) > 0 ? "600" : "400", whiteSpace: "nowrap", width: "58px" }}>
                                {formatAmount2DP(tx.outAmount)}
                              </td>
                              <td style={{ padding: "6px 4px", textAlign: "right", color: "#15803d", fontWeight: parseAmount(tx.inAmount) > 0 ? "600" : "400", whiteSpace: "nowrap", width: "58px" }}>
                                {formatAmount2DP(tx.inAmount)}
                              </td>
                              <td style={{ padding: "6px 4px", width: "95px" }}>
                                <select
                                  value={currentCat}
                                  onChange={e => handleCategoryChange(tx, e.target.value)}
                                  style={{
                                    padding: "2px 2px",
                                    fontSize: "9.5px",
                                    fontWeight: "600",
                                    borderRadius: "4px",
                                    background: catStyle.bg,
                                    color: catStyle.color,
                                    border: `1px solid ${catStyle.border}`,
                                    cursor: "pointer",
                                    width: "100%",
                                    overflow: "hidden",
                                    textOverflow: "ellipsis"
                                  }}
                                >
                                  {VALID_RECON_CATEGORIES.map(c => (
                                    <option key={c} value={c}>{c}</option>
                                  ))}
                                </select>
                              </td>
                            </tr>
                          </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                )}
                {filteredNonCashUnreconItems.length > 0 && (
                  <div style={{
                    margin: "10px",
                    border: "1px solid #ddd6fe",
                    borderRadius: "8px",
                    background: "#faf5ff",
                    overflow: "hidden"
                  }}>
                    <div style={{
                      padding: "8px 10px",
                      background: "#f5f3ff",
                      borderBottom: "1px solid #ddd6fe",
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      gap: "8px",
                      flexWrap: "wrap"
                    }}>
                      <div>
                        <div style={{ fontSize: "11.5px", fontWeight: "700", color: "#5b21b6" }}>
                          Non-cash P&amp;L additions ({searchTerm ? `${filteredNonCashUnreconItems.length} of ${nonCashUnreconItems.length}` : filteredNonCashUnreconItems.length})
                        </div>
                        <div style={{ fontSize: "10px", color: "#6d28d9" }}>
                          Excluded from cash flow totals; included in P&amp;L expenses until reconciled.
                        </div>
                      </div>
                    </div>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "10.5px", tableLayout: "fixed", background: "#ffffff" }}>
                      <thead>
                        <tr style={{ color: "#5b21b6", background: "#faf5ff", borderBottom: "1px solid #ede9fe" }}>
                          <th style={{ padding: "5px 6px", textAlign: "left", width: "65px" }}>Date</th>
                          <th style={{ padding: "5px 6px", textAlign: "left" }}>Payee &amp; account</th>
                          <th style={{ padding: "5px 4px", textAlign: "right", width: "68px" }}>Amount</th>
                          <th style={{ padding: "5px 6px", textAlign: "left", width: "165px" }}>P&amp;L category &amp; VAT</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredNonCashUnreconItems.map((u, uIdx) => {
                          const isOutflow = parseAmount(u.outAmount) > 0 || (parseAmount(u.inAmount) === 0 && u.isNegative !== false);
                          const displayAmt = parseAmount(u.outAmount) || parseAmount(u.inAmount) || parseAmount(u.amount);
                          return (
                            <tr key={u.id || u.rowNum || `nc_${uIdx}`} style={{ borderBottom: "1px solid #f3e8ff" }}>
                              <td style={{ padding: "5px 6px", color: "#64748b", whiteSpace: "nowrap", fontSize: "10px" }}>
                                <div>{formatDateDMmmYy(u.date)}</div>
                                <button
                                  type="button"
                                  onClick={() => handlePromptDeleteUnrecon(u)}
                                  title="Remove unreconciled item"
                                  style={{
                                    marginTop: "2px",
                                    background: "transparent",
                                    border: "none",
                                    color: "#dc2626",
                                    cursor: "pointer",
                                    padding: "1px 4px",
                                    fontSize: "11px",
                                    fontWeight: "700",
                                    borderRadius: "3px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    lineHeight: 1
                                  }}
                                  onMouseEnter={e => e.currentTarget.style.backgroundColor = "#fee2e2"}
                                  onMouseLeave={e => e.currentTarget.style.backgroundColor = "transparent"}
                                >
                                  ✕
                                </button>
                              </td>
                              <td style={{ padding: "5px 6px", color: "#1e293b", minWidth: 0, overflow: "hidden" }}>
                                <div
                                  title={u.payee || u.particulars || ""}
                                  style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                >
                                  {u.payee || u.particulars || "—"}
                                </div>
                                {u.particulars && u.particulars !== u.payee && (
                                  <div
                                    title={u.particulars}
                                    style={{ fontSize: "9.5px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {u.particulars}
                                  </div>
                                )}
                                {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                  <div
                                    title={u.reference}
                                    style={{ fontSize: "9.5px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {u.reference}
                                  </div>
                                )}
                                <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap", marginTop: "2px" }}>
                                  {u.accountName && (
                                    <span style={{ fontSize: "9px", padding: "1px 5px", background: "#f5f3ff", color: "#6d28d9", borderRadius: "3px", border: "1px solid #ddd6fe", fontWeight: "600" }}>
                                      {u.accountName}
                                    </span>
                                  )}
                                  <span style={{ fontSize: "9px", padding: "1px 5px", background: "#ede9fe", color: "#5b21b6", borderRadius: "3px", fontWeight: "700" }}>
                                    P&amp;L only
                                  </span>
                                </div>
                              </td>
                              <td style={{ padding: "5px 4px", textAlign: "right", fontWeight: "600", whiteSpace: "nowrap", color: isOutflow ? "#b91c1c" : "#15803d" }}>
                                {formatAmount2DP(displayAmt)}
                              </td>
                              <td style={{ padding: "5px 6px" }}>
                                <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                  <select
                                    value={u.plCategory || ""}
                                    onChange={e => handleUnreconCategoryChange(u, e.target.value)}
                                    title="Assign P&L category"
                                    style={{
                                      flex: 1,
                                      minWidth: 0,
                                      padding: "2px 3px",
                                      fontSize: "9.5px",
                                      borderRadius: "4px",
                                      border: `1px solid ${!u.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                      background: u.plCategory ? "#f0fdf4" : "#ffffff",
                                      color: u.plCategory ? "#166534" : "#334155",
                                      fontWeight: u.plCategory ? "600" : "400",
                                      cursor: "pointer"
                                    }}
                                  >
                                    <option value=""></option>
                                    <option value="Not an expense">Not an expense</option>
                                    {Array.from(new Set([
                                      ...(reconData?.plAccountOptions || []).filter(c => c && c !== "Not an expense" && c !== "Outgoings"),
                                      ...(u.plCategory && u.plCategory !== "Not an expense" && u.plCategory !== "Outgoings" ? [u.plCategory] : [])
                                    ])).map(catOpt => (
                                      <option key={catOpt} value={catOpt}>{catOpt}</option>
                                    ))}
                                  </select>
                                  <button
                                    type="button"
                                    onClick={() => handleUnreconVatToggle(u)}
                                    title="Toggle whether VAT applies to this expense"
                                    style={{
                                      padding: "2px 4px",
                                      fontSize: "8.5px",
                                      fontWeight: "700",
                                      borderRadius: "3px",
                                      border: "1px solid #cbd5e1",
                                      background: u.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                      color: u.vatApplies === "Yes" ? "#166534" : "#475569",
                                      cursor: "pointer",
                                      whiteSpace: "nowrap",
                                      flexShrink: 0
                                    }}
                                  >
                                    {u.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                  </button>
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
              </div>
            </div>

            {/* ========================================================================= */}
            {/* RIGHT PANE: Breakdowns & Variance Workbench                              */}
            {/* ========================================================================= */}
            <div style={{
              background: "#ffffff",
              borderRadius: "10px",
              border: "1px solid #cbd5e1",
              display: "flex",
              flexDirection: "column",
              minWidth: 0,
              boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
            }}>
              {/* Tabs */}
              <div style={{ padding: "8px 12px", borderBottom: "1px solid #e2e8f0", background: "#f8fafc", borderTopLeftRadius: "9px", borderTopRightRadius: "9px", display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {[
                  { id: "variance", label: "Cashflow finalisation" },
                  { id: "revenue", label: `Revenue (${liveRevenueBankItems.length})` },
                  { id: "contractors", label: `Contractors (${liveContractorsBankItems.length})` },
                  { id: "direct_costs", label: `Direct costs (${liveDirectCostsBankItems.length})` }
                ].map(tab => (
                  <button
                    key={tab.id}
                    onClick={() => setActiveRightTab(tab.id)}
                    style={{
                      padding: "5px 10px",
                      fontSize: "11px",
                      fontWeight: activeRightTab === tab.id ? "700" : "500",
                      borderRadius: "5px",
                      border: activeRightTab === tab.id ? "1px solid #0284c7" : "1px solid transparent",
                      background: activeRightTab === tab.id ? "#ffffff" : "transparent",
                      color: activeRightTab === tab.id ? "#0284c7" : "#64748b",
                      cursor: "pointer",
                      boxShadow: activeRightTab === tab.id ? "0 1px 2px rgba(0,0,0,0.05)" : "none"
                    }}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              {/* Tab Content */}
              <div style={{ flex: 1, padding: "14px" }}>
                {/* 1. Interactive Single-Tab Cashflow Finalisation */}
                {activeRightTab === "variance" && (() => {
                  const targetColIndex = (reconData?.selectedCols || []).findIndex(c => c.type === "target");
                  const cIdx = targetColIndex !== -1 ? targetColIndex : 1;
                  const nextColIndex = (reconData?.selectedCols || []).findIndex(c => c.type === "next");
                  const nextColObj = nextCol || (nextColIndex !== -1 ? reconData?.selectedCols?.[nextColIndex] : null);
                  const nextShortLabel = (nextColObj?.label || "Next").split(" ")[0];
                  const RESOLVED_BG = "#d9ead3";
                  const singleGridCols = "minmax(140px, 1.2fr) 185px 105px 115px";

                  const renderInlineNoteBtn = (row, cell) => {
                    if (!row || !cell || !onOpenNote) return null;
                    const hasNote = !!cell.note;
                    return (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenNote(row, cell);
                        }}
                        title={hasNote ? `Note: ${cell.note}` : (isAdmin ? "Add cell note" : "Add note")}
                        style={{
                          background: hasNote ? "#fef3c7" : "transparent",
                          border: hasNote ? "1px solid #fde68a" : "none",
                          borderRadius: "4px",
                          cursor: "pointer",
                          padding: hasNote ? "1px 4px" : "1px 2px",
                          fontSize: "11px",
                          color: hasNote ? "#b45309" : "#cbd5e1",
                          display: "inline-flex",
                          alignItems: "center",
                          lineHeight: 1,
                          flexShrink: 0,
                          opacity: hasNote ? 1 : 0.45
                        }}
                      >
                        {hasNote ? "📝" : "💬"}
                      </button>
                    );
                  };

                  const renderOffsetBtn = ({ baseRow, adjRow, title, mappedItemType, isCombinedTransfer = false, combinedElem = null }) => {
                    if (!onOpenOffsetModal || !adjRow || !nextColObj || nextColIndex === -1) return null;
                    const nextAdjCell = adjRow?.cells?.[nextColIndex];
                    const nextAdjVal = (nextAdjCell?.numVal !== undefined && nextAdjCell?.numVal !== null)
                      ? nextAdjCell.numVal
                      : parseAmount(nextAdjCell?.v);
                    const hasNextOffset = Math.abs(nextAdjVal) >= 0.005 ||
                      (typeof nextAdjCell?.rawVal === "string" && nextAdjCell.rawVal.trim().startsWith("="));

                    return (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          onOpenOffsetModal({
                            baseRow,
                            adjRow,
                            title,
                            mappedItemType,
                            isCombinedTransfer,
                            combinedElem
                          });
                        }}
                        title={hasNextOffset
                          ? `${nextColObj.label || nextShortLabel} adjustment: ${nextAdjCell?.v || formatGBP(nextAdjVal)}${nextAdjCell?.note ? `\nNote: ${nextAdjCell.note}` : ""}\nClick to edit or clear ${nextShortLabel} offset`
                          : `Carry over or reverse this adjustment in ${nextColObj.label || nextShortLabel}`
                        }
                        style={{
                          padding: "2px 6px",
                          borderRadius: "4px",
                          border: hasNextOffset ? "1px solid #c7d2fe" : "1px solid #cbd5e1",
                          background: hasNextOffset ? "#eef2ff" : "#ffffff",
                          color: hasNextOffset ? "#4338ca" : "#475569",
                          fontSize: "8.5px",
                          fontWeight: "700",
                          fontStyle: "normal",
                          cursor: "pointer",
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "3px",
                          whiteSpace: "nowrap",
                          flexShrink: 0
                        }}
                      >
                        <span>⇄</span>
                        <span>{hasNextOffset ? `${nextShortLabel}: ${nextAdjCell?.v || formatGBP(nextAdjVal)}` : `Offset in ${nextShortLabel}`}</span>
                      </button>
                    );
                  };

                  return (
                    <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                      {/* Action bar: Recon all to match transactions + 3-month view link */}
                      <div style={{
                        padding: "9px 12px",
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "8px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "8px"
                      }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          {onRequestMatchAll && (
                            <button
                              type="button"
                              onClick={onRequestMatchAll}
                              disabled={matchingActuals}
                              title="Reconciles all target month cashflow categories against the bank transaction totals and marks items resolved"
                              style={{
                                padding: "6px 12px",
                                background: "#15803d",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "11.5px",
                                fontWeight: "700",
                                cursor: matchingActuals ? "default" : "pointer",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                boxShadow: "0 1px 2px rgba(0,0,0,0.06)"
                              }}
                            >
                              {matchingActuals ? <Spinner size={11} /> : null}
                              <span>{matchingActuals ? "Reconciling..." : "Recon all to match transactions"}</span>
                            </button>
                          )}
                          {isCombinedTransferMode && (
                            <span style={{
                              fontSize: "10.5px",
                              fontWeight: "700",
                              color: "#0369a1",
                              background: "#e0f2fe",
                              border: "1px solid #bae6fd",
                              padding: "3px 8px",
                              borderRadius: "6px"
                            }}>
                              Transfers mode: Corp tax + VAT combined
                            </span>
                          )}
                        </div>

                        {onSwitchToMatrix && (
                          <button
                            type="button"
                            onClick={onSwitchToMatrix}
                            title="View 3-month rolling cashflow table"
                            style={{
                              padding: "5px 10px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              color: "#334155",
                              fontSize: "11px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            3-month view ↗
                          </button>
                        )}
                      </div>

                      {(!groupedElements || groupedElements.length === 0) ? (
                        <div style={{ textAlign: "center", padding: "40px 20px", color: "#94a3b8" }}>
                          No cashflow data available for this month.
                        </div>
                      ) : (
                        <>
                          {/* Column Header Bar */}
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: singleGridCols,
                            background: "#15803d",
                            color: "#ffffff",
                            fontSize: "11px",
                            fontWeight: "700",
                            borderRadius: "8px",
                            overflow: "hidden"
                          }}>
                            <div style={{ padding: "8px 10px", background: "#14532d", display: "flex", alignItems: "center" }}>
                              Cash movement
                            </div>
                            <div style={{ padding: "8px 10px", textAlign: "right", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "5px" }}>
                              <span>{targetCol?.label || reconData?.targetMonthLabel || "Target"}</span>
                              <span style={{ fontSize: "8.5px", padding: "1px 4px", background: "#ffffff", color: "#15803d", borderRadius: "3px", fontWeight: "800", textTransform: "uppercase" }}>
                                Target
                              </span>
                            </div>
                            <div style={{ padding: "8px 8px", textAlign: "center", borderLeft: "1px solid rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              Pulse total
                            </div>
                            <div style={{ padding: "8px 8px", textAlign: "center", borderLeft: "1px solid rgba(255,255,255,0.2)", display: "flex", alignItems: "center", justifyContent: "center" }}>
                              Transactions total
                            </div>
                          </div>

                          {/* Category Cards */}
                          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                            {groupedElements.filter(e => !e.isSummary).map((elem) => {
                              // Option A: Combined Tax Transfers Bracketed Card
                              if (elem.type === "compound_transfer") {
                                const corpBaseCell = elem.corpBaseRow?.cells?.[cIdx];
                                const corpAdjCell = elem.corpAdjRow?.cells?.[cIdx];
                                const vatBaseCell = elem.vatBaseRow?.cells?.[cIdx];
                                const vatAdjCell = elem.vatAdjRow?.cells?.[cIdx];

                                const corpBaseVal = (corpBaseCell?.numVal !== undefined && corpBaseCell?.numVal !== null) ? corpBaseCell.numVal : parseAmount(corpBaseCell?.v);
                                const corpAdjVal = (corpAdjCell?.numVal !== undefined && corpAdjCell?.numVal !== null) ? corpAdjCell.numVal : parseAmount(corpAdjCell?.v);
                                const vatBaseVal = (vatBaseCell?.numVal !== undefined && vatBaseCell?.numVal !== null) ? vatBaseCell.numVal : parseAmount(vatBaseCell?.v);
                                const vatAdjVal = (vatAdjCell?.numVal !== undefined && vatAdjCell?.numVal !== null) ? vatAdjCell.numVal : parseAmount(vatAdjCell?.v);

                                const corpTotal = corpBaseVal + corpAdjVal;
                                const vatTotal = vatBaseVal + vatAdjVal;
                                const combinedTotalVal = corpTotal + vatTotal;
                                const combinedTotalFmt = formatGBP(combinedTotalVal);

                                const txVal = localCombinedTransferTxVal;
                                const isAvailable = txVal !== null && txVal !== undefined;
                                const isMatch = isAvailable && (
                                  Math.abs(combinedTotalVal - txVal) < 0.05 ||
                                  (Math.sign(combinedTotalVal) !== Math.sign(txVal) && Math.abs(Math.abs(combinedTotalVal) - Math.abs(txVal)) < 0.05)
                                );
                                const isReconUsed = isReconUsedForTransfer ? isReconUsedForTransfer(elem) : false;
                                const isThisApplying = applyingRecon && applyingReconRow === elem.vatAdjRow?.sheetRow;

                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: singleGridCols,
                                      gridTemplateRows: taxDrawerOpen ? "auto auto auto auto auto" : "auto auto auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #bae6fd",
                                      borderLeft: "4px solid #0284c7",
                                      borderRadius: "8px",
                                      overflow: "hidden",
                                      boxShadow: "0 1px 2px rgba(2, 132, 199, 0.06)"
                                    }}
                                  >
                                    {/* Row 1: Corp tax */}
                                    <div style={{ gridColumn: "1", gridRow: "1", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", flexWrap: "wrap" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                        <span>{elem.corpTitle || "Corporation tax"}</span>
                                        <span style={{ fontSize: "8.5px", fontWeight: "700", color: "#0369a1", background: "#e0f2fe", padding: "1px 4px", borderRadius: "3px" }}>
                                          Transfers
                                        </span>
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => setTaxDrawerOpen(prev => !prev)}
                                        style={{
                                          padding: "2px 6px",
                                          background: taxDrawerOpen ? "#e0f2fe" : "#f1f5f9",
                                          color: taxDrawerOpen ? "#0369a1" : "#475569",
                                          border: `1px solid ${taxDrawerOpen ? "#7dd3fc" : "#cbd5e1"}`,
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "3px",
                                          transition: "all 0.15s ease"
                                        }}
                                        title={taxDrawerOpen ? "Hide tax transactions breakdown" : "Show tax transactions breakdown (Transfer, Corporation tax, VAT)"}
                                      >
                                        <span>Breakdown</span>
                                        <span style={{ fontSize: "8px" }}>{taxDrawerOpen ? "▲" : "▼"}</span>
                                      </button>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "1", padding: "6px 8px", background: corpBaseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.corpBaseRow, corpBaseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => onToggleResolved(corpBaseCell)}
                                            disabled={resolvingCellKey === `${corpBaseCell?.sheetRow}_${corpBaseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: corpBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: corpBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: corpBaseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: "pointer"
                                            }}
                                          >
                                            {corpBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {corpBaseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 2: Corp tax adjustment */}
                                    <div style={{ gridColumn: "1", gridRow: "2", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "2", padding: "4px 8px 5px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.corpAdjRow, corpAdjCell)}
                                      </div>
                                      <span
                                        onClick={() => onStartEdit && onStartEdit(elem.corpAdjRow, corpAdjCell)}
                                        title="Click to edit corporation tax adjustment"
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {corpAdjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 3: VAT */}
                                    <div style={{ gridColumn: "1", gridRow: "3", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center" }}>
                                      <span>{elem.vatTitle || "VAT"}</span>
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "3", padding: "6px 8px", background: vatBaseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.vatBaseRow, vatBaseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => onToggleResolved(vatBaseCell)}
                                            disabled={resolvingCellKey === `${vatBaseCell?.sheetRow}_${vatBaseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: vatBaseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: vatBaseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: vatBaseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: "pointer"
                                            }}
                                          >
                                            {vatBaseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {vatBaseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 4: VAT adjustment + Combined Recon button */}
                                    <div style={{ gridColumn: "1", gridRow: "4", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                      {renderOffsetBtn({
                                        baseRow: elem.vatBaseRow,
                                        adjRow: elem.vatAdjRow,
                                        title: "Tax transfers (Corporation tax & VAT)",
                                        mappedItemType: "tax_transfer",
                                        isCombinedTransfer: true,
                                        combinedElem: elem
                                      })}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "4", padding: "4px 8px 5px", background: "#f8fafc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.vatAdjRow, vatAdjCell)}
                                        {onUseCombinedTransferRecon && (
                                          <button
                                            type="button"
                                            onClick={() => onUseCombinedTransferRecon(elem, targetCol)}
                                            disabled={applyingRecon}
                                            title="Reconcile combined Corporation tax + VAT against Transfer total"
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                              background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                              color: isReconUsed ? "#166534" : "#1d4ed8",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: applyingRecon ? "default" : "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "3px"
                                            }}
                                          >
                                            {isThisApplying ? <Spinner size={8} /> : null}
                                            Recon
                                          </button>
                                        )}
                                      </div>
                                      <span
                                        onClick={() => onStartEdit && onStartEdit(elem.vatAdjRow, vatAdjCell)}
                                        title="Click to edit VAT / transfer adjustment"
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {vatAdjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Spanning Col 3: Pulse Total */}
                                    <div style={{
                                      gridColumn: "3",
                                      gridRow: "1 / span 4",
                                      padding: "6px 6px",
                                      background: "#f0f9ff",
                                      borderLeft: "1px solid #bae6fd",
                                      borderRight: "1px solid #bae6fd",
                                      display: "flex",
                                      flexDirection: "column",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "2px"
                                    }}>
                                      <span style={{ fontSize: "9.5px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                        Corp: {formatGBP(corpTotal)}
                                      </span>
                                      <span style={{ fontSize: "9.5px", color: "#64748b", fontVariantNumeric: "tabular-nums" }}>
                                        VAT: {formatGBP(vatTotal)}
                                      </span>
                                      <div style={{ width: "80%", height: "1px", background: "#bae6fd", margin: "2px 0" }} />
                                      <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {combinedTotalFmt}
                                      </span>
                                    </div>

                                    {/* Spanning Col 4: Transactions Total (Transfer) */}
                                    <div style={{
                                      gridColumn: "4",
                                      gridRow: "1 / span 4",
                                      padding: "6px 6px",
                                      background: "#f0f9ff",
                                      display: "flex",
                                      flexDirection: "column",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "3px"
                                    }}>
                                      <span style={{ fontSize: "8.5px", fontWeight: "700", color: "#0369a1", textTransform: "uppercase" }}>
                                        Tax total
                                      </span>
                                      {isAvailable ? (
                                        <button
                                          type="button"
                                          onClick={() => setTaxDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "12px",
                                            fontSize: "11px",
                                            fontWeight: "700",
                                            fontVariantNumeric: "tabular-nums",
                                            background: isMatch ? "#dcfce7" : "#fee2e2",
                                            color: isMatch ? "#166534" : "#991b1b",
                                            border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5",
                                            cursor: "pointer"
                                          }}
                                          title={formatTaxTotalTooltip({ taxBreakdown, txVal, combinedTotalVal, isMatch })}
                                        >
                                          {formatGBP(txVal)}
                                        </button>
                                      ) : (
                                        <span style={{ color: "#94a3b8", fontSize: "11px" }}>—</span>
                                      )}
                                    </div>

                                    {taxDrawerOpen && taxBreakdown && (
                                      <TaxTransferBreakdownDrawer
                                        taxBreakdown={taxBreakdown}
                                        onClose={() => setTaxDrawerOpen(false)}
                                        txnsListOpen={taxTxnsListOpen}
                                        onToggleTxnsList={() => setTaxTxnsListOpen(prev => !prev)}
                                        gridRow="5"
                                        compact={true}
                                      />
                                    )}
                                  </div>
                                );
                              }

                              // Standard Compound Category Card
                              if (elem.type === "compound") {
                                const baseCell = elem.baseRow?.cells?.[cIdx];
                                const adjCell = elem.adjRow?.cells?.[cIdx];
                                const baseVal = (baseCell?.numVal !== undefined && baseCell?.numVal !== null) ? baseCell.numVal : parseAmount(baseCell?.v);
                                const adjVal = (adjCell?.numVal !== undefined && adjCell?.numVal !== null) ? adjCell.numVal : parseAmount(adjCell?.v);
                                const totalVal = baseVal + adjVal;
                                const totalFmt = formatGBP(totalVal);

                                const txVal = localGetCategoryTxAmount(elem.mappedItemType, elem.title);
                                const isAvailable = txVal !== null && txVal !== undefined;
                                const isMatch = isAvailable && (
                                  Math.abs(totalVal - txVal) < 0.05 ||
                                  (Math.sign(totalVal) !== Math.sign(txVal) && Math.abs(Math.abs(totalVal) - Math.abs(txVal)) < 0.05)
                                );
                                const isReconUsed = isReconUsedForRow ? isReconUsedForRow(elem.baseRow) : false;
                                const isThisApplying = applyingRecon && (applyingReconRow === elem.adjRow?.sheetRow || applyingReconRow === elem.baseRow?.targetAdjustmentRow);
                                const catSettlementVar = liveSettlementVariances?.[elem.mappedItemType];
                                const hasCatFxVar = Boolean(catSettlementVar?.items?.length > 0 && Math.abs(catSettlementVar.totalCashImpact) >= 0.005);
                                const showAddFxNoteBtn = Boolean(
                                  hasCatFxVar &&
                                  onApplyVarianceNote &&
                                  isReconUsed &&
                                  Math.abs(adjVal) >= 0.005 &&
                                  !String(adjCell?.note || "").trim()
                                );

                                return (
                                  <div
                                    key={elem.id}
                                    style={{
                                      display: "grid",
                                      gridTemplateColumns: singleGridCols,
                                      gridTemplateRows: elem.mappedItemType === "salaries" && salariesDrawerOpen ? "auto auto auto" : "auto auto",
                                      background: "#ffffff",
                                      border: "1px solid #e2e8f0",
                                      borderRadius: "8px",
                                      overflow: "hidden",
                                      boxShadow: "0 1px 2px rgba(15, 23, 42, 0.03)"
                                    }}
                                  >
                                    {/* Row 1: Category & Forecast */}
                                    <div style={{ gridColumn: "1", gridRow: "1", padding: "6px 10px", fontWeight: "700", fontSize: "12px", color: "#0f172a", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{elem.title}</span>
                                      {hasCatFxVar && (
                                        <button
                                          type="button"
                                          onClick={() => setActiveRightTab(elem.mappedItemType === "confirmed_cash" ? "revenue" : elem.mappedItemType)}
                                          title="Permanent FX / settlement difference on settled items — click to inspect matched breakdown"
                                          style={{
                                            padding: "2px 6px",
                                            background: "#fffbeb",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          FX / fee: {catSettlementVar.totalCashImpact >= 0 ? "+" : ""}{formatGBP(catSettlementVar.totalCashImpact)}
                                        </button>
                                      )}
                                      {elem.mappedItemType === "salaries" && (
                                        <button
                                          type="button"
                                          onClick={() => setSalariesDrawerOpen(prev => !prev)}
                                          style={{
                                            padding: "2px 6px",
                                            background: salariesDrawerOpen ? "#eff6ff" : "#f1f5f9",
                                            color: salariesDrawerOpen ? "#1d4ed8" : "#475569",
                                            border: `1px solid ${salariesDrawerOpen ? "#93c5fd" : "#cbd5e1"}`,
                                            borderRadius: "4px",
                                            fontSize: "9.5px",
                                            fontWeight: "600",
                                            cursor: "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "3px",
                                            transition: "all 0.15s ease"
                                          }}
                                          title={salariesDrawerOpen ? "Hide salaries element breakdown" : "Show salaries element breakdown (Wages, PAYE/HMRC, Pension)"}
                                        >
                                          <span>Breakdown</span>
                                          <span style={{ fontSize: "8px" }}>{salariesDrawerOpen ? "▲" : "▼"}</span>
                                        </button>
                                      )}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "1", padding: "6px 8px", background: baseCell?.isResolved ? RESOLVED_BG : "#f8fafc", borderBottom: "1px dashed #f1f5f9", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {renderInlineNoteBtn(elem.baseRow, baseCell)}
                                        {onToggleResolved && (
                                          <button
                                            type="button"
                                            onClick={() => onToggleResolved(baseCell)}
                                            disabled={resolvingCellKey === `${baseCell?.sheetRow}_${baseCell?.colIdx}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: baseCell?.isResolved ? "1px solid #86efac" : "1px solid #cbd5e1",
                                              background: baseCell?.isResolved ? "#dcfce7" : "#ffffff",
                                              color: baseCell?.isResolved ? "#166534" : "#475569",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: "pointer"
                                            }}
                                          >
                                            {baseCell?.isResolved ? "Resolved" : "Resolve"}
                                          </button>
                                        )}
                                      </div>
                                      <span style={{ fontWeight: "700", fontSize: "11.5px", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {baseCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Row 2: Adjustment */}
                                    <div style={{ gridColumn: "1", gridRow: "2", padding: "4px 8px 5px 18px", color: "#64748b", fontStyle: "italic", fontSize: "10.5px", background: "#fafbfc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <span>↳ Adjustment</span>
                                      {renderOffsetBtn({
                                        baseRow: elem.baseRow,
                                        adjRow: elem.adjRow,
                                        title: elem.title,
                                        mappedItemType: elem.mappedItemType
                                      })}
                                    </div>
                                    <div style={{ gridColumn: "2", gridRow: "2", padding: "4px 8px 5px", background: "#f8fafc", display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px" }}>
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "3px", flexWrap: "wrap" }}>
                                        {renderInlineNoteBtn(elem.adjRow, adjCell)}
                                        {onUseReconFigures && (
                                          <button
                                            type="button"
                                            onClick={() => onUseReconFigures(elem.baseRow, baseCell)}
                                            disabled={applyingRecon}
                                            title={isReconUsed ? "Recon actual figure is currently applied" : `Apply recon actual for ${elem.title}`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "4px",
                                              border: isReconUsed ? "1px solid #86efac" : "1px solid #bfdbfe",
                                              background: isReconUsed ? "#dcfce7" : "#eff6ff",
                                              color: isReconUsed ? "#166534" : "#1d4ed8",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              textTransform: "uppercase",
                                              cursor: applyingRecon ? "default" : "pointer",
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "3px"
                                            }}
                                          >
                                            {isThisApplying ? <Spinner size={8} /> : null}
                                            Recon
                                          </button>
                                        )}
                                        {showAddFxNoteBtn && (
                                          <button
                                            type="button"
                                            onClick={() => onApplyVarianceNote(elem.baseRow, elem.adjRow, adjCell)}
                                            title="Save FX / settlement explanation note to this adjustment"
                                            style={{
                                              padding: "2px 5px",
                                              borderRadius: "4px",
                                              border: "1px solid #fde68a",
                                              background: "#fffbeb",
                                              color: "#92400e",
                                              fontSize: "8.5px",
                                              fontWeight: "700",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            Add FX note
                                          </button>
                                        )}
                                      </div>
                                      <span
                                        onClick={() => onStartEdit && onStartEdit(elem.adjRow, adjCell)}
                                        title="Click to edit adjustment"
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {adjCell?.v || "£0.00"}
                                      </span>
                                    </div>

                                    {/* Spanning Col 3: Pulse Total */}
                                    <div style={{
                                      gridColumn: "3",
                                      gridRow: "1 / span 2",
                                      padding: "6px 6px",
                                      background: "#f8fafc",
                                      borderLeft: "1px solid #e2e8f0",
                                      borderRight: "1px solid #e2e8f0",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center"
                                    }}>
                                      <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                        {totalFmt}
                                      </span>
                                    </div>

                                    {/* Spanning Col 4: Transactions Total */}
                                    <div style={{
                                      gridColumn: "4",
                                      gridRow: "1 / span 2",
                                      padding: "6px 6px",
                                      background: "#f8fafc",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center"
                                    }}>
                                      {isAvailable ? (
                                        <span
                                          style={{
                                            padding: "3px 8px",
                                            borderRadius: "12px",
                                            fontSize: "11px",
                                            fontWeight: "700",
                                            fontVariantNumeric: "tabular-nums",
                                            background: isMatch ? "#dcfce7" : "#fee2e2",
                                            color: isMatch ? "#166534" : "#991b1b",
                                            border: isMatch ? "1px solid #86efac" : "1px solid #fca5a5"
                                          }}
                                          title={isMatch
                                            ? `Matches Pulse total: ${formatGBP(txVal)}`
                                            : `Variance: Transactions total ${formatGBP(txVal)} vs Pulse total ${totalFmt} (Diff: ${formatGBP(txVal - totalVal)})`
                                          }
                                        >
                                          {formatGBP(txVal)}
                                        </span>
                                      ) : (
                                        <span style={{ color: "#94a3b8", fontSize: "11px" }}>—</span>
                                      )}
                                    </div>

                                    {/* Expandable Salaries Breakdown Drawer (Option B) */}
                                    {elem.mappedItemType === "salaries" && salariesDrawerOpen && salariesBreakdown && (
                                      <div
                                        style={{
                                          gridColumn: "1 / -1",
                                          gridRow: "3",
                                          borderTop: "1px solid #e2e8f0",
                                          background: "#f8fafc",
                                          padding: "10px 14px"
                                        }}
                                      >
                                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                                          <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                            <span style={{ fontSize: "11.5px", fontWeight: "700", color: "#0f172a" }}>
                                              Salaries element breakdown
                                            </span>
                                            <span style={{ fontSize: "10.5px", color: "#64748b" }}>
                                              (Wages, PAYE/HMRC, Pension)
                                            </span>
                                          </div>
                                          <button
                                            type="button"
                                            onClick={() => setSalariesDrawerOpen(false)}
                                            style={{
                                              border: "none",
                                              background: "none",
                                              fontSize: "11px",
                                              color: "#64748b",
                                              cursor: "pointer",
                                              fontWeight: "600"
                                            }}
                                          >
                                            Close ✕
                                          </button>
                                        </div>

                                        <div style={{
                                          background: "#ffffff",
                                          borderRadius: "6px",
                                          border: "1px solid #e2e8f0",
                                          overflow: "hidden"
                                        }}>
                                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                                            <thead>
                                              <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #e2e8f0" }}>
                                                <th style={{ textAlign: "left", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Element</th>
                                                <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Pulse forecast</th>
                                                <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Bank transaction</th>
                                                <th style={{ textAlign: "right", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Difference</th>
                                                <th style={{ textAlign: "center", padding: "5px 10px", fontWeight: "600", color: "#475569" }}>Status</th>
                                              </tr>
                                            </thead>
                                            <tbody>
                                              {salariesBreakdown.map((item) => {
                                                const isMatch = Math.abs(item.diff) < 0.05;
                                                const isZeroBoth = item.pulse === 0 && item.tx === 0;
                                                return (
                                                  <tr
                                                    key={item.key}
                                                    style={{
                                                      borderBottom: item.isTotal ? "none" : "1px solid #f1f5f9",
                                                      background: item.isTotal ? "#f8fafc" : "#ffffff",
                                                      fontWeight: item.isTotal ? "700" : "400"
                                                    }}
                                                  >
                                                    <td style={{ padding: "6px 10px", color: "#0f172a" }}>
                                                      <div>{item.label}</div>
                                                      {item.subLabel && <div style={{ fontSize: "9.5px", color: "#94a3b8" }}>{item.subLabel}</div>}
                                                    </td>
                                                    <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#1e293b" }}>
                                                      {formatGBP(item.pulse)}
                                                    </td>
                                                    <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#1e293b" }}>
                                                      {formatGBP(item.tx)}
                                                    </td>
                                                    <td style={{
                                                      padding: "6px 10px",
                                                      textAlign: "right",
                                                      fontVariantNumeric: "tabular-nums",
                                                      fontWeight: "600",
                                                      color: isMatch || isZeroBoth ? "#16a34a" : (item.diff < 0 ? "#dc2626" : "#2563eb")
                                                    }}>
                                                      {formatGBP(item.diff)}
                                                    </td>
                                                    <td style={{ padding: "6px 10px", textAlign: "center" }}>
                                                      {item.isTotal ? (
                                                        <span style={{
                                                          padding: "2px 7px",
                                                          borderRadius: "10px",
                                                          fontSize: "10px",
                                                          fontWeight: "700",
                                                          background: isMatch ? "#dcfce7" : "#fee2e2",
                                                          color: isMatch ? "#166534" : "#991b1b"
                                                        }}>
                                                          {isMatch ? "Matched" : "Variance"}
                                                        </span>
                                                      ) : (
                                                        <span style={{
                                                          padding: "2px 7px",
                                                          borderRadius: "10px",
                                                          fontSize: "9.5px",
                                                          fontWeight: "600",
                                                          background: isMatch ? "#dcfce7" : (item.tx === 0 && item.pulse > 0 ? "#fef3c7" : "#fee2e2"),
                                                          color: isMatch ? "#166534" : (item.tx === 0 && item.pulse > 0 ? "#92400e" : "#991b1b")
                                                        }}>
                                                          {isMatch ? "Matched" : (item.tx === 0 && item.pulse > 0 ? "Pending / unpaid" : "Mismatch")}
                                                        </span>
                                                      )}
                                                    </td>
                                                  </tr>
                                                );
                                              })}
                                            </tbody>
                                          </table>
                                        </div>

                                        {/* Person-by-Person Staff Payroll Breakdown */}
                                        <div style={{ marginTop: "12px", borderTop: "1px solid #e2e8f0", paddingTop: "10px" }}>
                                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                                            <button
                                              type="button"
                                              onClick={() => setStaffBreakdownOpen(prev => !prev)}
                                              style={{
                                                border: "none",
                                                background: "none",
                                                color: "#2563eb",
                                                fontSize: "11px",
                                                fontWeight: "600",
                                                cursor: "pointer",
                                                display: "inline-flex",
                                                alignItems: "center",
                                                gap: "4px",
                                                padding: "0"
                                              }}
                                            >
                                              <span>{staffBreakdownOpen ? "▴ Hide staff payroll breakdown" : `▾ View staff payroll breakdown (${(reconData?.staffPayrollBreakdown || []).length} staff)`}</span>
                                            </button>
                                          </div>

                                          {staffBreakdownOpen && (
                                            <div style={{ background: "#ffffff", borderRadius: "6px", border: "1px solid #e2e8f0", overflow: "hidden", marginBottom: "12px" }}>
                                              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "10.5px" }}>
                                                <thead>
                                                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                                    <th style={{ textAlign: "left", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Staff member</th>
                                                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Expected net pay</th>
                                                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Bank paid</th>
                                                    <th style={{ textAlign: "right", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Difference</th>
                                                    <th style={{ textAlign: "center", padding: "5px 8px", fontWeight: "600", color: "#475569" }}>Status</th>
                                                  </tr>
                                                </thead>
                                                <tbody>
                                                  {(reconData?.staffPayrollBreakdown || []).map((s, idx) => {
                                                    const isMatch = s.status === "matched" || Math.abs(s.diff) < 0.05;
                                                    return (
                                                      <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                                        <td style={{ padding: "5px 8px", color: "#0f172a" }}>
                                                          <div style={{ fontWeight: "500" }}>{s.name}</div>
                                                          {s.bankDesc && s.bankDesc !== "No bank payment detected" && (
                                                            <div style={{ fontSize: "9.5px", color: "#64748b" }}>Bank: {s.bankDesc}</div>
                                                          )}
                                                        </td>
                                                        <td
                                                          style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155" }}
                                                          title={`Gross: £${s.gross.toFixed(2)} - PAYE: £${s.paye.toFixed(2)} - Ee NICs: £${s.eeNics.toFixed(2)} - Pension: £${s.eePension.toFixed(2)} - Student Loan: £${s.studLoan.toFixed(2)}`}
                                                        >
                                                          {formatGBP(s.expectedNet)}
                                                        </td>
                                                        <td style={{ padding: "5px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155" }}>
                                                          {formatGBP(s.bankPaid)}
                                                        </td>
                                                        <td style={{
                                                          padding: "5px 8px",
                                                          textAlign: "right",
                                                          fontVariantNumeric: "tabular-nums",
                                                          fontWeight: "600",
                                                          color: isMatch ? "#16a34a" : (s.diff < 0 ? "#dc2626" : "#2563eb")
                                                        }}>
                                                          {formatGBP(s.diff)}
                                                        </td>
                                                        <td style={{ padding: "5px 8px", textAlign: "center" }}>
                                                          <span style={{
                                                            padding: "2px 6px",
                                                            borderRadius: "10px",
                                                            fontSize: "9.5px",
                                                            fontWeight: "600",
                                                            background: isMatch ? "#f0fdf4" : s.status === "eor" ? "#fdf4ff" : s.status === "unpaid" ? "#f1f5f9" : "#fff7ed",
                                                            color: isMatch ? "#16a34a" : s.status === "eor" ? "#9333ea" : s.status === "unpaid" ? "#64748b" : "#c2410c",
                                                            border: `1px solid ${isMatch ? "#bbf7d0" : s.status === "eor" ? "#f5d0fe" : s.status === "unpaid" ? "#e2e8f0" : "#fed7aa"}`
                                                          }}>
                                                            {s.status === "matched" ? "Matched" : s.status === "eor" ? "EoR partner" : s.status === "unpaid" ? "Unpaid" : `Variance (${s.diff > 0 ? "+" : ""}${s.diff.toFixed(2)})`}
                                                          </span>
                                                        </td>
                                                      </tr>
                                                    );
                                                  })}
                                                </tbody>
                                              </table>
                                            </div>
                                          )}
                                        </div>

                                        {/* Auto-Generated Salaries Explanation Card */}
                                        {reconData?.generatedSalariesNote && (
                                          <div style={{
                                            marginTop: "10px",
                                            padding: "8px 10px",
                                            background: "#f8fafc",
                                            border: "1px solid #e2e8f0",
                                            borderRadius: "6px",
                                            fontSize: "10.5px"
                                          }}>
                                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "5px" }}>
                                              <div style={{ fontWeight: "600", color: "#334155", display: "flex", alignItems: "center", gap: "6px" }}>
                                                <span>Salaries variance explanation note</span>
                                              </div>
                                              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                                                <button
                                                  type="button"
                                                  onClick={() => {
                                                    navigator.clipboard.writeText(reconData.generatedSalariesNote);
                                                    setCopiedNote(true);
                                                    setTimeout(() => setCopiedNote(false), 2000);
                                                  }}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#ffffff",
                                                    border: "1px solid #cbd5e1",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "500",
                                                    color: "#475569",
                                                    cursor: "pointer"
                                                  }}
                                                >
                                                  {copiedNote ? "Copied" : "Copy note"}
                                                </button>
                                                <button
                                                  type="button"
                                                  onClick={handleApplySalariesNote}
                                                  disabled={applyingSalariesNote}
                                                  style={{
                                                    padding: "2px 7px",
                                                    background: "#2563eb",
                                                    border: "1px solid #1d4ed8",
                                                    borderRadius: "4px",
                                                    fontSize: "10px",
                                                    fontWeight: "500",
                                                    color: "#ffffff",
                                                    cursor: applyingSalariesNote ? "not-allowed" : "pointer"
                                                  }}
                                                >
                                                  {applyingSalariesNote ? "Applying…" : "Apply to adjustment note"}
                                                </button>
                                              </div>
                                            </div>
                                            <div style={{ color: "#475569", lineHeight: "1.4" }}>
                                              {reconData.generatedSalariesNote}
                                            </div>
                                          </div>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              }

                              // Standalone operational row (e.g. Other adjustments)
                              const row = elem.row;
                              const cell = row?.cells?.[cIdx];
                              return (
                                <div
                                  key={elem.id}
                                  style={{
                                    display: "grid",
                                    gridTemplateColumns: singleGridCols,
                                    alignItems: "center",
                                    background: "#ffffff",
                                    border: "1px solid #e2e8f0",
                                    borderRadius: "8px",
                                    overflow: "hidden"
                                  }}
                                >
                                  <div style={{ gridColumn: "1", padding: "6px 10px", fontWeight: "600", fontSize: "11.5px", color: "#1e293b" }}>
                                    {elem.title}
                                  </div>
                                  <div style={{ gridColumn: "2 / span 3", padding: "6px 10px", textAlign: "right", display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "6px" }}>
                                    {renderInlineNoteBtn(row, cell)}
                                    {elem.isAdjustment ? (
                                      <span
                                        onClick={() => onStartEdit && onStartEdit(row, cell)}
                                        title="Click to edit adjustment"
                                        style={{
                                          display: "inline-block",
                                          minWidth: "74px",
                                          textAlign: "right",
                                          padding: "2px 7px",
                                          background: "#ffffff",
                                          border: "1px solid #cbd5e1",
                                          borderRadius: "4px",
                                          cursor: "pointer",
                                          fontVariantNumeric: "tabular-nums",
                                          fontSize: "11px",
                                          color: "#334155",
                                          fontWeight: "600"
                                        }}
                                      >
                                        {cell?.v || "£0.00"}
                                      </span>
                                    ) : (
                                      <span style={{ fontVariantNumeric: "tabular-nums", fontSize: "11.5px", color: "#334155" }}>
                                        {cell?.v || ""}
                                      </span>
                                    )}
                                  </div>
                                </div>
                              );
                            })}
                          </div>

                          {/* Summary & Cash Balance Section */}
                          {groupedElements.some(e => e.isSummary) && (
                            <>
                              <div style={{ display: "flex", alignItems: "center", gap: "10px", marginTop: "6px", marginBottom: "2px" }}>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                                <span style={{ fontSize: "10px", fontWeight: "700", color: "#64748b", textTransform: "uppercase", letterSpacing: "0.05em" }}>
                                  Reconciliation & cash balance
                                </span>
                                <div style={{ height: "1px", flex: 1, background: "#e2e8f0" }} />
                              </div>

                              <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                                {groupedElements.filter(e => e.isSummary).map((elem) => {
                                  const row = elem.row;
                                  const cell = row?.cells?.[cIdx];
                                  const hasCellVal = cell?.v !== undefined && cell?.v !== null && String(cell.v).trim() !== "";
                                  const valNum = parseAmount(cell?.v);
                                  const isDiff = elem.isDifference;
                                  const isActualClosing = elem.title.toLowerCase().includes("actual closing balance");
                                  const isClosing = elem.title.toLowerCase().includes("closing balance");
                                  const isNet = elem.title.toLowerCase().includes("net cash movement");
                                  const isInBalance = isDiff && hasCellVal && Math.abs(valNum) < 0.005;
                                  const isMissingActual = isDiff && !hasCellVal;

                                  let cardBg = "#ffffff";
                                  let cardBorder = "1px solid #e2e8f0";
                                  if (isDiff) {
                                    if (isInBalance) {
                                      cardBg = "#f0fdf4";
                                      cardBorder = "1px solid #86efac";
                                    } else if (isMissingActual) {
                                      cardBg = "#fffbeb";
                                      cardBorder = "1px solid #fde68a";
                                    } else {
                                      cardBg = "#fef2f2";
                                      cardBorder = "1px solid #fca5a5";
                                    }
                                  } else if (isClosing) {
                                    cardBg = "#eff6ff";
                                    cardBorder = "1px solid #93c5fd";
                                  } else if (isNet) {
                                    cardBg = "#f8fafc";
                                    cardBorder = "1px solid #cbd5e1";
                                  }

                                  const diffTextColor = isInBalance ? "#166534" : (isMissingActual ? "#92400e" : "#991b1b");

                                  return (
                                    <div
                                      key={elem.id}
                                      style={{
                                        display: "grid",
                                        gridTemplateColumns: singleGridCols,
                                        alignItems: "center",
                                        background: cardBg,
                                        border: cardBorder,
                                        borderRadius: "8px",
                                        overflow: "hidden"
                                      }}
                                    >
                                      <div style={{
                                        gridColumn: "1 / span 2",
                                        padding: "7px 10px",
                                        fontWeight: "700",
                                        fontSize: "11.5px",
                                        color: isDiff ? diffTextColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                        display: "flex",
                                        alignItems: "center",
                                        gap: "6px"
                                      }}>
                                        <span>{elem.title}</span>
                                        {isInBalance && (
                                          <span style={{ fontSize: "9px", padding: "1px 6px", background: "#dcfce7", color: "#166534", borderRadius: "4px", fontWeight: "800", textTransform: "uppercase" }}>
                                            In balance ✓
                                          </span>
                                        )}
                                        {isMissingActual && (
                                          <span style={{ fontSize: "9px", padding: "1px 6px", background: "#fef3c7", color: "#92400e", borderRadius: "4px", fontWeight: "700" }}>
                                            Actual balance missing
                                          </span>
                                        )}
                                      </div>
                                      <div style={{
                                        gridColumn: "3 / span 2",
                                        padding: "7px 10px",
                                        textAlign: "right",
                                        fontWeight: "700",
                                        fontSize: "12px",
                                        color: isDiff ? diffTextColor : (isClosing || isNet ? "#1e40af" : "#1e293b"),
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "flex-end",
                                        gap: "6px",
                                        fontVariantNumeric: "tabular-nums"
                                      }}>
                                        {renderInlineNoteBtn(row, cell)}
                                        {isActualClosing && !hasCellVal ? (
                                          <span style={{ color: "#94a3b8", fontWeight: "500", fontStyle: "italic", fontSize: "11px" }}>
                                            Not entered
                                          </span>
                                        ) : (
                                          <span>{isInBalance ? "✓ £0.00" : (isMissingActual ? "—" : (cell?.v || ""))}</span>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            </>
                          )}
                        </>
                      )}
                    </div>
                  );
                })()}

                {/* 2. Revenue Breakdown */}
                {activeRightTab === "revenue" && (
                  <AlignedBreakdownView
                    type="revenue"
                    bankItems={liveRevenueBankItems}
                    pulseItems={sanitizedPulseInvoices}
                    comparison={revenueComparison}
                    title="Revenue matching"
                    subtitle={isAdmin ? "Bank deposits tagged as Revenue vs paid invoices from Pulse Monthly! tab:" : "Bank deposits tagged as Revenue vs paid invoices in Pulse:"}
                  />
                )}

                {/* 3. Contractors Breakdown */}
                {activeRightTab === "contractors" && (
                  <AlignedBreakdownView
                    type="contractors"
                    bankItems={liveContractorsBankItems}
                    pulseItems={sanitizedPulseContractors}
                    comparison={contractorsComparison}
                    title="Contractors matching"
                    subtitle="Bank debits tagged as Contractors vs Pulse contractor payments:"
                  />
                )}

                {/* 4. Direct Costs Breakdown */}
                {activeRightTab === "direct_costs" && (
                  <AlignedBreakdownView
                    type="direct_costs"
                    bankItems={liveDirectCostsBankItems}
                    pulseItems={sanitizedPulseDirectCosts}
                    comparison={directCostsComparison}
                    title="Direct costs matching"
                    subtitle="Bank debits tagged as Direct costs vs Pulse direct cost job items:"
                  />
                )}


              </div>
            </div>
          </div>
        </>
      )}

      {/* PASTE / UPLOAD MODAL */}
      {showPasteModal && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.6)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: "1100px",
            maxWidth: "96vw",
            maxHeight: "92vh",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 25px 50px -12px rgba(0, 0, 0, 0.25)",
            overflow: "hidden"
          }}>
            {/* Modal Header */}
            <div style={{
              padding: "16px 22px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Ingest unreconciled statement lines
                </h3>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                  Upload a <strong>bank reconciliation summary (.xlsx / .csv)</strong> report or paste statement rows for <strong>{reconData?.targetMonthLabel || eomMonthKey}</strong>.
                </p>
              </div>
              <button
                onClick={() => {
                  setShowPasteModal(false);
                  setPasteRawText("");
                  setParsedPreview(null);
                  setParsedItems([]);
                  setShowSkippedAccordion(false);
                }}
                style={{ background: "none", border: "none", fontSize: "20px", color: "#94a3b8", cursor: "pointer", padding: "4px 8px" }}
              >
                ✕
              </button>
            </div>

            {/* Modal Body (Scrollable) */}
            <div style={{ padding: "20px 22px", overflowY: "auto", flex: 1, display: "flex", flexDirection: "column", gap: "16px" }}>
              {!parsedPreview ? (
                <>
                  {/* Mode switcher tabs & Account selector */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
                    <div style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "8px" }}>
                      <button
                        type="button"
                        onClick={() => setUploadMode("file")}
                        style={{
                          padding: "6px 16px",
                          border: "none",
                          borderRadius: "6px",
                          background: uploadMode === "file" ? "#ffffff" : "transparent",
                          color: uploadMode === "file" ? "#0284c7" : "#64748b",
                          fontWeight: uploadMode === "file" ? "700" : "500",
                          fontSize: "12px",
                          cursor: "pointer",
                          boxShadow: uploadMode === "file" ? "0 1px 2px rgba(0,0,0,0.06)" : "none"
                        }}
                      >
                        📁 Upload Excel / CSV (.xlsx, .csv)
                      </button>
                      <button
                        type="button"
                        onClick={() => setUploadMode("paste")}
                        style={{
                          padding: "6px 16px",
                          border: "none",
                          borderRadius: "6px",
                          background: uploadMode === "paste" ? "#ffffff" : "transparent",
                          color: uploadMode === "paste" ? "#0284c7" : "#64748b",
                          fontWeight: uploadMode === "paste" ? "700" : "500",
                          fontSize: "12px",
                          cursor: "pointer",
                          boxShadow: uploadMode === "paste" ? "0 1px 2px rgba(0,0,0,0.06)" : "none"
                        }}
                      >
                        ✍️ Copy & paste text
                      </button>
                    </div>

                    {/* Bank Account Selector & Statement platform (DA1) */}
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", background: "#f8fafc", padding: "4px 10px", borderRadius: "8px", border: "1px solid #cbd5e1" }}>
                        <span style={{ fontSize: "12px", fontWeight: "700", color: "#334155" }}>Target account:</span>
                        {isGuidedSetupOpen ? (
                          <span style={{ fontSize: "11px", fontWeight: "700", color: "#0f172a", padding: "4px 6px" }}>
                            {selectedUploadAccount || defaultAccount}
                          </span>
                        ) : (
                          <select
                            value={selectedUploadAccount}
                            onChange={e => setSelectedUploadAccount(e.target.value)}
                            style={{
                              padding: "4px 8px",
                              fontSize: "11px",
                              fontWeight: "600",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#0f172a",
                              cursor: "pointer",
                              minWidth: "180px"
                            }}
                          >
                            {(reconData?.trackedBankAccounts || []).map(acc => (
                              <option key={acc} value={acc}>
                                {acc}
                              </option>
                            ))}
                            {(reconData?.trackedNonCashBankAccounts || []).map(acc => (
                              <option key={acc.name || acc} value={acc.name || acc}>
                                {acc.name || acc} (Non-cash)
                              </option>
                            ))}
                            <option value="">(All / unspecified account)</option>
                          </select>
                        )}
                      </div>

                      <div style={{ display: "flex", alignItems: "center", gap: "6px", background: "#f8fafc", padding: "4px 10px", borderRadius: "8px", border: "1px solid #cbd5e1", fontSize: "11px" }}>
                        <span style={{ color: "#475569", fontWeight: "600" }}>Statement platform{isAdmin ? " (DA1)" : ""}:</span>
                        <select
                          value={da1Platform}
                          onChange={e => handleUpdateDa1Platform(e.target.value)}
                          disabled={updatingDa1}
                          style={{
                            padding: "3px 6px",
                            borderRadius: "4px",
                            border: "1px solid #94a3b8",
                            background: "#ffffff",
                            fontSize: "11px",
                            fontWeight: "700",
                            color: da1Platform.toLowerCase().includes("quick") ? "#047857" : "#0284c7",
                            cursor: "pointer"
                          }}
                        >
                          <option value="Xero">Xero (statement debits negative)</option>
                          <option value="Quickbooks">QuickBooks (statement debits positive)</option>
                        </select>
                      </div>
                    </div>
                  </div>

                  {uploadMode === "file" ? (
                    <div
                      onDragOver={(e) => { e.preventDefault(); setIsDragOver(true); }}
                      onDragLeave={() => setIsDragOver(false)}
                      onDrop={handleDropFile}
                      style={{
                        border: `2px dashed ${isDragOver ? "#0284c7" : "#cbd5e1"}`,
                        borderRadius: "10px",
                        padding: "40px 20px",
                        textAlign: "center",
                        background: isDragOver ? "#f0f9ff" : "#f8fafc",
                        cursor: "pointer",
                        transition: "all 0.15s"
                      }}
                      onClick={() => document.getElementById("recon-file-input")?.click()}
                    >
                      <input
                        id="recon-file-input"
                        type="file"
                        accept=".xlsx,.xls,.csv"
                        onChange={handleFileUpload}
                        style={{ display: "none" }}
                      />
                      <div style={{ fontSize: "36px", marginBottom: "8px" }}>📊</div>
                      <div style={{ fontSize: "14px", fontWeight: "700", color: "#1e293b", marginBottom: "4px" }}>
                        Click to select or drag & drop your reconciliation file
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        Supports <strong>.xlsx, .xls, .csv</strong> exported directly from Xero or QuickBooks.
                      </div>
                      {pasteParsing && (
                        <div style={{ marginTop: "14px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", color: "#0284c7", fontSize: "13px", fontWeight: "600" }}>
                          <Spinner size={16} color="#0284c7" /> Parsing file...
                        </div>
                      )}
                    </div>
                  ) : (
                    <div>
                      <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "6px" }}>
                        Paste raw copied text from your clipboard below:
                      </div>
                      <textarea
                        rows={9}
                        placeholder="Paste statement rows here (Date [tab] Description [tab] Reference [tab] Amount)..."
                        value={pasteRawText}
                        onChange={e => setPasteRawText(e.target.value)}
                        style={{
                          width: "100%",
                          padding: "10px",
                          fontSize: "11px",
                          fontFamily: "monospace",
                          borderRadius: "8px",
                          border: "1px solid #cbd5e1",
                          boxSizing: "border-box"
                        }}
                      />
                      <div style={{ display: "flex", justifyContent: "flex-end", marginTop: "10px" }}>
                        <button
                          onClick={handleParsePaste}
                          disabled={pasteParsing || !pasteRawText.trim()}
                          style={{
                            padding: "8px 18px",
                            background: "#0284c7",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: pasteParsing || !pasteRawText.trim() ? "default" : "pointer"
                          }}
                        >
                          {pasteParsing ? <><Spinner /> Parsing...</> : "Parse clipboard text"}
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* PARSED RESULTS VIEW WITH CHECKBOXES AND DIAGNOSTICS */
                <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                  {/* Results Summary Bar */}
                  <div style={{
                    padding: "12px 16px",
                    background: "#f0fdf4",
                    border: "1px solid #bbf7d0",
                    borderRadius: "8px",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "10px"
                  }}>
                    <div>
                      <div style={{ fontWeight: "700", fontSize: "13px", color: "#166534", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>✓ Parsed {parsedItems.length} transactions</span>
                        <span style={{ fontSize: "12px", fontWeight: "600", color: "#15803d" }}>
                          ({parsedItems.filter(i => i.selected).length} selected to add)
                        </span>
                      </div>
                      <div style={{ fontSize: "11px", color: "#166534", marginTop: "2px" }}>
                        <strong>{parsedPreview.inMonthCount || 0}</strong> in target month ({reconData?.targetMonthLabel || eomMonthKey}) •{" "}
                        <strong>{parsedPreview.otherMonthCount || 0}</strong> outside month •{" "}
                        <strong>{parsedPreview.skippedSummaryCount || 0}</strong> summary/heading lines filtered
                      </div>
                    </div>

                    {/* Section Filter (For Xero Reports with Plus Unreconciled Statement Lines) */}
                    {parsedPreview.hasUnreconSection && (
                      <div style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "8px",
                        background: "#ffffff",
                        padding: "4px 10px",
                        borderRadius: "6px",
                        border: "1px solid #86efac",
                        fontSize: "11px"
                      }}>
                        <span style={{ fontWeight: "700", color: "#166534" }}>Filter:</span>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer", fontWeight: filterOnlyUnreconSection ? "700" : "500", color: filterOnlyUnreconSection ? "#166534" : "#64748b" }}>
                          <input
                            type="radio"
                            name="reconSectionRadio"
                            checked={filterOnlyUnreconSection}
                            onChange={() => setFilterOnlyUnreconSection(true)}
                            style={{ cursor: "pointer" }}
                          />
                          Plus Unreconciled Statement Lines only ({parsedPreview.unreconSectionCount || 0})
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", cursor: "pointer", fontWeight: !filterOnlyUnreconSection ? "700" : "500", color: !filterOnlyUnreconSection ? "#166534" : "#64748b" }}>
                          <input
                            type="radio"
                            name="reconSectionRadio"
                            checked={!filterOnlyUnreconSection}
                            onChange={() => setFilterOnlyUnreconSection(false)}
                            style={{ cursor: "pointer" }}
                          />
                          All sections ({parsedItems.length})
                        </label>
                      </div>
                    )}

                    {/* Target Account Selector */}
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", background: "#ffffff", padding: "4px 8px", borderRadius: "6px", border: "1px solid #86efac" }}>
                      <span style={{ fontSize: "11px", fontWeight: "700", color: "#166534" }}>Assign to:</span>
                      {isGuidedSetupOpen ? (
                        <span style={{ fontSize: "11px", fontWeight: "700", color: "#166534", padding: "2px 6px" }}>
                          {selectedUploadAccount || defaultAccount}
                        </span>
                      ) : (
                        <select
                          value={selectedUploadAccount}
                          onChange={e => setSelectedUploadAccount(e.target.value)}
                          style={{
                            padding: "3px 6px",
                            fontSize: "11px",
                            fontWeight: "600",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#166534",
                            cursor: "pointer"
                          }}
                        >
                          {(reconData?.trackedBankAccounts || []).map(acc => (
                            <option key={acc} value={acc}>
                              {acc}
                            </option>
                          ))}
                          {(reconData?.trackedNonCashBankAccounts || []).map(acc => (
                            <option key={acc.name || acc} value={acc.name || acc}>
                              {acc.name || acc} (Non-cash)
                            </option>
                          ))}
                          <option value="">(All / unspecified account)</option>
                        </select>
                      )}
                    </div>

                    {/* Quick Selection Buttons */}
                    <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={handleSelectInMonth}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #86efac",
                          color: "#166534",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "700",
                          cursor: "pointer"
                        }}
                      >
                        ✓ Select in-month only
                      </button>
                      <button
                        type="button"
                        onClick={handleSelectAll}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        Select all
                      </button>
                      <button
                        type="button"
                        onClick={handleDeselectAll}
                        style={{
                          padding: "5px 10px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          color: "#475569",
                          borderRadius: "5px",
                          fontSize: "11px",
                          fontWeight: "600",
                          cursor: "pointer"
                        }}
                      >
                        Deselect all
                      </button>
                    </div>
                  </div>

                  {/* Interactive Transactions Table */}
                  <div style={{
                    border: "1px solid #cbd5e1",
                    borderRadius: "8px",
                    overflow: "hidden",
                    maxHeight: "360px",
                    overflowY: "auto",
                    background: "#ffffff"
                  }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                      <thead style={{ position: "sticky", top: 0, background: "#f8fafc", zIndex: 1, borderBottom: "1px solid #cbd5e1" }}>
                        <tr style={{ color: "#475569", textAlign: "left" }}>
                          <th style={{ padding: "8px 10px", width: "36px", textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={displayedParsedItems.length > 0 && displayedParsedItems.every(i => i.selected)}
                              onChange={(e) => e.target.checked ? handleSelectAll() : handleDeselectAll()}
                              style={{ cursor: "pointer" }}
                            />
                          </th>
                          <th style={{ padding: "8px 10px", width: "90px" }}>Date</th>
                          <th style={{ padding: "8px 10px", width: "95px" }}>Month</th>
                          <th style={{ padding: "8px 10px" }}>Payee / description</th>
                          <th style={{ padding: "8px 10px", width: "120px" }}>Reference</th>
                          <th style={{ padding: "8px 10px", width: "85px", textAlign: "center" }}>Type</th>
                          <th style={{ padding: "8px 10px", width: "90px", textAlign: "right" }}>Amount</th>
                        </tr>
                      </thead>
                      <tbody>
                        {displayedParsedItems.map((item, idx) => (
                          <tr
                            key={item.id || idx}
                            onClick={() => handleToggleItem(item.id)}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: item.selected ? (item.isInTargetMonth ? "#f0fdf4" : "#fffbeb") : "#ffffff",
                              cursor: "pointer",
                              transition: "background 0.1s"
                            }}
                          >
                            <td style={{ padding: "7px 10px", textAlign: "center" }} onClick={(e) => e.stopPropagation()}>
                              <input
                                type="checkbox"
                                checked={Boolean(item.selected)}
                                onChange={() => handleToggleItem(item.id)}
                                style={{ cursor: "pointer" }}
                              />
                            </td>
                            <td style={{ padding: "7px 10px", color: "#334155", fontWeight: "600", whiteSpace: "nowrap" }}>
                              {formatDateDMmmYy(item.displayDate || item.date)}
                            </td>
                            <td style={{ padding: "7px 10px" }}>
                              <span style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: "700",
                                background: item.isInTargetMonth ? "#dcfce7" : "#fef3c7",
                                color: item.isInTargetMonth ? "#166534" : "#92400e",
                                border: `1px solid ${item.isInTargetMonth ? "#86efac" : "#fde68a"}`
                              }}>
                                {item.isInTargetMonth ? `✓ ${item.rowMonthLabel}` : item.rowMonthLabel}
                              </span>
                            </td>
                            <td style={{ padding: "7px 10px", color: "#1e293b", fontWeight: "500" }}>
                              <div title={item.payee || item.particulars || ""}>
                                {item.payee || item.particulars || "Transaction"}
                              </div>
                              {item.particulars && item.particulars !== item.payee && item.particulars !== item.reference && (
                                <div title={item.particulars} style={{ fontSize: "10.5px", color: "#64748b", fontWeight: "400", marginTop: "2px" }}>
                                  {item.particulars}
                                </div>
                              )}
                            </td>
                            <td style={{ padding: "7px 10px", color: "#64748b", fontSize: "11px" }}>
                              {item.reference || "—"}
                            </td>
                            <td style={{ padding: "7px 10px", textAlign: "center" }}>
                              <span style={{
                                padding: "2px 6px",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: "700",
                                background: item.outAmount > 0 ? "#fee2e2" : "#dcfce7",
                                color: item.outAmount > 0 ? "#991b1b" : "#166534"
                              }}>
                                {item.outAmount > 0 ? "Spent" : "Received"}
                              </span>
                            </td>
                            <td style={{ padding: "7px 10px", textAlign: "right", fontWeight: "700", color: item.outAmount > 0 ? "#b91c1c" : "#166534" }}>
                              £{typeof item.amount === "number" ? item.amount.toFixed(2) : item.amount}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  {/* DIAGNOSTIC / DEBUG DETAILS ACCORDION */}
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden" }}>
                    <button
                      type="button"
                      onClick={() => setShowSkippedAccordion(!showSkippedAccordion)}
                      style={{
                        width: "100%",
                        padding: "8px 14px",
                        background: "#f8fafc",
                        border: "none",
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "center",
                        fontSize: "12px",
                        fontWeight: "600",
                        color: "#475569",
                        cursor: "pointer"
                      }}
                    >
                      <span style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>🔍 Diagnostic details: filtered rows & headings</span>
                        <span style={{ padding: "1px 6px", background: "#e2e8f0", borderRadius: "10px", fontSize: "11px", fontWeight: "700" }}>
                          {parsedPreview.skippedLines?.length || 0}
                        </span>
                      </span>
                      <span>{showSkippedAccordion ? "▲ Hide" : "▼ Show details"}</span>
                    </button>

                    {showSkippedAccordion && (
                      <div style={{ padding: "10px 14px", background: "#ffffff", borderTop: "1px solid #e2e8f0", maxHeight: "200px", overflowY: "auto" }}>
                        {(!parsedPreview.skippedLines || parsedPreview.skippedLines.length === 0) ? (
                          <div style={{ fontSize: "11px", color: "#94a3b8" }}>No skipped lines recorded.</div>
                        ) : (
                          <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px" }}>
                            <thead>
                              <tr style={{ color: "#64748b", borderBottom: "1px solid #e2e8f0", textAlign: "left" }}>
                                <th style={{ padding: "4px 6px" }}>Line content</th>
                                <th style={{ padding: "4px 6px", width: "180px" }}>Filter reason</th>
                              </tr>
                            </thead>
                            <tbody>
                              {parsedPreview.skippedLines.map((s, sIdx) => (
                                <tr key={sIdx} style={{ borderBottom: "1px solid #f8fafc" }}>
                                  <td style={{ padding: "4px 6px", color: "#334155", fontFamily: "monospace", fontSize: "10px" }}>
                                    {s.line}
                                  </td>
                                  <td style={{ padding: "4px 6px", color: "#b45309", fontWeight: "600" }}>
                                    {s.reason}
                                  </td>
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>

            {/* Modal Footer */}
            <div style={{
              padding: "14px 22px",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                {parsedPreview && (
                  <button
                    type="button"
                    onClick={() => {
                      setParsedPreview(null);
                      setParsedItems([]);
                    }}
                    style={{
                      background: "none",
                      border: "none",
                      color: "#0284c7",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: "pointer",
                      padding: 0
                    }}
                  >
                    ← Upload or paste different file
                  </button>
                )}
              </div>
              <div style={{ display: "flex", gap: "8px" }}>
                <button
                  type="button"
                  onClick={() => {
                    setShowPasteModal(false);
                    setPasteRawText("");
                    setParsedPreview(null);
                    setParsedItems([]);
                    setShowSkippedAccordion(false);
                  }}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: "600",
                    color: "#475569",
                    cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
                {parsedPreview && (
                  <button
                    type="button"
                    onClick={handleApplyUnreconciled}
                    style={{
                      padding: "7px 18px",
                      background: "#166534",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: "700",
                      cursor: "pointer",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.05)"
                    }}
                  >
                    ✓ Add selected ({parsedItems.filter(i => i.selected).length}) to transactions
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Custom PMA Dialog Modal */}
      {customModal && (
        <div style={{
          position: "fixed",
          top: 0,
          left: 0,
          right: 0,
          bottom: 0,
          background: "rgba(15, 23, 42, 0.55)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "12px",
            width: "450px",
            maxWidth: "92vw",
            overflow: "hidden",
            boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2), 0 8px 10px -6px rgba(0, 0, 0, 0.1)"
          }}>
            <div style={{
              padding: "16px 20px",
              background: customModal.type === "error" ? "#fef2f2" : customModal.type === "success" ? "#f0fdf4" : "#f8fafc",
              borderBottom: `1px solid ${customModal.type === "error" ? "#fecaca" : customModal.type === "success" ? "#bbf7d0" : "#e2e8f0"}`,
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between"
            }}>
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <span style={{ fontSize: "18px" }}>
                  {customModal.type === "error" ? "⚠️" : customModal.type === "success" ? "✓" : "ℹ️"}
                </span>
                <h4 style={{
                  margin: 0,
                  fontSize: "15px",
                  fontWeight: "700",
                  color: customModal.type === "error" ? "#991b1b" : customModal.type === "success" ? "#166534" : "#1e293b"
                }}>
                  {customModal.title}
                </h4>
              </div>
              <button
                onClick={() => setCustomModal(null)}
                style={{
                  background: "transparent",
                  border: "none",
                  fontSize: "18px",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "2px 6px"
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: "20px", fontSize: "13px", color: "#334155", lineHeight: "1.5" }}>
              {customModal.message}
            </div>

            <div style={{
              padding: "12px 20px",
              background: "#f8fafc",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "flex-end",
              alignItems: "center",
              gap: "8px",
              flexWrap: "wrap"
            }}>
              {customModal.isConfirm && (
                <button
                  type="button"
                  onClick={() => setCustomModal(null)}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    color: "#475569",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
              )}
              {customModal.secondaryAction && (
                <button
                  type="button"
                  onClick={() => {
                    const fn = customModal.secondaryAction.onClick;
                    setCustomModal(null);
                    if (fn) fn();
                  }}
                  style={{
                    padding: "7px 16px",
                    background: "#ffffff",
                    color: "#0284c7",
                    border: "1px solid #0284c7",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: "pointer"
                  }}
                >
                  {customModal.secondaryAction.label}
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  const onOk = customModal.onConfirm;
                  setCustomModal(null);
                  if (onOk) onOk();
                }}
                style={{
                  padding: "7px 18px",
                  background: customModal.isConfirm ? "#dc2626" : (customModal.type === "error" ? "#ef4444" : "#0284c7"),
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                {customModal.confirmText || "OK"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* GUIDED SETUP MODAL */}
      {isGuidedSetupOpen && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.65)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9990,
          padding: "20px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: guidedStep === 4 ? "1050px" : "860px",
            maxWidth: "96vw",
            maxHeight: "92vh",
            display: "flex",
            flexDirection: "column",
            boxShadow: "0 20px 25px -5px rgba(0,0,0,0.2), 0 10px 10px -5px rgba(0,0,0,0.05)",
            overflow: "hidden"
          }}>
            {/* Modal Header */}
            <div style={{
              padding: "16px 24px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f8fafc",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center"
            }}>
              <div>
                <h3 style={{ margin: "0 0 2px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>
                  Guided reconciliation setup
                </h3>
                <p style={{ margin: 0, fontSize: "12px", color: "#64748b" }}>
                  {reconData?.targetMonthLabel || "Target month"} · {selectedClient}
                </p>
              </div>
              <button
                type="button"
                onClick={() => {
                  setBankTxns([]);
                  setUnreconItems([]);
                  setGuidedStep(1);
                  setGuidedCashAccountIdx(0);
                  setApiMsg("");
                  setIsGuidedSetupOpen(false);
                }}
                style={{
                  background: "transparent",
                  border: "none",
                  fontSize: "18px",
                  color: "#64748b",
                  cursor: "pointer",
                  padding: "4px"
                }}
              >
                ✕
              </button>
            </div>

            {/* Stepper Progress Bar */}
            <div style={{
              padding: "12px 24px",
              background: "#ffffff",
              borderBottom: "1px solid #f1f5f9",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: "8px"
            }}>
              {[
                { step: 1, label: "Import transactions" },
                { step: 2, label: "Add unreconciled items" },
                { step: 3, label: "Verify unreconciled" },
                { step: 4, label: "Review categories" }
              ].map(s => {
                const isActive = guidedStep === s.step;
                const isPassed = guidedStep > s.step;
                return (
                  <div
                    key={s.step}
                    onClick={() => {
                      setGuidedStep(s.step);
                      if (s.step === 2) setGuidedCashAccountIdx(0);
                    }}
                    style={{
                      flex: 1,
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      padding: "6px 12px",
                      borderRadius: "6px",
                      background: isActive ? "#eff6ff" : isPassed ? "#f0fdf4" : "#f8fafc",
                      border: `1px solid ${isActive ? "#bfdbfe" : isPassed ? "#bbf7d0" : "#e2e8f0"}`,
                      fontSize: "12px",
                      fontWeight: isActive ? "700" : "600",
                      color: isActive ? "#0369a1" : isPassed ? "#166534" : "#64748b",
                      cursor: "pointer"
                    }}
                  >
                    <span style={{
                      width: "18px",
                      height: "18px",
                      borderRadius: "50%",
                      background: isActive ? "#0284c7" : isPassed ? "#166534" : "#cbd5e1",
                      color: "#ffffff",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "center",
                      fontSize: "10.5px",
                      fontWeight: "700",
                      flexShrink: 0
                    }}>
                      {isPassed ? "✓" : s.step}
                    </span>
                    <span style={{ whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                      {s.label}
                    </span>
                  </div>
                );
              })}
            </div>

            {/* Modal Body */}
            <div style={{ padding: "24px", overflowY: "auto", flex: 1 }}>
              {/* STEP 1: IMPORT BANK TRANSACTIONS */}
              {guidedStep === 1 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  <div>
                    <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                      Step 1: Import bank transactions from accounting tool
                    </h4>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                      To get started, import all reconciled bank transactions from {da1Platform} for {reconData?.targetMonthLabel || "this month"}. This will download all transaction lines for your tracked bank accounts into the reconciliation table.
                    </p>
                  </div>

                  <div style={{
                    padding: "16px 20px",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "10px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "10px"
                  }}>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Connected accounting tool:</span>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>{da1Platform}</span>
                    </div>
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Tracked cash bank accounts:</span>
                      <span style={{ fontSize: "12px", fontWeight: "600", color: "#0369a1" }}>
                        {cashAccounts.join(", ")}
                      </span>
                    </div>
                    {nonCashAccounts.length > 0 && (
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Tracked non-cash accounts (P&amp;L only):</span>
                        <span style={{ fontSize: "12px", fontWeight: "600", color: "#6d28d9" }}>
                          {nonCashAccounts.join(", ")}
                        </span>
                      </div>
                    )}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", color: "#64748b", fontWeight: "600" }}>Current imported transactions:</span>
                      <span style={{
                        fontSize: "12px",
                        fontWeight: "700",
                        color: bankTxns.filter(t => t.isReconciled !== false).length > 0 ? "#166534" : "#64748b"
                      }}>
                        {bankTxns.filter(t => t.isReconciled !== false).length} transaction{bankTxns.filter(t => t.isReconciled !== false).length !== 1 ? "s" : ""}
                      </span>
                    </div>
                  </div>

                  {apiMsg && (
                    <div style={{ padding: "10px 14px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "8px", fontSize: "12px", color: "#166534" }}>
                      {apiMsg}
                    </div>
                  )}

                  <div style={{ display: "flex", alignItems: "center", gap: "12px", marginTop: "10px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={handleFetchApiTxns}
                      disabled={fetchingApi}
                      style={{
                        padding: "10px 20px",
                        background: "#0284c7",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "8px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: fetchingApi ? "wait" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px"
                      }}
                    >
                      {fetchingApi ? <Spinner size={14} /> : null}
                      {bankTxns.filter(t => t.isReconciled !== false).length > 0 ? "Re-import bank transactions" : "Import bank transactions"}
                    </button>

                    {bankTxns.filter(t => t.isReconciled !== false).length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          setGuidedStep(2);
                          setGuidedCashAccountIdx(0);
                        }}
                        style={{
                          padding: "10px 22px",
                          background: "#166534",
                          color: "#ffffff",
                          border: "1px solid #166534",
                          borderRadius: "8px",
                          fontSize: "13px",
                          fontWeight: "600",
                          cursor: "pointer",
                          marginLeft: "auto"
                        }}
                      >
                        Next: Add unreconciled items →
                      </button>
                    )}
                  </div>
                </div>
              )}

              {/* STEP 2: ADD UNRECONCILED ITEMS FOR EACH CASH & NON-CASH BANK ACCOUNT */}
              {guidedStep === 2 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  {(() => {
                    const currentAccObj = guidedUnreconAccounts[guidedCashAccountIdx] || { name: cashAccounts[0] || "", isNonCash: false };
                    const currentAccount = currentAccObj.name;
                    const currentIsNonCash = Boolean(currentAccObj.isNonCash);
                    const itemsForThisAcc = unreconItems.filter(i => {
                      const acc = (i.accountName || (i.isNonCash ? "" : defaultAccount) || "").trim().toLowerCase();
                      return acc === currentAccount.trim().toLowerCase();
                    });

                    return (
                      <>
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                          <div>
                            <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                              Step 2: Add unreconciled items
                            </h4>
                            <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                              {currentIsNonCash
                                ? `Add any statement lines for ${currentAccount} that have not yet been reconciled in ${da1Platform}. Non-cash items feed P&L additions only and do not affect cash flow totals.`
                                : `Add any statement lines for each tracked account that have not yet been reconciled in ${da1Platform}.`}
                            </p>
                          </div>
                          <div style={{
                            padding: "4px 12px",
                            background: currentIsNonCash ? "#f5f3ff" : "#eff6ff",
                            border: `1px solid ${currentIsNonCash ? "#ddd6fe" : "#bfdbfe"}`,
                            borderRadius: "20px",
                            fontSize: "12px",
                            fontWeight: "700",
                            color: currentIsNonCash ? "#6d28d9" : "#0369a1"
                          }}>
                            Account {guidedCashAccountIdx + 1} of {guidedUnreconAccounts.length}
                          </div>
                        </div>

                        {/* Account Card */}
                        <div style={{
                          padding: "20px",
                          background: "#ffffff",
                          border: `1px solid ${currentIsNonCash ? "#ddd6fe" : "#cbd5e1"}`,
                          borderLeft: currentIsNonCash ? "4px solid #7c3aed" : "1px solid #cbd5e1",
                          borderRadius: "10px",
                          boxShadow: "0 1px 3px rgba(0,0,0,0.03)"
                        }}>
                          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "14px", flexWrap: "wrap", gap: "8px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                              <div>
                                <h5 style={{ margin: "0 0 2px", fontSize: "14px", fontWeight: "700", color: "#0f172a" }}>
                                  {currentAccount}
                                </h5>
                                <span style={{
                                  fontSize: "11px",
                                  fontWeight: "600",
                                  color: currentIsNonCash ? "#6d28d9" : "#64748b",
                                  background: currentIsNonCash ? "#f5f3ff" : "transparent",
                                  padding: currentIsNonCash ? "1px 6px" : 0,
                                  borderRadius: "4px",
                                  border: currentIsNonCash ? "1px solid #ddd6fe" : "none"
                                }}>
                                  {currentIsNonCash ? "Non-cash account · P&L additions only" : "Cash bank account"}
                                </span>
                              </div>
                            </div>
                            <span style={{
                              padding: "3px 10px",
                              borderRadius: "12px",
                              fontSize: "12px",
                              fontWeight: "700",
                              background: itemsForThisAcc.length > 0 ? "#dcfce7" : "#f1f5f9",
                              color: itemsForThisAcc.length > 0 ? "#166534" : "#64748b",
                              border: `1px solid ${itemsForThisAcc.length > 0 ? "#86efac" : "#cbd5e1"}`
                            }}>
                              {itemsForThisAcc.length} unreconciled item{itemsForThisAcc.length !== 1 ? "s" : ""}
                            </span>
                          </div>

                          {itemsForThisAcc.length > 0 ? (
                            <div style={{ marginBottom: "16px" }}>
                              <div style={{ maxHeight: "160px", overflowY: "auto", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                                  <thead>
                                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>Date</th>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>Payee / particulars</th>
                                      <th style={{ padding: "6px 10px", textAlign: "right" }}>Amount</th>
                                      <th style={{ padding: "6px 10px", textAlign: "left" }}>{currentIsNonCash ? "P&L category" : "Category"}</th>
                                    </tr>
                                  </thead>
                                  <tbody>
                                    {itemsForThisAcc.map((it, idx) => (
                                      <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                        <td style={{ padding: "6px 10px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(it.date)}</td>
                                        <td style={{ padding: "6px 10px", color: "#1e293b", minWidth: 0 }}>
                                          <div style={{ fontWeight: "600" }}>{it.payee || it.particulars || "—"}</div>
                                          {it.particulars && it.particulars !== it.payee && (
                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                              {it.particulars}
                                            </div>
                                          )}
                                          {it.reference && it.reference !== it.payee && it.reference !== it.particulars && (
                                            <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                              {it.reference}
                                            </div>
                                          )}
                                        </td>
                                        <td style={{ padding: "6px 10px", textAlign: "right", fontWeight: "600", color: it.outAmount > 0 ? "#b91c1c" : "#15803d" }}>
                                          {formatAmount2DP(it.outAmount || it.inAmount || it.amount)}
                                        </td>
                                        <td style={{ padding: "6px 10px", color: "#475569" }}>
                                          {currentIsNonCash ? (it.plCategory || "Unassigned") : (it.category || "Outgoings")}
                                        </td>
                                      </tr>
                                    ))}
                                  </tbody>
                                </table>
                              </div>
                            </div>
                          ) : (
                            <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#64748b" }}>
                              No unreconciled statement lines have been added for this account yet.
                            </p>
                          )}

                          <div style={{ display: "flex", gap: "10px", flexWrap: "wrap", alignItems: "center" }}>
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedUploadAccount(currentAccount);
                                setPasteRawText("");
                                setParsedPreview(null);
                                setParsedItems([]);
                                setShowSkippedAccordion(false);
                                setShowPasteModal(true);
                              }}
                              style={{
                                padding: "8px 16px",
                                background: currentIsNonCash ? "#7c3aed" : "#0284c7",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              {itemsForThisAcc.length > 0 ? `Add more or edit items for ${currentAccount}` : `Upload or paste unreconciled items for ${currentAccount}`}
                            </button>

                            <button
                              type="button"
                              onClick={() => {
                                if (guidedCashAccountIdx < guidedUnreconAccounts.length - 1) {
                                  setGuidedCashAccountIdx(prev => prev + 1);
                                } else {
                                  setGuidedStep(3);
                                }
                              }}
                              style={{
                                padding: "8px 16px",
                                background: itemsForThisAcc.length > 0 ? "#166534" : "#ffffff",
                                color: itemsForThisAcc.length > 0 ? "#ffffff" : "#475569",
                                border: `1px solid ${itemsForThisAcc.length > 0 ? "#166534" : "#cbd5e1"}`,
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer",
                                marginLeft: "auto"
                              }}
                            >
                              {itemsForThisAcc.length > 0
                                ? (guidedCashAccountIdx < guidedUnreconAccounts.length - 1 ? "Next account →" : "Proceed to verify unreconciled items →")
                                : (guidedCashAccountIdx < guidedUnreconAccounts.length - 1 ? "No unreconciled transactions for this account" : "No unreconciled transactions (proceed to verify) →")
                              }
                            </button>
                          </div>
                        </div>

                        {/* Navigation Footer for Step 2 */}
                        <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px" }}>
                          <button
                            type="button"
                            onClick={() => {
                              if (guidedCashAccountIdx > 0) {
                                setGuidedCashAccountIdx(prev => prev - 1);
                              } else {
                                setGuidedStep(1);
                              }
                            }}
                            style={{
                              padding: "6px 14px",
                              background: "#ffffff",
                              color: "#475569",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            {guidedCashAccountIdx > 0 ? "← Previous account" : "← Back to Step 1"}
                          </button>
                        </div>
                      </>
                    );
                  })()}
                </div>
              )}

              {/* STEP 3: VERIFY ALL UNRECONCILED TRANSACTIONS */}
              {guidedStep === 3 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
                  <div>
                    <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                      Step 3: Verify all unreconciled transactions
                    </h4>
                    <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                      {nonCashAccounts.length > 0
                        ? "Review all unreconciled transactions added across your cash and non-cash accounts before proceeding to category verification."
                        : "Review all unreconciled transactions added across your cash bank accounts before proceeding to category verification."}
                    </p>
                  </div>

                  {/* Warning Box */}
                  <div style={{
                    padding: "14px 18px",
                    background: "#fffbeb",
                    border: "1px solid #fde68a",
                    borderRadius: "8px",
                    display: "flex",
                    alignItems: "flex-start",
                    gap: "10px"
                  }}>
                    <span style={{ fontSize: "18px" }}>⚠️</span>
                    <div>
                      <h5 style={{ margin: "0 0 3px", fontSize: "13px", fontWeight: "700", color: "#92400e" }}>
                        Important verification notice
                      </h5>
                      <p style={{ margin: 0, fontSize: "12.5px", color: "#b45309", lineHeight: "1.4" }}>
                        Please check that all unreconciled transactions are correct. If any transactions are missing, the whole process will need to be restarted.
                      </p>
                    </div>
                  </div>

                  {/* Summary Table */}
                  <div style={{ border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden" }}>
                    <div style={{ padding: "10px 14px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>
                        Unreconciled statement lines ({unreconItems.length})
                      </span>
                    </div>
                    {unreconItems.length === 0 ? (
                      <div style={{ padding: "30px", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                        No unreconciled transactions added across all tracked accounts.
                      </div>
                    ) : (
                      <div style={{ maxHeight: "240px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                          <thead>
                            <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Date</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Account</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Payee / description</th>
                              <th style={{ padding: "6px 12px", textAlign: "right" }}>Amount</th>
                              <th style={{ padding: "6px 12px", textAlign: "left" }}>Predicted category</th>
                              <th style={{ padding: "6px 12px", textAlign: "center" }}>VAT</th>
                            </tr>
                          </thead>
                          <tbody>
                            {unreconItems.map((u, idx) => {
                              const itemIsNonCash = Boolean(u.isNonCash || isNonCashAccountName(u.accountName));
                              const primaryCat = itemIsNonCash ? "" : (u.cashflowCategory || u.suggestedCategory || (u.outAmount > 0 ? "Outgoings" : "Revenue"));
                              const displayCat = itemIsNonCash
                                ? (u.plCategory || "P&L category required")
                                : (u.plCategory ? `${primaryCat} → ${u.plCategory}` : primaryCat);
                              return (
                                <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                  <td style={{ padding: "6px 12px", color: "#64748b" }}>{formatDateDMmmYy(u.date)}</td>
                                  <td style={{ padding: "6px 12px", color: itemIsNonCash ? "#6d28d9" : "#0369a1", fontWeight: "600" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{u.accountName || (itemIsNonCash ? "Non-cash account" : defaultAccount)}</span>
                                      {itemIsNonCash && (
                                        <span style={{
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "700",
                                          background: "#f5f3ff",
                                          color: "#6d28d9",
                                          border: "1px solid #ddd6fe"
                                        }}>
                                          Non-cash · P&amp;L only
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "6px 12px", color: "#1e293b", minWidth: 0 }}>
                                    <div style={{ fontWeight: "600" }}>{u.payee || u.particulars || "—"}</div>
                                    {u.particulars && u.particulars !== u.payee && (
                                      <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                        {u.particulars}
                                      </div>
                                    )}
                                    {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                      <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "2px" }}>
                                        {u.reference}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{ padding: "6px 12px", textAlign: "right", fontWeight: "600", color: u.outAmount > 0 ? "#b91c1c" : "#15803d" }}>
                                    {formatAmount2DP(u.outAmount || u.inAmount || u.amount)}
                                  </td>
                                  <td style={{ padding: "6px 12px", color: (itemIsNonCash && !u.plCategory) ? "#b45309" : "#475569" }}>
                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                      <span>{displayCat || "—"}</span>
                                      {(u.isCategorySuggested || u.isPlSuggested) && (
                                        <span style={{
                                          padding: "1px 5px",
                                          borderRadius: "4px",
                                          fontSize: "9.5px",
                                          fontWeight: "700",
                                          background: "#eff6ff",
                                          color: "#1d4ed8",
                                          border: "1px solid #bfdbfe"
                                        }}>
                                          Suggested
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                  <td style={{ padding: "6px 12px", textAlign: "center", color: u.vatApplies === "Yes" ? "#166534" : "#64748b" }}>
                                    {u.vatApplies || "No"}
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>

                  {/* Actions */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "10px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setGuidedStep(2);
                        setGuidedCashAccountIdx(Math.max(0, guidedUnreconAccounts.length - 1));
                      }}
                      style={{
                        padding: "8px 16px",
                        background: "#ffffff",
                        color: "#475569",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      ← Back to bank accounts
                    </button>

                    <button
                      type="button"
                      onClick={() => setGuidedStep(4)}
                      style={{
                        padding: "8px 20px",
                        background: "#166534",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: "pointer"
                      }}
                    >
                      Confirm unreconciled items →
                    </button>
                  </div>
                </div>
              )}

              {/* STEP 4: REVIEW PREDICTED CATEGORIES */}
              {guidedStep === 4 && (
                <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "12px", flexWrap: "wrap" }}>
                    <div>
                      <h4 style={{ margin: "0 0 6px", fontSize: "15px", fontWeight: "700", color: "#1e293b" }}>
                        Step 4: Review predicted categories
                      </h4>
                      <p style={{ margin: 0, fontSize: "13px", color: "#64748b", lineHeight: "1.5" }}>
                        Review all transactions and their predicted categories. Ensure each transaction is assigned to the correct category before completing setup.
                      </p>
                    </div>
                    <div style={{ minWidth: "220px", position: "relative" }}>
                      <DeferredSearchInput
                        bare
                        type="text"
                        placeholder="Search transactions..."
                        value={guidedReviewSearch}
                        onChange={e => setGuidedReviewSearch(e.target.value)}
                        showClearButton
                        spinnerSize={12}
                        spinnerRight="6px"
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "6px 44px 6px 10px",
                          fontSize: "12px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1"
                        }}
                      />
                    </div>
                  </div>

                  {/* Non-cash unreconciled items review table (P&L additions only) */}
                  {nonCashUnreconItems.length > 0 && (
                    <div style={{ border: "1px solid #ddd6fe", borderRadius: "8px", overflow: "hidden", background: "#ffffff" }}>
                      <div style={{ padding: "8px 12px", background: "#f5f3ff", borderBottom: "1px solid #ddd6fe", display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px" }}>
                        <span style={{ fontSize: "12px", fontWeight: "700", color: "#5b21b6" }}>
                          Non-cash unreconciled items (P&amp;L additions only) ({reviewNonCashItems.length} of {nonCashUnreconItems.length})
                        </span>
                        <span style={{ fontSize: "10.5px", color: "#6d28d9" }}>
                          Excluded from cash flow totals
                        </span>
                      </div>
                      <div style={{ maxHeight: "220px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                          <thead>
                            <tr style={{ background: "#faf5ff", borderBottom: "1px solid #ede9fe", color: "#5b21b6" }}>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Account</th>
                              <th style={{ padding: "6px 8px", textAlign: "left" }}>Payee / particulars</th>
                              <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                              <th style={{ padding: "6px 8px", textAlign: "left", width: "220px" }}>P&amp;L category &amp; VAT</th>
                            </tr>
                          </thead>
                          <tbody>
                            {reviewNonCashItems.map((u, idx) => {
                              const isOutflow = parseAmount(u.outAmount) > 0 || (parseAmount(u.inAmount) === 0 && u.isNegative !== false);
                              const displayAmt = parseAmount(u.outAmount) || parseAmount(u.inAmount) || parseAmount(u.amount);
                              return (
                                <tr key={u.id || idx} style={{ borderBottom: "1px solid #f3e8ff" }}>
                                  <td style={{ padding: "6px 8px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(u.date)}</td>
                                  <td style={{ padding: "6px 8px", whiteSpace: "nowrap" }}>
                                    <span style={{
                                      padding: "2px 6px",
                                      borderRadius: "4px",
                                      fontSize: "10px",
                                      fontWeight: "600",
                                      background: "#f5f3ff",
                                      color: "#6d28d9",
                                      border: "1px solid #ddd6fe"
                                    }}>
                                      {u.accountName || "Non-cash account"}
                                    </span>
                                  </td>
                                  <td style={{ padding: "6px 8px", color: "#1e293b", minWidth: 0 }}>
                                    <div
                                      title={u.payee || u.particulars || ""}
                                      style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                    >
                                      {u.payee || u.particulars || "—"}
                                    </div>
                                    {u.particulars && u.particulars !== u.payee && (
                                      <div
                                        title={u.particulars}
                                        style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                      >
                                        {u.particulars}
                                      </div>
                                    )}
                                    {u.reference && u.reference !== u.payee && u.reference !== u.particulars && (
                                      <div
                                        title={u.reference}
                                        style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                      >
                                        {u.reference}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{
                                    padding: "6px 8px",
                                    textAlign: "right",
                                    fontWeight: "600",
                                    whiteSpace: "nowrap",
                                    color: isOutflow ? "#b91c1c" : "#15803d"
                                  }}>
                                    {formatAmount2DP(displayAmt)}
                                  </td>
                                  <td style={{ padding: "6px 8px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                      <select
                                        value={u.plCategory || ""}
                                        onChange={e => handleUnreconCategoryChange(u, e.target.value)}
                                        title="Assign P&L category"
                                        style={{
                                          flex: 1,
                                          minWidth: 0,
                                          padding: "2px 4px",
                                          fontSize: "10px",
                                          borderRadius: "3px",
                                          border: `1px solid ${!u.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                          background: u.plCategory ? "#f0fdf4" : "#ffffff",
                                          color: u.plCategory ? "#166534" : "#334155"
                                        }}
                                      >
                                        <option value=""></option>
                                        <option value="Not an expense">Not an expense</option>
                                        {Array.from(new Set([
                                          ...(reconData?.plAccountOptions || []).filter(c => c && c !== "Not an expense" && c !== "Outgoings"),
                                          ...(u.plCategory && u.plCategory !== "Not an expense" && u.plCategory !== "Outgoings" ? [u.plCategory] : [])
                                        ])).map(catOpt => (
                                          <option key={catOpt} value={catOpt}>{catOpt}</option>
                                        ))}
                                      </select>
                                      {u.isPlSuggested && (
                                        <span
                                          title="Predicted from previous transactions"
                                          style={{
                                            padding: "1px 5px",
                                            borderRadius: "4px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            border: "1px solid #bfdbfe",
                                            whiteSpace: "nowrap",
                                            flexShrink: 0
                                          }}
                                        >
                                          Suggested
                                        </span>
                                      )}
                                      <button
                                        type="button"
                                        onClick={() => handleUnreconVatToggle(u)}
                                        title="Toggle whether VAT applies to this expense"
                                        style={{
                                          padding: "2px 5px",
                                          fontSize: "9px",
                                          fontWeight: "700",
                                          borderRadius: "3px",
                                          border: "1px solid #cbd5e1",
                                          background: u.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                          color: u.vatApplies === "Yes" ? "#166534" : "#475569",
                                          cursor: "pointer",
                                          whiteSpace: "nowrap",
                                          flexShrink: 0
                                        }}
                                      >
                                        {u.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                      </button>
                                    </div>
                                  </td>
                                </tr>
                              );
                            })}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {/* Review Table */}
                  <div style={{ border: "1px solid #cbd5e1", borderRadius: "8px", overflow: "hidden" }}>
                    <div style={{ padding: "8px 12px", background: "#f8fafc", borderBottom: "1px solid #e2e8f0", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                      <span style={{ fontSize: "12px", fontWeight: "700", color: "#1e293b" }}>
                        {nonCashUnreconItems.length > 0 ? "Cash bank transactions" : "All transactions"} ({reviewTxns.length} of {bankTxns.length})
                      </span>
                    </div>
                    <div style={{ maxHeight: "340px", overflowY: "auto" }}>
                      <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px" }}>
                        <thead>
                          <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Date</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Account</th>
                            <th style={{ padding: "6px 8px", textAlign: "left" }}>Payee / particulars</th>
                            <th style={{ padding: "6px 8px", textAlign: "center" }}>Status</th>
                            <th style={{ padding: "6px 8px", textAlign: "right" }}>Amount</th>
                            <th style={{ padding: "6px 8px", textAlign: "left", width: "150px" }}>Category</th>
                          </tr>
                        </thead>
                        <tbody>
                          {reviewTxns.map((t, idx) => {
                            const isUnrecon = t.isReconciled === false;
                            const currentCat = t.category || t.suggestedCategory || (t.outAmount > 0 ? "Outgoings" : "Revenue");
                            const catStyle = CATEGORY_COLORS[currentCat] || { bg: "#f1f5f9", color: "#475569", border: "#cbd5e1" };

                            return (
                              <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9" }}>
                                <td style={{ padding: "6px 8px", color: "#64748b", whiteSpace: "nowrap" }}>{formatDateDMmmYy(t.date)}</td>
                                <td style={{ padding: "6px 8px", color: "#0369a1", fontWeight: "600", whiteSpace: "nowrap" }}>
                                  {t.accountName || defaultAccount}
                                </td>
                                <td style={{ padding: "6px 8px", color: "#1e293b", minWidth: 0 }}>
                                  <div
                                    title={t.payee || t.particulars || ""}
                                    style={{ fontWeight: "600", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
                                  >
                                    {t.payee || t.particulars || "—"}
                                  </div>
                                  {t.particulars && t.particulars !== t.payee && (
                                    <div
                                      title={t.particulars}
                                      style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                    >
                                      {t.particulars}
                                    </div>
                                  )}
                                  {t.reference && t.reference !== t.payee && t.reference !== t.particulars && (
                                    <div
                                      title={t.reference}
                                      style={{ fontSize: "10px", color: "#64748b", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", marginTop: "2px" }}
                                    >
                                      {t.reference}
                                    </div>
                                  )}
                                </td>
                                <td style={{ padding: "6px 8px", textAlign: "center" }}>
                                  <span style={{
                                    padding: "2px 6px",
                                    borderRadius: "4px",
                                    fontSize: "10px",
                                    fontWeight: "700",
                                    background: isUnrecon ? "#fef3c7" : "#dcfce7",
                                    color: isUnrecon ? "#92400e" : "#166534",
                                    border: `1px solid ${isUnrecon ? "#fde68a" : "#86efac"}`
                                  }}>
                                    {isUnrecon ? "Unreconciled" : "Reconciled"}
                                  </span>
                                </td>
                                <td style={{
                                  padding: "6px 8px",
                                  textAlign: "right",
                                  fontWeight: "600",
                                  whiteSpace: "nowrap",
                                  color: parseAmount(t.outAmount) > 0 ? "#b91c1c" : "#15803d"
                                }}>
                                  {formatAmount2DP(t.outAmount || t.inAmount || t.amount)}
                                </td>
                                <td style={{ padding: "6px 8px" }}>
                                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                                    <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                      <select
                                        value={currentCat}
                                        onChange={e => handleCategoryChange(t, e.target.value)}
                                        style={{
                                          padding: "3px 6px",
                                          fontSize: "11px",
                                          fontWeight: "600",
                                          borderRadius: "4px",
                                          background: catStyle.bg,
                                          color: catStyle.color,
                                          border: `1px solid ${catStyle.border}`,
                                          cursor: "pointer",
                                          flex: 1,
                                          minWidth: 0
                                        }}
                                      >
                                        {VALID_RECON_CATEGORIES.map(c => (
                                          <option key={c} value={c}>{c}</option>
                                        ))}
                                      </select>
                                      {isUnrecon && (t.isCategorySuggested || t.isPlSuggested) && (
                                        <span
                                          title="Predicted from previous 6 months of transactions"
                                          style={{
                                            padding: "1px 5px",
                                            borderRadius: "4px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            background: "#eff6ff",
                                            color: "#1d4ed8",
                                            border: "1px solid #bfdbfe",
                                            whiteSpace: "nowrap",
                                            flexShrink: 0
                                          }}
                                        >
                                          Suggested
                                        </span>
                                      )}
                                    </div>

                                    {isUnrecon && currentCat === "Outgoings" && (
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                        <select
                                          value={t.plCategory || ""}
                                          onChange={e => handleUnreconCategoryChange(t, e.target.value)}
                                          title="Assign category"
                                          style={{
                                            flex: 1,
                                            padding: "2px 4px",
                                            fontSize: "9.5px",
                                            borderRadius: "3px",
                                            border: `1px solid ${!t.plCategory ? "#fca5a5" : "#cbd5e1"}`,
                                            background: t.plCategory ? "#f0fdf4" : "#ffffff",
                                            color: t.plCategory ? "#166534" : "#334155"
                                          }}
                                        >
                                          <option value=""></option>
                                          <option value="Not an expense">Not an expense</option>
                                          {Array.from(new Set([
                                            ...(reconData?.plAccountOptions || []).filter(c => c && c !== "Not an expense" && c !== "Outgoings"),
                                            ...(t.plCategory && t.plCategory !== "Not an expense" && t.plCategory !== "Outgoings" ? [t.plCategory] : [])
                                          ])).map(catOpt => (
                                            <option key={catOpt} value={catOpt}>{catOpt}</option>
                                          ))}
                                        </select>
                                        <button
                                          type="button"
                                          onClick={() => handleUnreconVatToggle(t)}
                                          title="Toggle whether VAT applies to this expense"
                                          style={{
                                            padding: "2px 5px",
                                            fontSize: "9px",
                                            fontWeight: "700",
                                            borderRadius: "3px",
                                            border: "1px solid #cbd5e1",
                                            background: t.vatApplies === "Yes" ? "#dcfce7" : "#f1f5f9",
                                            color: t.vatApplies === "Yes" ? "#166534" : "#475569",
                                            cursor: "pointer",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {t.vatApplies === "Yes" ? "VAT: Yes" : "VAT: No"}
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>

                  {unassignedOutgoingsCount > 0 && (
                    <div style={{
                      padding: "8px 12px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      borderRadius: "6px",
                      fontSize: "12px",
                      color: "#991b1b",
                      display: "flex",
                      alignItems: "center",
                      gap: "8px"
                    }}>
                      <span>⚠️</span>
                      <span>
                        Please select a P&amp;L category for each unassigned unreconciled item ({unassignedOutgoingsCount} remaining) and then confirm.
                      </span>
                    </div>
                  )}

                  {/* Actions */}
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginTop: "8px" }}>
                    <button
                      type="button"
                      onClick={() => setGuidedStep(3)}
                      disabled={isFinishingGuided}
                      style={{
                        padding: "8px 16px",
                        background: "#ffffff",
                        color: "#475569",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: "600",
                        cursor: isFinishingGuided ? "not-allowed" : "pointer"
                      }}
                    >
                      ← Back to unreconciled items
                    </button>

                    <button
                      type="button"
                      onClick={handleFinishGuidedSetup}
                      disabled={isFinishingGuided || unassignedOutgoingsCount > 0}
                      style={{
                        padding: "8px 22px",
                        background: (isFinishingGuided || unassignedOutgoingsCount > 0) ? "#94a3b8" : "#0284c7",
                        color: "#ffffff",
                        border: "none",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: "600",
                        cursor: (isFinishingGuided || unassignedOutgoingsCount > 0) ? "not-allowed" : "pointer",
                        boxShadow: (isFinishingGuided || unassignedOutgoingsCount > 0) ? "none" : "0 2px 4px rgba(2, 132, 199, 0.2)",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "8px"
                      }}
                    >
                      {isFinishingGuided ? (
                        <>
                          <Spinner size={14} />
                          <span>Saving...</span>
                        </>
                      ) : (
                        "Confirm and finish setup"
                      )}
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* SETUP COMPLETE POPUP */}
      {showSetupCompletePopup && (
        <div style={{
          position: "fixed",
          inset: 0,
          background: "rgba(15, 23, 42, 0.6)",
          backdropFilter: "blur(4px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          zIndex: 9999,
          padding: "16px"
        }}>
          <div style={{
            background: "#ffffff",
            borderRadius: "14px",
            width: "560px",
            maxWidth: "96vw",
            boxShadow: "0 20px 25px -5px rgba(0,0,0,0.2), 0 10px 10px -5px rgba(0,0,0,0.05)",
            overflow: "hidden"
          }}>
            <div style={{
              padding: "16px 20px",
              borderBottom: "1px solid #e2e8f0",
              background: "#f0fdf4",
              display: "flex",
              alignItems: "center",
              gap: "10px"
            }}>
              <span style={{ fontSize: "20px", color: "#166534" }}>✓</span>
              <h3 style={{ margin: 0, fontSize: "15px", fontWeight: "700", color: "#166534" }}>
                Reconciliation setup complete
              </h3>
            </div>

            <div style={{ padding: "20px 24px", fontSize: "13px", color: "#334155", lineHeight: "1.6" }}>
              <p style={{ margin: "0 0 14px" }}>
                Bank transactions and unreconciled statement lines have been successfully set up for <strong>{reconData?.targetMonthLabel || "this month"}</strong>.
              </p>

              <div style={{
                padding: "14px 16px",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "8px",
                fontSize: "13px",
                color: "#1e40af",
                lineHeight: "1.5"
              }}>
                <p style={{ margin: "0 0 6px", fontWeight: "700" }}>
                  Important next step:
                </p>
                <p style={{ margin: "0 0 6px" }}>
                  Once you&apos;re happy with the reconciliation, check the <strong>Reconciled & ready for automated P&L updates</strong> checkbox in the top bar of the next screen.
                </p>
                <p style={{ margin: 0 }}>
                  This will allow the display of transaction breakdowns in Pulse and will also start automatic updates.
                </p>
              </div>
            </div>

            <div style={{
              padding: "12px 20px",
              background: "#f8fafc",
              borderTop: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "flex-end"
            }}>
              <button
                type="button"
                onClick={() => setShowSetupCompletePopup(false)}
                style={{
                  padding: "8px 20px",
                  background: "#0284c7",
                  color: "#ffffff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: "pointer"
                }}
              >
                Got it
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
