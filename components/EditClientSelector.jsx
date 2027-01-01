import React, { useState, useMemo } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { EditClientSelectorSkeleton } from "./Skeleton";
import { useAppGlobals } from "../hooks/useAppGlobals";

/**
 * EditClientSelector
 * Standardized client selector box for all PMA "Edit" menu screens.
 * Displays clients in alphabetical order in clickable boxes with search filtering.
 */
export default function EditClientSelector({
  clients = [],
  onSelectClient = undefined,
  onSelect = undefined,
  loading = false,
  title = "Select a client:",
  renderExtra = null,
  renderHeaderExtra = null,
  searchPlaceholder = "Search clients...",
  emptyMessage = "No clients loaded yet - go to Home and refresh first.",
}) {
  const handleSelect = typeof onSelectClient === "function" ? onSelectClient : typeof onSelect === "function" ? onSelect : null;
  const { preloadClientData } = useAppGlobals();
  const [search, setSearch] = useState("");

  const sortedClients = useMemo(() => {
    return [...clients].sort((a, b) =>
      (a.clientName || a.name || "").localeCompare(b.clientName || b.name || "")
    );
  }, [clients]);

  const filteredClients = useMemo(() => {
    const parsedSearch = compileSearchQuery(search);
    if (parsedSearch.isEmpty) return sortedClients;
    return sortedClients.filter((c) =>
      matchesCompiledSearchQuery(c.clientName || c.name || "", parsedSearch)
    );
  }, [sortedClients, search]);

  return (
    <div className="edit-client-selector-card">
      {loading && sortedClients.length === 0 ? (
        <EditClientSelectorSkeleton />
      ) : (
        <>
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "12px",
              marginBottom: "16px",
            }}
          >
            <p style={{ margin: 0, fontSize: "14px", fontWeight: 600, color: "#334155" }}>
              {title}
            </p>
            {renderHeaderExtra && <div>{renderHeaderExtra}</div>}
          </div>

          {/* Search bar */}
          {sortedClients.length > 5 && (
            <div style={{ marginBottom: "14px", position: "relative" }}>
              <DeferredSearchInput
                bare
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder={searchPlaceholder}
                showClearButton
                spinnerSize={13}
                spinnerRight="10px"
                style={{
                  width: "100%",
                  padding: "9px 48px 9px 12px",
                  fontSize: "13px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                  background: "#f8fafc",
                  color: "#1e293b",
                }}
              />
            </div>
          )}

          {/* Client List */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 240px), 1fr))",
              gap: "10px",
            }}
          >
            {filteredClients.map((c) => {
              const extra = renderExtra ? renderExtra(c) : null;
              return (
                <button
                  key={c.clientName || c.name}
                  type="button"
                  className="edit-client-card-btn no-click-spinner"
                  onClick={() => handleSelect?.(c)}
                  style={{
                    textAlign: "left",
                    padding: "13px 16px",
                    fontSize: "14px",
                    fontWeight: 600,
                    color: "#0f172a",
                    background: "#ffffff",
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    cursor: "pointer",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "8px",
                    transition: "all 0.15s ease",
                    boxShadow: "0 1px 2px rgba(15, 23, 42, 0.03)",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.backgroundColor = "#f0f7ff";
                    e.currentTarget.style.borderColor = "#0047AB";
                    e.currentTarget.style.color = "#0047AB";
                    e.currentTarget.style.transform = "translateY(-1px)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.backgroundColor = "#ffffff";
                    e.currentTarget.style.borderColor = "#e2e8f0";
                    e.currentTarget.style.color = "#0f172a";
                    e.currentTarget.style.transform = "none";
                  }}
                >
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {c.clientName || c.name}
                  </span>
                  {extra ? (
                    <div style={{ flexShrink: 0 }}>{extra}</div>
                  ) : (
                    <span style={{ color: "#94a3b8", fontSize: "15px", lineHeight: 1, flexShrink: 0 }}>
                      →
                    </span>
                  )}
                </button>
              );
            })}

            {filteredClients.length === 0 && sortedClients.length > 0 && (
              <p style={{ color: "#64748b", fontSize: "13px", padding: "12px 0", margin: 0 }}>
                No clients match &ldquo;{search}&rdquo;.
              </p>
            )}

            {sortedClients.length === 0 && (
              <p style={{ color: "#94a3b8", fontSize: "13px", margin: 0, padding: "12px 0" }}>
                {emptyMessage}
              </p>
            )}
          </div>
        </>
      )}

      <style jsx>{`
        .edit-client-selector-card {
          background: #ffffff;
          border-radius: 12px;
          border: 1px solid #e2e8f0;
          padding: 24px;
          box-shadow: 0 1px 3px rgba(0, 0, 0, 0.04);
        }
        @media (max-width: 640px) {
          .edit-client-selector-card {
            padding: 14px 12px !important;
            border-radius: 10px !important;
          }
        }
      `}</style>
    </div>
  );
}
