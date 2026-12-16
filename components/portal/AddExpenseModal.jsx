import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { normalizeOutgoingMatchName } from "../../utils/outgoingFyVisibilityHelpers";

export default function AddExpenseModal({
  clientId,
  clientName,
  fyStartYm = "",
  fyLabel = "",
  unusedItems = [],
  onClose,
  onSuccess,
}) {
  const [name, setName] = useState("");
  const [expenseType, setExpenseType] = useState("delivery"); // 'delivery' | 'non-delivery'
  const [vat, setVat] = useState("Yes");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

  const hasUnsavedChanges =
    name !== "" || expenseType !== "delivery" || vat !== "Yes";

  useModalEscape(true, onClose, {
    isSaving: isSubmitting,
    hasUnsavedChanges,
  });

  const handleSubmit = async (e) => {
    e?.preventDefault();
    if (!name.trim()) {
      setError("Please enter the expense category name");
      return;
    }

    setIsSubmitting(true);
    setError(null);

    try {
      const res = await fetch("/api/portal/add-outgoing-row", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          section: "expense",
          name: name.trim(),
          vat,
          invoiceTiming: "Curr", // As instructed: assume "Curr" for columns C and D
          paymentTiming: "Curr",
          deliveryPct: expenseType === "delivery" ? "100%" : "0%",
          isDelivery: expenseType === "delivery",
          ...(fyStartYm ? { fyStartYm } : {}),
        }),
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to add expense category");
      }

      if (onSuccess) {
        onSuccess(resData.item);
      }
      onClose();
    } catch (err) {
      console.error("Add expense error:", err);
      setError(sanitizeSpreadsheetTerms(err?.message || "An unexpected error occurred"));
      setIsSubmitting(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Add expense"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        zIndex: 2000,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport ? "8px" : "1rem",
        boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!isSubmitting) onClose();
        }}
        style={{
          position: "absolute",
          inset: 0,
          backgroundColor: "rgba(15, 23, 42, 0.6)",
          backdropFilter: "blur(4px)",
          WebkitBackdropFilter: "blur(4px)",
          zIndex: 0,
        }}
      />
      <div
        className="portal-add-expense-modal-card"
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "460px",
          maxHeight: mobileViewport ? "100%" : "min(90dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 40px -10px rgba(0, 0, 0, 0.2)",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: mobileViewport ? "14px 16px" : "16px 20px",
            borderBottom: "1px solid #f1f5f9",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            <div
              style={{
                width: "28px",
                height: "28px",
                borderRadius: "6px",
                background: "rgba(0, 71, 171, 0.1)",
                color: "#0047AB",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                fontWeight: 700,
                fontSize: "15px",
              }}
            >
              +
            </div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Add new expense
            </h3>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={isSubmitting}
            style={{
              background: "none",
              border: "none",
              fontSize: "20px",
              color: "#94a3b8",
              cursor: isSubmitting ? "not-allowed" : "pointer",
              padding: "4px",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        {/* Form Body */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{ flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}
        >
        <form onSubmit={handleSubmit} style={{ padding: mobileViewport ? "16px" : "20px" }}>
          {error && (
            <div
              style={{
                background: "#fef2f2",
                border: "1px solid #fecaca",
                borderRadius: "6px",
                padding: "8px 12px",
                color: "#991b1b",
                fontSize: "12.5px",
                marginBottom: "16px",
              }}
            >
              {error}
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            {/* Category Name */}
            <div>
              <label style={labelStyle}>
                Category name <span style={{ color: "#ef4444" }}>*</span>
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Software Subscriptions or Freelance Production"
                autoFocus
                style={inputStyle}
              />
              {unusedItems.length > 0 && (() => {
                const qNorm = normalizeOutgoingMatchName(name);
                const suggestions = (qNorm
                  ? unusedItems.filter((it) => normalizeOutgoingMatchName(it?.name).includes(qNorm))
                  : unusedItems
                ).slice(0, 6);
                if (suggestions.length === 0) return null;
                return (
                  <div style={{ marginTop: "8px", display: "flex", flexWrap: "wrap", gap: "5px", alignItems: "center" }}>
                    <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                      Reuse from other financial years{fyLabel ? ` for ${fyLabel}` : ""}:
                    </span>
                    {suggestions.map((it) => (
                      <button
                        key={it.outgoingItemUuid || it.id || it.name}
                        type="button"
                        onClick={() => {
                          setName(it.name || "");
                          setExpenseType(it.isDelivery === false || String(it.deliveryPct || "") === "0%" ? "non-delivery" : "delivery");
                          if (it.vat === "Yes" || it.vat === "No") setVat(it.vat);
                        }}
                        style={{
                          padding: "2px 8px",
                          fontSize: "11px",
                          fontWeight: 600,
                          borderRadius: "999px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          cursor: "pointer",
                        }}
                        title={`Select existing expense "${it.name}"`}
                      >
                        {it.name}
                      </button>
                    ))}
                  </div>
                );
              })()}
            </div>

            {/* Delivery vs Non-delivery */}
            <div>
              <label style={labelStyle}>Expense type</label>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${expenseType === "delivery" ? "#0047AB" : "#cbd5e1"}`,
                    background: expenseType === "delivery" ? "rgba(0, 71, 171, 0.05)" : "#ffffff",
                    cursor: "pointer",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: expenseType === "delivery" ? "#0047AB" : "#334155",
                    transition: "all 0.15s ease",
                  }}
                >
                  <input
                    type="radio"
                    name="expenseType"
                    value="delivery"
                    checked={expenseType === "delivery"}
                    onChange={() => setExpenseType("delivery")}
                    style={{ accentColor: "#0047AB" }}
                  />
                  <span>Delivery expense</span>
                </label>

                <label
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: "8px",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: `1.5px solid ${expenseType === "non-delivery" ? "#0047AB" : "#cbd5e1"}`,
                    background: expenseType === "non-delivery" ? "rgba(0, 71, 171, 0.05)" : "#ffffff",
                    cursor: "pointer",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: expenseType === "non-delivery" ? "#0047AB" : "#334155",
                    transition: "all 0.15s ease",
                  }}
                >
                  <input
                    type="radio"
                    name="expenseType"
                    value="non-delivery"
                    checked={expenseType === "non-delivery"}
                    onChange={() => setExpenseType("non-delivery")}
                    style={{ accentColor: "#0047AB" }}
                  />
                  <span>Non-delivery expense</span>
                </label>
              </div>
            </div>

            {/* VAT Incurred */}
            <div>
              <label style={labelStyle}>Will transactions incur VAT?</label>
              <select value={vat} onChange={(e) => setVat(e.target.value)} style={selectStyle}>
                <option value="Yes">Yes — transactions will incur VAT</option>
                <option value="No">No — exempt or zero-rated (No VAT)</option>
              </select>
            </div>
          </div>

          {/* Footer Buttons */}
          <div
            style={{
              display: "flex",
              justifyContent: "flex-end",
              gap: "10px",
              marginTop: "24px",
              paddingTop: "16px",
              borderTop: "1px solid #f1f5f9",
            }}
          >
            <button
              type="button"
              onClick={onClose}
              disabled={isSubmitting}
              style={{
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                color: "#475569",
                padding: "7px 16px",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                cursor: isSubmitting ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>

            <button
              type="submit"
              disabled={isSubmitting || !name.trim()}
              style={{
                background: isSubmitting || !name.trim() ? "#94a3b8" : "#0047AB",
                border: "none",
                color: "#ffffff",
                padding: "7px 20px",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 700,
                cursor: isSubmitting || !name.trim() ? "not-allowed" : "pointer",
                display: "flex",
                alignItems: "center",
                gap: "6px",
                transition: "background-color 0.15s ease",
              }}
            >
              {isSubmitting ? <Spinner size={14} color="#ffffff" /> : null}
              <span>{isSubmitting ? "Saving..." : "Save expense"}</span>
            </button>
          </div>
        </form>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}

const labelStyle = {
  display: "block",
  fontSize: "12px",
  fontWeight: 600,
  color: "#334155",
  marginBottom: "5px",
};

const inputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "8px 11px",
  border: "1px solid #cbd5e1",
  borderRadius: "6px",
  fontSize: "13px",
  color: "#0f172a",
  outline: "none",
  fontFamily: "inherit",
};

const selectStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "8px 11px",
  border: "1px solid #cbd5e1",
  borderRadius: "6px",
  fontSize: "13px",
  color: "#0f172a",
  background: "#ffffff",
  outline: "none",
  fontFamily: "inherit",
  cursor: "pointer",
};
