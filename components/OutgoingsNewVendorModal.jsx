import React, { useState, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { useAuth } from "../hooks/useAuth";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { normalizeOutgoingMatchName } from "../utils/outgoingFyVisibilityHelpers";

export default function OutgoingsNewVendorModal({
  newVendorData = /** @type {any} */ ({}),
  outgoingsClient,
  categories = [],
  defaultCategoryName = "",
  fyStartYm = "",
  unusedContractors = [],
  onClose,
  onCreated,
}) {
  const auth = /** @type {any} */ (useAuth?.() || {});
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isAdmin = Boolean(!isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);
  const exp = newVendorData?.exp || null;
  const defaultName = (() => {
    if (!exp) return "";
    const raw = exp.vendor || exp.contactName || exp.description || exp.accountName || "";
    return String(raw).split(/[(\[]/)[0].trim();
  })();
  const defaultVatFlag = (() => {
    if (!exp) return "Yes";
    if (exp.vatAmount !== undefined && exp.vatAmount !== null && exp.vatAmount !== "") {
      const parsedVat = parseFloat(String(exp.vatAmount).replace(/[£$€,\s]/g, "")) || 0;
      return parsedVat > 0 ? "Yes" : "No";
    }
    if (exp.vat === "Yes" || exp.vat === "No") return exp.vat;
    return "Yes";
  })();
  const [vendorName, setVendorName] = useState(defaultName);
  const [categoryName, setCategoryName] = useState(newVendorData?.categoryName || defaultCategoryName || "");
  const [vatFlag, setVatFlag] = useState(defaultVatFlag);
  const [invTiming, setInvTiming] = useState("Next");
  const [payTiming, setPayTiming] = useState("Next");
  const [deliveryPct, setDeliveryPct] = useState("100");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const initialNewVendorRef = useRef({
    vendorName: defaultName,
    categoryName: newVendorData?.categoryName || defaultCategoryName || "",
    vatFlag: defaultVatFlag,
    invTiming: "Next",
    payTiming: "Next",
    deliveryPct: "100",
  });

  useModalEscape(true, onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges:
      vendorName !== initialNewVendorRef.current.vendorName ||
      categoryName !== initialNewVendorRef.current.categoryName ||
      vatFlag !== initialNewVendorRef.current.vatFlag ||
      invTiming !== initialNewVendorRef.current.invTiming ||
      payTiming !== initialNewVendorRef.current.payTiming ||
      deliveryPct !== initialNewVendorRef.current.deliveryPct,
  });

  const save = async () => {
    if (isReadOnly) return;
    if (!vendorName.trim()) { setError("Please enter a vendor name"); return; }
    const parsedPct = parseFloat(String(deliveryPct).replace(/%/g, "").trim());
    if (isNaN(parsedPct) || parsedPct < 0 || parsedPct > 100) {
      setError("Delivery % must be between 0 and 100");
      return;
    }
    setError("");
    setSaving(true);
    try {
      const res = await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "create_outgoings_vendor",
          clientId: outgoingsClient?.clientId || "",
          clientName: outgoingsClient?.clientName || outgoingsClient?.name || "",
          vendorName: vendorName.trim(),
          vatFlag, invTiming, payTiming, deliveryPct: parsedPct,
          ...(categories.length > 0 ? { categoryName } : {}),
          ...(fyStartYm ? { fyStartYm } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        const rawErr = data?.error || "Failed to create vendor";
        setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        setSaving(false);
        return;
      }
      
      const createdVendor = data.vendor || {
        sheetRow: data.sheetRow,
        outgoingItemUuid: data.outgoingItemUuid || null,
        name: vendorName.trim(),
        vatFlag,
        invTiming,
        payTiming,
        deliveryPct: `${parsedPct}%`,
        ...(categories.length > 0 ? { categoryName } : {}),
        cells: {}
      };
      if (typeof onCreated === "function") {
        try {
          await onCreated(createdVendor);
        } catch (onCreatedErr) {
          console.warn("onCreated callback warning:", onCreatedErr);
        }
      }
      onClose();
    } catch(e) {
      const rawErr = e.message || "Failed to create vendor";
      setError(isAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      setSaving(false);
    }
  };

  const inputFont = "var(--pma-text-input, 13px)";
  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Create new vendor"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 2000,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{
        background: "#fff",
        borderRadius: "12px",
        width: mobileViewport ? "100%" : "min(92vw, 440px)",
        maxWidth: mobileViewport ? "100%" : "440px",
        maxHeight: mobileViewport ? "100%" : "min(85dvh, 100%)",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
      }}>
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>Create new vendor</h3>
          <button onClick={onClose} style={{ background: "none", border: "none", fontSize: "22px", cursor: "pointer", color: "#999" }}>×</button>
        </div>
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
        {exp && (
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#888", background: "#f8f8f8", borderRadius: "6px", padding: "10px", marginBottom: "16px" }}>
            <strong>Expense to place:</strong> {exp.description || exp.accountName} - £{exp.amount}<br/>
            <span style={{ fontFamily: "monospace", fontSize: "var(--pma-text-2xs, 10px)" }}>{exp.appId}</span>
          </div>
        )}
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Vendor name *</label>
            <input type="text" value={vendorName} onChange={e => setVendorName(e.target.value)} autoFocus
              style={{ width: "100%", padding: "9px 11px", border: "1px solid #ddd", borderRadius: "6px", fontSize: inputFont, boxSizing: "border-box" }} />
            {unusedContractors.length > 0 && (() => {
              const qNorm = normalizeOutgoingMatchName(vendorName);
              const suggestions = (qNorm
                ? unusedContractors.filter((c) => normalizeOutgoingMatchName(c?.name).includes(qNorm))
                : unusedContractors
              ).slice(0, 6);
              if (suggestions.length === 0) return null;
              return (
                <div style={{ marginTop: "8px", display: "flex", flexWrap: "wrap", gap: "5px", alignItems: "center" }}>
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600 }}>Reuse existing vendor:</span>
                  {suggestions.map((c) => (
                    <button
                      key={c.outgoingItemUuid || c.sheetRow || c.name}
                      type="button"
                      onClick={() => {
                        setVendorName(c.name || "");
                        if (c.vatFlag === "Yes" || c.vatFlag === "No") setVatFlag(c.vatFlag);
                        if (c.invTiming === "Curr" || c.invTiming === "Next") setInvTiming(c.invTiming);
                        if (c.payTiming === "Curr" || c.payTiming === "Next") setPayTiming(c.payTiming);
                        if (c.deliveryPct !== undefined && c.deliveryPct !== null && c.deliveryPct !== "") {
                          const num = parseFloat(String(c.deliveryPct).replace(/%/g, ""));
                          if (Number.isFinite(num)) setDeliveryPct(String(num));
                        }
                        if (c.categoryName) setCategoryName(c.categoryName);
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
                      title={`Select existing vendor "${c.name}"`}
                    >
                      {c.name}
                    </button>
                  ))}
                </div>
              );
            })()}
          </div>
          {categories.length > 0 && (
            <div>
              <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Category</label>
              <select
                value={categoryName}
                onChange={(e) => setCategoryName(e.target.value)}
                style={{ width: "100%", padding: "8px", border: "1px solid #ddd", borderRadius: "6px", fontSize: inputFont, background: "#fff", boxSizing: "border-box" }}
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
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666", display: "block", marginBottom: "3px" }}>VAT?</label>
              <select value={vatFlag} onChange={e => setVatFlag(e.target.value)}
                style={{ width: "100%", padding: "7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: inputFont }}>
                <option>Yes</option><option>No</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666", display: "block", marginBottom: "3px" }}>Delivery %</label>
              <input type="number" min="0" max="100" value={deliveryPct} onChange={e => setDeliveryPct(e.target.value)}
                style={{ width: "100%", padding: "7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: inputFont, boxSizing: "border-box" }} />
            </div>
          </div>
          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666", display: "block", marginBottom: "3px" }}>Inv timing</label>
              <select value={invTiming} onChange={e => setInvTiming(e.target.value)}
                style={{ width: "100%", padding: "7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: inputFont }}>
                <option>Next</option><option>Curr</option>
              </select>
            </div>
            <div>
              <label style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#666", display: "block", marginBottom: "3px" }}>Pay timing</label>
              <select value={payTiming} onChange={e => setPayTiming(e.target.value)}
                style={{ width: "100%", padding: "7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: inputFont }}>
                <option>Next</option><option>Curr</option>
              </select>
            </div>
          </div>
          {error && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#d32f2f", background: "#fff5f5", padding: "8px", borderRadius: "4px" }}>{error}</div>}
        </div>
        <p style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#999", margin: "12px 0 0" }}>
          {exp
            ? (isAdmin
              ? "A new vendor will be added to the Contractors section of Outgoings. You can then allocate the expense to the appropriate month."
              : "A vendor will be added to Contractors. You can then allocate the expense to the appropriate month.")
            : (isAdmin
              ? "A new vendor will be added to the Contractors section of Outgoings."
              : "A vendor will be added to Contractors.")}
        </p>
        </div>
        <div style={{
          display: "flex",
          gap: "8px",
          padding: mobileViewport ? "12px 16px" : "14px 24px 20px",
          borderTop: "1px solid #f1f5f9",
          background: "#fff",
          justifyContent: "flex-end",
          flexShrink: 0,
        }}>
          <button onClick={onClose} disabled={saving}
            style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "var(--pma-text-base, 13px)" }}>Cancel</button>
          <button onClick={save} disabled={saving || !vendorName.trim()}
            style={{ padding: "8px 22px", background: saving || !vendorName.trim() ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: saving ? "default" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px" }}>
            {saving ? <><Spinner size={12} color="#fff" /> Creating...</> : "Create vendor"}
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