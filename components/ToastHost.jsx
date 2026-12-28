import React, { useEffect, useState, useSyncExternalStore } from "react";
import Spinner from "./Spinner";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useMobileVisualViewport } from "../hooks/useMobileVisualViewport";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";
import {
  subscribeToasts,
  getToastSnapshot,
  getServerToastSnapshot,
  dismissToast,
  pauseAllToasts,
  resumeAllToasts,
  setToastBottomOffset,
} from "../utils/toastManager";

const TOAST_THEMES = {
  success: {
    bg: "#f0fdf4",
    border: "#86efac",
    accent: "#16a34a",
    text: "#166534",
    actionBorder: "#16a34a",
    actionText: "#15803d",
  },
  error: {
    bg: "#fef2f2",
    border: "#fca5a5",
    accent: "#dc2626",
    text: "#991b1b",
    actionBorder: "#dc2626",
    actionText: "#b91c1c",
  },
  warning: {
    bg: "#fffbeb",
    border: "#fcd34d",
    accent: "#d97706",
    text: "#92400e",
    actionBorder: "#d97706",
    actionText: "#92400e",
  },
  info: {
    bg: "#eff6ff",
    border: "#93c5fd",
    accent: "#2563eb",
    text: "#1e40af",
    actionBorder: "#2563eb",
    actionText: "#1d4ed8",
  },
  loading: {
    bg: "#0f172a",
    border: "#334155",
    accent: "#3b82f6",
    text: "#f8fafc",
    actionBorder: "#60a5fa",
    actionText: "#e2e8f0",
  },
};

export function ToastBottomOffsetReserve({ offsetKey, heightPx = 64 }) {
  useEffect(() => {
    if (!offsetKey) return undefined;
    setToastBottomOffset(offsetKey, heightPx);
    return () => setToastBottomOffset(offsetKey, 0);
  }, [offsetKey, heightPx]);

  return null;
}

function ToastElapsedTimer({ startedAt }) {
  const [elapsedMs, setElapsedMs] = useState(() =>
    startedAt ? Math.max(0, Date.now() - startedAt) : 0
  );

  useEffect(() => {
    if (!startedAt) {
      setElapsedMs(0);
      return undefined;
    }
    setElapsedMs(Math.max(0, Date.now() - startedAt));
    const timer = setInterval(() => {
      setElapsedMs(Math.max(0, Date.now() - startedAt));
    }, 100);
    return () => clearInterval(timer);
  }, [startedAt]);

  return (
    <span style={{ fontVariantNumeric: "tabular-nums", opacity: 0.8, marginLeft: "4px" }}>
      ({(elapsedMs / 1000).toFixed(1)}s)
    </span>
  );
}

function ToastIcon({ type }) {
  if (type === "loading") {
    return <Spinner size={14} color="#93c5fd" style={{ marginRight: 0, marginTop: "2px" }} />;
  }

  if (type === "success") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#16a34a"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: "1px" }}
      >
        <circle cx="12" cy="12" r="10" />
        <polyline points="9 12 11.5 14.5 16 9.5" />
      </svg>
    );
  }

  if (type === "error") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#dc2626"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: "1px" }}
      >
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
    );
  }

  if (type === "warning") {
    return (
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="#d97706"
        strokeWidth="2.2"
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        style={{ flexShrink: 0, marginTop: "1px" }}
      >
        <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
    );
  }

  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="#2563eb"
      strokeWidth="2.2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      style={{ flexShrink: 0, marginTop: "1px" }}
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

