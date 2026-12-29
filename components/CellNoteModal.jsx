import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "./Spinner";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../hooks/useMobileVisualViewport";
import { useModalEscape } from "../hooks/useModalEscape";

/**
 * CellNoteModal
 * Modal popover for creating, reading, and editing Google Sheet cell notes directly.
 */
export default function CellNoteModal({
  isOpen,
  title = "Note",
  subtitle = "",
  initialNote = "",
  readOnly = false,
  onSave = undefined,
  onDelete = undefined,
  onClose = undefined,
}) {
  const [noteValue, setNoteValue] = useState(initialNote || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen));
  const bodyRef = useRef(null);

  useEffect(() => {
    if (isOpen) {
      setNoteValue(initialNote || "");
      setError(null);
      setSaving(false);
    }
  }, [isOpen, initialNote]);

  useModalEscape(Boolean(isOpen), onClose, {
    isSaving: Boolean(saving),
    hasUnsavedChanges: !readOnly && noteValue !== (initialNote || ""),
  });

  if (!isOpen) return null;

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      await onSave(noteValue.trim());
      onClose();
    } catch (err) {
      setError(err.message || "Failed to save note");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    setSaving(true);
    setError(null);
    try {
      if (onDelete) {
        await onDelete();
      } else {
        await onSave("");
      }
      onClose();
    } catch (err) {
      setError(err.message || "Failed to remove note");
    } finally {
      setSaving(false);
    }
  };

  const modalContent = (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title || "Note"}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
        zIndex: 9999,
      }}
    >
      <div
        aria-hidden="true"
        onClick={() => {
          if (!saving) onClose();
        }}
        style={{
          position: "absolute",
          inset: 0,
          background: "rgba(15, 23, 42, 0.45)",
          backdropFilter: "blur(2px)",
          WebkitBackdropFilter: "blur(2px)",
          zIndex: 0,
        }}
      />
      <div
        className="cell-note-modal-card"
        style={{
          position: "relative",
          zIndex: 1,
          background: "#ffffff",
          borderRadius: "12px",
          width: mobileViewport ? "100%" : "90%",
          maxWidth: mobileViewport ? "100%" : "460px",
          maxHeight: mobileViewport ? "100%" : "min(88dvh, calc(100vh - 32px))",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.15), 0 10px 10px -5px rgba(0, 0, 0, 0.08)",
          border: "1px solid #cbd5e1",
          overflow: "hidden",
          animation: "fadeIn 0.15s ease-out",
        }}
      >
        {/* Header */}
        <div
          style={{
            padding: mobileViewport ? "12px 16px" : "14px 18px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div>
            <div style={{ fontSize: "var(--pma-text-md, 14px)", fontWeight: 700, color: "#0f172a" }}>{title}</div>
            {subtitle && <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>{subtitle}</div>}
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              background: "none",
              border: "none",
              fontSize: "var(--pma-text-xl, 18px)",
              color: "#94a3b8",
              cursor: "pointer",
              padding: "4px",
              lineHeight: 1,
            }}
          >
            ✕
          </button>
        </div>

        {/* Body */}
        <div
          ref={bodyRef}
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, bodyRef.current)}
          style={{ padding: mobileViewport ? "14px 16px" : "18px", flex: 1, minHeight: 0, overflowY: "auto", overscrollBehavior: "contain" }}
        >
          {error && (
            <div
              style={{
                marginBottom: "12px",
                padding: "8px 12px",
                borderRadius: "6px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#991b1b",
                fontSize: "var(--pma-text-sm, 12px)",
              }}
            >
              {error}
            </div>
          )}

          <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "6px" }}>
            Note content
          </label>
          <textarea
            autoFocus={!readOnly}
            rows={5}
            value={noteValue}
            onChange={(e) => setNoteValue(e.target.value)}
            placeholder={readOnly ? "No note" : "Type your note here..."}
            disabled={saving || readOnly}
            style={{
              width: "100%",
              padding: "10px 12px",
              fontSize: "var(--pma-text-input, 13px)",
              lineHeight: "1.5",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              background: readOnly ? "#f8fafc" : "#ffffff",
              outline: "none",
              boxSizing: "border-box",
              fontFamily: "inherit",
              resize: "vertical",
            }}
          />
        </div>

        {/* Footer */}
        <div
          style={{
            padding: mobileViewport ? "10px 16px" : "12px 18px",
            borderTop: "1px solid #e2e8f0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            background: "#f8fafc",
            flexShrink: 0,
          }}
        >
          <div>
            {!readOnly && initialNote && (
              <button
                type="button"
                disabled={saving}
                onClick={handleDelete}
                style={{
                  padding: "6px 12px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  color: "#dc2626",
                  background: "#fee2e2",
                  border: "1px solid #fca5a5",
                  borderRadius: "6px",
                  cursor: saving ? "not-allowed" : "pointer",
                }}
              >
                Delete note
              </button>
            )}
          </div>

          <div style={{ display: "flex", gap: "8px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={onClose}
              style={{
                padding: "7px 14px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                color: "#475569",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              {readOnly ? "Close" : "Cancel"}
            </button>
            {!readOnly && (
              <button
                type="button"
                disabled={saving}
                onClick={handleSave}
                style={{
                  padding: "7px 16px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 700,
                  color: "#ffffff",
                  background: "#0047AB",
                  border: "none",
                  borderRadius: "6px",
                  cursor: saving ? "not-allowed" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving && <Spinner size={12} color="#ffffff" />}
                <span>Save note</span>
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );

  if (typeof document !== "undefined") {
    return createPortal(modalContent, document.body);
  }
  return modalContent;
}
