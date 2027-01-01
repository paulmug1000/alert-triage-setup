import React, { useEffect, useState } from "react";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";

export default function CrmOverrideUnlockModal({
  isOpen,
  crmDisplayName = "CRM",
  jobLabel = "",
  isConfirmed = false,
  zIndex = 10050,
  onCancel,
  onConfirm,
}) {
  const overlayZIndex = Math.max(10050, Number(zIndex) || 10050);
  const [note, setNote] = useState("");

  useEffect(() => {
    if (!isOpen) {
      setNote("");
    }
  }, [isOpen]);

  useModalEscape(Boolean(isOpen), () => onCancel?.(), {
    hasUnsavedChanges: note.trim() !== "",
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));

  if (!isOpen) return null;

  const crmName = crmDisplayName || "CRM";

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: overlayZIndex,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16), boxSizing: "border-box",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && typeof onCancel === "function") {
          onCancel();
        }
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="crm-override-unlock-title"
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          padding: "22px 24px",
          width: "min(92vw, 490px)",
          maxHeight: mobileViewport ? "100%" : "min(86vh, 100%)",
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
              id="crm-override-unlock-title"
              style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: "700", color: "#0f172a" }}
            >
              Unlock CRM-synced job?
            </h3>
            {jobLabel ? (
              <div style={{ marginTop: "3px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#475569", wordBreak: "break-word" }}>
                {jobLabel}
              </div>
            ) : null}
          </div>
        </div>

        <p style={{ margin: "0 0 12px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: "1.5" }}>
          This job is synced with {crmName}. Your manual changes will hold for a 14-day grace period until {crmName} catches up:
        </p>

        <div
          style={{
            background: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: "8px",
            padding: "10px 12px",
            marginBottom: "14px",
            fontSize: "var(--pma-text-sm, 12.5px)",
            color: "#92400e",
            lineHeight: "1.45",
          }}
        >
          <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "5px" }}>
            <li>Keep the project code unchanged so {crmName} sync matching stays intact.</li>
            <li>If {crmName} does not update within 14 days, Pulse will raise an alert to extend or revert the override.</li>
            <li>If {crmName} updates an overridden field to a different value, Pulse automatically resumes sync with {crmName} and notifies you.</li>
            <li>
              {isConfirmed
                ? `Moving a synced job back to pipeline will stay active until ${crmName} catches up or conflicts.`
                : `Forcing a pipeline deal to confirmed protects it in Pulse while ${crmName} catches up.`}
            </li>
          </ul>
        </div>

        <div style={{ marginBottom: "18px" }}>
          <label
            htmlFor="crm-override-note-input"
            style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: "600", color: "#334155", marginBottom: "5px" }}
          >
            Reason or note (optional)
          </label>
          <input
            id="crm-override-note-input"
            type="text"
            maxLength={300}
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="e.g. Client signed variation; awaiting CRM update"
            style={{
              width: "100%",
              padding: "8px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "var(--pma-text-sm, 12.5px)",
              color: "#0f172a",
              boxSizing: "border-box",
              outline: "none",
            }}
          />
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
          <button
            type="button"
            onClick={onCancel}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => onConfirm && onConfirm(note.trim())}
            style={{
              padding: "8px 15px",
              borderRadius: "6px",
              border: "none",
              background: "#d97706",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Unlock job
          </button>
        </div>
      </div>
    </div>
  );
}