export default function ToastHost() {
  const { toasts, bottomOffsetPx } = useSyncExternalStore(
    subscribeToasts,
    getToastSnapshot,
    getServerToastSnapshot
  );
  const { user } = useAppGlobals();
  const mobileViewport = useMobileVisualViewport(toasts.length > 0, 640);

  if (toasts.length === 0) {
    return null;
  }

  const sessionUser =
    user || (typeof window !== "undefined" ? window.__PULSE_SESSION_USER__ : null);
  const isSysAdmin = Boolean(
    !sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin")
  );

  const keyboardInset =
    mobileViewport && typeof window !== "undefined"
      ? Math.max(0, window.innerHeight - (mobileViewport.offsetTop + mobileViewport.height))
      : 0;

  const bottomStyle = mobileViewport
    ? keyboardInset > 0
      ? `${Math.max(keyboardInset + 10, bottomOffsetPx)}px`
      : `calc(${Math.max(12, bottomOffsetPx)}px + env(safe-area-inset-bottom, 0px))`
    : `${Math.max(20, bottomOffsetPx)}px`;

  return (
    <div
      data-pulse-toast-host="true"
      className="pulse-toast-host"
      onMouseEnter={pauseAllToasts}
      onMouseLeave={resumeAllToasts}
      onFocus={pauseAllToasts}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget)) {
          resumeAllToasts();
        }
      }}
      style={{
        position: "fixed",
        zIndex: 110000,
        bottom: bottomStyle,
        right: mobileViewport ? "12px" : "20px",
        left: mobileViewport ? "12px" : "auto",
        maxWidth: mobileViewport ? "none" : "min(420px, calc(100vw - 40px))",
        display: "flex",
        flexDirection: "column",
        gap: "8px",
        alignItems: mobileViewport ? "stretch" : "flex-end",
        pointerEvents: "none",
        transition: "bottom 0.18s ease",
      }}
    >
      {toasts.map((item) => {
        const theme = TOAST_THEMES[item.type] || TOAST_THEMES.info;
        const displayMessage = isSysAdmin
          ? item.message
          : sanitizeSpreadsheetTerms(item.message);
        const isError = item.type === "error";

        return (
          <div
            key={item.id}
            className="pulse-toast-item"
            data-pulse-toast-type={item.type}
            role={isError ? "alert" : "status"}
            aria-live={isError ? "assertive" : "polite"}
            aria-atomic="true"
            style={{
              pointerEvents: "auto",
              display: "flex",
              alignItems: "flex-start",
              gap: "10px",
              padding: "10px 12px 10px 12px",
              borderRadius: "9px",
              border: `1px solid ${theme.border}`,
              borderLeft: `4px solid ${theme.accent}`,
              background: theme.bg,
              color: theme.text,
              boxShadow:
                "0 14px 32px -6px rgba(15, 23, 42, 0.22), 0 4px 12px -2px rgba(15, 23, 42, 0.1)",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 500,
              lineHeight: 1.4,
              minWidth: mobileViewport ? 0 : "240px",
              maxWidth: "100%",
              width: mobileViewport ? "100%" : "auto",
              boxSizing: "border-box",
            }}
          >
            <ToastIcon type={item.type} />
            <span style={{ flex: 1, minWidth: 0, wordBreak: "break-word" }}>
              {displayMessage}
              {item.type === "loading" && typeof item.startedAt === "number" && (
                <ToastElapsedTimer startedAt={item.startedAt} />
              )}
            </span>
            {item.action && (
              <button
                type="button"
                onClick={() => {
                  try {
                    item.action.onClick();
                  } finally {
                    if (item.action.dismissOnClick !== false) {
                      dismissToast(item.id);
                    }
                  }
                }}
                style={{
                  padding: "3px 9px",
                  borderRadius: "6px",
                  background: "#ffffff",
                  border: `1px solid ${theme.actionBorder || theme.border}`,
                  color: theme.actionText || theme.text,
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                  flexShrink: 0,
                  alignSelf: "center",
                }}
              >
                {item.action.label}
              </button>
            )}
            {item.type !== "loading" && (
              <button
                type="button"
                onClick={() => dismissToast(item.id)}
                aria-label="Dismiss notification"
                style={{
                  background: "transparent",
                  border: "none",
                  color: "inherit",
                  opacity: 0.72,
                  cursor: "pointer",
                  padding: "2px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  flexShrink: 0,
                  marginTop: "1px",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <line x1="18" y1="6" x2="6" y2="18" />
                  <line x1="6" y1="6" x2="18" y2="18" />
                </svg>
              </button>
            )}
          </div>
        );
      })}
    </div>
  );
}
