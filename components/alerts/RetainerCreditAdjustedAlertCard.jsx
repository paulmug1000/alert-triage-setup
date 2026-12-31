import React from "react";
import { formatMoney } from "../../utils/formatMoney.js";

export default function RetainerCreditAdjustedAlertCard({
  alert,
  isAdmin = false,
  currencySymbol = "£",
  thousandsSeparator = ",",
  onViewInvoiceDetails = null,
}) {
  const m = alert?.metadata || {};
  const effSym = m.currencySymbol || alert?.currencySymbol || currencySymbol;
  const effSep = m.thousandsSeparator || alert?.thousandsSeparator || thousandsSeparator;
  const fmt = (n) => formatMoney(n, 2, effSym, effSep);
  const endClientName = m.endClientName || alert?.endClientName || "";
  const jobName = m.jobName || alert?.jobName || "";
  const periodLabel = m.periodLabel || alert?.periodLabel || "";
  const invoiceRef = m.invoiceRef || alert?.invoiceRef || "";
  const sentDate = m.sentDate || alert?.sentDate || "";
  const invoiceStatus = m.invoiceStatus || alert?.invoiceStatus || "";
  const standardFee = parseFloat(m.standardFee ?? alert?.standardFee ?? 0) || 0;
  const creditAmount = parseFloat(m.creditAmount ?? alert?.creditAmount ?? 0) || 0;
  const netInvoiceAmount = parseFloat(m.netInvoiceAmount ?? alert?.netInvoiceAmount ?? 0) || 0;
  const netFeeAmount = parseFloat(m.netFeeAmount ?? alert?.netFeeAmount ?? netInvoiceAmount) || 0;
  const creditLineDescriptions = Array.isArray(m.creditLineDescriptions || alert?.creditLineDescriptions)
    ? (m.creditLineDescriptions || alert?.creditLineDescriptions).filter(Boolean)
    : [];
  const periodRevenueAdjusted = (m.periodRevenueAdjusted ?? alert?.periodRevenueAdjusted) !== false;
  const descSuffix = creditLineDescriptions.length > 0 ? ` (${creditLineDescriptions.join("; ")})` : "";

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "2px", marginTop: "2px", marginBottom: "4px" }}>
      {endClientName && <div><strong>End client:</strong> {endClientName}</div>}
      {jobName && <div><strong>Job:</strong> {jobName}</div>}
      {periodLabel && <div><strong>Billing period:</strong> {periodLabel}</div>}
      {standardFee > 0 && <div><strong>Standard retainer fee:</strong> {fmt(standardFee)}</div>}
      {Math.abs(creditAmount) > 0.005 && (
        <div>
          <strong>Credit adjustment:</strong> -{fmt(Math.abs(creditAmount))}{descSuffix}
        </div>
      )}
      {invoiceRef && (
        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "2px" }}>
          <span>
            <strong>Invoice matched:</strong> #{invoiceRef} for {fmt(netInvoiceAmount)}
            {sentDate ? `, sent ${sentDate}` : ""}
          </span>
          {typeof onViewInvoiceDetails === "function" && (
            <button
              type="button"
              onClick={() => onViewInvoiceDetails(alert, invoiceRef, {
                client: endClientName,
                jobName,
                amount: netInvoiceAmount,
                sentDate,
                status: invoiceStatus,
              })}
              style={{
                padding: "1px 7px",
                borderRadius: "5px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#475569",
                fontSize: "var(--pma-text-2xs, 10.5px)",
                fontWeight: "600",
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              View details
            </button>
          )}
        </div>
      )}
      <div style={{
        marginTop: "6px",
        padding: "8px 10px",
        borderRadius: "6px",
        background: "#eff6ff",
        border: "1px solid #bfdbfe",
        color: "#1e40af",
        fontSize: "var(--pma-text-xs, 11.5px)",
        lineHeight: "1.45",
      }}>
        {periodRevenueAdjusted ? (
          <>
            Automatically matched to {periodLabel || "this billing period"}. That period&apos;s expected revenue was set to{" "}
            <strong>{fmt(netFeeAmount)}</strong> while ongoing billing periods remain at{" "}
            <strong>{fmt(standardFee)}/month</strong>.
          </>
        ) : (
          <>
            Automatically matched to {periodLabel || "this billing period"} for visibility.{isAdmin ? " Review the period fee if needed." : ""}
          </>
        )}
      </div>
    </div>
  );
}
