import React, { useState, useMemo } from "react";
import Spinner from "../Spinner";
import { findTopOptionAJobMatch } from "./OptionAJobAssignModal";
import { findTopMonthlyContractorMatch } from "../../utils/invoiceJobMatchScoring";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";

export default function UnassignedInboxTray({
  domain = "invoices",
  items = [],
  jobsById = {},
  monthlyContractors = [],
  availableContractorMonths = [],
  selectedKeys,
  onChangeSelectedKeys,
  onConfirmSuggestedJob,
  onOpenJobPicker,
  onCreateNewJob = null,
  onCreateContractorFromBill = null,
  onPlaceSuggestedContractor = null,
  onOpenItemDetails,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isLoading = false,
  forceVisibleWhenEmpty = false,
  activeContractorsSubMode = "monthly",
  isPassThroughMode = false,
  fyLabel = "",
  onPrevFy = null,
  onNextFy = null,
  canPrevFy = false,
  canNextFy = false,
}) {
  const [collapsed, setCollapsed] = useState(false);

  const selectedSet = useMemo(() => (selectedKeys instanceof Set ? selectedKeys : new Set()), [selectedKeys]);
  const selectedItems = useMemo(() => items.filter((it) => selectedSet.has(it.id)), [items, selectedSet]);
  const selectedTotal = useMemo(
    () => selectedItems.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0),
    [selectedItems]
  );

  const nounPlural = domain === "invoices" ? "invoices" : domain === "passthrough" ? "pass-through costs" : "contractor bills";
  const nounSingle = domain === "invoices" ? "invoice" : "bill";

  const suggestionsByItemId = useMemo(() => {
    const map = new Map();
    if (!Array.isArray(items) || items.length === 0 || collapsed) return map;
    const matchDomain = domain === "invoices" ? "invoice" : "directCost";
    for (const item of items) {
      if (!item || !item.id) continue;
      const topJobMatch =
        domain === "contractors" && isPassThroughMode
          ? null
          : findTopOptionAJobMatch(matchDomain, item, jobsById, { thousandsSeparator });
      const fuzzyContractor =
        domain === "contractors" && activeContractorsSubMode === "monthly"
          ? findTopMonthlyContractorMatch(
              monthlyContractors,
              item.supplier || "",
              item.displayDescription || item.description || ""
            )?.contractor || null
          : null;
      const billMonthYm = String(item.recDate || "").slice(0, 7);
      const matchedMonth =
        fuzzyContractor && billMonthYm
          ? (availableContractorMonths || []).find((m) => (m?.ym || m?.periodYm) === billMonthYm)
          : null;
      map.set(item.id, { topJobMatch, fuzzyContractor, matchedMonth });
    }
    return map;
  }, [
    items,
    collapsed,
    domain,
    isPassThroughMode,
    jobsById,
    thousandsSeparator,
    activeContractorsSubMode,
    monthlyContractors,
    availableContractorMonths,
  ]);

  if (items.length === 0 && !forceVisibleWhenEmpty) {
    return null;
  }

  const toggleItem = (id) => {
    const next = new Set(selectedSet);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onChangeSelectedKeys?.(next);
  };

  const selectAll = () => {
    onChangeSelectedKeys?.(new Set(items.map((it) => it.id)));
  };

  const clearSelection = () => {
    onChangeSelectedKeys?.(new Set());
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px", width: "100%" }}>
      {/* Sticky multi-select action bar */}
      {selectedItems.length > 0 && (
        <div
          style={{
            position: "sticky",
            top: "8px",
            zIndex: 40,
            background: "#1a56db",
            color: "#ffffff",
            padding: "10px 16px",
            borderRadius: "8px",
            boxShadow: "0 4px 14px rgba(26, 86, 219, 0.28)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            fontSize: "var(--pma-text-base, 13px)",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <span style={{ fontWeight: 700, background: "rgba(255,255,255,0.22)", padding: "2px 8px", borderRadius: "10px" }}>
              {selectedItems.length} selected
            </span>
            <span>
              Total: <strong>{formatDeepMoney(selectedTotal, 2, currencySymbol, thousandsSeparator)}</strong>
            </span>
            {domain === "contractors" && activeContractorsSubMode === "monthly" && (
              <span style={{ opacity: 0.92 }}>
                Click a contractor month below to allocate
              </span>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {domain === "contractors" && activeContractorsSubMode === "monthly" && fyLabel && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "rgba(255,255,255,0.16)", padding: "2px 6px", borderRadius: "6px" }}>
                <button
                  type="button"
                  disabled={!canPrevFy}
                  onClick={() => onPrevFy?.()}
                  aria-label="Previous financial year"
                  style={{ background: "none", border: "none", color: "#ffffff", cursor: canPrevFy ? "pointer" : "not-allowed", opacity: canPrevFy ? 1 : 0.4, fontWeight: 700 }}
                >
                  ◀
                </button>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700 }}>{fyLabel}</span>
                <button
                  type="button"
                  disabled={!canNextFy}
                  onClick={() => onNextFy?.()}
                  aria-label="Next financial year"
                  style={{ background: "none", border: "none", color: "#ffffff", cursor: canNextFy ? "pointer" : "not-allowed", opacity: canNextFy ? 1 : 0.4, fontWeight: 700 }}
                >
                  ▶
                </button>
              </div>
            )}

            {(domain !== "contractors" || !isPassThroughMode) && (
              <button
                type="button"
                onClick={() => onOpenJobPicker?.(selectedItems)}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#ffffff",
                  color: "#1a56db",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Assign to job...
              </button>
            )}

            {domain === "invoices" && selectedItems.length === 1 && typeof onCreateNewJob === "function" && (
              <button
                type="button"
                onClick={() => onCreateNewJob(selectedItems[0])}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "1px solid rgba(255,255,255,0.55)",
                  background: "rgba(255,255,255,0.12)",
                  color: "#ffffff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                + Create new job
              </button>
            )}

            <button
              type="button"
              onClick={clearSelection}
              style={{
                padding: "5px 10px",
                borderRadius: "6px",
                border: "1px solid rgba(255,255,255,0.45)",
                background: "transparent",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Inbox tray card */}
      <div
        style={{
          background: "#ffffff",
          border: `1px solid ${items.length > 0 ? "#f59e0b" : "#cbd5e1"}`,
          borderRadius: "10px",
          padding: "12px 16px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
        }}
      >
        <div
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            <span style={{ fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: items.length > 0 ? "#b45309" : "#475569" }}>
              {isLoading && items.length === 0 ? (
                <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", color: "#1d4ed8" }}>
                  <Spinner size={13} color="#2563eb" /> Synchronising unmatched {nounPlural}...
                </span>
              ) : items.length > 0 ? (
                `Unassigned ${nounPlural} (${items.length})`
              ) : (
                `No unassigned ${nounPlural} — inbox is clear`
              )}
            </span>
            {items.length > 0 && (
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                {domain === "contractors" && activeContractorsSubMode === "monthly"
                  ? "Select bill(s) and click a contractor month below, or assign directly to a job"
                  : `Select ${nounSingle}(s) to assign to a job`}
              </span>
            )}
          </div>

          {items.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {selectedItems.length < items.length && (
                <button
                  type="button"
                  onClick={selectAll}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    color: "#334155",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Select all ({items.length})
                </button>
              )}
              {selectedItems.length > 0 && (
                <button
                  type="button"
                  onClick={clearSelection}
                  style={{
                    padding: "4px 10px",
                    borderRadius: "5px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Clear selection
                </button>
              )}
              <button
                type="button"
                onClick={() => setCollapsed((p) => !p)}
                style={{
                  padding: "4px 10px",
                  borderRadius: "5px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {collapsed ? `Show (${items.length})` : "Hide"}
              </button>
            </div>
          )}
        </div>

        {items.length > 0 && !collapsed && (
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fill, minmax(290px, 1fr))",
              gap: "8px",
              marginTop: "10px",
              maxHeight: "300px",
              overflowY: "auto",
              paddingRight: "2px",
            }}
          >
            {items.map((item) => {
              const isSelected = selectedSet.has(item.id);
              const isCredit = Boolean(item.isCreditNote);
              const netAmt = Number(item.netAmount ?? item.amount) || 0;
              const cachedSuggestion = suggestionsByItemId.get(item.id) || {};
              const topJobMatch = cachedSuggestion.topJobMatch || null;
              const fuzzyContractor = cachedSuggestion.fuzzyContractor || null;
              const matchedMonth = cachedSuggestion.matchedMonth || null;

              return (
                <div
                  key={item.id}
                  onClick={() => toggleItem(item.id)}
                  style={{
                    padding: "9px 11px",
                    borderRadius: "8px",
                    border: `1px solid ${isSelected ? "#1a56db" : isCredit ? "#fecdd3" : "#fde68a"}`,
                    background: isSelected ? "#eff6ff" : isCredit ? "#fff1f2" : "#fffbeb",
                    cursor: "pointer",
                    display: "flex",
                    flexDirection: "column",
                    justifyContent: "space-between",
                    gap: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px" }}>
                    <div style={{ display: "flex", alignItems: "flex-start", gap: "7px", minWidth: 0 }}>
                      <input
                        type="checkbox"
                        checked={isSelected}
                        onChange={() => toggleItem(item.id)}
                        onClick={(e) => e.stopPropagation()}
                        style={{ marginTop: "2px", cursor: "pointer" }}
                      />
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontWeight: 700, color: "#0f172a", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span>
                            {domain === "invoices"
                              ? `${item.invoiceNo ? `#${item.invoiceNo}` : item.displayRef || "Invoice"} · ${formatDeepMoney(netAmt, 2, currencySymbol, thousandsSeparator)}`
                              : `${item.supplier || "Supplier"} · ${formatDeepMoney(netAmt, 2, currencySymbol, thousandsSeparator)}`}
                          </span>
                          {isCredit && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#fee2e2", color: "#991b1b" }}>
                              Credit note
                            </span>
                          )}
                          {domain === "invoices" && Math.abs(Number(item.rechargedAmount) || 0) > 0.005 && (
                            <span style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, padding: "1px 5px", borderRadius: "4px", background: "#e0f2fe", color: "#0369a1" }}>
                              Incl. {formatDeepMoney(item.rechargedAmount, 0, currencySymbol, thousandsSeparator)} recharged
                            </span>
                          )}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", marginTop: "2px", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {domain === "invoices"
                            ? `${formatClientNameDisplay(item.client)}${item.displayDescription ? ` — ${item.displayDescription}` : ""}`
                            : `${item.displayDescription || ""}${item.reference ? ` (${item.reference})` : ""}`}
                        </div>
                        {domain === "invoices" && isCredit && Array.isArray(item.allocatedInvoiceNumbers) && item.allocatedInvoiceNumbers.length > 0 && (
                          <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#991b1b", marginTop: "2px" }}>
                            Allocated to: {item.allocatedInvoiceNumbers.map((n) => `#${String(n).replace(/^#/, "")}`).join(", ")}
                          </div>
                        )}
                      </div>
                    </div>

                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", whiteSpace: "nowrap" }}>
                      {domain === "invoices" ? item.sendDate || "—" : item.recDate || "—"}
                    </span>
                  </div>

                  {/* Quick actions row */}
                  <div
                    style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap", paddingLeft: "20px" }}
                    onClick={(e) => e.stopPropagation()}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                      {topJobMatch && (
                        <button
                          type="button"
                          onClick={() => onConfirmSuggestedJob?.(item, topJobMatch.job)}
                          style={{
                            padding: "2px 7px",
                            borderRadius: "5px",
                            border: "1px solid #93c5fd",
                            background: "#eff6ff",
                            color: "#1d4ed8",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                          title={`Confirm match: ${formatClientNameDisplay(topJobMatch.job.client)} — ${topJobMatch.job.jobName}`}
                        >
                          Confirm: {topJobMatch.job.jobName}
                        </button>
                      )}
                      {!topJobMatch && fuzzyContractor && matchedMonth && typeof onPlaceSuggestedContractor === "function" && (
                        <button
                          type="button"
                          onClick={() => onPlaceSuggestedContractor(item, fuzzyContractor, matchedMonth)}
                          style={{
                            padding: "2px 7px",
                            borderRadius: "5px",
                            border: "1px solid #86efac",
                            background: "#f0fdf4",
                            color: "#15803d",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                            cursor: "pointer",
                          }}
                        >
                          Place: {fuzzyContractor.name} ({matchedMonth.label || matchedMonth.ym || matchedMonth.periodYm})
                        </button>
                      )}
                      {(domain !== "contractors" || !isPassThroughMode) && (
                        <button
                          type="button"
                          onClick={() => onOpenJobPicker?.([item])}
                          style={{
                            padding: "2px 7px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#0047AB",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Assign to job...
                        </button>
                      )}
                      {domain === "contractors" && typeof onCreateContractorFromBill === "function" && (
                        <button
                          type="button"
                          onClick={() => onCreateContractorFromBill(item)}
                          style={{
                            padding: "2px 7px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#334155",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          + Contractor
                        </button>
                      )}
                    </div>

                    {typeof onOpenItemDetails === "function" && (
                      <button
                        type="button"
                        onClick={() => onOpenItemDetails(item)}
                        style={{
                          background: "none",
                          border: "none",
                          color: "#475569",
                          fontSize: "var(--pma-text-xs, 11px)",
                          fontWeight: 600,
                          textDecoration: "underline",
                          cursor: "pointer",
                          padding: 0,
                        }}
                      >
                        Details
                      </button>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
