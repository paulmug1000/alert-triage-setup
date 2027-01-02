import React from "react";
import Spinner from "../Spinner";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import {
  FLEET_SETTINGS_BY_ID,
  formatFleetSettingDisplayLabel,
} from "../../utils/fleetClientSettingsCatalog";

export default function FleetSettingsReviewModal({
  isOpen,
  stagedGroups = [],
  totalChanges = 0,
  hasRecalcChanges = false,
  validationConflicts = [],
  saving = false,
  errorMsg = "",
  onClose,
  onConfirm,
}) {
  const hasConflicts = Array.isArray(validationConflicts) && validationConflicts.length > 0;
  const templateGroupCount = stagedGroups.filter((g) => g.isTemplate).length;
  const clientGroupCount = stagedGroups.length - templateGroupCount;
  const targetParts = [];
  if (templateGroupCount > 0) {
    targetParts.push(`${templateGroupCount} ${templateGroupCount === 1 ? "template" : "templates"}`);
  }
  if (clientGroupCount > 0) {
    targetParts.push(`${clientGroupCount} ${clientGroupCount === 1 ? "client" : "clients"}`);
  }
  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(saving),
  });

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
          maxWidth: "760px",
          width: "100%",
          maxHeight: "min(86dvh, 100%)",
          display: "flex",
          flexDirection: "column",
          boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.16)",
        }}
      >
        <div
          style={{
            padding: "18px 22px",
            borderBottom: "1px solid #E2E8F0",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
          }}
        >
          <div>
            <h3
              style={{
                margin: 0,
                fontSize: "var(--pma-text-xl, 17px)",
                fontWeight: "700",
                color: "#0F172A",
              }}
            >
              Review and save changes
            </h3>
            <div
              style={{
                fontSize: "var(--pma-text-sm, 12px)",
                color: "#64748B",
                marginTop: "2px",
              }}
            >
              {totalChanges} {totalChanges === 1 ? "change" : "changes"} across{" "}
              {targetParts.join(" and ") || "0 targets"}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              background: "none",
              border: "1px solid #CBD5E1",
              borderRadius: "6px",
              padding: "4px 10px",
              cursor: saving ? "not-allowed" : "pointer",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: "600",
            }}
          >
            Close
          </button>
        </div>

        <div
          style={{
            padding: "16px 22px",
            overflowY: "auto",
            overflowX: "hidden",
            minHeight: 0,
            WebkitOverflowScrolling: "touch",
            overscrollBehavior: "contain",
            flex: 1,
          }}
        >
          {hasConflicts && (
            <div
              style={{
                background: "#FEE2E2",
                border: "1px solid #FCA5A5",
                color: "#991B1B",
                borderRadius: "8px",
                padding: "10px 14px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                marginBottom: "14px",
                lineHeight: "1.45",
              }}
            >
              <div style={{ fontWeight: "700", marginBottom: "4px" }}>
                Cannot apply changes until conflicts are resolved:
              </div>
              <ul style={{ margin: 0, paddingLeft: "18px" }}>
                {validationConflicts.map((c, idx) => (
                  <li key={c.clientId || idx}>{c.message || String(c)}</li>
                ))}
              </ul>
            </div>
          )}

          {templateGroupCount > 0 && (
            <div
              style={{
                background: "#EFF6FF",
                border: "1px solid #BFDBFE",
                color: "#1E40AF",
                borderRadius: "8px",
                padding: "10px 14px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                marginBottom: "14px",
                lineHeight: "1.45",
              }}
            >
              Template changes update default settings for future new clients only and will not overwrite or recalculate existing clients.
            </div>
          )}

          {hasRecalcChanges && (
            <div
              style={{
                background: "#FEF3C7",
                border: "1px solid #FDE68A",
                color: "#92400E",
                borderRadius: "8px",
                padding: "10px 14px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                marginBottom: "14px",
                lineHeight: "1.45",
              }}
            >
              Some staged edits affect financial calculations (for example VAT, revenue focus, direct costs mode, contractors handling, profit share, or targets). Affected clients will be recalculated and synced to any paired Google Sheet automatically.
            </div>
          )}

          {errorMsg && (
            <div
              style={{
                background: "#FEE2E2",
                border: "1px solid #FECACA",
                color: "#991B1B",
                borderRadius: "8px",
                padding: "10px 14px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                marginBottom: "14px",
              }}
            >
              {errorMsg}
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
            {stagedGroups.map((group) => (
              <div
                key={group.clientId}
                style={{
                  border: "1px solid #E2E8F0",
                  borderRadius: "8px",
                  overflow: "hidden",
                }}
              >
                <div
                  style={{
                    background: group.isTemplate ? "#EEF2FF" : "#F8FAFC",
                    padding: "8px 12px",
                    borderBottom: "1px solid #E2E8F0",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: "700",
                    color: group.isTemplate ? "#312E81" : "#0F172A",
                  }}
                >
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                    <span>{group.clientName}</span>
                    {group.isTemplate && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "600",
                          background: "#C7D2FE",
                          color: "#312E81",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        Template
                      </span>
                    )}
                    {group.isTemplate && group.isSelfServe && (
                      <span
                        style={{
                          fontSize: "10px",
                          fontWeight: "600",
                          background: "#E0E7FF",
                          color: "#3730A3",
                          padding: "1px 5px",
                          borderRadius: "4px",
                        }}
                      >
                        Self-serve
                      </span>
                    )}
                  </span>
                  <span style={{ color: "#64748B", fontWeight: "600", fontSize: "var(--pma-text-xs, 11px)" }}>
                    {group.diffs.length} {group.diffs.length === 1 ? "change" : "changes"}
                  </span>
                </div>
                <div>
                  {group.diffs.map((diff) => {
                    const field = FLEET_SETTINGS_BY_ID[diff.settingId];
                    const oldLabel = field?.optionLabels?.[diff.oldValue] ?? formatFleetSettingDisplayLabel(field, diff.oldValue);
                    const newLabel = field?.optionLabels?.[diff.newValue] ?? formatFleetSettingDisplayLabel(field, diff.newValue);
                    return (
                      <div
                        key={diff.settingId}
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 200px), 1fr))",
                          gap: "12px",
                          padding: "8px 12px",
                          borderTop: "1px solid #F1F5F9",
                          fontSize: "var(--pma-text-sm, 12px)",
                          alignItems: "center",
                        }}
                      >
                        <div style={{ color: "#334155", fontWeight: "600" }}>
                          {field?.label || diff.settingId}
                        </div>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                          <span
                            style={{
                              color: "#64748B",
                              background: "#F1F5F9",
                              padding: "2px 7px",
                              borderRadius: "4px",
                              textDecoration: "line-through",
                            }}
                          >
                            {oldLabel}
                          </span>
                          <span style={{ color: "#0066CC", fontWeight: "700" }}>→</span>
                          <span
                            style={{
                              color: "#92400E",
                              background: "#FEF3C7",
                              border: "1px solid #FDE68A",
                              padding: "2px 7px",
                              borderRadius: "4px",
                              fontWeight: "600",
                            }}
                          >
                            {newLabel}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        <div
          style={{
            padding: "14px 22px",
            borderTop: "1px solid #E2E8F0",
            display: "flex",
            justifyContent: "flex-end",
            gap: "10px",
            background: "#F8FAFC",
            borderRadius: "0 0 12px 12px",
          }}
        >
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              padding: "8px 14px",
              borderRadius: "6px",
              border: "1px solid #CBD5E1",
              background: "#FFFFFF",
              color: "#475569",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || stagedGroups.length === 0 || hasConflicts}
            onClick={onConfirm}
            style={{
              padding: "8px 18px",
              borderRadius: "6px",
              border: "none",
              background: saving || hasConflicts ? "#94A3B8" : "#0066CC",
              color: "#FFFFFF",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: "600",
              cursor: saving || hasConflicts ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
            }}
          >
            {saving ? (
              <>
                <Spinner size={12} color="#FFFFFF" /> Saving updates...
              </>
            ) : (
              `Save ${totalChanges} ${totalChanges === 1 ? "change" : "changes"}`
            )}
          </button>
        </div>
      </div>
    </div>
  );
}
