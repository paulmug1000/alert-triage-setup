import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function AddContractorModal({ clientSheetId, clientName, onClose, onSuccess }) {
  const [name, setName] = useState("");
  const [vat, setVat] = useState("Yes");
  const [invoiceTiming, setInvoiceTiming] = useState("Curr"); // 'Curr' | 'Next'
  const [paymentTiming, setPaymentTiming] = useState("Next"); // 'Curr' | 'Next'
  const [workType, setWorkType] = useState("delivery"); // 'delivery' | 'non-delivery'
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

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
          clientSheetId,
          clientName,
          section: "contractor",
          name: name.trim(),
          vat,
          invoiceTiming,
          paymentTiming,
          deliveryPct: workType === "delivery" ? "100%" : "0%",
          isDelivery: workType === "delivery",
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
        zIndex: 2000,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: mobileViewport ? "8px" : "1rem",
        boxSizing: "border-box",
        fontFamily: "'Kumbh Sans', sans-serif",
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
                fontSize: "15px",
              }}
            >
              +
            </div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
              Add New Contractor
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
            {/* Contractor Name */}
            <div>
              <label style={labelStyle}>
                Contractor Name <span style={{ color: "#ef4444" }}>*</span>
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. John Smith or Acme Consulting"
                autoFocus
                style={inputStyle}
              />
            </div>

            {/* VAT Status & Work Type */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
              <div>
                <label style={labelStyle}>VAT Status</label>
                <select value={vat} onChange={(e) => setVat(e.target.value)} style={selectStyle}>
                  <option value="Yes">VAT Registered (Yes)</option>
                  <option value="No">No VAT (No)</option>
                </select>
              </div>

              <div>
                <label style={labelStyle}>Work Type</label>
                <select value={workType} onChange={(e) => setWorkType(e.target.value)} style={selectStyle}>
                  <option value="delivery">Delivery (100%)</option>
                  <option value="non-delivery">Non-delivery (0%)</option>
                </select>
              </div>
            </div>

            {/* Invoicing Timing & Payment Timing */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
              <div>
                <label style={labelStyle}>Expected Invoice Timing</label>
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
                <label style={labelStyle}>Expected Payment Timing</label>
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
              <span>{isSubmitting ? "Saving..." : "Save Contractor"}</span>
            </button>
          </div>
        </form>
        </div>
      </div>
      <style>{`
        @media (max-width: 768px) {
          .portal-add-contractor-modal-card input:not([type="checkbox"]):not([type="radio"]),
          .portal-add-contractor-modal-card select,
          .portal-add-contractor-modal-card textarea {
            font-size: 16px !important;
          }
        }
      `}</style>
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
