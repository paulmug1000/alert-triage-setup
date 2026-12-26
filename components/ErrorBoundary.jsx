import React from "react";
import { sanitizeSpreadsheetTerms } from "../utils/sanitizeSpreadsheetTerms";

const REPORTED_CRASH_KEYS = new Set();
const MAX_REPORTED_CRASH_KEYS = 20;

export default class ErrorBoundary extends React.Component {
  constructor(props) {
    super(props);
    this.state = { hasError: false, errorMessage: "", isChunkError: false };
  }

  static getDerivedStateFromError(error) {
    const msg = error?.message ? String(error.message) : "An unexpected error occurred.";
    const isChunkError =
      error?.name === "ChunkLoadError" ||
      /ChunkLoadError|Loading chunk \d+ failed|Failed to fetch dynamically imported module/i.test(msg);
    return {
      hasError: true,
      errorMessage: msg,
      isChunkError,
    };
  }

  componentDidCatch(error, errorInfo) {
    console.error("ErrorBoundary caught UI error:", error, errorInfo);
    if (typeof window === "undefined") return;
    const msg = error?.message ? String(error.message) : "UI render error";
    const isChunkError =
      error?.name === "ChunkLoadError" ||
      /ChunkLoadError|Loading chunk \d+ failed|Failed to fetch dynamically imported module/i.test(msg);
    if (isChunkError) return;
    const route = String(window.location?.pathname || "/").slice(0, 160);
    const dedupeKey = `${route}::${msg.slice(0, 80)}`;
    if (REPORTED_CRASH_KEYS.has(dedupeKey)) return;
    if (REPORTED_CRASH_KEYS.size >= MAX_REPORTED_CRASH_KEYS) {
      const oldest = REPORTED_CRASH_KEYS.values().next().value;
      if (oldest !== undefined) REPORTED_CRASH_KEYS.delete(oldest);
    }
    REPORTED_CRASH_KEYS.add(dedupeKey);
    const componentStackTop = String(errorInfo?.componentStack || "")
      .trim()
      .split("\n")[0]
      ?.trim()
      .slice(0, 120) || "";
    try {
      fetch("/api/client-error", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        keepalive: true,
        body: JSON.stringify({
          route,
          message: msg.slice(0, 180),
          componentStackTop,
        }),
      }).catch(() => {});
    } catch {
      // Non-blocking crash beacon
    }
  }

  componentDidUpdate(prevProps) {
    const self = /** @type {any} */ (this);
    if (self.state.hasError && self.props.resetKey !== prevProps.resetKey) {
      self.setState({ hasError: false, errorMessage: "", isChunkError: false });
    }
  }

  handleReset = () => {
    const self = /** @type {any} */ (this);
    self.setState({ hasError: false, errorMessage: "", isChunkError: false });
    if (typeof self.props.onReset === "function") {
      try {
        self.props.onReset();
      } catch (_) {
        // Ignore callback errors during reset
      }
    }
  };

  render() {
    const self = /** @type {any} */ (this);
    if (!self.state.hasError) {
      return self.props.children;
    }

    const { fallbackTitle = "Something went wrong", isAdmin = false } = self.props;
    const { isChunkError } = this.state;
    const rawMsg = this.state.errorMessage || "Please try again or reload the page.";
    const safeMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
    const displayTitle = isChunkError ? "Update available" : fallbackTitle;
    const displayBody = isChunkError
      ? "A newer version of Pulse is available. Please reload the page to load this section."
      : isAdmin
        ? safeMsg
        : "We encountered a display problem loading this section.";
    const primaryButtonStyle = {
      background: "#0047AB",
      color: "#ffffff",
      border: "none",
      borderRadius: "6px",
      padding: "0.55rem 1.15rem",
      fontSize: "13.5px",
      fontWeight: 600,
      cursor: "pointer",
    };
    const secondaryButtonStyle = {
      background: "#f8fafc",
      color: "#334155",
      border: "1px solid #cbd5e1",
      borderRadius: "6px",
      padding: "0.55rem 1.15rem",
      fontSize: "13.5px",
      fontWeight: 600,
      cursor: "pointer",
    };
    const handleReload = () => {
      if (typeof window !== "undefined") window.location.reload();
    };

    return (
      <div
        role="alert"
        style={{
          background: "#ffffff",
          border: "1px solid #fecaca",
          borderRadius: "10px",
          padding: "2.25rem 1.5rem",
          maxWidth: "560px",
          margin: "2rem auto",
          textAlign: "center",
          boxShadow: "0 1px 4px rgba(15, 23, 42, 0.06)",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <div
          style={{
            width: "44px",
            height: "44px",
            borderRadius: "999px",
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#dc2626",
            display: "inline-flex",
            alignItems: "center",
            justifyContent: "center",
            marginBottom: "12px",
          }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round">
            <circle cx="12" cy="12" r="10" />
            <line x1="12" y1="8" x2="12" y2="12" />
            <line x1="12" y1="16" x2="12.01" y2="16" />
          </svg>
        </div>
        <h3 style={{ margin: "0 0 8px 0", fontSize: "1.15rem", fontWeight: 700, color: "#991b1b" }}>
          {displayTitle}
        </h3>
        <p style={{ margin: "0 0 1.25rem 0", fontSize: "13.5px", color: "#64748b", lineHeight: 1.5 }}>
          {displayBody}
        </p>
        <div style={{ display: "flex", justifyContent: "center", gap: "10px", flexWrap: "wrap" }}>
          {isChunkError ? (
            <>
              <button type="button" onClick={handleReload} style={primaryButtonStyle}>
                Reload page
              </button>
              <button type="button" onClick={this.handleReset} style={secondaryButtonStyle}>
                Try again
              </button>
            </>
          ) : (
            <>
              <button type="button" onClick={this.handleReset} style={primaryButtonStyle}>
                Try again
              </button>
              <button type="button" onClick={handleReload} style={secondaryButtonStyle}>
                Reload page
              </button>
            </>
          )}
        </div>
      </div>
    );
  }
}
