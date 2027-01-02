import React from "react";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { useModalEscape } from "../../hooks/useModalEscape";
import { getSafeAreaOverlayPadding, scrollFieldIntoViewOnMobile } from "../../hooks/useMobileVisualViewport";

/**
 * Extracted ignore alert modal from `TriageAnalysisView.jsx` with optional
 * Domain D3 `rememberIgnoreRule` checkbox for recurring CRM / draft-invoice ignores.
 */
export default function TriageIgnoreAlertModal({
  isOpen,
  mobileViewport,
  styles,
  ignoreReason,
  setIgnoreReason,
  ignoreReviewAfterDate,
  setIgnoreReviewAfterDate,
  alsoIgnoreInInbox,
  setAlsoIgnoreInInbox,
  rememberIgnoreRule,
  setRememberIgnoreRule,
  canRememberIgnoreRule = false,
  isCurrentAlertMissingInboxItem = false,
  isCurrentAlertDraft = false,
  isIgnoring = false,
  isReadOnly = false,
  onCancel,
  onConfirm,
}) {
  useModalEscape(Boolean(isOpen), onCancel, {
    isSaving: Boolean(isIgnoring),
    hasUnsavedChanges: Boolean(String(ignoreReason || "").trim() || ignoreReviewAfterDate),
  });
  if (!isOpen) return null;

  return (
    <div
      style={{
        ...styles.modalOverlay,
        ...(mobileViewport
          ? {
              top: `${mobileViewport.offsetTop}px`,
              height: `${mobileViewport.height}px`,
              bottom: "auto",
              padding: getSafeAreaOverlayPadding(mobileViewport, 12),
              alignItems: "stretch",
              overflowY: "auto",
            }
          : { alignItems: "center" }),
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !isIgnoring) onCancel?.();
      }}
    >
      <div
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          ...styles.modalCard,
          ...(mobileViewport
            ? {
                maxHeight: "100%",
                overflowY: "auto",
                margin: "auto 0",
                width: "100%",
                boxSizing: "border-box",
              }
            : {}),
        }}
      >
        <h3 style={styles.modalTitle}>Ignore alert</h3>
        <p style={styles.modalSubtitle}>
          This alert will be hidden from all future triage runs unless its underlying data changes.
          Optionally add a reason or a review-after reminder date.
        </p>
        <textarea
          value={ignoreReason}
          onChange={(e) => setIgnoreReason(e.target.value)}
          placeholder="Reason for ignoring (optional)..."
          style={styles.modalTextarea}
          autoFocus
        />
        <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          <label style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: "600", color: "#475569" }}>
            Review after (optional):
          </label>
          <DateInput
            outputFormat="iso"
            value={ignoreReviewAfterDate}
            min={new Date().toISOString().split("T")[0]}
            onChange={(e) => setIgnoreReviewAfterDate(e.target.value)}
            style={{ width: "auto", fontSize: "var(--pma-text-sm, 12.5px)", padding: "5px 8px", border: "1px solid #cbd5e1", borderRadius: "4px" }}
          />
          {ignoreReviewAfterDate && (
            <button
              type="button"
              onClick={() => setIgnoreReviewAfterDate("")}
              style={{ fontSize: "var(--pma-text-sm, 12px)", background: "none", border: "none", color: "#64748b", cursor: "pointer" }}
            >
              Clear
            </button>
          )}
        </div>
        {isCurrentAlertMissingInboxItem && (
          <label style={{ marginTop: "10px", display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer", background: "#f8fafc", padding: "8px 10px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
            <input
              type="checkbox"
              checked={alsoIgnoreInInbox}
              onChange={(e) => setAlsoIgnoreInInbox(e.target.checked)}
              style={{ marginTop: "2px", cursor: "pointer" }}
            />
            <span>
              <strong>Also permanently hide from the unassigned inbox</strong>
              <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                {isCurrentAlertDraft
                  ? "This item is a draft — leave unticked if you still expect to assign it once issued."
                  : "Removes this item from the unassigned inbox and KPI counts until restored."}
              </span>
            </span>
          </label>
        )}
        {canRememberIgnoreRule && (
          <label style={{ marginTop: "10px", display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer", background: "#eff6ff", padding: "8px 10px", borderRadius: "6px", border: "1px solid #bfdbfe" }}>
            <input
              type="checkbox"
              checked={Boolean(rememberIgnoreRule)}
              onChange={(e) => setRememberIgnoreRule?.(e.target.checked)}
              style={{ marginTop: "2px", cursor: "pointer" }}
            />
            <span>
              <strong>Always ignore future alerts of this type for this client or job</strong>
              <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", color: "#1e40af", marginTop: "2px" }}>
                Pins an automatic ignore rule you can review or pause later in learned mappings.
              </span>
            </span>
          </label>
        )}
        <div style={styles.modalButtons}>
          <button
            className="triage-btn"
            onClick={onCancel}
            disabled={isIgnoring}
            style={{ ...styles.buttonSecondary, opacity: isIgnoring ? 0.5 : 1, cursor: isIgnoring ? "not-allowed" : "pointer" }}
          >
            Cancel
          </button>
          <button
            className="triage-btn"
            onClick={onConfirm}
            disabled={isIgnoring || isReadOnly}
            style={{ ...styles.ignoreButton, opacity: (isIgnoring || isReadOnly) ? 0.5 : 1 }}
          >
            {isIgnoring ? <><Spinner />Ignoring...</> : "Confirm ignore"}
          </button>
        </div>
      </div>
    </div>
  );
}
