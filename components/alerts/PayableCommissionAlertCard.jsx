import React, { useState } from "react";
import { toSheetDateFormat, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatMoney } from "../../utils/formatMoney";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function fmtMoney(amount, currencySymbol, thousandsSeparator) {
  return formatMoney(amount, 2, currencySymbol, thousandsSeparator);
}

function formatYmdDisplay(ymd) {
  const clean = String(ymd || "").trim();
  if (!clean) return "";
  return toSheetDateFormat(clean) || clean;
}

function formatYmDisplay(ym) {
  const clean = String(ym || "").trim();
  const m = clean.match(/^(\d{4})-(\d{2})$/);
  if (!m) return clean;
  const monIdx = parseInt(m[2], 10) - 1;
  const mon = MONTHS[monIdx] || m[2];
  return `${mon} ${m[1]}`;
}

/**
 * Action card for `commission_payable_on_payment` proactive alerts on `/pma/alerts`.
 * Alerts advisors when an `on_client_payment` commission becomes payable upon client invoice payment.
 * Strict sentence case and zero decorative emojis (Rule 11).
 */
export default function PayableCommissionAlertCard({
  alert,
  user = null,
  clientId = "",
  clientName = "",
  sessionId = "",
  currencySymbol = undefined,
  thousandsSeparator = undefined,
  invalidateCachedClientData = null,
  onResolved = null,
  onOpenCommissions = null,
}) {
  const isSysAdmin = Boolean(user?.isAdmin || user?.role === "Admin");
  const cleanErr = (msg) => (isSysAdmin ? String(msg ?? "") : sanitizeSpreadsheetTerms(String(msg ?? "")));
  const m = alert?.metadata || {};
  const resolvedClientId = clientId || m.clientId || alert?.clientId || alert?.pulseClientId || "";
  const resolvedClientName = clientName || alert?.clientName || "";
  const payeeType = String(m.payeeType || alert?.payeeType || "contractor").trim();
  const payeeName = String(m.payeeName || alert?.payeeName || "Payee").trim();
  const expenseCategoryName = String(m.expenseCategoryName || alert?.expenseCategoryName || "").trim();
  const vatApplicable = String(m.vatApplicable || alert?.vatApplicable || "No").trim();
  const commissionAmount = Number(m.commissionAmount ?? alert?.commissionAmount ?? 0);
  const ruleLabel = String(m.ruleLabel || alert?.ruleLabel || "").trim();
  const endClientName = String(m.endClientName || alert?.endClientName || "").trim();
  const jobName = String(m.jobName || alert?.jobName || "").trim();
  const projectCode = String(m.projectCode || alert?.projectCode || "").trim();
  const retainerPeriodYm = String(m.retainerPeriodYm || alert?.retainerPeriodYm || "").trim();
  const clientInvoiceRef = String(m.clientInvoiceRef || alert?.clientInvoiceRef || "").trim();
  const cleanInvRef = clientInvoiceRef.replace(/^#/, "");
  const clientInvoiceTotal = m.clientInvoiceTotal ?? alert?.clientInvoiceTotal ?? null;
  const clientInvoiceFee = m.clientInvoiceFee ?? alert?.clientInvoiceFee ?? null;
  const paidDate = String(m.paidDate || alert?.paidDate || "").trim();
  const isPartPaid = Boolean(m.isPartPaid ?? alert?.isPartPaid);
  const scheduledYm = String(m.scheduledYm || alert?.scheduledYm || "").trim();

  const isReadOnly = Boolean(user?.isReadOnly);
  const [saving, setSaving] = useState(false);
  const [copied, setCopied] = useState(false);
  const [feedback, setFeedback] = useState(null);

  if (!alert) return null;

  const isEmployee = payeeType === "employee";
  const vatEnabled = !isEmployee && vatApplicable === "Yes";
  const amountQualifier = isEmployee ? "payroll" : vatEnabled ? "excl. VAT, + VAT" : "excl. VAT";
  const invAmtDisplay =
    clientInvoiceTotal !== null && clientInvoiceTotal !== undefined && Number.isFinite(Number(clientInvoiceTotal))
      ? Number(clientInvoiceTotal)
      : clientInvoiceFee !== null && clientInvoiceFee !== undefined && Number.isFinite(Number(clientInvoiceFee))
        ? Number(clientInvoiceFee)
        : null;

  const dealText = [endClientName, jobName].filter(Boolean).join(" — ");

  const buildClientSummaryText = () => {
    const invPart = cleanInvRef ? `Client invoice #${cleanInvRef}` : "The linked client invoice";
    const invAmtText = invAmtDisplay !== null ? ` (${fmtMoney(invAmtDisplay, currencySymbol, thousandsSeparator)})` : "";
    const dealPart = dealText ? ` for ${dealText}` : "";
    const statusWord = isPartPaid ? "has been part-paid" : "has been paid";
    const paidPart = paidDate ? ` on ${formatYmdDisplay(paidDate)}` : "";
    const vatText = isEmployee ? "" : vatEnabled ? " (+ VAT)" : " (excl. VAT)";
    return `${invPart}${invAmtText}${dealPart} ${statusWord}${paidPart}. Commission of ${fmtMoney(commissionAmount, currencySymbol, thousandsSeparator)}${vatText} is now payable to ${payeeName}.`;
  };

  const handleCopySummary = async () => {
    const text = buildClientSummaryText();
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(text);
        setCopied(true);
        setTimeout(() => setCopied(false), 2500);
        return;
      }
    } catch {
      // Fallback handled below
    }
    setFeedback({ type: "info", text });
  };

  const handleMarkClientInformed = async () => {
    if (isReadOnly || saving) return;
    if (!alert.alertKey) {
      setFeedback({ type: "error", text: "Unable to resolve alert: missing alert key." });
      return;
    }

    setSaving(true);
    setFeedback(null);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_proactive_alert",
          alertKey: alert.alertKey,
          ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
          clientName: resolvedClientName,
          sessionId,
          alertData: alert,
          rowIndex: alert.rowIndex,
          resolution: `Client informed — ${fmtMoney(commissionAmount, currencySymbol, thousandsSeparator)} payable to ${payeeName}`,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || data?.success === false) {
        throw new Error(data?.error || "Failed to mark client informed.");
      }

      invalidateCachedClientData?.(resolvedClientId || resolvedClientName);
      setFeedback({
        type: "success",
        text: `Marked client informed for ${payeeName} (${fmtMoney(commissionAmount, currencySymbol, thousandsSeparator)}).`,
      });
      if (typeof onResolved === "function") {
        setTimeout(() => onResolved(alert), 180);
      }
    } catch (err) {
      setFeedback({ type: "error", text: cleanErr(err?.message || "Failed to resolve alert.") });
    } finally {
      setSaving(false);
    }
  };

  return (
    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "6px", marginTop: "4px", marginBottom: "6px" }}>
      <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", color: "#334155" }}>
        {endClientName && (
          <span>
            <strong>Customer:</strong> {endClientName}
          </span>
        )}
        {jobName && (
          <span>
            <strong>Job:</strong> {jobName}
            {projectCode ? ` [${projectCode}]` : ""}
          </span>
        )}
        {retainerPeriodYm && (
          <span>
            <strong>Retainer period:</strong> {formatYmDisplay(retainerPeriodYm)}
          </span>
        )}
        {ruleLabel && (
          <span>
            <strong>Commission rule:</strong> {ruleLabel}
          </span>
        )}
      </div>

      <div
        style={{
          padding: "8px 10px",
          borderRadius: "6px",
          border: "1px solid #e2e8f0",
          background: "#f8fafc",
          display: "flex",
          gap: "16px",
          flexWrap: "wrap",
          alignItems: "flex-start",
        }}
      >
        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Commission payable</div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>
              {fmtMoney(commissionAmount)}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
              ({amountQualifier})
            </span>
            {vatEnabled && (
              <span
                style={{
                  display: "inline-block",
                  padding: "1px 6px",
                  borderRadius: "10px",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: 600,
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  border: "1px solid #bfdbfe",
                }}
              >
                + VAT
              </span>
            )}
          </div>
        </div>

        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Payee</div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#0f172a" }}>
              {payeeName}
            </span>
            <span
              style={{
                display: "inline-block",
                padding: "1px 7px",
                borderRadius: "10px",
                fontSize: "var(--pma-text-2xs, 10.5px)",
                fontWeight: 600,
                background: isEmployee ? "#f0fdf4" : "#fefce8",
                color: isEmployee ? "#15803d" : "#a16207",
                border: `1px solid ${isEmployee ? "#bbf7d0" : "#fde68a"}`,
              }}
            >
              {isEmployee ? "Employee" : "External payee"}
              {!isEmployee && expenseCategoryName ? ` · ${expenseCategoryName}` : ""}
            </span>
          </div>
        </div>

        <div>
          <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Client invoice paid</div>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              {cleanInvRef ? `#${cleanInvRef}` : "Paid invoice"}
              {invAmtDisplay !== null ? ` · ${fmtMoney(invAmtDisplay)}` : ""}
            </span>
            {isPartPaid && (
              <span
                style={{
                  display: "inline-block",
                  padding: "1px 6px",
                  borderRadius: "10px",
                  fontSize: "var(--pma-text-2xs, 10.5px)",
                  fontWeight: 600,
                  background: "#fffbeb",
                  color: "#b45309",
                  border: "1px solid #fde68a",
                }}
              >
                Part-paid
              </span>
            )}
          </div>
        </div>

        {paidDate && (
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Invoice paid date</div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              {formatYmdDisplay(paidDate)}
            </div>
          </div>
        )}

        {scheduledYm && (
          <div>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>Payout month</div>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
              {formatYmDisplay(scheduledYm)}
            </div>
          </div>
        )}
      </div>

      {feedback && (
        <div
          style={{
            padding: "6px 10px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-xs, 11.5px)",
            background:
              feedback.type === "error"
                ? "#fef2f2"
                : feedback.type === "info"
                  ? "#f8fafc"
                  : "#ecfdf5",
            border: `1px solid ${
              feedback.type === "error"
                ? "#fecaca"
                : feedback.type === "info"
                  ? "#cbd5e1"
                  : "#a7f3d0"
            }`,
            color:
              feedback.type === "error"
                ? "#b91c1c"
                : feedback.type === "info"
                  ? "#334155"
                  : "#047857",
          }}
        >
          {feedback.text}
        </div>
      )}

      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "2px" }}>
        <button
          type="button"
          className="triage-btn"
          onClick={handleMarkClientInformed}
          disabled={isReadOnly || saving}
          title={isReadOnly ? "Read-only sessions cannot mark alerts resolved" : "Mark this alert resolved once you have informed the client"}
          style={{
            padding: "5px 12px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            borderRadius: "5px",
            border: "1px solid #059669",
            background: isReadOnly || saving ? "#a7f3d0" : "#059669",
            color: "#ffffff",
            cursor: isReadOnly || saving ? "not-allowed" : "pointer",
          }}
        >
          {saving ? "Saving..." : "Mark client informed"}
        </button>

        <button
          type="button"
          className="triage-btn"
          onClick={handleCopySummary}
          style={{
            padding: "5px 12px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            borderRadius: "5px",
            border: "1px solid #cbd5e1",
            background: copied ? "#f0fdf4" : "#ffffff",
            color: copied ? "#15803d" : "#334155",
            cursor: "pointer",
          }}
        >
          {copied ? "Copied summary" : "Copy client summary"}
        </button>

        {typeof onOpenCommissions === "function" && (
          <button
            type="button"
            className="triage-btn"
            onClick={onOpenCommissions}
            style={{
              padding: "5px 12px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              borderRadius: "5px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              cursor: "pointer",
            }}
          >
            Open commissions
          </button>
        )}
      </div>
    </div>
  );
}
