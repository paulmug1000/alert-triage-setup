import React, { useCallback, useEffect, useRef, useState } from "react";
import { registerModalEscapeHost } from "../utils/modalEscapeManager";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import { useMobileVisualViewport } from "../hooks/useMobileVisualViewport";

export default function ModalEscapeHost() {
  const [busyNotice, setBusyNotice] = useState("");
  const [confirmState, setConfirmState] = useState(null);
  const busyTimerRef = useRef(null);
  const keepBtnRef = useRef(null);
  const mobileViewport = useMobileVisualViewport(Boolean(confirmState));

  const dismissConfirm = useCallback(() => {
    setConfirmState(null);
  }, []);

  useModalEscape(Boolean(confirmState), dismissConfirm, {
    priority: MODAL_ESCAPE_PRIORITY.HOST_CONFIRM,
  });

  useEffect(() => {
    return registerModalEscapeHost({
      onShowBusyNotice: (msg) => {
        if (busyTimerRef.current) {
          clearTimeout(busyTimerRef.current);
          busyTimerRef.current = null;
        }
        setBusyNotice(
          msg ||
            "A save is currently in progress. Please wait for it to finish before closing."
        );
        busyTimerRef.current = setTimeout(() => {
          setBusyNotice("");
          busyTimerRef.current = null;
        }, 3200);
      },
      onRequestUnsavedConfirm: (payload) => {
        setConfirmState((prev) => prev || payload);
      },
    });
  }, []);

  useEffect(() => {
    return () => {
      if (busyTimerRef.current) {
        clearTimeout(busyTimerRef.current);
        busyTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    if (!confirmState) return undefined;
    const rafId = window.requestAnimationFrame(() => {
      keepBtnRef.current?.focus();
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [confirmState]);

  const handleDiscard = () => {
    const discardFn = confirmState?.onDiscard;
    setConfirmState(null);
    if (typeof discardFn === "function") {
      discardFn();
    }
  };

  return (
    <>
      {busyNotice && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            top: "16px",
            left: "50%",
            transform: "translateX(-50%)",
            zIndex: 20010,
            maxWidth: "min(92vw, 480px)",
            background: "#0f172a",
            color: "#ffffff",
            borderRadius: "10px",
            padding: "10px 14px",
            boxShadow: "0 12px 32px rgba(15, 23, 42, 0.35)",
            border: "1px solid rgba(255, 255, 255, 0.14)",
            display: "flex",
            alignItems: "center",
            gap: "10px",
            fontSize: "13px",
            fontWeight: 500,
            lineHeight: 1.4,
          }}
        >
          <svg
            width="16"
            height="16"
            viewBox="0 0 24 24"
            fill="none"
            stroke="#fbbf24"
            strokeWidth="2.2"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
            style={{ flexShrink: 0 }}
          >
            <circle cx="12" cy="12" r="10" />
            <polyline points="12 6 12 12 16 14" />
          </svg>
          <span style={{ flex: 1 }}>{busyNotice}</span>
          <button
            type="button"
            onClick={() => setBusyNotice("")}
            aria-label="Dismiss notification"
            style={{
              background: "transparent",
              border: "none",
              color: "#cbd5e1",
              cursor: "pointer",
              padding: "2px 4px",
              fontSize: "14px",
              lineHeight: 1,
              flexShrink: 0,
            }}
          >
            ✕
          </button>
        </div>
      )}

      {confirmState && (
        <div
          style={{
            position: "fixed",
            top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: mobileViewport ? "auto" : 0,
            height: mobileViewport ? `${mobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.58)",
            backdropFilter: "blur(2px)",
            zIndex: 20000,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "16px",
            overscrollBehavior: "contain",
          }}
          onClick={(e) => {
            if (e.target === e.currentTarget) dismissConfirm();
          }}
        >
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="pulse-modal-escape-confirm-title"
            style={{
              background: "#ffffff",
              borderRadius: "12px",
              padding: "22px 24px",
              width: "min(92vw, 440px)",
              maxHeight: mobileViewport ? `${Math.max(240, mobileViewport.height - 32)}px` : "86vh",
              overflowY: "auto",
              WebkitOverflowScrolling: "touch",
              boxShadow: "0 24px 64px rgba(15, 23, 42, 0.32)",
              border: "1px solid #e2e8f0",
            }}
          >
            <div style={{ display: "flex", alignItems: "flex-start", gap: "12px", marginBottom: "16px" }}>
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
                <svg
                  width="18"
                  height="18"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="#d97706"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
                  <line x1="12" y1="9" x2="12" y2="13" />
                  <line x1="12" y1="17" x2="12.01" y2="17" />
                </svg>
              </div>
              <div style={{ flex: 1 }}>
                <h3
                  id="pulse-modal-escape-confirm-title"
                  style={{ margin: 0, fontSize: "15.5px", fontWeight: 700, color: "#0f172a" }}
                >
                  {confirmState.title}
                </h3>
                <p style={{ margin: "6px 0 0", fontSize: "13px", color: "#475569", lineHeight: 1.5 }}>
                  {confirmState.message}
                </p>
              </div>
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                ref={keepBtnRef}
                type="button"
                onClick={dismissConfirm}
                style={{
                  padding: "8px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {confirmState.keepLabel}
              </button>
              <button
                type="button"
                onClick={handleDiscard}
                style={{
                  padding: "8px 15px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {confirmState.discardLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
