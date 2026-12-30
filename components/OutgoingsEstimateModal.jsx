import React, { useState, useRef, useEffect } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";
import { toSheetDateFormat, toInputDateFormat, isValidCalendarIsoDate, sanitizeSpreadsheetTerms, MIN_INPUT_DATE, MAX_INPUT_DATE } from "../utils/helpers";
import { useAuth } from "../hooks/useAuth";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const fmtMonthLabel = (labelOrIso) => {
  if (!labelOrIso) return "";
  const isoMatch = String(labelOrIso).match(/^(\d{4})-(\d{2})/);
  if (isoMatch) {
    const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, 1);
    return d.toLocaleString("en-GB", { month: "short", year: "2-digit" });
  }
  return String(labelOrIso).slice(0, 7);
};

function getMonthDetails(monthObj) {
  if (monthObj?.isoMonth) {
    const match = String(monthObj.isoMonth).match(/^(\d{4})-(\d{2})/);
    if (match) {
      const year = parseInt(match[1], 10);
      const monthIdx = parseInt(match[2], 10) - 1;
      const dateStr = `${MONTH_NAMES[monthIdx]}-${String(year).slice(-2)}`;
      return { baseDate: new Date(year, monthIdx, 1), dateStr };
    }
  }
  if (monthObj?.dateObj) {
    const d = new Date(monthObj.dateObj);
    if (!isNaN(d.getTime())) {
      const dateStr = `${MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
      return { baseDate: new Date(d.getFullYear(), d.getMonth(), 1), dateStr };
    }
  }
  const now = new Date();
  const dateStr = `${MONTH_NAMES[now.getMonth()]}-${String(now.getFullYear()).slice(-2)}`;
  return { baseDate: new Date(now.getFullYear(), now.getMonth(), 1), dateStr };
}

function computeTargetDate(baseDate, timingStr, dayOfMonth) {
  const d = new Date(baseDate.getFullYear(), baseDate.getMonth(), 1);
  if (String(timingStr || "").trim().toLowerCase().includes("next")) {
    d.setMonth(d.getMonth() + 1);
  }
  d.setDate(dayOfMonth);
  return `${d.getDate()}-${MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
}

function generatePlaceholderId(contractorName, dateStr) {
  const cleanName = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
}

function CalendarIcon({ size = 15, color = "#64748b" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginLeft: "6px" }}>
      <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
      <line x1="16" y1="2" x2="16" y2="6" />
      <line x1="8" y1="2" x2="8" y2="6" />
      <line x1="3" y1="10" x2="21" y2="10" />
    </svg>
  );
}

function CalendarDatePicker({ value, onChange, placeholder = "Select date" }) {
  const displayVal = value ? toSheetDateFormat(value) : "";
  const isoVal = value ? toInputDateFormat(value) : "";
  const inputRef = useRef(null);

  return (
    <div
      onClick={() => {
        try {
          inputRef.current?.showPicker?.();
        } catch {
          inputRef.current?.focus();
        }
      }}
      style={{
        position: "relative",
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        width: "100%",
        padding: "7px 10px",
        border: "1px solid #ddd",
        borderRadius: "6px",
        fontSize: "var(--pma-text-md, 14px)",
        backgroundColor: "#ffffff",
        boxSizing: "border-box",
        cursor: "pointer",
        minHeight: "38px",
      }}
    >
      <span style={{ color: displayVal ? "#0f172a" : "#94a3b8", fontWeight: displayVal ? "500" : "400" }}>
        {displayVal || placeholder}
      </span>
      <CalendarIcon size={14} color="#64748b" />
      <input
        ref={inputRef}
        type="date"
        min={MIN_INPUT_DATE}
        max={MAX_INPUT_DATE}
        value={isoVal}
        onChange={(e) => {
          const raw = e.target.value;
          if (raw === "" && e.target.validity?.badInput) return;
          if (raw && !isValidCalendarIsoDate(raw)) return;
          onChange(raw ? toSheetDateFormat(raw) : "");
        }}
        style={{
          position: "absolute",
          inset: 0,
          width: "100%",
          height: "100%",
          opacity: 0,
          cursor: "pointer",
        }}
      />
    </div>
  );
}

export default function OutgoingsEstimateModal({ estimateData, outgoingsData, updateCell, onClose, currencySymbol = "£" }) {
  const auth = /** @type {any} */ (useAuth?.() || {});
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const isAdmin = Boolean(!isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const effectiveCurrencySymbol = currencySymbol || outgoingsData?.currencySymbol || "£";
  const { contractor } = estimateData;
  const mobileViewport = useMobileVisualViewport(true);
  const bodyRef = useRef(null);
  const [amount, setAmount] = useState("");
  const defaultIdx = outgoingsData ? Math.max(0, outgoingsData.months.findIndex(m => m.colLetter === estimateData.colLetter)) : 0;
  const [selectedMonthIdx, setSelectedMonthIdx] = useState(defaultIdx);
  const selectedMonth = outgoingsData?.months?.[selectedMonthIdx];

  const { baseDate, dateStr } = getMonthDetails(selectedMonth);
  const defaultPayDate = computeTargetDate(baseDate, contractor?.payTiming, 28);
  const defaultRecDate = computeTargetDate(baseDate, contractor?.invTiming, 5);

  const [payDate, setPayDate] = useState(defaultPayDate);
  const [desc, setDesc] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  useModalEscape(true, onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges:
      amount !== "" ||
      desc !== "" ||
      selectedMonthIdx !== defaultIdx ||
      payDate !== defaultPayDate,
  });

  useEffect(() => {
    if (selectedMonth) {
      const details = getMonthDetails(selectedMonth);
      setPayDate(computeTargetDate(details.baseDate, contractor?.payTiming, 28));
    }
  }, [selectedMonth, contractor?.payTiming]);

  const parsedAmountValue = parseFloat(String(amount ?? "").replace(/[£$€,\s]/g, ""));
  const isValidPositiveAmount = Number.isFinite(parsedAmountValue) && parsedAmountValue > 0;

  const save = async () => {
    if (isReadOnly) return;
    if (!selectedMonth || !isValidPositiveAmount) {
      setSaveError("Please enter an amount greater than 0.");
      return;
    }
    setSaving(true);
    setSaveError("");
    try {
      const manualId = generatePlaceholderId(contractor?.name, dateStr);
      const existing = (contractor.cells?.[selectedMonth.colLetter]?.blocks || []).filter(b => !String(b?.appId || "").startsWith("UNRECON-GAP"));
      const ok = await updateCell(contractor, selectedMonth.colLetter, [...existing, {
        appId: manualId,
        amount: parsedAmountValue,
        status: "",
        recDate: defaultRecDate,
        payDate: payDate || defaultPayDate,
        description: desc.trim() || `${contractor.name} expense`,
      }]);
      if (ok === false) {
        setSaveError("Failed to save estimate. Please try again.");
        return;
      }
      onClose();
    } catch (err) {
      const msg = err?.message || "Failed to save estimate. Please try again.";
      setSaveError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const inputFont = "var(--pma-text-input, 13px)";
  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="Add estimate"
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(0,0,0,0.5)",
        zIndex: 1050,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
      onClick={e => { if (e.target === e.currentTarget && !saving) onClose(); }}>
      <div
        className="outgoings-estimate-modal-card"
        style={{
          background: "#fff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "min(92vw, 440px)",
          maxWidth: mobileViewport ? "100%" : "440px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          boxShadow: "0 20px 60px rgba(0,0,0,0.3)",
        }}
      >
        <div style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          padding: mobileViewport ? "14px 16px 12px" : "20px 24px 14px",
          borderBottom: "1px solid #f1f5f9",
          flexShrink: 0,
        }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: "700" }}>Add estimate</h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", marginTop: "2px" }}>{contractor.name}</div>
          </div>
          <button onClick={() => { if (!saving) onClose(); }} disabled={saving} style={{ background: "none", border: "none", fontSize: "22px", cursor: saving ? "not-allowed" : "pointer", color: "#999" }}>×</button>
        </div>
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            padding: mobileViewport ? "14px 16px" : "16px 24px",
            display: "flex",
            flexDirection: "column",
            gap: "12px",
            overscrollBehavior: "contain",
          }}
        >
          {saveError && (
            <div style={{ padding: "8px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600" }}>
              {saveError}
            </div>
          )}
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Month *</label>
            <select value={selectedMonthIdx} onChange={e => setSelectedMonthIdx(parseInt(e.target.value, 10))}
              style={{ width: "100%", padding: "9px 11px", border: "1px solid #ddd", borderRadius: "6px", fontSize: inputFont }}>
              {(outgoingsData?.months || []).map((m, idx) => <option key={m.colLetter} value={idx}>{fmtMonthLabel(m.isoMonth || m.label)}</option>)}
            </select>
          </div>
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Amount ({effectiveCurrencySymbol}) *</label>
            <input type="number" step="0.01" min="0.01" value={amount} onChange={e => { setAmount(e.target.value); setSaveError(""); }} placeholder="0.00" autoFocus
              style={{ width: "100%", padding: "9px 11px", border: "1px solid #ddd", borderRadius: "6px", fontSize: inputFont, boxSizing: "border-box" }} />
          </div>
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Expected pay date</label>
            <CalendarDatePicker value={payDate} onChange={val => setPayDate(val)} placeholder="Select pay date" />
          </div>
          <div>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#666", display: "block", marginBottom: "4px" }}>Description</label>
            <input type="text" value={desc} onChange={e => setDesc(e.target.value)} placeholder={`e.g. ${contractor.name} expense`}
              style={{ width: "100%", padding: "9px 11px", border: "1px solid #ddd", borderRadius: "6px", fontSize: inputFont, boxSizing: "border-box" }} />
          </div>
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
          <button onClick={() => { if (!saving) onClose(); }} disabled={saving}
            style={{ padding: "8px 16px", background: "#f5f5f5", border: "1px solid #ddd", borderRadius: "6px", cursor: saving ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)" }}>Cancel</button>
          <button onClick={save} disabled={!isValidPositiveAmount || !selectedMonth || saving}
            style={{ padding: "8px 22px", background: (!isValidPositiveAmount || !selectedMonth || saving) ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: (!isValidPositiveAmount || !selectedMonth || saving) ? "not-allowed" : "pointer", fontSize: "var(--pma-text-base, 13px)", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px" }}>
            {saving ? <><Spinner size={12} color="#fff" /> Adding...</> : "Add estimate"}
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