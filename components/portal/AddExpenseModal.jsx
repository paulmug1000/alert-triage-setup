import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { useModalEscape } from "../../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { normalizeOutgoingMatchName } from "../../utils/outgoingFyVisibilityHelpers";
import CashTimingVatSection from "../expenses/CashTimingVatSection";
import { normalizeEffectiveVatRate } from "../../utils/outgoingsCashScheduleHelpers";

export default function AddExpenseModal({
  clientId,
  clientName,
  fyStartYm = "",
  fyLabel = "",
  unusedItems = [],
  hasCash = true,
  onClose,
  onSuccess,
}) {
  const [name, setName] = useState("");
  const [vat, setVat] = useState("Yes");
  const [deliveryPct, setDeliveryPct] = useState("0");
  const [cashScheduleMode, setCashScheduleMode] = useState("follow_pnl");
  const [cashScheduleConfig, setCashScheduleConfig] = useState({});
  const [effectiveVatPctInput, setEffectiveVatPctInput] = useState("");
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [error, setError] = useState(null);
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);

  React.useEffect(() => {
    setName("");
    setVat("Yes");
    setDeliveryPct("0");
    setCashScheduleMode("follow_pnl");
    setCashScheduleConfig({});
    setEffectiveVatPctInput("");
    setError(null);
    setIsSubmitting(false);
  }, [clientId, fyStartYm]);

  const hasUnsavedChanges =
    name !== "" ||
    deliveryPct !== "0" ||
    vat !== "Yes" ||
    cashScheduleMode !== "follow_pnl" ||
    String(effectiveVatPctInput).trim() !== "";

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

    const rawPct = String(deliveryPct ?? "").replace(/%/g, "").trim();
    const pctNum = rawPct === "" ? 0 : Number(rawPct);
    if (!Number.isFinite(pctNum) || pctNum < 0 || pctNum > 100) {
      setError("Delivery % must be between 0 and 100.");
      return;
    }
    const roundedPct = Math.round(pctNum * 100) / 100;
    let resolvedEffVatRate = null;
    if (vat === "Yes" && String(effectiveVatPctInput ?? "").trim() !== "") {
      const ePct = Number(String(effectiveVatPctInput).replace(/%/g, "").trim());
      if (!Number.isFinite(ePct) || ePct < 0 || ePct > 100) {
        setError("Effective VAT rate must be between 0 and 100%.");
        return;
      }
      resolvedEffVatRate = normalizeEffectiveVatRate(ePct / 100);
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
          // Assume Curr / Curr for invoice and payment timing
          invoiceTiming: "Curr",
          paymentTiming: "Curr",
          deliveryPct: `${roundedPct}%`,
          isDelivery: roundedPct > 0,
          cashScheduleMode,
          cashScheduleConfig,
          effectiveVatRate: resolvedEffVatRate,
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
      aria-label="Add new expense category"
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
                fontSize: "var(--pma-text-lg, 15px)",
              }}
            >
              +
            </div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Add new expense category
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
            {/* Category Name */}
            <div>
              <label style={labelStyle}>
                Category name <span style={{ color: "#ef4444" }}>*</span>
              </label>
              <input
                type="text"
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="e.g. Software subscriptions or freelance production"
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
                          const parsedPct = parseFloat(String(it.deliveryPct ?? "").replace(/%/g, "").trim());
                          if (Number.isFinite(parsedPct)) {
                            const clampedPct = Math.max(0, Math.min(100, Math.round(parsedPct * 100) / 100));
                            setDeliveryPct(String(clampedPct));
                          } else {
                            setDeliveryPct(it.isDelivery ? "100" : "0");
                          }
                          if (it.vat === "Yes" || it.vat === "No") setVat(it.vat);
                          if (it.cashScheduleMode) setCashScheduleMode(it.cashScheduleMode);
                          if (it.cashScheduleConfig && typeof it.cashScheduleConfig === "object") {
                            setCashScheduleConfig({ ...it.cashScheduleConfig });
                          }
                          if (it.effectiveVatRate !== undefined && it.effectiveVatRate !== null && it.effectiveVatRate !== "") {
                            const rawRate = Number(it.effectiveVatRate);
                            if (Number.isFinite(rawRate)) {
                              const pct = rawRate > 1 ? rawRate : rawRate * 100;
                              setEffectiveVatPctInput(String(Math.round(pct * 100) / 100));
                            }
                          }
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
                        title={`Select existing expense "${it.name}"`}
                      >
                        {it.name}
                      </button>
                    ))}
                  </div>
                );
              })()}
            </div>

            {/* Default VAT setting */}
            <div>
              <label htmlFor="portal-add-expense-vat" style={labelStyle}>
                Default VAT setting
              </label>
              <select
                id="portal-add-expense-vat"
                value={vat}
                onChange={(e) => setVat(e.target.value)}
                style={selectStyle}
              >
                <option value="Yes">Yes — incurs VAT by default</option>
                <option value="No">No — exempt or zero-rated (no VAT)</option>
              </select>
            </div>

            {/* Delivery % */}
            <div>
              <label htmlFor="portal-add-expense-delivery-pct" style={labelStyle}>
                Delivery %
              </label>
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <div style={{ position: "relative", width: "120px", flexShrink: 0 }}>
                  <input
                    id="portal-add-expense-delivery-pct"
                    type="number"
                    min="0"
                    max="100"
                    step="1"
                    value={deliveryPct}
                    onChange={(e) => setDeliveryPct(e.target.value)}
                    style={{ ...inputStyle, paddingRight: "26px" }}
                  />
                  <span
                    aria-hidden="true"
                    style={{
                      position: "absolute",
                      right: "10px",
                      top: "50%",
                      transform: "translateY(-50%)",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      color: "#64748b",
                      pointerEvents: "none",
                    }}
                  >
                    %
                  </span>
                </div>
                <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  {[
                    { pct: "0", label: "0% (Non-delivery)" },
                    { pct: "100", label: "100% (Delivery)" },
                  ].map((preset) => {
                    const isPresetActive = String(deliveryPct).trim() === preset.pct;
                    return (
                      <button
                        key={preset.pct}
                        type="button"
                        onClick={() => setDeliveryPct(preset.pct)}
                        style={{
                          padding: "6px 10px",
                          borderRadius: "6px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: 600,
                          border: `1px solid ${isPresetActive ? "#0047AB" : "#cbd5e1"}`,
                          background: isPresetActive ? "rgba(0, 71, 171, 0.08)" : "#f8fafc",
                          color: isPresetActive ? "#0047AB" : "#475569",
                          cursor: "pointer",
                          fontFamily: "inherit",
                        }}
                      >
                        {preset.label}
                      </button>
                    );
                  })}
                </div>
              </div>
              <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "5px" }}>
                0% for non-delivery (overhead), 100% for delivery, or any split between 0 and 100.
              </div>
            </div>

            {hasCash && (
              <CashTimingVatSection
                vatApplicable={vat}
                cashScheduleMode={cashScheduleMode}
                cashScheduleConfig={cashScheduleConfig}
                effectiveVatPctInput={effectiveVatPctInput}
                fyStartYm={fyStartYm}
                onChangeMode={setCashScheduleMode}
                onChangeConfig={setCashScheduleConfig}
                onChangeEffectiveVatPct={setEffectiveVatPctInput}
              />
            )}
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
              <span>{isSubmitting ? "Saving..." : "Save expense category"}</span>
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
