import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { normalizeOutgoingMatchName } from "../../utils/outgoingFyVisibilityHelpers";

export default function AddContractorModal({
  clientId,
  clientName,
  categories = [],
  defaultCategoryName = "",
  fyStartYm = "",
  fyLabel = "",
  unusedItems = [],
  initialName = "",
  initialVat = "",
  onClose,
  onSuccess,
  zIndex = 10065,
}) {
  const defaultVat = initialVat
    ? (String(initialVat).trim().toLowerCase().startsWith("n") ? "No" : "Yes")
    : "Yes";
  const [name, setName] = useState(String(initialName || ""));
  const [categoryName, setCategoryName] = useState(defaultCategoryName || "");
  const [vat, setVat] = useState(defaultVat);
  const [invoiceTiming, setInvoiceTiming] = useState("Curr"); // 'Curr' | 'Next'
  const [paymentTiming, setPaymentTiming] = useState("Next"); // 'Curr' | 'Next'
  const [workType, setWorkType] = useState("delivery"); // 'delivery' | 'non-delivery' | 'custom'
  const [customDeliveryPct, setCustomDeliveryPct] = useState("50");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

  React.useEffect(() => {
    const nextVat = initialVat
      ? (String(initialVat).trim().toLowerCase().startsWith("n") ? "No" : "Yes")
      : "Yes";
    setName(String(initialName || ""));
    setCategoryName(defaultCategoryName || "");
    setVat(nextVat);
    setInvoiceTiming("Curr");
    setPaymentTiming("Next");
    setWorkType("delivery");
    setCustomDeliveryPct("50");
    setError(null);
    setIsSubmitting(false);
  }, [clientId, initialName, initialVat, defaultCategoryName]);

  const hasUnsavedChanges =
    name !== String(initialName || "") ||
    categoryName !== (defaultCategoryName || "") ||
    vat !== defaultVat ||
    invoiceTiming !== "Curr" ||
    paymentTiming !== "Next" ||
    workType !== "delivery";

  useModalEscape(true, onClose, {
    isSaving: isSubmitting,
    hasUnsavedChanges,
  });

  const resolvedDeliveryPct = (() => {
    if (workType === "delivery") return 100;
    if (workType === "non-delivery") return 0;
    const parsed = parseFloat(String(customDeliveryPct || "0").replace(/[^0-9.]/g, ""));
    if (!Number.isFinite(parsed)) return 0;
    return Math.max(0, Math.min(100, Math.round(parsed * 100) / 100));
  })();

  const handleSubmit = async (e) => {
    e?.preventDefault();
    if (!name.trim()) {
      setError("Please enter the contractor's name");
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
          section: "contractor",
          name: name.trim(),
          vat,
          invoiceTiming,
          paymentTiming,
          deliveryPct: `${resolvedDeliveryPct}%`,
          isDelivery: resolvedDeliveryPct > 0,
          ...(categories.length > 0 ? { categoryName: categoryName || "" } : {}),
          ...(fyStartYm ? { fyStartYm } : {}),
        }),
      });

      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || "Failed to add contractor");
      }

      if (onSuccess) {
        onSuccess(resData.item);
      }
      onClose();
    } catch (err) {
      console.error("Add contractor error:", err);
      setError(sanitizeSpreadsheetTerms(err?.message || "An unexpected error occurred"));
      setIsSubmitting(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Add contractor"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        zIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, "1rem"),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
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
        className="portal-add-contractor-modal-card"
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: "100%",
          maxWidth: mobileViewport ? "100%" : "480px",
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
                fontSize: "var(--pma-text-lg, 15px)",
              }}
            >
              +
            </div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Add new contractor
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
                fontSize: "var(--pma-text-sm, 12.5px)",
                marginBottom: "16px",
              }}
            >
              {error}
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
            {/* Contractor Name */}
            <div>
              <label style={labelStyle}>
                Contractor name <span style={{ color: "#ef4444" }}>*</span>
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. John Smith or Acme Consulting"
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
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>
                      Reuse from other financial years{fyLabel ? ` for ${fyLabel}` : ""}:
                    </span>
                    {suggestions.map((it) => (
                      <button
                        key={it.outgoingItemUuid || it.id || it.name}
                        type="button"
                        onClick={() => {
                          setName(it.name || "");
                          if (it.vat === "Yes" || it.vat === "No") setVat(it.vat);
                          if (it.invoiceTiming === "Curr" || it.invoiceTiming === "Next") setInvoiceTiming(it.invoiceTiming);
                          if (it.paymentTiming === "Curr" || it.paymentTiming === "Next") setPaymentTiming(it.paymentTiming);
                          const rawDel = String(it.deliveryPct ?? "").replace(/%/g, "").trim();
                          const parsedDel = parseFloat(rawDel);
                          if (Number.isFinite(parsedDel)) {
                            if (Math.abs(parsedDel) < 0.001) {
                              setWorkType("non-delivery");
                            } else if (Math.abs(parsedDel - 100) < 0.001) {
                              setWorkType("delivery");
                            } else {
                              setWorkType("custom");
                              setCustomDeliveryPct(String(parsedDel));
                            }
                          } else {
                            setWorkType(it.isDelivery === false ? "non-delivery" : "delivery");
                          }
                          if (it.categoryName) setCategoryName(it.categoryName);
                        }}
                        style={{
                          padding: "2px 8px",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 600,
                          borderRadius: "999px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          cursor: "pointer",
                        }}
                        title={`Select existing contractor "${it.name}"`}
                      >
                        {it.name}
                      </button>
                    ))}
                  </div>
                );
              })()}
            </div>

            {categories.length > 0 && (
              <div>
                <label style={labelStyle}>Category</label>
                <select
                  value={categoryName}
                  onChange={(e) => setCategoryName(e.target.value)}
                  style={selectStyle}
                >
                  <option value="">Uncategorised</option>
                  {categories.map((cat) => (
                    <option key={cat.outgoingItemUuid || cat.name} value={cat.name}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>
            )}

            {/* VAT Status & Work Type */}
            <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "1fr" : "1fr 1fr", gap: "12px" }}>
              <div>
                <label style={labelStyle}>VAT status</label>
                <select value={vat} onChange={(e) => setVat(e.target.value)} style={selectStyle}>
                  <option value="Yes">VAT registered (yes)</option>
                  <option value="No">No VAT (no)</option>
                </select>
              </div>

              <div>
                <label style={labelStyle}>Work type</label>
                <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                  <select value={workType} onChange={(e) => setWorkType(e.target.value)} style={{ ...selectStyle, flex: 1 }}>
                    <option value="delivery">Delivery (100%)</option>
                    <option value="non-delivery">Non-delivery (0%)</option>
                    <option value="custom">Custom %</option>
                  </select>
                  {workType === "custom" && (
                    <div style={{ position: "relative", width: "78px", flexShrink: 0 }}>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step="1"
                        aria-label="Custom delivery percentage"
                        value={customDeliveryPct}
                        onChange={(e) => setCustomDeliveryPct(e.target.value)}
                        onFocus={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
                        style={{ ...inputStyle, paddingRight: "22px", textAlign: "right" }}
                      />
                      <span
                        style={{
                          position: "absolute",
                          right: "8px",
                          top: "50%",
                          transform: "translateY(-50%)",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          color: "#64748b",
                          pointerEvents: "none",
                        }}
                      >
                        %
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>

            {/* Invoicing Timing & Payment Timing */}
            <div style={{ display: "grid", gridTemplateColumns: mobileViewport ? "1fr" : "1fr 1fr", gap: "12px" }}>
              <div>
                <label style={labelStyle}>Expected invoice timing</label>
                <select
                  value={invoiceTiming}
                  onChange={(e) => setInvoiceTiming(e.target.value)}
                  style={selectStyle}
                >
                  <option value="Curr">Current month</option>
                  <option value="Next">Next month</option>
                </select>
              </div>

              <div>
                <label style={labelStyle}>Expected payment timing</label>
                <select
                  value={paymentTiming}
                  onChange={(e) => setPaymentTiming(e.target.value)}
                  style={selectStyle}
                >
                  <option value="Curr">Current month</option>
                  <option value="Next">Next month</option>
                </select>
              </div>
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
                fontSize: "var(--pma-text-base, 13px)",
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
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: isSubmitting || !name.trim() ? "not-allowed" : "pointer",
                display: "flex",
                alignItems: "center",
                gap: "6px",
                transition: "background-color 0.15s ease",
              }}
            >
              {isSubmitting ? <Spinner size={14} color="#ffffff" /> : null}
              <span>{isSubmitting ? "Saving..." : "Save contractor"}</span>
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
  fontSize: "var(--pma-text-sm, 12px)",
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
  fontSize: "var(--pma-text-input, 13px)",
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
  fontSize: "var(--pma-text-input, 13px)",
  color: "#0f172a",
  background: "#ffffff",
  outline: "none",
  fontFamily: "inherit",
  cursor: "pointer",
};
