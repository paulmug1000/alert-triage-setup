import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import TaxTransferBreakdownDrawer from "./TaxTransferBreakdownDrawer";
import SalariesBreakdownDrawer from "./SalariesBreakdownDrawer";
import DeferredSearchInput from "./DeferredSearchInput";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { parseMoney } from "../utils/formatMoney";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { useAuth } from "../hooks/useAuth";
import { performTransactionsUpdate } from "../services/reconTransactionsMerge";
import { toast, dismissToast } from "../utils/toastManager";
import {
  formatDateDMmmYy,
  buildAlignedComparison,
  summarizeSettlementVariances,
  buildCombinedTaxBreakdown,
  formatTaxTotalTooltip,
  filterNonCashAdditions,
  getPulseCardDisplay,
  formatPulseRefLabel,
} from "../utils/cashflowComparisonHelpers";
import { CashflowWorkbenchSurfaceSection } from "./cashflow/CashflowWorkbenchSurfaceSection";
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

export function formatGBP(val, symbol = "£", thousandsSeparator) {
  const sym = symbol || "£";
  const sep = thousandsSeparator || (sym === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  if (val == null || val === "" || isNaN(Number(val))) return `${sym}0.00`;
  const num = Number(val);
  const sign = num < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(num).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

export function formatAmountGBP(val, isNegative = false, symbol = "£", thousandsSeparator) {
  if (val == null || val === "") return "";
  const sym = symbol || "£";
  const sep = thousandsSeparator || (sym === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  const s = String(val).trim();
  const num = parseMoney(s, sep);
  if (!Number.isFinite(num) && !/\d/.test(s)) return s;
  const isNeg = num < 0 || isNegative || s.startsWith("-") || s.includes("-");
  const abs = Math.abs(num).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return isNeg ? `-${sym}${abs}` : `${sym}${abs}`;
}

export function parseAmount(val, thousandsSeparator = null) {
  if (val == null || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  return parseMoney(val, thousandsSeparator);
}

export function formatAmount2DP(val, symbol = "£", thousandsSeparator) {
  if (val == null || val === "") return "";
  const sym = symbol || "£";
  const sep = thousandsSeparator || (sym === "€" ? "." : ",");
  const locale = sep === "." ? "de-DE" : "en-GB";
  const num = parseAmount(val, sep);
  if (num === 0) return `${sym}0.00`;
  const sign = num < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(num).toLocaleString(locale, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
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
  matchingActuals = false,
  isRefreshing = false
}) {
  const auth = useAuth();
  const canViewSalaries = Boolean(
    !auth?.user?.isSenior &&
      auth?.user?.role !== "Senior (Restricted)" &&
      auth?.user?.canViewSalariesAndDividends !== false
  );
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
  const [syncing, setSyncing] = useState(false);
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
    if (isReadOnly || !clientInfo?.clientId || !reconData?.reconTabName) return;
    setUpdatingDa1(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "set_recon_da1_platform",
          clientId: clientInfo.clientId,
          tabName: reconData.reconTabName,
          platform: newPlatform,
          clientName: selectedClient
        })
      });
      const data = await resp.json();
      if (!data.success) throw new Error(data.error || (isAdmin ? "Failed to update platform in DA1" : "Failed to update statement platform"));
      toast.success(`Statement platform set to ${data.platform}${isAdmin ? " in DA1" : ""}`, { id: "cashflow-wb-api" });
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Error setting DA1 platform:", err);
      toast.error(err.message || "Failed to update statement platform", { id: "cashflow-wb-api" });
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
  const [applyingSalariesNote, setApplyingSalariesNote] = useState(false);

  useModalEscape(
    Boolean(isGuidedSetupOpen),
    () => {
      setBankTxns([]);
      setUnreconItems([]);
      setGuidedStep(1);
      setGuidedCashAccountIdx(0);
      setGuidedReviewSearch("");
      dismissToast("cashflow-wb-api");
      setIsGuidedSetupOpen(false);
    },
    {
      priority: MODAL_ESCAPE_PRIORITY.OVERLAY,
      isSaving: Boolean(isFinishingGuided || updatingTxns || fetchingApi || syncing || updatingDa1),
      hasUnsavedChanges: Boolean(guidedStep > 1 || bankTxns.length > 0 || unreconItems.length > 0),
      unsavedMessage:
        "Closing guided reconciliation setup will clear your in-progress setup state. Are you sure you want to close?",
    }
  );
  useModalEscape(
    Boolean(showPasteModal),
    () => {
      setShowPasteModal(false);
      setPasteRawText("");
      setParsedPreview(null);
      setParsedItems([]);
      setShowSkippedAccordion(false);
    },
    {
      isSaving: Boolean(pasteParsing || updatingTxns),
      hasUnsavedChanges: Boolean(pasteRawText.trim() || parsedPreview || parsedItems.length > 0),
    }
  );
  useModalEscape(Boolean(customModal), () => setCustomModal(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  useModalEscape(Boolean(showSetupCompletePopup), () => setShowSetupCompletePopup(false));

  useEffect(() => {
    setFilterCategory("ALL");
    setFilterAccount("ALL");
    setGroupByAccount(false);
    setSearchTerm("");
    setGuidedReviewSearch("");
    setFilterOnlyUnreconSection(true);
  }, [selectedClient]);

  useEffect(() => {
    setSalariesDrawerOpen(false);
    setStaffBreakdownOpen(false);
  }, [selectedClient, reconData?.reconTabName, reconData?.targetMonthKey, eomMonthKey]);

  const handleApplySalariesNote = async (noteOverride = null) => {
    const noteToSave = typeof noteOverride === "string" && noteOverride.trim() ? noteOverride : reconData?.generatedSalariesNote;
    if (isReadOnly || !noteToSave || !clientInfo?.clientId) return;
    const salariesRowObj = (reconData?.rows || []).find(r => r.mappedItemType === "salaries");
    const targetAdjRowKey = salariesRowObj?.targetAdjustmentRowKey || "salaries_adjustment";
    const targetAdjRow = salariesRowObj?.targetAdjustmentRow;
    if (!targetCol) return;

    setApplyingSalariesNote(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_cash_cell_note",
          clientId: clientInfo.clientId,
          rowKey: targetAdjRowKey,
          ...(targetAdjRow !== undefined && targetAdjRow !== null ? { sheetRow: targetAdjRow } : {}),
          colIdx: targetCol.colIdx,
          note: noteToSave,
          clientName: selectedClient
        })
      });
      const res = await resp.json();
      if (!res.success) throw new Error(res.error || "Failed to save note");

      toast.success("Salaries explanation note saved to cashflow adjustment.", { id: "cashflow-wb-api" });
      if (onRefresh) onRefresh();
    } catch (err) {
      toast.error(isAdmin ? (err.message || "Failed to save salaries note") : sanitizeSpreadsheetTerms(err.message || "Failed to save salaries note"), { id: "cashflow-wb-api" });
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
  const activeProvisionKeyRef = useRef(provisionKey);
  activeProvisionKeyRef.current = provisionKey;
  const activeReconCtxRef = useRef({ clientId: clientInfo?.clientId || "", clientName: selectedClient || "", tabName: tabName || "" });
  activeReconCtxRef.current = { clientId: clientInfo?.clientId || "", clientName: selectedClient || "", tabName: tabName || "" };

  const handleCreateTab = useCallback(async () => {
    if (isReadOnly) return;
    if (!clientInfo?.clientId) {
      setTabError("No reconciliation configuration found for this client.");
      return;
    }
    const targetProvisionKey = provisionKey;
    autoProvisionAttemptedKeyRef.current = targetProvisionKey;
    setCreatingTab(true);
    setTabError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "ensure_recon_tab",
          clientId: clientInfo.clientId,
          tabName,
          targetMonthKey: reconData?.targetMonthKey || effectiveMonthKey,
          targetDateInput: reconData?.targetMonthKey ? `${reconData.targetMonthKey}-01` : (effectiveMonthKey ? `${effectiveMonthKey}-01` : new Date().toISOString()),
          clientName: selectedClient
        })
      });
      const data = await resp.json().catch(() => ({}));
      if (activeProvisionKeyRef.current !== targetProvisionKey) return;
      if (!resp.ok || !data?.success) throw new Error(data?.error || "Failed to initialize month workspace");

      setLocalHasTargetTab(true);
      if (onTabCreated) onTabCreated(data.tabName);
      else if (onRefresh) onRefresh();
    } catch (err) {
      if (activeProvisionKeyRef.current !== targetProvisionKey) return;
      console.warn("Month preparation error:", err.message);
      setTabError(isAdmin ? (err.message || "Failed to initialize month workspace") : sanitizeSpreadsheetTerms(err.message || "Failed to initialize month workspace"));
    } finally {
      if (activeProvisionKeyRef.current === targetProvisionKey) setCreatingTab(false);
    }
  }, [clientInfo, tabName, reconData, effectiveMonthKey, selectedClient, provisionKey, onTabCreated, onRefresh, isReadOnly, isAdmin]);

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
        const txIsNeg = txOut > 0;
        const txCombined = `${tx.payee || ""} ${tx.particulars || ""}`.toLowerCase().replace(/[^a-z0-9]/g, "");

        const unrecIdx = rawUnreconItems.findIndex((u, uIdx) => {
          if (unreconMatchedIndices.has(uIdx)) return false;
          if (u.isNonCash) return false;
          const uRawAmt = parseAmount(u.amount || u.outAmount);
          const uAbsAmt = Math.abs(uRawAmt);
          const uIsNeg = u.isNegative !== undefined
            ? Boolean(u.isNegative)
            : (uRawAmt < 0 || String(u.amount || "").includes("-") || parseAmount(u.outAmount) > 0);
          if (txIsNeg !== uIsNeg) return false;
          const amtMatch = Math.abs(txAbsAmt - uAbsAmt) < 0.01;
          if (!amtMatch) return false;
          const uNormDate = formatDateDMmmYy(u.date);
          const dateMatch = (txNormDate && uNormDate) ? (txNormDate === uNormDate) : false;
          if (!dateMatch) return false;
          if (tx.isReconciled === false) return true;
          const uCombined = `${u.payee || ""} ${u.particulars || ""}`.toLowerCase().replace(/[^a-z0-9]/g, "");
          return Boolean(txCombined && uCombined && (txCombined.includes(uCombined) || uCombined.includes(txCombined)));
        });

        if (unrecIdx !== -1) {
          unreconMatchedIndices.add(unrecIdx);
          const matchedUn = rawUnreconItems[unrecIdx];
          const rawCat = String(matchedUn.category || matchedUn.cashflowCategory || "").trim();
          const isSplit = rawCat === "[Split]" || String(tx.category || "").trim() === "[Split]";
          const isKnownCashflow = !isSplit && VALID_RECON_CATEGORIES.some(c => c.toLowerCase() === rawCat.toLowerCase() && c.toLowerCase() !== "outgoings");
          const resolvedCat = isSplit
            ? "[Split]"
            : (isKnownCashflow
              ? (VALID_RECON_CATEGORIES.find(c => c.toLowerCase() === rawCat.toLowerCase()) || rawCat)
              : (rawCat.toLowerCase() === "outgoings" ? "Outgoings" : (tx.category || tx.suggestedCategory || (txIn > 0 ? "Revenue" : "Outgoings"))));
          const resolvedPl = isSplit || isKnownCashflow || rawCat.toLowerCase() === "outgoings" ? "" : rawCat;

          return {
            ...tx,
            id: tx.id || (tx.rowNum ? `row_${tx.rowNum}` : (matchedUn.id || `unrec_${matchedUn.rowNum || idx}`)),
            accountName: tx.accountName || matchedUn.accountName || defaultAccount,
            category: resolvedCat,
            suggestedCategory: resolvedCat,
            cashflowCategory: resolvedCat,
            plCategory: resolvedPl,
            splits: isSplit ? (Array.isArray(matchedUn.splits) && matchedUn.splits.length ? matchedUn.splits : (Array.isArray(tx.splits) ? tx.splits : [])) : undefined,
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
          const rawCat = String(u.category || u.cashflowCategory || "").trim();
          const isSplit = rawCat === "[Split]";
          const isKnownCashflow = !isSplit && VALID_RECON_CATEGORIES.some(c => c.toLowerCase() === rawCat.toLowerCase() && c.toLowerCase() !== "outgoings");
          const assignedCat = isSplit
            ? "[Split]"
            : (isKnownCashflow
              ? (VALID_RECON_CATEGORIES.find(c => c.toLowerCase() === rawCat.toLowerCase()) || rawCat)
              : (rawCat ? "Outgoings" : (isNeg ? "Outgoings" : "Revenue")));
          const assignedPl = isSplit || isKnownCashflow || rawCat.toLowerCase() === "outgoings" ? "" : rawCat;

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
            splits: isSplit ? (Array.isArray(u.splits) ? u.splits : []) : undefined,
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
    if (isReadOnly) return Promise.resolve();
    if (isGuidedSetupOpen && !options.force) return Promise.resolve();
    if (!clientInfo?.clientId || !tabName) return Promise.resolve();
    return enqueueReconWrite(async () => {
      const tCtx = options?.targetCtxOverride || {
        clientId: clientInfo?.clientId || "",
        clientName: selectedClient || "",
        tabName: tabName || "",
      };
      const isSameActiveCtx = () =>
        activeReconCtxRef.current.clientId === tCtx.clientId &&
        activeReconCtxRef.current.tabName === tCtx.tabName;
      try {
        if (!tCtx.clientId) return;
        // 1. Sync bank transactions (Filter to only reconciled bank transactions)
        if (!options.unreconOnly) {
          const reconciledOnly = (txnsToSave || []).filter(t => t.isReconciled !== false && !t.unreconRowNum && t.source !== "unreconciled_pasted");
          const txResp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "sync_recon_bank_transactions",
              clientId: tCtx.clientId,
              tabName: tCtx.tabName,
              transactions: reconciledOnly,
              clientName: tCtx.clientName
            })
          });
          const txData = await txResp.json();
          if (!txData.success) throw new Error(txData.error || "Failed to auto-sync transactions");

          // Assign rowNum (idx + 3) in memory ONLY for reconciled bank transactions
          if (isSameActiveCtx() && Array.isArray(reconciledOnly) && reconciledOnly.length > 0) {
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
              clientId: tCtx.clientId,
              tabName: tCtx.tabName,
              unreconciledItems: unreconToSave,
              clientName: tCtx.clientName
            })
          });
          const unrecData = await unrecResp.json();
          if (!unrecData.success) throw new Error(unrecData.error || "Failed to auto-sync unreconciled items");
        }
        if (isSameActiveCtx() && pendingSaveCountRef.current <= 1) {
          setAutoSaveStatus("saved");
        }
      } catch (err) {
        console.warn("Background auto-sync error:", err);
        if (isSameActiveCtx()) setAutoSaveStatus("error");
      }
    });
  }, [clientInfo, tabName, selectedClient, isGuidedSetupOpen, enqueueReconWrite, assignReconciledRowNums, isReadOnly]);

  // Count of newly imported bank transactions
  const newTxnsCount = useMemo(() => {
    return (bankTxns || []).filter(t => t.isNew).length;
  }, [bankTxns]);

  // Dismiss "new" transaction highlights on Recon Sheet (resets background to white)
  const handleDismissAllNew = async (silent = false) => {
    if (isReadOnly) return;
    if (!clientInfo?.clientId || !tabName || dismissingNew) return;
    if (newTxnsCount === 0) {
      if (!silent) toast.info("No new transactions to dismiss", { id: "cashflow-wb-api" });
      return;
    }
    setDismissingNew(true);
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "dismiss_new_bank_transactions",
          clientId: clientInfo.clientId,
          tabName,
          clientName: selectedClient
        })
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || json?.success === false) {
        if (!silent) toast.error(isAdmin ? (json?.error || "Failed to dismiss new transaction highlights.") : sanitizeSpreadsheetTerms(json?.error || "Failed to dismiss new transaction highlights."), { id: "cashflow-wb-api" });
        return;
      }
      setBankTxns(prev => prev.map(t => ({ ...t, isNew: false })));
      if (!silent) toast.success("New transaction highlights marked as reviewed", { id: "cashflow-wb-api" });
    } catch (err) {
      if (!silent) {
        console.warn("Failed to dismiss new transaction highlights:", err);
        toast.error(isAdmin ? (err?.message || "Failed to dismiss new transaction highlights.") : sanitizeSpreadsheetTerms(err?.message || "Failed to dismiss new transaction highlights."), { id: "cashflow-wb-api" });
      }
    } finally {
      setDismissingNew(false);
    }
  };

  const triggerDebouncedAutoSync = useCallback((txnsToSave, unreconToSave, options = {}) => {
    if (isReadOnly) return;
    if (isGuidedSetupOpen && !options.force) return;
    setAutoSaveStatus("saving");
    const targetCtx = {
      clientId: clientInfo?.clientId || "",
      clientName: selectedClient || "",
      tabName: tabName || "",
    };
    pendingDebounceArgsRef.current = { txnsToSave, unreconToSave, options, targetCtx };
    if (autoSaveTimerRef.current) clearTimeout(autoSaveTimerRef.current);
    autoSaveTimerRef.current = setTimeout(() => {
      autoSaveTimerRef.current = null;
      const args = pendingDebounceArgsRef.current;
      pendingDebounceArgsRef.current = null;
      if (args) {
        triggerAutoSync(args.txnsToSave, args.unreconToSave, {
          ...args.options,
          ...(args.targetCtx ? { targetCtxOverride: args.targetCtx } : {}),
        });
      }
    }, 1200);
  }, [triggerAutoSync, isGuidedSetupOpen, clientInfo?.clientId, selectedClient, tabName, isReadOnly]);

  const flushPendingWrites = useCallback(async () => {
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
      const args = pendingDebounceArgsRef.current;
      pendingDebounceArgsRef.current = null;
      if (args) {
        await triggerAutoSync(args.txnsToSave, args.unreconToSave, {
          ...args.options,
          ...(args.targetCtx ? { targetCtxOverride: args.targetCtx } : {}),
        }).catch(() => {});
      }
    }
    await saveQueueRef.current;
  }, [triggerAutoSync]);

  useEffect(() => {
    setTaxDrawerOpen(false);
    setTaxTxnsListOpen(false);
    setShowPasteModal(false);
    setIsGuidedSetupOpen(false);
    setParsedItems([]);
    setCustomModal(null);
    setTabError("");
    if (autoSaveTimerRef.current) {
      clearTimeout(autoSaveTimerRef.current);
      autoSaveTimerRef.current = null;
    }
    const staleArgs = pendingDebounceArgsRef.current;
    pendingDebounceArgsRef.current = null;
    if (staleArgs) {
      triggerAutoSync(staleArgs.txnsToSave, staleArgs.unreconToSave, {
        ...staleArgs.options,
        ...(staleArgs.targetCtx ? { targetCtxOverride: staleArgs.targetCtx } : {}),
      }).catch(() => {});
    }
    needsRefreshAfterQueueRef.current = false;
    return () => {
      if (autoSaveTimerRef.current) {
        clearTimeout(autoSaveTimerRef.current);
        autoSaveTimerRef.current = null;
      }
      const pendingOnUnmount = pendingDebounceArgsRef.current;
      pendingDebounceArgsRef.current = null;
      if (pendingOnUnmount) {
        triggerAutoSync(pendingOnUnmount.txnsToSave, pendingOnUnmount.unreconToSave, {
          ...pendingOnUnmount.options,
          ...(pendingOnUnmount.targetCtx ? { targetCtxOverride: pendingOnUnmount.targetCtx } : {}),
        }).catch(() => {});
      }
    };
  // eslint-disable-next-line react-hooks/exhaustive-deps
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

    const applyCatTotal_ = (rawCat, inAmt, outAmt) => {
      let canonicalKey = String(rawCat || "").trim();
      const lower = canonicalKey.toLowerCase();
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
        totals[canonicalKey] = (totals[canonicalKey] || 0) + inAmt;
      } else {
        totals[canonicalKey] = (totals[canonicalKey] || 0) + outAmt;
      }
    };

    (bankTxns || []).forEach(tx => {
      if (Array.isArray(tx?.splits) && tx.splits.length > 0) {
        tx.splits.forEach(leg => {
          const g = Number(leg?.gross_amount ?? leg?.grossAmount) || 0;
          applyCatTotal_(leg?.cash_category || leg?.cashCategory, g > 0 ? g : 0, g < 0 ? Math.abs(g) : 0);
        });
        return;
      }
      const cat = getResolvedCategory(tx);
      const inVal = parseAmount(tx.inAmount || tx.inAmt);
      const outVal = parseAmount(tx.outAmount || tx.outAmt);
      applyCatTotal_(cat, inVal, outVal);
    });

    return totals;
  }, [bankTxns, getResolvedCategory]);

  // Live signed cashflow actuals (In - Out) matching Recon Sheet U3:X16 Column X & Cash tab sign convention
  const liveSignedActuals = useMemo(() => {
    if (!bankTxns || bankTxns.length === 0) return null;
    let revenue = 0, salaries = 0, dividends = 0, contractors = 0, directCosts = 0, outgoings = 0, vat = 0, corpTax = 0, transfer = 0, nonOperatingIncome = 0, nonOperatingExpenses = 0, other = 0;

    const addSigned_ = (rawCat, netVal) => {
      const cat = String(rawCat || "").trim().toLowerCase();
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
    };

    bankTxns.forEach(tx => {
      if (Array.isArray(tx?.splits) && tx.splits.length > 0) {
        tx.splits.forEach(leg => {
          addSigned_(leg?.cash_category || leg?.cashCategory, Number(leg?.gross_amount ?? leg?.grossAmount) || 0);
        });
        return;
      }
      const cat = getResolvedCategory(tx);
      let inVal = parseAmount(tx.inAmount || tx.inAmt);
      let outVal = parseAmount(tx.outAmount || tx.outAmt);
      if (inVal === 0 && outVal === 0 && tx.amount !== undefined && tx.amount !== "") {
        const rawAmt = parseAmount(tx.amount);
        const isNeg = tx.isNegative !== undefined ? tx.isNegative : (rawAmt < 0);
        if (isNeg) outVal = Math.abs(rawAmt);
        else inVal = Math.abs(rawAmt);
      }
      addSigned_(cat, inVal - outVal); // Positive for inflows, negative for outflows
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
    if (isReadOnly) return { success: false, error: "Read-only session." };
    if (!clientInfo?.clientId) {
      const errMsg = "Client configuration is incomplete.";
      setCustomModal({
        title: "Configuration missing",
        message: errMsg,
        type: "error"
      });
      return { success: false, error: errMsg };
    }
    setFetchingApi(true);
    dismissToast("cashflow-wb-api");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_api_bank_transactions",
          clientName: selectedClient,
          clientId: clientInfo.clientId,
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
        toast.success(`Fetched ${mapped.length} reconciled transactions via ${data.tool?.toUpperCase()} API for tracked accounts.`, { id: "cashflow-wb-api" });
        // Automatically save to the Recon Sheet in the background
        triggerAutoSync(mapped, unreconItems && unreconItems.length > 0 ? unreconItems : undefined);
        return { success: true, count: mapped.length, tool: data.tool };
      } else {
        toast.info(`Connected ${data.tool?.toUpperCase()} returned 0 transactions for the tracked accounts in this month.`, { id: "cashflow-wb-api" });
        return { success: true, count: 0, tool: data.tool };
      }
    } catch (err) {
      console.error("Error fetching API transactions:", err);
      const cleanMsg = isAdmin ? (err.message || "Failed to fetch transactions") : sanitizeSpreadsheetTerms(err.message || "Failed to fetch transactions");
      toast.error(cleanMsg, { id: "cashflow-wb-api" });
      setCustomModal({
        title: "API download failed",
        message: cleanMsg,
        type: "error"
      });
      return { success: false, error: cleanMsg };
    } finally {
      setFetchingApi(false);
    }
  };

  // Restart Month Handler (clears all transactions & unreconciled lines, re-opens guided setup)
  const handleRestartMonth = () => {
    if (isReadOnly) return;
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
        toast.info("Month reset. Guided setup started.", { id: "cashflow-wb-api" });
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
    if (isReadOnly) return;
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
      if (onRefresh) await onRefresh();
      setIsGuidedSetupOpen(false);
      setShowSetupCompletePopup(true);
    } catch (err) {
      console.error("Finish guided setup error:", err);
      setCustomModal({
        title: "Save failed",
        message: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
        type: "error"
      });
    } finally {
      setIsFinishingGuided(false);
    }
  };

  // 2b. Intelligent Delta Update for Bank Transactions
  const handleUpdateBankTransactions = async () => {
    if (isReadOnly) return;
    if (!clientInfo?.clientId) {
      setCustomModal({
        title: "Configuration missing",
        message: "Client configuration is incomplete.",
        type: "error"
      });
      return;
    }
    setUpdatingTxns(true);
    dismissToast("cashflow-wb-api");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "fetch_api_bank_transactions",
          clientName: selectedClient,
          clientId: clientInfo.clientId,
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
        toast.success(`Loaded ${mapped.length} reconciled transactions via ${data.tool?.toUpperCase()} API.`, { id: "cashflow-wb-api" });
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
      toast.success(msg, { id: "cashflow-wb-api" });
      setCustomModal({
        title: "Bank transactions updated",
        message: msg,
        type: "success"
      });
    } catch (err) {
      console.error("Update transactions error:", err);
      setCustomModal({
        title: "Update failed",
        message: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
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
          plCategory: isOutgoings ? (t.plCategory || "") : "",
          splits: newCategory === "[Split]" ? t.splits : [],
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
            splits: newCategory === "[Split]" ? u.splits : [],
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
    if (tx.rowNum && clientInfo?.clientId && tabName && tx.isReconciled !== false) {
      await enqueueReconWrite(async () => {
        try {
          const resp = await fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "update_recon_transaction_category",
              clientId: clientInfo.clientId,
              tabName,
              rowNum: tx.rowNum,
              category: newCategory,
              expectedTx,
              clientName: selectedClient
            })
          });
          const resData = await resp.json().catch(() => null);
          if (!resp.ok || resData?.success === false) {
            setAutoSaveStatus("error");
            if (resp.status === 409 || resData?.code === "RECON_ROW_MISMATCH") {
              toast.warning("The transaction list changed in the background — refreshing transactions so your category change can be applied cleanly.", { id: "cashflow-wb-api" });
            } else {
              toast.error("Could not save category change — refreshing transactions.", { id: "cashflow-wb-api" });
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
          toast.error("Could not save category change — refreshing transactions.", { id: "cashflow-wb-api" });
          needsRefreshAfterQueueRef.current = true;
        }
      });
    } else {
      // If transactions haven't been written to sheet rows yet or unreconciled item changed category, debounced save
      triggerDebouncedAutoSync(updated, updatedUnrecon);
    }
  };

  const handleUnreconCategoryChange = (tx, newPlCategory) => {
    if (isReadOnly) return;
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
    if (isReadOnly) return;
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
    if (isReadOnly) return;
    const updatedBank = bankTxns.filter(t => !((t === tx) || (tx.id && t.id && t.id === tx.id) || (!tx.id && tx.rowNum != null && t.rowNum != null && t.rowNum === tx.rowNum)));
    const updatedUnrecon = unreconItems.filter(u => !isSameUnreconEntry(u, tx));
    lastBankTxnsMutationWasUserEditRef.current = true;
    setBankTxns(updatedBank);
    setUnreconItems(updatedUnrecon);
    triggerAutoSync(updatedBank, updatedUnrecon, { unreconOnly: true });
    toast.success(`Cleared unreconciled item: ${tx.payee || tx.particulars || "Item"}`, { id: "cashflow-wb-api" });
  };

  const handlePromptDeleteUnrecon = (tx) => {
    if (isReadOnly) return;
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
          clientId: clientInfo?.clientId,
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
      toast.success(
        isAdmin
          ? `Recategorised ${updated.length} bank transactions using historical learning from past Recon Sheet tabs.`
          : `Recategorised ${updated.length} bank transactions using historical learning from past reconciliations.`,
        { id: "cashflow-wb-api" }
      );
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
      const XLSX = /** @type {any} */ (await import("xlsx"));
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
          clientId: clientInfo?.clientId,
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
        message: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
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
          clientId: clientInfo?.clientId,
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
        message: isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message),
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
    if (isReadOnly || !clientInfo?.clientId || !tabName) return;
    setSyncing(true);
    try {
      await triggerAutoSync(bankTxns, unreconItems);
      toast.success(
        isAdmin
          ? `Synchronized ${bankTxns.length} bank transactions to recon sheet '${tabName}'.`
          : `Synchronized ${bankTxns.length} bank transactions for ${reconData?.targetMonthLabel || tabName}.`,
        { id: "cashflow-wb-sync" }
      );
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Sync error:", err);
      toast.error(`Sync failed: ${isAdmin ? err.message : sanitizeSpreadsheetTerms(err.message)}`, { id: "cashflow-wb-sync" });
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

  const distinctFilterAccounts = useMemo(() => {
    const set = new Set(distinctAccounts);
    (nonCashUnreconItems || []).forEach(u => {
      const acc = String(u.accountName || "").trim();
      if (acc) set.add(acc);
    });
    return Array.from(set).filter(Boolean);
  }, [distinctAccounts, nonCashUnreconItems]);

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

  // Search & filter-aware non-cash P&L additions
  const filteredNonCashUnreconItems = useMemo(() => {
    return filterNonCashAdditions(nonCashUnreconItems, {
      filterCategory,
      filterAccount,
      searchTerm,
    });
  }, [nonCashUnreconItems, filterCategory, filterAccount, searchTerm]);

  // Dynamic Category Counts
  const catCounts = useMemo(() => {
    const counts = { ALL: bankTxns.length, Unreconciled: nonCashUnreconItems.length };
    bankTxns.forEach(t => {
      const c = getResolvedCategory(t);
      counts[c] = (counts[c] || 0) + 1;
      if (t.isReconciled === false) counts.Unreconciled = (counts.Unreconciled || 0) + 1;
    });
    return counts;
  }, [bankTxns, nonCashUnreconItems.length, getResolvedCategory]);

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
    const rawNum = parseAmount(t.amount);
    const displayNum = outNum || inNum || rawNum;
    const outStr = outNum > 0 ? formatAmount2DP(outNum).toLowerCase() : "";
    const inStr = inNum > 0 ? formatAmount2DP(inNum).toLowerCase() : "";
    const amtStr = displayNum > 0 ? formatAmount2DP(displayNum).toLowerCase() : "";
    const outRaw = outNum > 0 ? String(outNum) : "";
    const inRaw = inNum > 0 ? String(inNum) : "";
    const amtRaw = displayNum > 0 ? String(displayNum) : "";
    const resolvedCat = t.isNonCash ? "" : (t.category || t.suggestedCategory || (inNum > 0 ? "Revenue" : "Outgoings")).toLowerCase();
    const plCat = String(t.plCategory || "").toLowerCase();
    const dateFormatted = formatDateDMmmYy(t.date).toLowerCase();
    const dateRaw = String(t.date || "").toLowerCase();
    const payeeText = String(t.payee || "").toLowerCase();
    const particularsText = String(t.particulars || "").toLowerCase();
    const refText = String(t.reference || "").toLowerCase();
    const accText = String(t.accountName || defaultAccount || "").toLowerCase();

    const searchableText = `${payeeText} ${particularsText} ${refText} ${resolvedCat} ${plCat} ${dateFormatted} ${dateRaw} ${accText} ${outStr} ${inStr} ${amtStr} ${outRaw} ${inRaw} ${amtRaw}`;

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
  }, [defaultAccount]);

  const reviewTxns = useMemo(() => {
    if (!guidedReviewSearch) return bankTxns;
    const q = guidedReviewSearch.toLowerCase().trim();
    return bankTxns.filter(t => matchesReviewSearch(t, q));
  }, [bankTxns, guidedReviewSearch, matchesReviewSearch]);

  const reviewNonCashItems = useMemo(() => {
    return filterNonCashAdditions(nonCashUnreconItems, { searchTerm: guidedReviewSearch });
  }, [nonCashUnreconItems, guidedReviewSearch]);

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
            <span>{isAdmin ? tabError : sanitizeSpreadsheetTerms(tabError)}</span>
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

  const __surfaceCtx = {
    activeRightTab,
    applyingRecon,
    applyingReconRow,
    applyingSalariesNote,
    bankTxns,
    canViewSalaries,
    cashAccounts,
    catCounts,
    categoryFilterOptions,
    contractorsComparison,
    customModal,
    da1Platform,
    defaultAccount,
    directCostsComparison,
    dismissingNew,
    displayedParsedItems,
    distinctAccounts,
    distinctFilterAccounts,
    eomMonthKey,
    fetchingApi,
    filterAccount,
    filterCategory,
    filterOnlyUnreconSection,
    filteredNonCashUnreconItems,
    filteredTxns,
    getResolvedCategory,
    groupByAccount,
    groupedElements,
    guidedCashAccountIdx,
    guidedReviewSearch,
    guidedStep,
    guidedUnreconAccounts,
    handleApplySalariesNote,
    handleApplyUnreconciled,
    handleCategoryChange,
    handleDeselectAll,
    handleDismissAllNew,
    handleDropFile,
    handleFetchApiTxns,
    handleFileUpload,
    handleFinishGuidedSetup,
    handleParsePaste,
    handlePromptDeleteUnrecon,
    handleSelectAll,
    handleSelectInMonth,
    handleToggleItem,
    handleUnreconCategoryChange,
    handleUnreconVatToggle,
    handleUpdateDa1Platform,
    hasStartedRecon,
    isAdmin,
    isCombinedTransferMode,
    isDragOver,
    isFinishingGuided,
    isGuidedSetupOpen,
    isNonCashAccountName,
    isReadOnly,
    isReconUsedForRow,
    isReconUsedForTransfer,
    isRefreshing,
    liveCategoryTotals,
    liveContractorsBankItems,
    liveDirectCostsBankItems,
    liveRevenueBankItems,
    liveSettlementVariances,
    localCombinedTransferTxVal,
    localGetCategoryTxAmount,
    matchingActuals,
    newTxnsCount,
    nextCol,
    nonCashAccounts,
    nonCashUnreconItems,
    onApplyVarianceNote,
    onOpenNote,
    onOpenOffsetModal,
    onRequestMatchAll,
    onStartEdit,
    onSwitchToMatrix,
    onToggleResolved,
    onUseCombinedTransferRecon,
    onUseReconFigures,
    parsedItems,
    parsedPreview,
    pasteParsing,
    pasteRawText,
    reconData,
    resolvingCellKey,
    revenueComparison,
    reviewNonCashItems,
    reviewTxns,
    salariesDrawerOpen,
    sanitizedPulseContractors,
    sanitizedPulseDirectCosts,
    sanitizedPulseInvoices,
    searchTerm,
    selectedClient,
    selectedUploadAccount,
    setActiveRightTab,
    setBankTxns,
    setCustomModal,
    setFilterAccount,
    setFilterCategory,
    setFilterOnlyUnreconSection,
    setGroupByAccount,
    setGuidedCashAccountIdx,
    setGuidedReviewSearch,
    setGuidedStep,
    setIsDragOver,
    setIsGuidedSetupOpen,
    setParsedItems,
    setParsedPreview,
    setPasteRawText,
    setSalariesDrawerOpen,
    setSearchTerm,
    setSelectedUploadAccount,
    setShowPasteModal,
    setShowSetupCompletePopup,
    setShowSkippedAccordion,
    setStaffBreakdownOpen,
    setTaxDrawerOpen,
    setTaxTxnsListOpen,
    setUnreconItems,
    setUploadMode,
    showPasteModal,
    showSetupCompletePopup,
    showSkippedAccordion,
    staffBreakdownOpen,
    syncing,
    tabError,
    targetCol,
    taxBreakdown,
    taxDrawerOpen,
    taxTxnsListOpen,
    unassignedOutgoingsCount,
    unreconItems,
    updatingDa1,
    updatingTxns,
    uploadMode,
  };
  return <CashflowWorkbenchSurfaceSection ctx={__surfaceCtx} />;
}


export { CATEGORY_COLORS, AlignedBreakdownView };
