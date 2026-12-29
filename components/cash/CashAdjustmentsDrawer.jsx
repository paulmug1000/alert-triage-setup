import React, { useState, useMemo, useEffect } from "react";
import { useModalEscape } from "../../hooks/useModalEscape";
import { broadcastClientDataChanged } from "../../utils/clientDataSync";
import { formatPulseDateDmy, formatPulseMonthYm } from "../../utils/cashflowHorizonAndBasisHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/sanitizeSpreadsheetTerms";

function fmtAmount(amount, currencySymbol = "£", effectMode = "delta") {
  const n = Math.round((Number(amount) || 0) * 100) / 100;
  const abs = Math.abs(n).toLocaleString("en-GB", {
    minimumFractionDigits: Math.abs(n % 1) < 0.005 ? 0 : 2,
    maximumFractionDigits: 2,
  });
  if (effectMode === "pin_total" || effectMode === "recon_pin") {
    return `Set to ${n < 0 ? `-${currencySymbol}${abs}` : `${currencySymbol}${abs}`}`;
  }
  return n < 0 ? `-${currencySymbol}${abs}` : `+${currencySymbol}${abs}`;
}

function sourceBadgeLabel(sourceKind, { isClosedMonth = false, effectMode = "delta" } = {}) {
  if (
    isClosedMonth &&
    (effectMode === "pin_total" || effectMode === "recon_pin" || effectMode === "formula") &&
    sourceKind !== "tax_bill"
  ) {
    return "Month-end recon";
  }
  switch (sourceKind) {
    case "recon_override":
      return "Bank reconciled";
    case "recon_carryover":
      return "Recon carry-over";
    case "commission_auto":
      return "Commission timing";
    case "timing_shift":
      return "Timing shift";
    case "recurring":
      return "Recurring";
    case "tax_bill":
      return "Tax bill";
    case "legacy_cell":
    case "legacy_backfill":
      return "Existing adjustment";
    default:
      return "One-off";
  }
}

