import React, { useMemo, useState } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import DeferredSearchInput from "../DeferredSearchInput";
import HelpTooltip from "../HelpTooltip";
import Spinner from "../Spinner";
import { toast, dismissToast } from "../../utils/toastManager";
import {
  PMA_ALERT_DEFINITION_GROUPS,
  PMA_ALERT_CATALOG_COUNTS,
} from "../../config/pmaAlertDefinitionsCatalog";

const KIND_BADGE_STYLES = {
  actionable: { label: "Actionable", background: "#eef4ff", color: "#1d4ed8" },
  proactive: { label: "Proactive", background: "#ecfdf5", color: "#047857" },
  info: { label: "Informational", background: "#f4f4f5", color: "#52525b" },
};

export default function PmaAlertDefinitionsSection({
  effectiveIsAdmin = false,
  isLoading = false,
  isReadOnly = false,
  refreshTriage,
}) {
  const [kindFilter, setKindFilter] = useState("all");
  const [searchQuery, setSearchQuery] = useState("");

  const filteredGroups = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    return PMA_ALERT_DEFINITION_GROUPS.map((group) => {
      const items = group.items.filter((item) => {
        if (kindFilter !== "all" && item.kind !== kindFilter) return false;
        if (parsedSearch.isEmpty) return true;
        return matchesCompiledSearchQuery([item.name, item.detail, group.label, item.kind], parsedSearch);
      });
      return { ...group, items };
    }).filter((g) => g.items.length > 0);
  }, [kindFilter, searchQuery]);

  const visibleCount = useMemo(
    () => filteredGroups.reduce((sum, g) => sum + g.items.length, 0),
    [filteredGroups]
  );

  const filterPills = [
    { key: "all", label: `All (${PMA_ALERT_CATALOG_COUNTS.all})` },
    { key: "actionable", label: `Actionable (${PMA_ALERT_CATALOG_COUNTS.actionable})` },
    { key: "proactive", label: `Proactive (${PMA_ALERT_CATALOG_COUNTS.proactive})` },
    { key: "info", label: `Informational (${PMA_ALERT_CATALOG_COUNTS.info})` },
  ];

  return (
    <div style={{ paddingTop: "18px", borderTop: "1px solid #f0f0f0" }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "flex-start",
          flexWrap: "wrap",
          gap: "12px",
          marginBottom: "14px",
        }}
      >
        <div style={{ flex: "1 1 280px" }}>
          <h3
            style={{
              margin: "0 0 6px",
              fontSize: "var(--pma-text-lg, 15px)",
              fontWeight: "700",
              display: "flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            <span>Alert definitions</span>
            <HelpTooltip helpKey="system.alertTypes" isAdmin={effectiveIsAdmin} />
          </h3>
          <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12px)", color: "#666" }}>
            Every active alert type Pulse can raise across actionable discrepancies, proactive health checks, and informational events. Each alert is tracked and resolved independently.
          </p>
        </div>

        <button
          type="button"
          className="triage-btn"
          disabled={isLoading || isReadOnly}
          onClick={async () => {
            if (isReadOnly) return;
            dismissToast("settings-proactive");
            try {
              await refreshTriage(true);
              toast.success("Checks complete. Alerts updated.", { id: "settings-proactive" });
            } catch (e) {
              toast.error(e.message || "Failed to run checks", { id: "settings-proactive" });
            }
          }}
          style={{
            background: "#f0f0f0",
            color: isReadOnly ? "#94a3b8" : "#1a1a1a",
            border: "1px solid #ddd",
            padding: "6px 12px",
            borderRadius: "6px",
            fontSize: "var(--pma-text-sm, 12px)",
            cursor: isLoading || isReadOnly ? "not-allowed" : "pointer",
            whiteSpace: "nowrap",
            display: "inline-flex",
            alignItems: "center",
            gap: "6px",
          }}
        >
          {isLoading ? (
            <>
              <Spinner size={12} />
              Running...
            </>
          ) : (
            "Run checks now"
          )}
        </button>
      </div>

      {/* Filter pills and search */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          gap: "10px",
          flexWrap: "wrap",
          marginBottom: "16px",
          padding: "10px 12px",
          background: "#f8fafc",
          border: "1px solid #e2e8f0",
          borderRadius: "8px",
        }}
      >
        <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
          {filterPills.map((pill) => {
            const active = kindFilter === pill.key;
            return (
              <button
                key={pill.key}
                type="button"
                onClick={() => setKindFilter(pill.key)}
                style={{
                  padding: "4px 10px",
                  borderRadius: "999px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: active ? "700" : "500",
                  border: active ? "1px solid #1d4ed8" : "1px solid #cbd5e1",
                  background: active ? "#eef4ff" : "#ffffff",
                  color: active ? "#1d4ed8" : "#475569",
                  cursor: "pointer",
                }}
              >
                {pill.label}
              </button>
            );
          })}
        </div>

        <div style={{ minWidth: 0, flex: "1 1 220px", maxWidth: "320px" }}>
          <DeferredSearchInput
            type="text"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder="Search alert definitions..."
            showClearButton
            style={{
              width: "100%",
              padding: "6px 10px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              fontSize: "var(--pma-text-sm, 12px)",
              boxSizing: "border-box",
              background: "#ffffff",
            }}
          />
        </div>
      </div>

      {visibleCount === 0 ? (
        <div
          style={{
            padding: "20px",
            textAlign: "center",
            color: "#64748b",
            fontSize: "var(--pma-text-sm, 12.5px)",
            border: "1px dashed #cbd5e1",
            borderRadius: "8px",
          }}
        >
          No alert definitions match your current filter.
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
          {filteredGroups.map((group) => (
            <div
              key={group.id}
              style={{
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                background: "#ffffff",
                overflow: "hidden",
              }}
            >
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "8px 14px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                }}
              >
                <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: "700", color: "#1a56db" }}>
                  {group.label}
                </span>
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: "600" }}>
                  {group.items.length} alert{group.items.length === 1 ? "" : "s"}
                </span>
              </div>

              <div style={{ display: "flex", flexDirection: "column" }}>
                {group.items.map((item, idx) => {
                  const badge = KIND_BADGE_STYLES[item.kind] || KIND_BADGE_STYLES.info;
                  return (
                    <div
                      key={item.key}
                      style={{
                        display: "flex",
                        alignItems: "flex-start",
                        gap: "10px",
                        padding: "10px 14px",
                        borderTop: idx > 0 ? "1px solid #f1f5f9" : "none",
                      }}
                    >
                      <span
                        style={{
                          fontSize: "var(--pma-text-2xs, 10px)",
                          fontWeight: "700",
                          textTransform: "uppercase",
                          letterSpacing: "0.02em",
                          padding: "2px 7px",
                          borderRadius: "10px",
                          whiteSpace: "nowrap",
                          marginTop: "2px",
                          flexShrink: 0,
                          background: badge.background,
                          color: badge.color,
                        }}
                      >
                        {badge.label}
                      </span>
                      <div style={{ flex: 1, minWidth: 0 }}>
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "6px",
                            flexWrap: "wrap",
                            fontSize: "var(--pma-text-base, 13px)",
                            fontWeight: "600",
                            color: "#0f172a",
                          }}
                        >
                          <span>{item.name}</span>
                          {item.adminOnly && (
                            <span
                              style={{
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: "600",
                                padding: "1px 6px",
                                borderRadius: "999px",
                                background: "#f1f5f9",
                                color: "#475569",
                                border: "1px solid #cbd5e1",
                              }}
                            >
                              Admin only
                            </span>
                          )}
                        </div>
                        <div
                          style={{
                            fontSize: "var(--pma-text-sm, 12px)",
                            color: "#64748b",
                            marginTop: "2px",
                            lineHeight: "1.4",
                          }}
                        >
                          {item.detail}
                        </div>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          ))}
        </div>
      )}

      <div
        style={{
          marginTop: "14px",
          paddingTop: "12px",
          borderTop: "1px solid #e2e8f0",
          fontSize: "var(--pma-text-xs, 11.5px)",
          color: "#64748b",
          lineHeight: "1.6",
        }}
      >
        <strong>Actionable</strong> — discrepancies with guided options to accept, fix, or ignore.{" "}
        <strong>Proactive</strong> — continuous checks covering financial health, retainers, CRM integrity, payroll, cashflow, and tax.{" "}
        <strong>Informational</strong> — automated actions recorded for awareness that can be acknowledged directly.
      </div>
    </div>
  );
}
