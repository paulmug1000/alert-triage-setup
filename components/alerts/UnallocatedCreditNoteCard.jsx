import React from "react";

function formatMoney(amount, currencyCode = "GBP") {
  const num = Number(amount);
  const symbol = currencyCode === "USD" ? "$" : currencyCode === "EUR" ? "€" : "£";
  const safe = Number.isFinite(num) ? num : 0;
  return `${symbol}${safe.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

/**
 * Presentation card for `unallocated_credit_note` proactive alerts.
 * Renders uniformly for admins and non-admins in strict sentence case.
 */
export default function UnallocatedCreditNoteCard({ alert, onViewInvoiceDetails }) {
  if (!alert) return null;
  const m = alert.metadata || {};
  const creditNoteNumber = m.creditNoteNumber || alert.creditNoteNumber || "";
  const contactName = m.contactName || alert.contactName || "";
  const issueDate = m.issueDate || alert.issueDate || "";
  const ageDays = Number(m.ageDays ?? alert.ageDays ?? 0);
  const totalAmount = Number(m.totalAmount ?? alert.totalAmount ?? 0);
  const remainingCredit = Number(m.remainingCredit ?? alert.remainingCredit ?? 0);
  const currencyCode = m.currencyCode || alert.currencyCode || "GBP";
  const accountingTool = m.accountingTool || alert.accountingTool || "your accounting system";
  const allocatedInvoices = Array.isArray(m.allocatedInvoiceNumbers) ? m.allocatedInvoiceNumbers : [];
  const placedInPulse = Boolean(m.placedInPulse ?? alert.placedInPulse);
  const matchedJobName = m.matchedJobName || alert.matchedJobName || "";

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#555", display: "flex", flexDirection: "column", gap: "4px", marginTop: "2px", marginBottom: "6px" }}>
      {contactName && <div><strong>Customer:</strong> {contactName}</div>}
      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
        {creditNoteNumber && (
          <span>
            <strong>Credit note number:</strong> {creditNoteNumber}
          </span>
        )}
        {ageDays > 0 && (
          <span
            style={{
              display: "inline-block",
              padding: "1px 7px",
              borderRadius: "10px",
              fontSize: "var(--pma-text-xs, 11px)",
              fontWeight: "600",
              background: "#fffbeb",
              color: "#b45309",
              border: "1px solid #fde68a",
            }}
          >
            {ageDays} days old
          </span>
        )}
        <span
          style={{
            display: "inline-block",
            padding: "1px 7px",
            borderRadius: "10px",
            fontSize: "var(--pma-text-xs, 11px)",
            fontWeight: "600",
            background: placedInPulse ? "#ecfdf5" : "#fef2f2",
            color: placedInPulse ? "#047857" : "#b91c1c",
            border: `1px solid ${placedInPulse ? "#a7f3d0" : "#fecaca"}`,
          }}
        >
          {placedInPulse ? `Placed in Pulse${matchedJobName ? ` (${matchedJobName})` : ""}` : "Not yet placed in Pulse"}
        </span>
      </div>
      {issueDate && <div><strong>Issued date:</strong> {issueDate}</div>}

      <div
        style={{
          marginTop: "4px",
          padding: "8px 10px",
          borderRadius: "6px",
          border: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          gap: "16px",
          flexWrap: "wrap",
          alignItems: "center",
        }}
      >
        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Credit note total</div>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#0f172a" }}>
            {formatMoney(totalAmount, currencyCode)}
          </div>
        </div>
        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Unallocated balance</div>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#b45309" }}>
            {formatMoney(remainingCredit, currencyCode)}
          </div>
        </div>
        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Source</div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155" }}>
            {accountingTool}
          </div>
        </div>
      </div>

      {allocatedInvoices.length > 0 && (
        <div style={{ color: "#475569" }}>
          <strong>Partially allocated to:</strong> {allocatedInvoices.join(", ")}
        </div>
      )}

      <div style={{ color: "#92400e", marginTop: "2px" }}>
        This credit note still has unallocated balance in {accountingTool}. Allocate it to an invoice or record a refund if owed.
      </div>

      {creditNoteNumber && typeof onViewInvoiceDetails === "function" && (
        <div style={{ marginTop: "4px" }}>
          <button
            type="button"
            className="triage-btn"
            onClick={(e) => {
              e.stopPropagation();
              onViewInvoiceDetails(alert, creditNoteNumber, {
                invoiceNo: creditNoteNumber,
                contactName,
                amount: totalAmount,
                issueDate,
              });
            }}
            style={{
              fontSize: "var(--pma-text-xs, 11.5px)",
              padding: "3px 10px",
              borderRadius: "5px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            View credit note details
          </button>
        </div>
      )}
    </div>
  );
}
