import React from "react";

/**
 * Top navigation tabs for PMA > Alerts:
 *   Alerts | Overdue invoices | Stale pipeline | Ignored (Admin only)
 * Operational tabs ("Overdue invoices", "Stale pipeline") use neutral pills and
 * never contribute to the red PMA nav Alerts badge.
 */
export default function AlertsTopTabBar({
  activeTab = "alerts",
  onSelectTab,
  alertsCount = null,
  overdueCount = null,
  staleCount = null,
  ignoredCount = null,
  isAdmin = false,
}) {
  const tabs = [
    { key: "alerts", label: "Alerts", count: alertsCount, tone: "alerts" },
    { key: "overdue", label: "Overdue invoices", count: overdueCount, tone: "neutral" },
    { key: "stale", label: "Stale pipeline", count: staleCount, tone: "neutral" },
    ...(isAdmin ? [{ key: "ignored", label: "Ignored", count: ignoredCount, tone: "neutral" }] : []),
  ];

  return (
    <div
      role="tablist"
      aria-label="Alerts sections"
      style={{
        display: "flex",
        alignItems: "center",
        gap: "4px",
        borderBottom: "1px solid #e2e8f0",
        marginBottom: "16px",
        overflowX: "auto",
        paddingBottom: "1px",
      }}
    >
      {tabs.map((tab) => {
        const isActive = activeTab === tab.key;
        const showCount = typeof tab.count === "number" && Number.isFinite(tab.count);
        return (
          <button
            key={tab.key}
            role="tab"
            type="button"
            aria-selected={isActive}
            onClick={() => onSelectTab?.(tab.key)}
            style={{
              padding: "9px 14px",
              border: "none",
              borderBottom: isActive ? "2px solid #1976d2" : "2px solid transparent",
              background: "transparent",
              color: isActive ? "#1976d2" : "#64748b",
              fontWeight: isActive ? "700" : "500",
              fontSize: "13.5px",
              cursor: "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "7px",
              whiteSpace: "nowrap",
              marginBottom: "-1px",
              transition: "color 0.15s ease, border-color 0.15s ease",
            }}
          >
            <span>{tab.label}</span>
            {showCount && (
              <span
                style={{
                  fontSize: "11px",
                  fontWeight: "700",
                  padding: "1px 7px",
                  borderRadius: "10px",
                  background: isActive
                    ? (tab.tone === "alerts" && tab.count > 0 ? "#fee2e2" : "#eff6ff")
                    : "#f1f5f9",
                  color: isActive
                    ? (tab.tone === "alerts" && tab.count > 0 ? "#b91c1c" : "#1d4ed8")
                    : "#475569",
                  border: `1px solid ${
                    isActive
                      ? (tab.tone === "alerts" && tab.count > 0 ? "#fecaca" : "#bfdbfe")
                      : "#e2e8f0"
                  }`,
                }}
              >
                {tab.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}