export default function CashAdjustmentsDrawer({
  isOpen,
  onClose,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  schemaReady = true,
  isReadOnly = false,
  isSysAdmin = false,
  latestClosedYm = "",
  initialPeriodFilter = "forecast",
  initialCategoryFilter = "all",
  filterNonce = 0,
  items = [],
  schedules = [],
  onAdd,
  onEditItem,
  onEditSchedule,
  onManageTaxBill,
  onChanged,
}) {
  const [periodFilter, setPeriodFilter] = useState("forecast"); // forecast | all | closed
  const [statusFilter, setStatusFilter] = useState("all"); // all | active | inactive
  const [typeFilter, setTypeFilter] = useState("all"); // all | manual | timing_shift | recurring | tax_bill
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [busyId, setBusyId] = useState("");
  const [error, setError] = useState("");

  useEffect(() => {
    if (!isOpen) return;
    setPeriodFilter(initialPeriodFilter || "forecast");
    setCategoryFilter(initialCategoryFilter || "all");
    setStatusFilter("all");
    setTypeFilter("all");
  }, [isOpen, initialPeriodFilter, initialCategoryFilter, filterNonce]);

  useModalEscape(Boolean(isOpen), onClose, { isSaving: Boolean(busyId) });

  const scheduleMap = useMemo(() => {
    const m = new Map();
    for (const s of schedules || []) m.set(s.id, s);
    return m;
  }, [schedules]);

  const categories = useMemo(() => {
    const seen = new Map();
    for (const it of items || []) {
      if (it?.targetRowKey && !seen.has(it.targetRowKey)) {
        seen.set(it.targetRowKey, it.categoryLabel || it.targetRowKey);
      }
    }
    return [...seen.entries()].sort((a, b) => a[1].localeCompare(b[1]));
  }, [items]);

  const closedItemCount = useMemo(() => {
    if (!latestClosedYm) return 0;
    return (items || []).filter((it) => String(it?.periodYm || "") <= latestClosedYm).length;
  }, [items, latestClosedYm]);

  const filteredItems = useMemo(() => {
    return (items || []).filter((it) => {
      if (latestClosedYm) {
        const ym = String(it?.periodYm || "");
        if (periodFilter === "forecast" && ym && ym <= latestClosedYm) return false;
        if (periodFilter === "closed" && (!ym || ym > latestClosedYm)) return false;
      }
      if (statusFilter === "active" && it.isActive === false) return false;
      if (statusFilter === "inactive" && it.isActive !== false) return false;
      if (categoryFilter !== "all" && it.targetRowKey !== categoryFilter) return false;
      if (typeFilter !== "all") {
        if (typeFilter === "manual") {
          if (!["manual", "legacy_cell", "legacy_backfill"].includes(it.sourceKind)) return false;
        } else if (it.sourceKind !== typeFilter) {
          return false;
        }
      }
      return true;
    });
  }, [items, latestClosedYm, periodFilter, statusFilter, typeFilter, categoryFilter]);

  if (!isOpen) return null;

  const handleToggle = async (it) => {
    if (isReadOnly) return;
    setError("");
    setBusyId(it.id);
    try {
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "toggle_active",
          clientId,
          clientName,
          id: it.id,
          scheduleId: it.sourceKind === "timing_shift" ? it.scheduleId : undefined,
          isActive: it.isActive === false,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to update adjustment.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_adjustments",
      });
      onChanged?.(json);
    } catch (err) {
      const msg = err.message || "Failed to update adjustment.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBusyId("");
    }
  };

  const handleDelete = async (it, deleteScope = "item") => {
    if (isReadOnly) return;
    setError("");
    setBusyId(it.id);
    try {
      const resp = await fetch("/api/pma/cash-adjustments", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete",
          clientId,
          clientName,
          id: deleteScope === "schedule" ? undefined : it.id,
          scheduleId: deleteScope === "schedule" ? it.scheduleId : undefined,
          deleteScope,
        }),
      });
      const json = await resp.json().catch(() => ({}));
      if (!resp.ok || !json.success) {
        throw new Error(json.error || "Failed to delete adjustment.");
      }
      broadcastClientDataChanged({
        clientId,
        clientName,
        scopes: ["cash"],
        source: "cash_adjustments",
      });
      onChanged?.(json);
    } catch (err) {
      const msg = err.message || "Failed to delete adjustment.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setBusyId("");
    }
  };

  return (
    <div
      style={{
        position: "fixed",
        inset: 0,
        zIndex: 10025,
        background: "rgba(15, 23, 42, 0.4)",
        display: "flex",
        justifyContent: "flex-end",
        fontFamily: "var(--font-pulse-sans)",
      }}
      onClick={(e) => {
        if (e.target === e.currentTarget && !busyId) onClose?.();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Cashflow adjustments"
        style={{
          width: "100%",
          maxWidth: "560px",
          height: "100%",
          background: "#fff",
          display: "flex",
          flexDirection: "column",
          boxShadow: "-8px 0 32px rgba(15, 23, 42, 0.16)",
        }}
      >
        <div
          style={{
            padding: "calc(16px + env(safe-area-inset-top, 0px)) max(20px, env(safe-area-inset-right, 0px)) 16px 20px",
            borderBottom: "1px solid #e2e8f0",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: "12px",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
              Cashflow adjustments
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginTop: "2px" }}>
              {filteredItems.length} item{filteredItems.length === 1 ? "" : "s"} · {clientName || "Client"}
            </div>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {!isReadOnly && (
              <button
                type="button"
                onClick={() => onAdd?.()}
                disabled={!schemaReady}
                style={{
                  padding: "7px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: schemaReady ? "#0047AB" : "#94a3b8",
                  color: "#fff",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: schemaReady ? "pointer" : "default",
                }}
              >
                Add adjustment
              </button>
            )}
            <button
              type="button"
              onClick={onClose}
              aria-label="Close drawer"
              style={{
                background: "transparent",
                border: "none",
                fontSize: "20px",
                color: "#64748b",
                cursor: "pointer",
                padding: "4px 6px",
              }}
            >
              ×
            </button>
          </div>
        </div>

        {!schemaReady && (
          <div
            style={{
              margin: "12px 20px 0",
              padding: "10px 12px",
              borderRadius: "8px",
              background: "#fffbeb",
              border: "1px solid #fde68a",
              color: "#92400e",
              fontSize: "var(--pma-text-sm, 12px)",
            }}
          >
            {isSysAdmin
              ? "Composable adjustments database migration (0056) is pending. Existing forecast adjustments and tax bills are shown read-only until applied."
              : "Cashflow adjustments are temporarily read-only while a system update completes."}
          </div>
        )}

        <div
          style={{
            padding: "12px 20px",
            borderBottom: "1px solid #f1f5f9",
            display: "grid",
            gridTemplateColumns: "1fr 1fr",
            gap: "8px",
          }}
        >
          <select
            aria-label="Filter by month range"
            value={periodFilter}
            onChange={(e) => setPeriodFilter(e.target.value)}
            style={{
              padding: "6px 8px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              color: "#0f172a",
            }}
          >
            <option value="forecast">Forecast months</option>
            <option value="all">All months (incl. closed)</option>
            <option value="closed">Closed months{closedItemCount > 0 ? ` (${closedItemCount})` : ""}</option>
          </select>
          <select
            value={statusFilter}
            onChange={(e) => setStatusFilter(e.target.value)}
            style={{
              padding: "6px 8px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              color: "#0f172a",
            }}
          >
            <option value="all">All statuses</option>
            <option value="active">Active</option>
            <option value="inactive">Paused</option>
          </select>
          <select
            value={typeFilter}
            onChange={(e) => setTypeFilter(e.target.value)}
            style={{
              padding: "6px 8px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              color: "#0f172a",
            }}
          >
            <option value="all">All types</option>
            <option value="manual">One-off</option>
            <option value="timing_shift">Timing shift</option>
            <option value="recurring">Recurring</option>
            <option value="recon_override">Bank reconciled</option>
            <option value="recon_carryover">Recon carry-over</option>
            <option value="commission_auto">Commission timing</option>
            <option value="tax_bill">Tax bills</option>
          </select>
          <select
            value={categoryFilter}
            onChange={(e) => setCategoryFilter(e.target.value)}
            style={{
              padding: "6px 8px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              color: "#0f172a",
            }}
          >
            <option value="all">All categories</option>
            {categories.map(([k, lbl]) => (
              <option key={k} value={k}>
                {lbl}
              </option>
            ))}
          </select>
        </div>

        {error && (
          <div
            style={{
              margin: "12px 20px 0",
              padding: "8px 12px",
              borderRadius: "6px",
              background: "#fef2f2",
              border: "1px solid #fecaca",
              color: "#b91c1c",
              fontSize: "var(--pma-text-sm, 12px)",
            }}
          >
            {error}
          </div>
        )}

        <div style={{ flex: 1, overflowY: "auto", padding: "12px max(20px, env(safe-area-inset-right, 0px)) calc(20px + env(safe-area-inset-bottom, 0px)) 20px", display: "flex", flexDirection: "column", gap: "10px", minHeight: 0, WebkitOverflowScrolling: "touch" }}>
          {filteredItems.length === 0 ? (
            <div style={{ textAlign: "center", padding: "36px 12px", color: "#64748b", fontSize: "var(--pma-text-base, 13px)", display: "flex", flexDirection: "column", alignItems: "center", gap: "10px" }}>
              <div>
                {periodFilter === "forecast" && closedItemCount > 0
                  ? "No active adjustments in open forecast months."
                  : "No matching cashflow adjustments found."}
              </div>
              {periodFilter === "forecast" && closedItemCount > 0 && (
                <button
                  type="button"
                  onClick={() => setPeriodFilter("closed")}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Show {closedItemCount} closed-month reconciliation item{closedItemCount === 1 ? "" : "s"}
                </button>
              )}
            </div>
          ) : (
            filteredItems.map((it) => {
              const isBusy = busyId === it.id;
              const isTax = it.sourceKind === "tax_bill";
              const sched = it.scheduleId ? scheduleMap.get(it.scheduleId) : null;
              const isClosedMonth = Boolean(latestClosedYm && String(it.periodYm || "") <= latestClosedYm);
              const displayTitle =
                isClosedMonth &&
                (it.title === "Pinned forecast total" ||
                  (it.effectMode === "formula" && it.title === "Forecast adjustment"))
                  ? "Reconciled to actual bank total"
                  : it.title === "Pinned forecast total"
                    ? "Fixed category total override"
                    : it.title;
              return (
                <div
                  key={it.id}
                  style={{
                    border: "1px solid #e2e8f0",
                    borderRadius: "8px",
                    padding: "12px",
                    background: it.isActive === false ? "#f8fafc" : "#fff",
                    opacity: it.isActive === false ? 0.72 : 1,
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px" }}>
                    <div style={{ minWidth: 0 }}>
                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700, color: "#0f172a" }}>{displayTitle}</div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px", display: "flex", flexWrap: "wrap", gap: "6px", alignItems: "center" }}>
                        <span>{it.categoryLabel}</span>
                        <span>·</span>
                        <span>{it.expectedDateYmd ? formatPulseDateDmy(it.expectedDateYmd) : formatPulseMonthYm(it.periodYm)}</span>
                        <span
                          style={{
                            padding: "1px 6px",
                            borderRadius: "999px",
                            background: isTax
                              ? "#eff6ff"
                              : it.sourceKind === "recon_override"
                                ? "#dcfce7"
                                : it.sourceKind === "recon_carryover"
                                  ? "#ede9fe"
                                  : "#f1f5f9",
                            color: isTax
                              ? "#1d4ed8"
                              : it.sourceKind === "recon_override"
                                ? "#166534"
                                : it.sourceKind === "recon_carryover"
                                  ? "#5b21b6"
                                  : "#475569",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 600,
                          }}
                        >
                          {sourceBadgeLabel(it.sourceKind, { isClosedMonth, effectMode: it.effectMode })}
                        </span>
                        {it.supersededByRecon && (
                          <span
                            style={{
                              padding: "1px 6px",
                              borderRadius: "999px",
                              background: "#fef3c7",
                              color: "#92400e",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 600,
                            }}
                          >
                            Superseded by reconciliation
                          </span>
                        )}
                        {it.pipelineScope === "excl_only" && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>Excluding pipeline only</span>
                        )}
                        {it.pipelineScope === "incl_only" && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b" }}>Including pipeline &amp; new business</span>
                        )}
                        {it.pipelineScope === "nb_only" && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#0f766e", fontWeight: 600 }}>Including new business only</span>
                        )}
                        {it.isActive === false && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#b45309", fontWeight: 600 }}>Paused</span>
                        )}
                      </div>
                    </div>
                    <div
                      style={{
                        fontSize: "var(--pma-text-base, 13px)",
                        fontWeight: 700,
                        color: it.supersededByRecon
                          ? "#94a3b8"
                          : Number(it.amount) < 0
                            ? "#b91c1c"
                            : "#047857",
                        textDecoration: it.supersededByRecon ? "line-through" : "none",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {fmtAmount(it.amount, currencySymbol, it.effectMode)}
                    </div>
                  </div>

                  {it.clientNote && (
                    <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569" }}>
                      {isSysAdmin ? it.clientNote : sanitizeSpreadsheetTerms(it.clientNote)}
                    </div>
                  )}
                  {it.internalNote && (
                    <div
                      style={{
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        color: "#92400e",
                        background: "#fffbeb",
                        border: "1px solid #fde68a",
                        borderRadius: "6px",
                        padding: "4px 8px",
                      }}
                    >
                      Internal: {isSysAdmin ? it.internalNote : sanitizeSpreadsheetTerms(it.internalNote)}
                    </div>
                  )}

                  <div style={{ display: "flex", alignItems: "center", gap: "8px", marginTop: "2px", flexWrap: "wrap" }}>
                    {isTax ? (
                      <button
                        type="button"
                        onClick={() => onManageTaxBill?.(it)}
                        style={{
                          padding: "4px 9px",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          borderRadius: "5px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          cursor: "pointer",
                        }}
                      >
                        Manage tax bill
                      </button>
                    ) : (
                      <>
                        {schemaReady && !it.isVirtualLegacy && !isReadOnly && (
                          <>
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() =>
                                it.sourceKind === "timing_shift" && sched
                                  ? onEditSchedule?.(sched)
                                  : onEditItem?.(it)
                              }
                              style={{
                                padding: "4px 9px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                background: "#fff",
                                color: "#334155",
                                cursor: "pointer",
                              }}
                            >
                              {it.sourceKind === "timing_shift" ? "Edit shift" : "Edit"}
                            </button>
                            {sched && it.sourceKind === "recurring" && (
                              <button
                                type="button"
                                disabled={isBusy}
                                onClick={() => onEditSchedule?.(sched)}
                                style={{
                                  padding: "4px 9px",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  fontWeight: 600,
                                  borderRadius: "5px",
                                  border: "1px solid #cbd5e1",
                                  background: "#fff",
                                  color: "#334155",
                                  cursor: "pointer",
                                }}
                              >
                                Edit series
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={isBusy}
                              onClick={() => handleToggle(it)}
                              style={{
                                padding: "4px 9px",
                                fontSize: "var(--pma-text-xs, 11.5px)",
                                fontWeight: 600,
                                borderRadius: "5px",
                                border: "1px solid #cbd5e1",
                                background: "#fff",
                                color: "#475569",
                                cursor: "pointer",
                              }}
                            >
                              {it.isActive === false ? "Enable" : "Pause"}
                            </button>
                          </>
                        )}
                        {!isReadOnly && schemaReady && (
                          <button
                            type="button"
                            disabled={isBusy}
                            onClick={() =>
                              handleDelete(it, it.sourceKind === "timing_shift" ? "schedule" : "item")
                            }
                            style={{
                              padding: "4px 9px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: 600,
                              borderRadius: "5px",
                              border: "1px solid #fecaca",
                              background: "#fef2f2",
                              color: "#b91c1c",
                              cursor: "pointer",
                            }}
                          >
                            Delete
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
