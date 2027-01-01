import React from "react";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";

export default function FleetMatrixUnsavedModal({
  isOpen,
  totalStagedChanges = 0,
  onStay,
  onDiscard,
}) {
  useModalEscape({ isOpen, onClose: onStay, priority: MODAL_ESCAPE_PRIORITY.CONFIRM });
  if (!isOpen) return null;

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        zIndex: 9999,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        padding:
          "calc(20px + env(safe-area-inset-top, 0px)) calc(20px + env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) calc(20px + env(safe-area-inset-left, 0px))",
        boxSizing: "border-box",
      }}
    >
      <div
        style={{
          background: "#FFFFFF",
          borderRadius: "12px",
          border: "1px solid #E2E8F0",
          maxWidth: "460px",
          width: "100%",
          padding: "24px",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15)",
        }}
      >
        <h3 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-xl, 17px)", fontWeight: "700", color: "#0F172A" }}>
          Discard staged matrix changes?
        </h3>
        <p style={{ margin: "0 0 18px", fontSize: "var(--pma-text-base, 13px)", color: "#475569", lineHeight: "1.5" }}>
          You have {totalStagedChanges} unsaved staged {totalStagedChanges === 1 ? "change" : "changes"} in the client settings matrix.
        </p>
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            onClick={onStay}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #CBD5E1",
              background: "#F1F5F9",
              color: "#475569",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Stay here
          </button>
          <button
            type="button"
            onClick={onDiscard}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #FCA5A5",
              background: "#FEF2F2",
              color: "#DC2626",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: "pointer",
            }}
          >
            Discard changes
          </button>
        </div>
      </div>
    </div>
  );
}
