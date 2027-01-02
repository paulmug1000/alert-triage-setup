import React from "react";
import { createPortal } from "react-dom";
import { formatCurrency } from "../utils/helpers";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { useMobileVisualViewport, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { formatClientNameDisplay } from "../utils/noClientNameHelpers";

export default function PlaceholderChoiceModal({
  isOpen,
  type = "invoice", // "invoice" | "expense"
  job,
  itemToPlace,
  itemsToPlace = null,
  manualPlaceholders = [],
  onReplaceManual,
  onUseAuto,
  onClose,
}) {
  const itemList = Array.isArray(itemsToPlace) && itemsToPlace.length > 0
    ? itemsToPlace
    : (itemToPlace ? [itemToPlace] : []);

  useModalEscape(Boolean(isOpen && job && itemList.length > 0), onClose, {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && job && itemList.length > 0));

  if (!isOpen || !job || itemList.length === 0) return null;

  const isInvoice = type === "invoice";
  const isMulti = itemList.length > 1;
  const primaryItem = itemList[0];
  const totalAmount = itemList.reduce((sum, it) => {
    const num = parseFloat(String(it?.amount ?? "").replace(/[£$€,\s]/g, "")) || 0;
    return sum + num;
  }, 0);
  const itemTitle = isMulti
    ? `${itemList.length} ${isInvoice ? "invoices" : "expenses"}`
    : isInvoice
      ? `Invoice #${primaryItem.invoiceNo || primaryItem.ref || ""}`
      : (primaryItem.description || (primaryItem.transactionId ? `#${primaryItem.transactionId}` : "Expense"));
  const itemAmt = formatCurrency(isMulti ? totalAmount : primaryItem.amount);

  const modalContent = (
    <div
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.6)",
        zIndex: 10080,
        display: "flex",
        alignItems: mobileViewport ? "flex-end" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        overflowY: "auto",
        boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        style={{
          background: "#ffffff",
          borderRadius: mobileViewport ? "14px" : "12px",
          width: mobileViewport ? "100%" : "min(94vw, 480px)",
          maxHeight: mobileViewport ? "100%" : "min(calc(100dvh - 32px), 100%)",
          overflowY: "auto",
          margin: mobileViewport ? 0 : "auto 0",
          boxShadow: "0 20px 40px rgba(0,0,0,0.2)",
          border: "1px solid #e2e8f0",
          display: "flex",
          flexDirection: "column",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: "18px 22px",
            borderBottom: "1px solid #f1f5f9",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "flex-start",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#0f172a" }}>
              Placeholder choice
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "3px" }}>
              {formatClientNameDisplay(job.client)} · {job.jobName}
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              fontSize: "20px",
              cursor: "pointer",
              color: "#94a3b8",
              lineHeight: 1,
              padding: "2px",
            }}
          >
            ×
          </button>
        </div>

        {/* Body */}
        <div style={{ padding: "20px 22px", display: "flex", flexDirection: "column", gap: "16px" }}>
          <div style={{ fontSize: "var(--pma-text-base, 13px)", color: "#334155", lineHeight: "1.5" }}>
            Placing <strong>{itemTitle}</strong> ({itemAmt}){isMulti ? " — the first invoice will replace your chosen placeholder and any remaining invoices will be placed into the next available slots" : ""}. This job contains existing manual placeholder(s). How would you like to proceed?
          </div>

          {/* Option 1: Replace a manual placeholder */}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.03em", color: "#475569" }}>
              Option 1: Replace a manual placeholder
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              {manualPlaceholders.map((p, idx) => {
                const label = isInvoice
                  ? (p.ref || "Manual placeholder")
                  : (p.description || (p.transactionId ? `#${p.transactionId}` : "Manual placeholder"));
                const pAmt = formatCurrency(p.amount);
                return (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => onReplaceManual(p)}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "center",
                      padding: "10px 12px",
                      borderRadius: "7px",
                      border: "1px solid #bfdbfe",
                      background: "#f0fdf4",
                      color: "#1e3a8a",
                      cursor: "pointer",
                      textAlign: "left",
                      transition: "all 0.15s ease",
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.borderColor = "#2563eb";
                      e.currentTarget.style.background = "#dbeafe";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.borderColor = "#bfdbfe";
                      e.currentTarget.style.background = "#f0fdf4";
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                      <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", color: "#1e293b" }}>
                        Replace {label}
                        {p._isBlankStatusRef ? " (blank status / forecast ref)" : ""}
                      </span>
                      <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                        Current placeholder amount: {pAmt}
                      </span>
                    </div>
                    <span
                      style={{
                        fontSize: "var(--pma-text-xs, 11px)",
                        fontWeight: "600",
                        padding: "3px 8px",
                        borderRadius: "5px",
                        background: "#2563eb",
                        color: "#ffffff",
                        whiteSpace: "nowrap",
                      }}
                    >
                      Select
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Option 2: Use auto placeholder / add new */}
          <div style={{ display: "flex", flexDirection: "column", gap: "8px", paddingTop: "6px", borderTop: "1px solid #f1f5f9" }}>
            <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: "700", textTransform: "uppercase", letterSpacing: "0.03em", color: "#475569" }}>
              Option 2: Keep manual placeholders
            </div>
            <button
              type="button"
              onClick={onUseAuto}
              style={{
                display: "flex",
                flexDirection: "column",
                alignItems: "flex-start",
                gap: "2px",
                padding: "10px 12px",
                borderRadius: "7px",
                border: "1px solid #e2e8f0",
                background: "#f8fafc",
                color: "#1e293b",
                cursor: "pointer",
                textAlign: "left",
                transition: "all 0.15s ease",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.borderColor = "#94a3b8";
                e.currentTarget.style.background = "#f1f5f9";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.borderColor = "#e2e8f0";
                e.currentTarget.style.background = "#f8fafc";
              }}
            >
              <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "600" }}>
                Use automatic placeholder / add as new
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                Leaves your manual placeholder(s) intact and automatically adjusts remaining revenue/budget.
              </span>
            </button>
          </div>
        </div>

        {/* Footer */}
        <div
          style={{
            padding: "12px 22px",
            borderTop: "1px solid #f1f5f9",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "flex-end",
          }}
        >
          <button
            type="button"
            onClick={onClose}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined" && document.body) {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
