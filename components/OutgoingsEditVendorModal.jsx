import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import ContractorCommitmentsPanel from "./outgoings/ContractorCommitmentsPanel";
import { useAuth } from "../hooks/useAuth";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";

export default function OutgoingsEditVendorModal({
  contractor,
  outgoingsClient,
  clientId = null,
  outgoingItemUuid = null,
  categories = [],
  surface = "pma",
  isReadOnly = false,
  user: userProp = null,
  currencySymbol = "£",
  showCommitments = true,
  onClose,
  onUpdated
}) {
  const auth = useAuth();
  const user = userProp || auth?.user || null;
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const effectiveReadOnly = Boolean(isReadOnly || user?.isReadOnly);
  const [vendorName, setVendorName] = useState(contractor?.name || "");
  const [categoryName, setCategoryName] = useState(contractor?.categoryName || "");
  const [vatFlag, setVatFlag] = useState(
    String(contractor?.vatFlag || "").toLowerCase().startsWith("n") ? "No" : "Yes"
  );
  const [invTiming, setInvTiming] = useState(
    String(contractor?.invTiming || "").toLowerCase().startsWith("cur") ? "Curr" : "Next"
  );
  const [payTiming, setPayTiming] = useState(
    String(contractor?.payTiming || "").toLowerCase().startsWith("cur") ? "Curr" : "Next"
  );
  const [deliveryPct, setDeliveryPct] = useState(() => {
    const raw = String(contractor?.deliveryPct || "100").replace(/%/g, "").trim();
    const parsed = parseFloat(raw);
    return Number.isFinite(parsed) ? String(parsed) : "100";
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const mobileViewport = useMobileVisualViewport(Boolean(contractor));
  const bodyRef = useRef(null);

  const initialVendorRef = useRef({
    vendorName: contractor?.name || "",
    categoryName: contractor?.categoryName || "",
    vatFlag: String(contractor?.vatFlag || "").toLowerCase().startsWith("n") ? "No" : "Yes",
    invTiming: String(contractor?.invTiming || "").toLowerCase().startsWith("cur") ? "Curr" : "Next",
    payTiming: String(contractor?.payTiming || "").toLowerCase().startsWith("cur") ? "Curr" : "Next",
    deliveryPct: (() => {
      const raw = String(contractor?.deliveryPct || "100").replace(/%/g, "").trim();
      const parsed = parseFloat(raw);
      return Number.isFinite(parsed) ? String(parsed) : "100";
    })(),
  });

  const isDirty = Boolean(
    !effectiveReadOnly &&
      contractor &&
      (vendorName !== initialVendorRef.current.vendorName ||
        categoryName !== initialVendorRef.current.categoryName ||
        vatFlag !== initialVendorRef.current.vatFlag ||
        invTiming !== initialVendorRef.current.invTiming ||
        payTiming !== initialVendorRef.current.payTiming ||
        deliveryPct !== initialVendorRef.current.deliveryPct)
  );

  useModalEscape(Boolean(contractor), onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: isDirty,
  });

  if (!contractor) return null;

  const handleSave = async (e) => {
    e?.preventDefault();
    if (effectiveReadOnly) return;
    const cleanName = vendorName.trim();
    if (!cleanName) {
      setError("Please enter a contractor name");
      return;
    }

    const pctNum = parseFloat(deliveryPct);
    if (isNaN(pctNum) || pctNum < 0 || pctNum > 100) {
      setError("Delivery % must be between 0 and 100");
      return;
    }

    setSaving(true);
    setError("");

    const resolvedClientId = clientId || outgoingsClient?.clientId || null;
    const resolvedItemUuid = outgoingItemUuid || contractor?.outgoingItemUuid || null;
    const targetEndpoint = surface === "portal" ? "/api/portal/update-outgoing-vendor" : "/api/triage";

    try {
      const res = await fetch(targetEndpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...(surface === "portal" ? {} : { action: "update_outgoings_vendor" }),
          ...(resolvedClientId ? { clientId: resolvedClientId } : {}),
          clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
          ...(contractor.sheetRow ? { sheetRow: contractor.sheetRow } : {}),
          ...(resolvedItemUuid ? { outgoingItemUuid: resolvedItemUuid } : {}),
          vendorName: cleanName,
          vatFlag,
          invTiming,
          payTiming,
          deliveryPct: pctNum,
          ...(categories.length > 0 ? { categoryName } : {}),
        }),
      });

      const data = await res.json();
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to update contractor";
        setError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setSaving(false);
        return;
      }

      const updatedVendor = data.vendor || {
        ...(contractor.sheetRow ? { sheetRow: contractor.sheetRow } : {}),
        ...(resolvedItemUuid ? { outgoingItemUuid: resolvedItemUuid } : {}),
        name: cleanName,
        vatFlag,
        invTiming,
        payTiming,
        deliveryPct: `${pctNum}%`,
        ...(categories.length > 0 ? { categoryName } : {}),
      };

      if (typeof onUpdated === "function") {
        try {
          await onUpdated(updatedVendor);
        } catch (callbackErr) {
          console.warn("onUpdated callback error:", callbackErr);
        }
      }

      onClose();
    } catch (err) {
      console.error("Failed to update contractor:", err);
      const rawErr = err.message || "Failed to save contractor details";
      setError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setSaving(false);
    }
  };

  const inputFont = "13px";
  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Edit contractor"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        zIndex: 2500,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => { if (!saving) onClose(); }}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(15, 23, 42, 0.5)",
          backdropFilter: "blur(2px)",
          WebkitBackdropFilter: "blur(2px)",
          zIndex: 0,
        }}
      />
      <div
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 460px)",
          maxWidth: mobileViewport ? "100%" : "460px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 50px rgba(0, 0, 0, 0.25)",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        {/* Header */}
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
            borderBottom: "1px solid #f1f5f9",
            flexShrink: 0,
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: "700", color: "#1e293b" }}>
              Edit contractor
            </h3>
            <p style={{ margin: "2px 0 0", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
              Update details and timings for this contractor
            </p>
          </div>
          <button
            type="button"
            onClick={onClose}
            disabled={saving}
            style={{
              background: "none",
              border: "none",
              fontSize: "22px",
              cursor: saving ? "default" : "pointer",
              color: "#94a3b8",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        </div>

        {/* Form */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            overscrollBehavior: "contain",
          }}
        >
        <form id="outgoings-edit-vendor-form" onSubmit={handleSave} style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
              Contractor name *
            </label>
            <input
              type="text"
              value={vendorName}
              onChange={(e) => setVendorName(e.target.value)}
              disabled={effectiveReadOnly || saving}
              required
              style={{
                width: "100%",
                padding: "8px 11px",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: inputFont,
                boxSizing: "border-box",
                outline: "none",
              }}
            />
          </div>

          {categories.length > 0 && (
            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
                Category
              </label>
              <select
                value={categoryName}
                onChange={(e) => setCategoryName(e.target.value)}
                disabled={effectiveReadOnly || saving}
                style={{
                  width: "100%",
                  padding: "8px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: inputFont,
                  background: "#ffffff",
                  boxSizing: "border-box",
                }}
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

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
                VAT registered?
              </label>
              <select
                value={vatFlag}
                onChange={(e) => setVatFlag(e.target.value)}
                disabled={effectiveReadOnly || saving}
                style={{
                  width: "100%",
                  padding: "8px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: inputFont,
                  background: "#ffffff",
                  boxSizing: "border-box",
                }}
              >
                <option value="Yes">Yes</option>
                <option value="No">No</option>
              </select>
            </div>

            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
                Delivery %
              </label>
              <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
                <input
                  type="number"
                  min="0"
                  max="100"
                  step="1"
                  value={deliveryPct}
                  onChange={(e) => setDeliveryPct(e.target.value)}
                  disabled={effectiveReadOnly || saving}
                  style={{
                    width: "100%",
                    padding: "8px 24px 8px 11px",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: inputFont,
                    boxSizing: "border-box",
                  }}
                />
                <span style={{ position: "absolute", right: "10px", fontSize: "var(--pma-text-sm, 12px)", color: "#94a3b8" }}>
                  %
                </span>
              </div>
            </div>
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
                Invoice month
              </label>
              <select
                value={invTiming}
                onChange={(e) => setInvTiming(e.target.value)}
                disabled={effectiveReadOnly || saving}
                style={{
                  width: "100%",
                  padding: "8px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: inputFont,
                  background: "#ffffff",
                  boxSizing: "border-box",
                }}
              >
                <option value="Next">Next month</option>
                <option value="Curr">Current month</option>
              </select>
            </div>

            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#475569", display: "block", marginBottom: "4px" }}>
                Payment month
              </label>
              <select
                value={payTiming}
                onChange={(e) => setPayTiming(e.target.value)}
                disabled={effectiveReadOnly || saving}
                style={{
                  width: "100%",
                  padding: "8px",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: inputFont,
                  background: "#ffffff",
                  boxSizing: "border-box",
                }}
              >
                <option value="Next">Next month</option>
                <option value="Curr">Current month</option>
              </select>
            </div>
          </div>

          {error && (
            <div
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#b91c1c",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                padding: "8px 12px",
                borderRadius: "6px",
              }}
            >
              {error}
            </div>
          )}
        </form>
        {showCommitments && (outgoingItemUuid || contractor?.outgoingItemUuid) && (
          <div style={{ marginTop: "14px" }}>
            <ContractorCommitmentsPanel
              clientId={clientId || outgoingsClient?.clientId || ""}
              clientName={outgoingsClient?.clientName || ""}
              outgoingItemId={outgoingItemUuid || contractor?.outgoingItemUuid}
              contractorName={vendorName || contractor?.name || ""}
              currencySymbol={currencySymbol || "£"}
              isReadOnly={effectiveReadOnly}
              canManage={!effectiveReadOnly}
              onMutated={() => onUpdated?.(null)}
            />
          </div>
        )}
        </div>

          <div style={{
            display: "flex",
            gap: "10px",
            padding: mobileViewport ? "12px 16px" : "14px 24px 20px",
            borderTop: "1px solid #f1f5f9",
            background: "#ffffff",
            justifyContent: "flex-end",
            flexShrink: 0,
          }}>
            <button
              type="button"
              onClick={onClose}
              disabled={saving}
              style={{
                padding: "8px 16px",
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: saving ? "default" : "pointer",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "500",
                color: "#475569",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              form="outgoings-edit-vendor-form"
              disabled={effectiveReadOnly || saving || !vendorName.trim()}
              style={{
                padding: "8px 20px",
                background: effectiveReadOnly || saving || !vendorName.trim() ? "#94a3b8" : "#2563eb",
                color: "#ffffff",
                border: "none",
                borderRadius: "6px",
                cursor: effectiveReadOnly || saving || !vendorName.trim() ? "default" : "pointer",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: "600",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving ? (
                <>
                  <Spinner size={12} color="#ffffff" /> Saving...
                </>
              ) : (
                "Save changes"
              )}
            </button>
          </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
