import React from "react";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";

export default function PortalErrorCard({
  title = "Unable to load data",
  error = "",
  onRetry,
  isAdmin = false,
}) {
  const safeError = isAdmin ? String(error || "") : sanitizeSpreadsheetTerms(String(error || ""));

  return (
    <div
      role="alert"
      style={{
        background: "#ffffff",
        borderRadius: "8px",
        padding: "2.75rem 1.75rem",
        border: "1px solid #fee2e2",
        boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
        maxWidth: "600px",
        margin: "2rem auto",
        textAlign: "center",
        fontFamily: "'Kumbh Sans', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif",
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
          <path d="M10.29 3.86L1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" />
          <line x1="12" y1="9" x2="12" y2="13" />
          <line x1="12" y1="17" x2="12.01" y2="17" />
        </svg>
      </div>
      <h3 style={{ margin: "0 0 8px 0", color: "#991b1b", fontSize: "1.15rem", fontWeight: 700 }}>
        {title}
      </h3>
      {safeError && (
        <p style={{ margin: "0 0 1.25rem 0", color: "#64748b", fontSize: "14px", lineHeight: 1.5 }}>
          {safeError}
        </p>
      )}
      {typeof onRetry === "function" && (
        <button
          type="button"
          onClick={onRetry}
          style={{
            background: "#0047AB",
            color: "#ffffff",
            border: "none",
            borderRadius: "6px",
            padding: "0.6rem 1.25rem",
            fontSize: "14px",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Try again
        </button>
      )}
    </div>
  );
}
