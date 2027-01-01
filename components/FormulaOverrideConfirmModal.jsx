import React from "react";
import Spinner from "./Spinner";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";

export default function FormulaOverrideConfirmModal({
  isOpen,
  conflicts = [],
  message = "",
  isAdmin = false,
  saving = false,
  zIndex = 10050,
  onCancel,
  onConfirm,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  useModalEscape(Boolean(isOpen), () => onCancel?.(), {
    isSaving: Boolean(saving),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  if (!isOpen) return null;

  const list = Array.isArray(conflicts) ? conflicts : [];
  const isPlural = list.length > 1;

  const title = isAdmin
    ? (isPlural ? "Overwrite Google Sheet formulas?" : "Overwrite Google Sheet formula?")
    : (isPlural ? "Overwrite automatic calculations?" : "Overwrite automatic calculation?");

  const description = isAdmin
    ? (isPlural
      ? "The fields below are currently populated by formulas in the Google Sheet. Overwriting them will replace those formulas with static values and stop them updating automatically."
      : "This field is currently populated by a formula in the Google Sheet. Overwriting it will replace that formula with a static value and stop it updating automatically.")
    : (isPlural
      ? "Saving manual values will replace the automatic calculations for the fields below so they no longer update automatically."
      : "Saving a manual value will replace the automatic calculation for the field below so it no longer updates automatically.");

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: overlayZIndex,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !saving && typeof onCancel === "function") {
          onCancel();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="formula-override-modal-title"
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          padding: "22px 24px",
          width: "min(92vw, 480px)",
          maxHeight: "min(86vh, 100%)",
          overflowY: "auto",
          boxShadow: "0 20px 60px rgba(15, 23, 42, 0.3)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", alignItems: "flex-start", gap: "12px", marginBottom: "12px" }}>
          <div
            style={{
              width: "34px",
              height: "34px",
              borderRadius: "8px",
              background: "#fef3c7",
              border: "1px solid #fde68a",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              flexShrink: 0,
            }}
          >
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#d97706" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
              <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
              <line x1="12" y1="9" x2="12" y2="13" />
              <line x1="12" y1="17" x2="12.01" y2="17" />
            </svg>
          </div>
          <div style={{ flex: 1 }}>
            <h3
              id="formula-override-modal-title"
              style={{ margin: 0, fontSize: "15.5px", fontWeight: "700", color: "#0f172a" }}
            >
              {title}
            </h3>
            <p style={{ margin: "6px 0 0", fontSize: "13px", color: "#475569", lineHeight: "1.5" }}>
              {description}
            </p>
          </div>
        </div>

        {list.length > 0 ? (
          <div
            style={{
              background: "#f8fafc",
              border: "1px solid #e2e8f0",
              borderRadius: "8px",
              padding: "10px 12px",
              marginBottom: "16px",
              display: "flex",
              flexDirection: "column",
              gap: "8px",
            }}
          >
            {list.map((c, idx) => (
              <div
                key={`${c.fieldName || "field"}-${idx}`}
                style={{
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                  paddingBottom: idx < list.length - 1 ? "8px" : 0,
                  borderBottom: idx < list.length - 1 ? "1px solid #e2e8f0" : "none",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "13px", fontWeight: "600", color: "#1e293b" }}>
                    {c.fieldName || "Field"}
                    {isAdmin && c.cellRef ? (
                      <span style={{ marginLeft: "6px", fontSize: "11.5px", fontWeight: "500", color: "#64748b" }}>
                        ({c.cellRef})
                      </span>
                    ) : null}
                  </span>
                  {c.isExternalOrCustomTab && (
                    <span
                      style={{
                        fontSize: "10.5px",
                        fontWeight: "600",
                        padding: "1px 7px",
                        borderRadius: "999px",
                        background: "#fffbeb",
                        color: "#b45309",
                        border: "1px solid #fde68a",
                      }}
                    >
                      {isAdmin ? "Linked to another tab" : "Linked data source"}
                    </span>
                  )}
                </div>
                {isAdmin && c.formula && (
                  <code
                    style={{
                      display: "inline-block",
                      fontSize: "11.5px",
                      fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
                      background: "#ffffff",
                      color: "#334155",
                      border: "1px solid #cbd5e1",
                      borderRadius: "4px",
                      padding: "3px 7px",
                      wordBreak: "break-all",
                    }}
                  >
                    {c.formula}
                  </code>
                )}
              </div>
            ))}
          </div>
        ) : message ? (
          <div
            style={{
              background: "#fffbeb",
              border: "1px solid #fde68a",
              borderRadius: "8px",
              padding: "10px 12px",
              marginBottom: "16px",
              fontSize: "12.5px",
              color: "#92400e",
              lineHeight: "1.45",
            }}
          >
            {isAdmin ? message : sanitizeSpreadsheetTerms(message)}
          </div>
        ) : null}

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onCancel}
            disabled={saving}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "13px",
              fontWeight: "600",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={onConfirm}
            disabled={saving}
            style={{
              padding: "8px 15px",
              borderRadius: "6px",
              border: "none",
              background: "#d97706",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: "600",
              cursor: saving ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              opacity: saving ? 0.75 : 1,
            }}
          >
            {saving && <Spinner size={12} color="#ffffff" />}
            {isAdmin ? "Overwrite formula and save" : "Overwrite and save"}
          </button>
        </div>
      </div>
    </div>
  );
}
