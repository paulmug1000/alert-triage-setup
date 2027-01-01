import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { parseMoney } from "../../utils/formatMoney";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import {
  computeBudgetSectionCopyPlan,
  computeEmployerMonthlyCost,
  formatBudgetDateDMmmYy,
  formatCleanFyLabel,
  parseBudgetDateToSerial,
} from "../../utils/budgetCalcHelper";

// ─────────────────────────────────────────────────────────────────────────────
// PULL LATEST EMPLOYEES MODAL
// ─────────────────────────────────────────────────────────────────────────────
const getPullEmployeeMatchKey = (m) => m?.budgetItemUuid || m?.employeeId || String(m?.sheetRow ?? "");
const getPullEmployeeRemoveKey = (b) => b?.budgetItemUuid || b?.budgetItemId || String(b?.sheetRow ?? "");

export function PullEmployeesModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  fyStartYm = "",
  activeFyLabel,
  isSalaryParityFy = false,
  formatMoney2,
  onApplied,
  isSysAdmin = false,
}) {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [syncMode, setSyncMode] = useState("merge"); // "merge" | "overwrite"
  const [includeLeavers, setIncludeLeavers] = useState(false);
  const [selectedUpdateRows, setSelectedUpdateRows] = useState(new Set());
  const [selectedAdditionIds, setSelectedAdditionIds] = useState(new Set());
  const [removeBudgetRows, setRemoveBudgetRows] = useState(new Set());
  const baselineRef = useRef(null);
  const mobileViewport = useMobileVisualViewport(isOpen);

  useEffect(() => {
    if (!isOpen || !selectedClient) {
      baselineRef.current = null;
      return undefined;
    }
    let cancelled = false;
    baselineRef.current = null;
    setSyncMode("merge");
    setIncludeLeavers(false);
    setLoading(true);
    setError("");
    setPreview(null);
    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_pull_employees",
        clientName: selectedClient.clientName,
        clientId: selectedClient.clientId,
        selectedFyIdx,
        ...(fyStartYm ? { fyStartYm } : {}),
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) throw new Error(d?.error || "Failed to load latest employee details");
        setPreview(d);
        const initUpdate = new Set(
          (d.matched || [])
            .filter((m) => m.hasChanges && !m.isHistoricalLeaver)
            .map((m) => getPullEmployeeMatchKey(m))
            .filter(Boolean)
        );
        const initAdd = new Set(
          (d.newFromSalaries || [])
            .filter((n) => !n.isHistoricalLeaver)
            .map((n) => n.employeeId)
        );
        setSelectedUpdateRows(initUpdate);
        setSelectedAdditionIds(initAdd);
        setRemoveBudgetRows(new Set());
        baselineRef.current = JSON.stringify({
          syncMode: "merge",
          updateRows: [...initUpdate].sort(),
          additionIds: [...initAdd].sort(),
          removeRows: [],
        });
      })
      .catch((err) => {
        const msg = err.message || "Failed to load latest employee details";
        if (!cancelled) setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedClient, selectedFyIdx, fyStartYm, isSysAdmin]);

  const visibleMatched = useMemo(() => {
    if (!preview?.matched) return [];
    return preview.matched.filter((m) => includeLeavers || !m.isHistoricalLeaver);
  }, [preview, includeLeavers]);

  const visibleNew = useMemo(() => {
    if (!preview?.newFromSalaries) return [];
    return preview.newFromSalaries.filter((n) => includeLeavers || !n.isHistoricalLeaver);
  }, [preview, includeLeavers]);

  const allActuals = useMemo(() => {
    if (Array.isArray(preview?.actualEmployees)) {
      return preview.actualEmployees;
    }
    const list = [];
    for (const m of preview?.matched || []) {
      list.push({
        employeeId: m.employeeId,
        name: m.name,
        equivSalary: m.latest?.equivSalary ?? 0,
        startDate: m.latest?.startDate || "",
        endDate: m.latest?.endDate || "",
        deliveryPct: m.latest?.deliveryPct ?? 0,
        isHistoricalLeaver: Boolean(m.isHistoricalLeaver),
      });
    }
    for (const n of preview?.newFromSalaries || []) {
      list.push({
        employeeId: n.employeeId,
        name: n.name,
        equivSalary: n.equivSalary ?? 0,
        startDate: n.startDate || "",
        endDate: n.endDate || "",
        deliveryPct: n.deliveryPct ?? 0,
        isHistoricalLeaver: Boolean(n.isHistoricalLeaver),
      });
    }
    return list.sort((a, b) =>
      String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" })
    );
  }, [preview]);

  const visibleActualsForOverwrite = useMemo(() => {
    return allActuals.filter((e) => includeLeavers || !e.isHistoricalLeaver);
  }, [allActuals, includeLeavers]);

  const hiddenLeaversCount = useMemo(() => {
    if (!preview || includeLeavers) return 0;
    const mCount = (preview.matched || []).filter((m) => m.isHistoricalLeaver).length;
    const nCount = (preview.newFromSalaries || []).filter((n) => n.isHistoricalLeaver).length;
    return mCount + nCount;
  }, [preview, includeLeavers]);

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(applying),
    hasUnsavedChanges: Boolean(
      baselineRef.current &&
        JSON.stringify({
          syncMode,
          updateRows: [...selectedUpdateRows].sort(),
          additionIds: [...selectedAdditionIds].sort(),
          removeRows: [...removeBudgetRows].sort(),
        }) !== baselineRef.current
    ),
  });

  if (!isOpen) return null;

  const isOverwriteMode = syncMode === "overwrite";
  const currentBudgetCount =
    preview?.currentBudgetEmployeeCount ??
    ((preview?.matched?.length || 0) + (preview?.budgetOnly?.length || 0));
  const exceedsBudgetCap = isOverwriteMode && visibleActualsForOverwrite.length > 55;

  const handleApply = async () => {
    if (!preview || applying || exceedsBudgetCap) return;
    setApplying(true);
    setError("");
    try {
      if (isOverwriteMode) {
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "apply_pull_employees",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            selectedFyIdx,
            ...(fyStartYm ? { fyStartYm } : {}),
            overwriteAll: true,
            updates: [],
            additions: visibleActualsForOverwrite.map((e) => ({
              name: e.name,
              equivSalary: e.equivSalary,
              fteSalary: e.fteSalary,
              fte: e.fte,
              pensionOptIn: e.pensionOptIn,
              startDate: e.startDate,
              endDate: e.endDate,
              deliveryPct: e.deliveryPct,
            })),
            removeSheetRows: [],
            removeBudgetItemUuids: [],
          }),
        });
        const data = await res.json();
        if (!res.ok || !data.success) {
          throw new Error(data?.error || "Failed to overwrite budget employees");
        }
        onApplied?.(data);
        onClose();
        return;
      }

      const updates = visibleMatched
        .filter((m) => selectedUpdateRows.has(getPullEmployeeMatchKey(m)))
        .map((m) => ({
          sheetRow: m.sheetRow,
          budgetItemUuid: m.budgetItemUuid || null,
          name: m.name,
          equivSalary: m.latest.equivSalary,
          fteSalary: m.latest.fteSalary,
          fte: m.latest.fte,
          pensionOptIn: m.latest.pensionOptIn,
          startDate: m.latest.startDate,
          endDate: m.latest.endDate,
          deliveryPct: m.latest.deliveryPct,
        }));
      const additions = visibleNew
        .filter((n) => selectedAdditionIds.has(n.employeeId))
        .map((n) => ({
          name: n.name,
          equivSalary: n.equivSalary,
          fteSalary: n.fteSalary,
          fte: n.fte,
          pensionOptIn: n.pensionOptIn,
          startDate: n.startDate,
          endDate: n.endDate,
          deliveryPct: n.deliveryPct,
        }));
      const selectedBudgetOnly = (preview.budgetOnly || []).filter((b) =>
        removeBudgetRows.has(getPullEmployeeRemoveKey(b))
      );
      const removeSheetRows = selectedBudgetOnly
        .map((b) => Number(b.sheetRow))
        .filter((n) => Number.isInteger(n) && n > 0);
      const removeBudgetItemUuids = selectedBudgetOnly
        .map((b) => b.budgetItemUuid || b.budgetItemId || null)
        .filter(Boolean);

      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_employees",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          selectedFyIdx,
          ...(fyStartYm ? { fyStartYm } : {}),
          overwriteAll: false,
          updates,
          additions,
          removeSheetRows,
          removeBudgetItemUuids,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to apply employee updates");
      }
      onApplied?.(data);
      onClose();
    } catch (err) {
      const msg = err.message || "Failed to apply employee updates";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setApplying(false);
    }
  };

  const totalActions = isOverwriteMode
    ? visibleActualsForOverwrite.length + currentBudgetCount
    : selectedUpdateRows.size + selectedAdditionIds.size + removeBudgetRows.size;

  return (
    <div
      onClick={() => !applying && onClose()}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
          width: "100%",
          maxWidth: "820px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div
          style={{
            padding: "14px 20px",
            background: "#312e81",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              Pull latest employee information
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c7d2fe", marginTop: "2px" }}>
              Merge current staff from Salaries into Budget (dividends are not changed)
            </div>
          </div>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ padding: "18px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1 }}
        >
          {loading ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "30px 0", justifyContent: "center", color: "#475569", fontSize: "var(--pma-text-base, 13px)" }}>
              <Spinner size={18} color="#312e81" />
              <span>Comparing Salaries roster against Budget...</span>
            </div>
          ) : error ? (
            <div style={{ padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-base, 13px)" }}>
              {error}
            </div>
          ) : preview ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "18px" }}>
              <div style={{ display: "inline-flex", alignSelf: "flex-start", background: "#e2e8f0", padding: "3px", borderRadius: "6px", gap: "3px" }}>
                {[
                  { id: "merge", label: "Merge changes" },
                  { id: "overwrite", label: "Overwrite all with actuals" },
                ].map((opt) => {
                  const active = syncMode === opt.id;
                  const activeColor = opt.id === "overwrite" ? "#991b1b" : "#312e81";
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={applying}
                      onClick={() => setSyncMode(opt.id)}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: active ? 700 : 500,
                        background: active ? "#ffffff" : "transparent",
                        color: active ? activeColor : "#475569",
                        cursor: applying ? "not-allowed" : "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px", padding: "10px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer", fontWeight: 600 }}>
                  <input
                    type="checkbox"
                    checked={includeLeavers}
                    onChange={(e) => setIncludeLeavers(e.target.checked)}
                  />
                  <span>
                    Include historical leavers (left before {activeFyLabel}
                    {preview.fyStartDate ? ` · ${preview.fyStartDate}` : ""})
                  </span>
                </label>
                {hiddenLeaversCount > 0 && (
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                    {hiddenLeaversCount} historical leaver{hiddenLeaversCount === 1 ? "" : "s"} hidden
                  </span>
                )}
              </div>

              {isOverwriteMode ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
                  <div
                    style={{
                      padding: "12px 14px",
                      borderRadius: "8px",
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      color: "#7f1d1d",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      lineHeight: 1.5,
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#991b1b", marginBottom: "4px" }}>
                      Replace entire budget employee list with actuals
                    </div>
                    <div>
                      The budget employee list is shared across all financial years (start and end dates determine which months each person appears in).
                      Applying this will remove all <strong>{currentBudgetCount}</strong> existing budget employee{" "}
                      {currentBudgetCount === 1 ? "entry" : "entries"}
                      {(preview.budgetOnly?.length || 0) > 0
                        ? ` (including ${preview.budgetOnly.length} budget-only / planned ${preview.budgetOnly.length === 1 ? "hire" : "hires"})`
                        : ""}{" "}
                      and replace them with the <strong>{visibleActualsForOverwrite.length}</strong> actual{" "}
                      {visibleActualsForOverwrite.length === 1 ? "employee" : "employees"} shown below. Dividends are not changed.
                    </div>
                    {!includeLeavers && hiddenLeaversCount > 0 && (
                      <div style={{ marginTop: "6px", color: "#991b1b" }}>
                        {hiddenLeaversCount} historical leaver{hiddenLeaversCount === 1 ? " who left" : "s who left"} before {activeFyLabel} will not be copied unless you tick &ldquo;Include historical leavers&rdquo; above.
                      </div>
                    )}
                  </div>

                  {exceedsBudgetCap && (
                    <div
                      style={{
                        padding: "10px 12px",
                        borderRadius: "6px",
                        background: "#fef2f2",
                        border: "1px solid #f87171",
                        color: "#b91c1c",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: 600,
                      }}
                    >
                      Budget supports a maximum of 55 employee entries ({visibleActualsForOverwrite.length} selected). Uncheck &ldquo;Include historical leavers&rdquo; or trim the Salaries list before overwriting.
                    </div>
                  )}

                  <div>
                    <h4 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                      Actual employees to copy into budget ({visibleActualsForOverwrite.length})
                    </h4>
                    {visibleActualsForOverwrite.length === 0 ? (
                      <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "8px 0" }}>
                        No actual employees found to copy. Applying will clear all existing budget employee entries.
                      </div>
                    ) : (
                      <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                          <thead>
                            <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                              <th style={{ padding: "7px 8px" }}>Employee</th>
                              {isSalaryParityFy || preview?.isSalaryParityFy ? (
                                <>
                                  <th style={{ padding: "7px 8px", textAlign: "right" }}>FTE salary</th>
                                  <th style={{ padding: "7px 8px", textAlign: "center" }}>FTE</th>
                                  <th style={{ padding: "7px 8px", textAlign: "center" }}>Pension</th>
                                </>
                              ) : (
                                <th style={{ padding: "7px 8px", textAlign: "right" }}>Equiv salary</th>
                              )}
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>Start</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>End</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>Del %</th>
                            </tr>
                          </thead>
                          <tbody>
                            {visibleActualsForOverwrite.map((emp) => (
                              <tr key={emp.employeeId || emp.name} style={{ borderTop: "1px solid #f1f5f9", background: "#ffffff" }}>
                                <td style={{ padding: "7px 8px", fontWeight: 600, color: "#1e293b" }}>
                                  {emp.name}
                                  {emp.isHistoricalLeaver && (
                                    <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", background: "#f1f5f9", color: "#64748b", padding: "1px 6px", borderRadius: "4px" }}>
                                      Historical leaver
                                    </span>
                                  )}
                                </td>
                                {isSalaryParityFy || preview?.isSalaryParityFy ? (
                                  <>
                                    <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                      {formatMoney2(emp.fteSalary ?? emp.equivSalary)}
                                    </td>
                                    <td style={{ padding: "7px 8px", textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
                                      {emp.fte ?? 1}
                                    </td>
                                    <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                      {emp.pensionOptIn !== false ? "Yes" : "No"}
                                    </td>
                                  </>
                                ) : (
                                  <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {formatMoney2(emp.equivSalary)}
                                  </td>
                                )}
                                <td style={{ padding: "7px 8px", textAlign: "center" }}>{emp.startDate || "—"}</td>
                                <td style={{ padding: "7px 8px", textAlign: "center" }}>{emp.endDate || "—"}</td>
                                <td style={{ padding: "7px 8px", textAlign: "center" }}>{emp.deliveryPct}%</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </div>
                </div>
              ) : (
                <>
              {/* 1. Matched Employees */}
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                  <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                    Existing employees to update ({visibleMatched.length})
                  </h4>
                  <div style={{ display: "flex", gap: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
                    <button
                      type="button"
                      onClick={() =>
                        setSelectedUpdateRows(
                          new Set(visibleMatched.map((m) => getPullEmployeeMatchKey(m)).filter(Boolean))
                        )
                      }
                      style={{ background: "none", border: "none", color: "#312e81", fontWeight: 600, cursor: "pointer", padding: 0 }}
                    >
                      Select all
                    </button>
                    <span style={{ color: "#cbd5e1" }}>|</span>
                    <button
                      type="button"
                      onClick={() => setSelectedUpdateRows(new Set())}
                      style={{ background: "none", border: "none", color: "#64748b", fontWeight: 600, cursor: "pointer", padding: 0 }}
                    >
                      Clear
                    </button>
                  </div>
                </div>
                {visibleMatched.length === 0 ? (
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "8px 0" }}>
                    No matching employees found in Budget.
                  </div>
                ) : (
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                          <th style={{ padding: "7px 8px", width: "32px" }} />
                          <th style={{ padding: "7px 8px" }}>Employee</th>
                          {isSalaryParityFy || preview?.isSalaryParityFy ? (
                            <>
                              <th style={{ padding: "7px 8px", textAlign: "right" }}>FTE salary</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>FTE</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>Pension</th>
                            </>
                          ) : (
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Equiv salary</th>
                          )}
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Start</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>End</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Del %</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleMatched.map((m) => {
                          const mKey = getPullEmployeeMatchKey(m);
                          const checked = selectedUpdateRows.has(mKey);
                          const showParityCols = isSalaryParityFy || preview?.isSalaryParityFy;
                          return (
                            <tr key={mKey} style={{ borderTop: "1px solid #f1f5f9", background: m.hasChanges ? "#fffbeb" : "#ffffff" }}>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedUpdateRows((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(mKey)) next.delete(mKey);
                                      else next.add(mKey);
                                      return next;
                                    });
                                  }}
                                />
                              </td>
                              <td style={{ padding: "7px 8px", fontWeight: 600, color: "#1e293b" }}>
                                {m.name}
                                {!m.hasChanges && (
                                  <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", background: "#f1f5f9", color: "#64748b", padding: "1px 6px", borderRadius: "4px" }}>
                                    Up to date
                                  </span>
                                )}
                              </td>
                              {showParityCols ? (
                                <>
                                  <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {m.diffs.fteSalary ? (
                                      <span>
                                        <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "5px" }}>
                                          {formatMoney2(m.current.fteSalary ?? m.current.equivSalary)}
                                        </span>
                                        <strong style={{ color: "#15803d" }}>{formatMoney2(m.latest.fteSalary ?? m.latest.equivSalary)}</strong>
                                      </span>
                                    ) : (
                                      formatMoney2(m.latest.fteSalary ?? m.latest.equivSalary)
                                    )}
                                  </td>
                                  <td style={{ padding: "7px 8px", textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
                                    {m.diffs.fte ? (
                                      <span>
                                        <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "4px" }}>
                                          {m.current.fte ?? 1}
                                        </span>
                                        <strong style={{ color: "#15803d" }}>{m.latest.fte ?? 1}</strong>
                                      </span>
                                    ) : (
                                      m.latest.fte ?? 1
                                    )}
                                  </td>
                                  <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                    {m.diffs.pensionOptIn ? (
                                      <span>
                                        <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "4px" }}>
                                          {m.current.pensionOptIn !== false ? "Yes" : "No"}
                                        </span>
                                        <strong style={{ color: "#15803d" }}>{m.latest.pensionOptIn !== false ? "Yes" : "No"}</strong>
                                      </span>
                                    ) : (
                                      m.latest.pensionOptIn !== false ? "Yes" : "No"
                                    )}
                                  </td>
                                </>
                              ) : (
                                <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                  {m.diffs.equivSalary ? (
                                    <span>
                                      <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "5px" }}>
                                        {formatMoney2(m.current.equivSalary)}
                                      </span>
                                      <strong style={{ color: "#15803d" }}>{formatMoney2(m.latest.equivSalary)}</strong>
                                    </span>
                                  ) : (
                                    formatMoney2(m.latest.equivSalary)
                                  )}
                                </td>
                              )}
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                {m.diffs.startDate ? (
                                  <span>
                                    <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "4px" }}>
                                      {m.current.startDate || "—"}
                                    </span>
                                    <strong style={{ color: "#15803d" }}>{m.latest.startDate || "—"}</strong>
                                  </span>
                                ) : (
                                  m.latest.startDate || "—"
                                )}
                              </td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                {m.diffs.endDate ? (
                                  <span>
                                    <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "4px" }}>
                                      {m.current.endDate || "—"}
                                    </span>
                                    <strong style={{ color: "#15803d" }}>{m.latest.endDate || "—"}</strong>
                                  </span>
                                ) : (
                                  m.latest.endDate || "—"
                                )}
                              </td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                {m.diffs.deliveryPct ? (
                                  <span>
                                    <span style={{ color: "#94a3b8", textDecoration: "line-through", marginRight: "4px" }}>
                                      {m.current.deliveryPct}%
                                    </span>
                                    <strong style={{ color: "#15803d" }}>{m.latest.deliveryPct}%</strong>
                                  </span>
                                ) : (
                                  `${m.latest.deliveryPct}%`
                                )}
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* 2. New Employees from Salaries */}
              <div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px" }}>
                  <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                    New employees to add ({visibleNew.length})
                  </h4>
                  {visibleNew.length > 0 && (
                    <div style={{ display: "flex", gap: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
                      <button
                        type="button"
                        onClick={() => setSelectedAdditionIds(new Set(visibleNew.map((n) => n.employeeId)))}
                        style={{ background: "none", border: "none", color: "#312e81", fontWeight: 600, cursor: "pointer", padding: 0 }}
                      >
                        Select all
                      </button>
                      <span style={{ color: "#cbd5e1" }}>|</span>
                      <button
                        type="button"
                        onClick={() => setSelectedAdditionIds(new Set())}
                        style={{ background: "none", border: "none", color: "#64748b", fontWeight: 600, cursor: "pointer", padding: 0 }}
                      >
                        Clear
                      </button>
                    </div>
                  )}
                </div>
                {visibleNew.length === 0 ? (
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                    All active employees are already included in the budget.
                  </div>
                ) : (
                  <div style={{ border: "1px solid #bbf7d0", borderRadius: "6px", overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ background: "#f0fdf4", color: "#166534", textAlign: "left" }}>
                          <th style={{ padding: "7px 8px", width: "32px" }} />
                          <th style={{ padding: "7px 8px" }}>Employee</th>
                          {isSalaryParityFy || preview?.isSalaryParityFy ? (
                            <>
                              <th style={{ padding: "7px 8px", textAlign: "right" }}>FTE salary</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>FTE</th>
                              <th style={{ padding: "7px 8px", textAlign: "center" }}>Pension</th>
                            </>
                          ) : (
                            <th style={{ padding: "7px 8px", textAlign: "right" }}>Equiv salary</th>
                          )}
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Start</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>End</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Del %</th>
                        </tr>
                      </thead>
                      <tbody>
                        {visibleNew.map((n) => {
                          const checked = selectedAdditionIds.has(n.employeeId);
                          const showParityCols = isSalaryParityFy || preview?.isSalaryParityFy;
                          return (
                            <tr key={n.employeeId} style={{ borderTop: "1px solid #dcfce7" }}>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => {
                                    setSelectedAdditionIds((prev) => {
                                      const next = new Set(prev);
                                      if (next.has(n.employeeId)) next.delete(n.employeeId);
                                      else next.add(n.employeeId);
                                      return next;
                                    });
                                  }}
                                />
                              </td>
                              <td style={{ padding: "7px 8px", fontWeight: 600, color: "#1e293b" }}>{n.name}</td>
                              {showParityCols ? (
                                <>
                                  <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                    {formatMoney2(n.fteSalary ?? n.equivSalary)}
                                  </td>
                                  <td style={{ padding: "7px 8px", textAlign: "center", fontVariantNumeric: "tabular-nums" }}>
                                    {n.fte ?? 1}
                                  </td>
                                  <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                    {n.pensionOptIn !== false ? "Yes" : "No"}
                                  </td>
                                </>
                              ) : (
                                <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                  {formatMoney2(n.equivSalary)}
                                </td>
                              )}
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>{n.startDate || "—"}</td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>{n.endDate || "—"}</td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>{n.deliveryPct}%</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>

              {/* 3. Budget-only Planned Hires */}
              {preview.budgetOnly?.length > 0 && (
                <div>
                  <h4 style={{ margin: "0 0 8px", fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                    Planned hires in Budget only ({preview.budgetOnly.length})
                  </h4>
                  <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", marginBottom: "8px" }}>
                    These entries are not on the Salaries roster and will be kept by default. Tick &ldquo;Remove&rdquo; only for entries you wish to delete.
                  </div>
                  <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", color: "#475569", textAlign: "left" }}>
                          <th style={{ padding: "7px 8px" }}>Name</th>
                          <th style={{ padding: "7px 8px", textAlign: "right" }}>Equiv salary</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Start</th>
                          <th style={{ padding: "7px 8px", textAlign: "center" }}>Action</th>
                        </tr>
                      </thead>
                      <tbody>
                        {preview.budgetOnly.map((b) => {
                          const bKey = getPullEmployeeRemoveKey(b);
                          const markedRemove = removeBudgetRows.has(bKey);
                          return (
                            <tr key={bKey} style={{ borderTop: "1px solid #f1f5f9", background: markedRemove ? "#fef2f2" : "#ffffff" }}>
                              <td style={{ padding: "7px 8px", fontWeight: 600, color: markedRemove ? "#b91c1c" : "#1e293b" }}>
                                {b.name}
                              </td>
                              <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                {formatMoney2(b.equivSalary)}
                              </td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>{b.startDate || "—"}</td>
                              <td style={{ padding: "7px 8px", textAlign: "center" }}>
                                <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", color: markedRemove ? "#b91c1c" : "#475569" }}>
                                  <input
                                    type="checkbox"
                                    checked={markedRemove}
                                    onChange={() => {
                                      setRemoveBudgetRows((prev) => {
                                        const next = new Set(prev);
                                        if (next.has(bKey)) next.delete(bKey);
                                        else next.add(bKey);
                                        return next;
                                      });
                                    }}
                                  />
                                  <span>Remove</span>
                                </label>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}
                </>
              )}
            </div>
          ) : null}
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: isOverwriteMode ? "#991b1b" : "#475569", fontWeight: isOverwriteMode ? 600 : 400 }}>
            {isOverwriteMode
              ? `Remove all ${currentBudgetCount} existing · import ${visibleActualsForOverwrite.length} actual employee(s)`
              : `${selectedUpdateRows.size} update(s), ${selectedAdditionIds.size} addition(s), ${removeBudgetRows.size} removal(s)`}
          </span>
          <div style={{ display: "flex", gap: "10px" }}>
            <button
              type="button"
              disabled={applying}
              onClick={onClose}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={applying || loading || exceedsBudgetCap || totalActions === 0}
              onClick={handleApply}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background:
                  exceedsBudgetCap || totalActions === 0
                    ? "#94a3b8"
                    : isOverwriteMode
                      ? "#b91c1c"
                      : "#312e81",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: !exceedsBudgetCap && totalActions > 0 && !applying ? "pointer" : "not-allowed",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {applying && <Spinner size={13} color="#ffffff" />}
              <span>{isOverwriteMode ? "Overwrite all with actuals" : "Apply employee changes"}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// PLANNED SALARY INCREASES MODAL
// ─────────────────────────────────────────────────────────────────────────────
const getSalaryModalEmpKey = (e) => {
  if (!e || typeof e !== "object") return "";
  if (e.employeeId) return String(e.employeeId);
  if (e.employeeUuid) return String(e.employeeUuid);
  if (e.sheetRow !== undefined && e.sheetRow !== null && e.sheetRow !== "") return String(e.sheetRow);
  return "";
};

export function SalaryIncreasesModal({
  isOpen,
  onClose,
  selectedClient,
  employees = [], // [{ sheetRow?, employeeId, name, equivSalary?, fteSalary?, fte?, pensionOptIn? }]
  rules = [],
  payrollTaxTable,
  currencySymbol = "£",
  thousandsSeparator = undefined,
  formatMoney2,
  onSaved,
  isSysAdmin = false,
  mode = "budget", // "budget" | "live"
  surface = "pma", // "pma" | "portal"
  hasBudget = true,
  fyIdx = 0,
  fyStartYm = "",
  fyLabel = "",
  perFyListsEnabled = false,
  isSalaryParityFy = false,
  budgetSyncMeta = null,
  readOnly = false,
}) {
  const isLiveMode = mode === "live";
  const useFteSalary = isLiveMode || Boolean(isSalaryParityFy);
  const isPortalSurface = surface === "portal";
  const mobileViewport = useMobileVisualViewport(isOpen);
  const [localRules, setLocalRules] = useState([]);
  const [editingRuleId, setEditingRuleId] = useState(null);
  const [scope, setScope] = useState("all"); // "all" | "employee"
  const [selectedEmpKey, setSelectedEmpKey] = useState("");
  const [adjustmentType, setAdjustmentType] = useState("pct"); // "pct" | "fixed" | "target_salary"
  const [amountInput, setAmountInput] = useState("3");
  const [effectiveDate, setEffectiveDate] = useState("");
  const [label, setLabel] = useState("");
  const [excludedKeys, setExcludedKeys] = useState(new Set());
  const [empSearch, setEmpSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [pullPanelOpen, setPullPanelOpen] = useState(false);
  const [pullLoading, setPullLoading] = useState(false);
  const [pullError, setPullError] = useState("");
  const [pullCandidates, setPullCandidates] = useState([]);
  const [pullSelectedIds, setPullSelectedIds] = useState(new Set());
  const [pullReplaceExisting, setPullReplaceExisting] = useState(false);
  const [pullAvailableFys, setPullAvailableFys] = useState([]);
  const [pullSelectedFyStartYm, setPullSelectedFyStartYm] = useState("");
  const [alsoApplyToLive, setAlsoApplyToLive] = useState(false);
  const [alsoApplyToBudget, setAlsoApplyToBudget] = useState(false);
  const [selectedBudgetFys, setSelectedBudgetFys] = useState([]);
  const wasOpenRef = useRef(false);
  const baselineRulesRef = useRef("[]");
  const defaultEmpKeyRef = useRef("");

  useEffect(() => {
    if (!isOpen) {
      wasOpenRef.current = false;
      return;
    }
    if (wasOpenRef.current) return;
    wasOpenRef.current = true;
    const initRules = Array.isArray(rules) ? rules.map((r) => ({ ...r })) : [];
    const initEmpKey = employees[0] ? getSalaryModalEmpKey(employees[0]) : "";
    baselineRulesRef.current = JSON.stringify(initRules);
    defaultEmpKeyRef.current = initEmpKey;
    setLocalRules(initRules);
    setEditingRuleId(null);
    setScope("all");
    setSelectedEmpKey(initEmpKey);
    setAdjustmentType("pct");
    setAmountInput("3");
    setEffectiveDate("");
    setLabel("");
    setExcludedKeys(new Set());
    setEmpSearch("");
    setError("");
    setPullPanelOpen(false);
    setPullLoading(false);
    setPullError("");
    setPullCandidates([]);
    setPullSelectedIds(new Set());
    setPullReplaceExisting(false);
    setPullAvailableFys([]);
    setPullSelectedFyStartYm("");
    setAlsoApplyToLive(false);
    setAlsoApplyToBudget(false);
    const defaultBudgetTargets = (budgetSyncMeta?.availableFys || [])
      .filter((f) => f && !f.locked && !f.liveSyncEnabled && f.fyStartYm)
      .map((f) => f.fyStartYm);
    setSelectedBudgetFys(defaultBudgetTargets);
  }, [isOpen, rules, employees, budgetSyncMeta]);

  const activeEmployees = useMemo(
    () => (employees || []).filter((e) => String(e.name || "").trim() !== ""),
    [employees]
  );

  const filteredEmployees = useMemo(() => {
    const parsedSearch = compileSearchQuery(empSearch);
    if (parsedSearch.isEmpty) return activeEmployees;
    return activeEmployees.filter((e) => matchesCompiledSearchQuery(e.name, parsedSearch));
  }, [activeEmployees, empSearch]);

  const getEmpBaseSalary = useCallback(
    (e) => {
      if (!e) return 0;
      if (useFteSalary) {
        return Number(e.fteSalary ?? e.equivSalary) || 0;
      }
      return Number(e.equivSalary) || 0;
    },
    [useFteSalary]
  );

  const getEmpFte = useCallback(
    (e) => {
      if (!useFteSalary || !e) return 1;
      const f = Number(e.fte);
      return Number.isFinite(f) && f >= 0 ? f : 1;
    },
    [useFteSalary]
  );

  const previewImpact = useMemo(() => {
    const rawAmt = String(amountInput || "").trim();
    const val = rawAmt && /[0-9]/.test(rawAmt) ? parseMoney(rawAmt.replace(/%/g, ""), thousandsSeparator) : NaN;
    if (!Number.isFinite(val)) return null;
    if (scope === "employee") {
      const emp = activeEmployees.find((e) => getSalaryModalEmpKey(e) === String(selectedEmpKey));
      if (!emp) return null;
      const baseSal = getEmpBaseSalary(emp);
      const fte = getEmpFte(emp);
      const hasPension = emp.pensionOptIn !== false;
      const nextSal =
        adjustmentType === "pct"
          ? baseSal * (1 + val / 100)
          : adjustmentType === "fixed"
            ? baseSal + val
            : val;
      const clamped = Math.max(0, Math.round(nextSal * 100) / 100);
      return {
        label: emp.name,
        baseSal,
        nextSal: clamped,
        baseCostPm: computeEmployerMonthlyCost(baseSal * fte, payrollTaxTable, { hasPension }),
        nextCostPm: computeEmployerMonthlyCost(clamped * fte, payrollTaxTable, { hasPension }),
      };
    }
    const sample = activeEmployees.find((e) => !excludedKeys.has(getSalaryModalEmpKey(e))) || activeEmployees[0];
    if (!sample) return null;
    const baseSal = getEmpBaseSalary(sample);
    const fte = getEmpFte(sample);
    const hasPension = sample.pensionOptIn !== false;
    const nextSal = adjustmentType === "pct" ? baseSal * (1 + val / 100) : baseSal + val;
    const clamped = Math.max(0, Math.round(nextSal * 100) / 100);
    const affectedCount = activeEmployees.filter((e) => !excludedKeys.has(getSalaryModalEmpKey(e))).length;
    return {
      label: `Example (${sample.name} · applies to ${affectedCount} employee${affectedCount === 1 ? "" : "s"})`,
      baseSal,
      nextSal: clamped,
      baseCostPm: computeEmployerMonthlyCost(baseSal * fte, payrollTaxTable, { hasPension }),
      nextCostPm: computeEmployerMonthlyCost(clamped * fte, payrollTaxTable, { hasPension }),
    };
  }, [amountInput, scope, selectedEmpKey, activeEmployees, adjustmentType, excludedKeys, payrollTaxTable, getEmpBaseSalary, getEmpFte, thousandsSeparator]);

  const hasUnsavedIncreasesChanges = Boolean(
    isOpen &&
      (JSON.stringify(localRules) !== baselineRulesRef.current ||
        editingRuleId !== null ||
        scope !== "all" ||
        (scope === "employee" && selectedEmpKey !== defaultEmpKeyRef.current) ||
        adjustmentType !== "pct" ||
        amountInput !== "3" ||
        String(effectiveDate || "").trim() !== "" ||
        String(label || "").trim() !== "" ||
        excludedKeys.size > 0)
  );

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: hasUnsavedIncreasesChanges,
  });

  if (!isOpen) return null;

  const resetForm = ({ keepScopeAndEmployee = false } = {}) => {
    setEditingRuleId(null);
    if (!keepScopeAndEmployee) {
      setScope("all");
      setSelectedEmpKey(activeEmployees[0] ? getSalaryModalEmpKey(activeEmployees[0]) : "");
    }
    setAdjustmentType("pct");
    setAmountInput("3");
    setEffectiveDate("");
    setLabel("");
    setExcludedKeys(new Set());
    setError("");
  };

  const hasUnsavedDraft = Boolean(
    editingRuleId ||
      String(effectiveDate || "").trim() !== "" ||
      String(label || "").trim() !== ""
  );

  const startEditRule = (rule) => {
    if (readOnly) return;
    setEditingRuleId(rule.id);
    const nextScope = rule.scope === "all" ? "all" : "employee";
    setScope(nextScope);
    if (nextScope === "employee") {
      const match =
        activeEmployees.find((e) => e.employeeId && rule.employeeId && e.employeeId === rule.employeeId) ||
        activeEmployees.find((e) => Number(e.sheetRow) && Number(e.sheetRow) === Number(rule.sheetRow));
      setSelectedEmpKey(match ? getSalaryModalEmpKey(match) : String(rule.employeeId || rule.sheetRow || ""));
      setExcludedKeys(new Set());
    } else {
      const excl = new Set();
      for (const id of rule.excludedEmployeeIds || []) {
        const match = activeEmployees.find((e) => e.employeeId === id);
        if (match) excl.add(getSalaryModalEmpKey(match));
      }
      for (const sr of rule.excludedSheetRows || []) {
        const match = activeEmployees.find((e) => Number(e.sheetRow) === Number(sr));
        if (match) excl.add(getSalaryModalEmpKey(match));
      }
      setExcludedKeys(excl);
    }
    setAdjustmentType(rule.adjustmentType || "pct");
    setAmountInput(String(rule.value ?? ""));
    setEffectiveDate(rule.effectiveDate || "");
    setLabel(rule.label || "");
    setError("");
  };

  const buildValidatedRuleFromForm = () => {
    const rawAmt = String(amountInput || "").trim();
    const numVal = rawAmt && /[0-9]/.test(rawAmt) ? parseMoney(rawAmt.replace(/%/g, ""), thousandsSeparator) : NaN;
    if (!Number.isFinite(numVal)) {
      return { error: "Please enter a valid numeric amount." };
    }
    if (adjustmentType === "pct" && (numVal < -100 || numVal > 500)) {
      return { error: "Percentage increase must be between -100% and 500%." };
    }
    if (adjustmentType === "target_salary" && numVal < 0) {
      return { error: isLiveMode ? "Target FTE salary cannot be negative." : "Target equivalent salary cannot be negative." };
    }
    const effSerial = parseBudgetDateToSerial(effectiveDate);
    if (effSerial === null) {
      return { error: "Please select an effective date." };
    }
    const formattedDate = formatBudgetDateDMmmYy(effSerial);

    let emp = null;
    if (scope === "employee") {
      emp = activeEmployees.find((e) => getSalaryModalEmpKey(e) === String(selectedEmpKey));
      if (!emp) {
        return { error: "Please select an employee." };
      }
    }

    const excludedSheetRows = [];
    const excludedEmployeeIds = [];
    const excludedEmployeeNames = [];
    if (scope === "all") {
      for (const e of activeEmployees) {
        if (excludedKeys.has(getSalaryModalEmpKey(e))) {
          if (!isPortalSurface && Number.isInteger(Number(e.sheetRow))) {
            excludedSheetRows.push(Number(e.sheetRow));
          }
          if (e.employeeId) excludedEmployeeIds.push(e.employeeId);
          if (e.name) excludedEmployeeNames.push(e.name);
        }
      }
    }

    return {
      rule: {
        id: editingRuleId || `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
        ...(perFyListsEnabled && fyStartYm && !isLiveMode ? { fyStartYm } : {}),
        scope,
        employeeId: scope === "employee" ? emp.employeeId || null : null,
        ...(!isPortalSurface ? { sheetRow: scope === "employee" ? (emp.sheetRow ?? null) : null } : {}),
        employeeName: scope === "employee" ? emp.name : "",
        excludedEmployeeIds,
        ...(!isPortalSurface ? { excludedSheetRows } : {}),
        excludedEmployeeNames,
        adjustmentType: scope === "all" && adjustmentType === "target_salary" ? "pct" : adjustmentType,
        value: Math.round(numVal * 100) / 100,
        effectiveDate: formattedDate,
        label: label.trim(),
        enabled: true,
        createdAt: editingRuleId
          ? localRules.find((r) => r.id === editingRuleId)?.createdAt || new Date().toISOString()
          : new Date().toISOString(),
      },
    };
  };

  const handleAddOrUpdateRule = () => {
    if (readOnly) return;
    setError("");
    const { rule, error: err } = buildValidatedRuleFromForm();
    if (err) {
      setError(err);
      return;
    }

    setLocalRules((prev) =>
      editingRuleId ? prev.map((r) => (r.id === editingRuleId ? rule : r)) : [...prev, rule]
    );
    resetForm({ keepScopeAndEmployee: true });
  };

  const loadPullPreview = async (requestedFyStartYm = "") => {
    if (!selectedClient || pullLoading || (isLiveMode && !hasBudget)) return;
    setPullPanelOpen(true);
    setPullLoading(true);
    setPullError("");
    setPullCandidates([]);
    setPullSelectedIds(new Set());
    try {
      let res;
      if (isLiveMode && isPortalSurface) {
        res = await fetch("/api/portal/salaries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "preview_pull_budget_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            ...(requestedFyStartYm ? { fyStartYm: requestedFyStartYm } : {}),
          }),
        });
      } else if (isLiveMode) {
        res = await fetch("/api/pma/salaries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "preview_pull_budget_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            ...(requestedFyStartYm ? { fyStartYm: requestedFyStartYm } : {}),
          }),
        });
      } else {
        res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "preview_pull_live_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            fyIdx,
            ...(fyStartYm ? { fyStartYm } : {}),
          }),
        });
      }
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to load salary increase rules");
      }
      if (isLiveMode && Array.isArray(data.availableFys)) {
        setPullAvailableFys(data.availableFys);
        setPullSelectedFyStartYm(data.selectedFyStartYm || "");
      }
      const list = Array.isArray(data.sourceRules) ? data.sourceRules : [];
      setPullCandidates(list);
      setPullSelectedIds(
        new Set(list.filter((r) => r.canPull).map((r) => String(r.sourceRuleId)))
      );
    } catch (err) {
      const msg = err?.message || "Failed to load salary increase rules";
      setPullError(isSysAdmin && !isPortalSurface ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setPullLoading(false);
    }
  };

  const handleOpenPullPanel = () => {
    loadPullPreview("");
  };

  const handleImportPulledRules = () => {
    if (readOnly) return;
    const selected = pullCandidates.filter(
      (r) => r.canPull && pullSelectedIds.has(String(r.sourceRuleId))
    );
    if (selected.length === 0) {
      setPullPanelOpen(false);
      return;
    }
    const buildSignature = (r) =>
      [
        r.scope === "all" ? "all" : "employee",
        r.scope === "employee" ? String(r.employeeId || r.employeeName || "").toLowerCase() : "",
        r.adjustmentType || "pct",
        Number(r.value) || 0,
        String(r.effectiveDate || "").toLowerCase(),
      ].join("|");

    const imported = selected.map((r) => ({
      id: `inc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      ...(perFyListsEnabled && fyStartYm && !isLiveMode ? { fyStartYm } : {}),
      scope: r.scope === "all" ? "all" : "employee",
      employeeId: r.scope === "employee" ? r.employeeId || null : null,
      ...(!isPortalSurface ? { sheetRow: r.scope === "employee" ? (r.sheetRow ?? null) : null } : {}),
      employeeName: r.scope === "employee" ? r.employeeName || "" : "",
      excludedEmployeeIds: Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds : [],
      ...(!isPortalSurface
        ? { excludedSheetRows: Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows : [] }
        : {}),
      excludedEmployeeNames: Array.isArray(r.excludedEmployeeNames) ? r.excludedEmployeeNames : [],
      adjustmentType: r.adjustmentType || "pct",
      value: Number(r.value) || 0,
      effectiveDate: r.effectiveDate,
      label: r.label || "",
      enabled: r.enabled !== false,
      createdAt: new Date().toISOString(),
    }));

    setLocalRules((prev) => {
      if (pullReplaceExisting) return imported;
      const existingSigs = new Set(prev.map(buildSignature));
      const additions = imported.filter((nr) => !existingSigs.has(buildSignature(nr)));
      return [...prev, ...additions];
    });
    setPullPanelOpen(false);
  };

  const handleSaveRules = async () => {
    if (!selectedClient || saving) return;
    let rulesToSave = localRules;
    if (hasUnsavedDraft) {
      const { rule, error: err } = buildValidatedRuleFromForm();
      if (err) {
        setError(err);
        return;
      }
      rulesToSave = editingRuleId
        ? localRules.map((r) => (r.id === editingRuleId ? rule : r))
        : [...localRules, rule];
      setLocalRules(rulesToSave);
      resetForm({ keepScopeAndEmployee: true });
    }
    if (saving || readOnly) return;
    setSaving(true);
    setError("");
    try {
      let res;
      if (isLiveMode && isPortalSurface) {
        res = await fetch("/api/portal/salaries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            rules: rulesToSave,
          }),
        });
      } else if (isLiveMode) {
        res = await fetch("/api/pma/salaries", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            rules: rulesToSave,
            alsoApplyToBudget,
            alsoApplyToBudgetFyStartYms: alsoApplyToBudget ? selectedBudgetFys : [],
          }),
        });
      } else {
        res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_salary_increase_rules",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            fyIdx,
            ...(fyStartYm ? { fyStartYm } : {}),
            rules: rulesToSave,
            alsoApplyToLive,
          }),
        });
      }
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to save salary increase rules");
      }
      onSaved?.(data);
      onClose();
    } catch (err) {
      const msg = err.message || "Failed to save salary increase rules";
      setError(isSysAdmin && !isPortalSurface ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  const describeRule = (r) => {
    const exclCount = Math.max(
      Array.isArray(r.excludedEmployeeIds) ? r.excludedEmployeeIds.length : 0,
      Array.isArray(r.excludedSheetRows) ? r.excludedSheetRows.length : 0,
      Array.isArray(r.excludedEmployeeNames) ? r.excludedEmployeeNames.length : 0
    );
    const scopeTxt =
      r.scope === "all"
        ? `All employees${exclCount ? ` (excl. ${exclCount})` : ""}`
        : r.employeeName || "Specific employee";
    const salNoun = isLiveMode ? "FTE salary" : "equiv salary";
    const valTxt =
      r.adjustmentType === "pct"
        ? `${r.value >= 0 ? "+" : ""}${r.value}%`
        : r.adjustmentType === "fixed"
          ? `${r.value >= 0 ? "+" : ""}${formatMoney2(r.value)} ${salNoun}`
          : `New ${salNoun} ${formatMoney2(r.value)}`;
    return `${scopeTxt}: ${valTxt} from ${r.effectiveDate}`;
  };

  return (
    <div
      onClick={() => !saving && onClose()}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
          width: "100%",
          maxWidth: "740px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div
          style={{
            padding: "14px 20px",
            background: "#312e81",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              {!isLiveMode && perFyListsEnabled && fyLabel
                ? `Planned salary increases (${fyLabel})`
                : "Planned salary increases"}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#c7d2fe", marginTop: "2px" }}>
              {!isLiveMode && perFyListsEnabled && fyLabel
                ? `Applies to ${fyLabel} budget · recalculates Employer NIC & pension automatically`
                : "Stackable across financial years · recalculates Employer NIC & pension automatically"}
            </div>
          </div>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ padding: "18px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1, display: "flex", flexDirection: "column", gap: "18px" }}
        >
          {error && (
            <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {error}
            </div>
          )}

          {/* Existing Saved Rules */}
          <div>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
              <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                Active increase rules ({localRules.length})
              </h4>
              {(!isLiveMode || hasBudget) && (
              <button
                type="button"
                onClick={handleOpenPullPanel}
                disabled={saving || pullLoading}
                style={{
                  padding: "4px 10px",
                  borderRadius: "5px",
                  border: "1px solid #c7d2fe",
                  background: "#eef2ff",
                  color: "#312e81",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: saving || pullLoading ? "wait" : "pointer",
                }}
              >
                {isLiveMode ? "Pull from budget" : "Pull from live salaries"}
              </button>
              )}
            </div>

            {pullPanelOpen && (
              <div style={{ marginBottom: "14px", padding: "12px 14px", borderRadius: "8px", border: "1px solid #c7d2fe", background: "#f8faff" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "8px", gap: "8px", flexWrap: "wrap" }}>
                  <strong style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#312e81" }}>
                    {isLiveMode ? "Pull salary increases from budget" : "Pull salary increases from live salaries"}
                  </strong>
                  <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                    {isLiveMode && pullAvailableFys.length > 0 && (
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#334155", fontWeight: 600 }}>
                        <span>Financial year</span>
                        <select
                          value={pullSelectedFyStartYm}
                          disabled={pullLoading}
                          onChange={(e) => loadPullPreview(e.target.value)}
                          style={{
                            padding: "3px 8px",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#1e293b",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                          }}
                        >
                          {pullAvailableFys.map((fy) => (
                            <option key={fy.fyStartYm || fy.fyIdx} value={fy.fyStartYm}>
                              {fy.label} ({fy.ruleCount} {fy.ruleCount === 1 ? "rule" : "rules"})
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    <button
                      type="button"
                      onClick={() => setPullPanelOpen(false)}
                      style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                    >
                      Close
                    </button>
                  </div>
                </div>

                {pullLoading ? (
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", padding: "8px 0" }}>
                    <Spinner size={14} color="#312e81" />
                    <span>Loading rules from {isLiveMode ? "budget" : "live salaries"}...</span>
                  </div>
                ) : pullError ? (
                  <div style={{ padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)" }}>
                    {pullError}
                  </div>
                ) : pullCandidates.length === 0 ? (
                  <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", padding: "4px 0" }}>
                    No planned salary increase rules found in {isLiveMode ? "budget" : "live salaries"}.
                  </div>
                ) : (
                  <>
                    <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "190px", overflowY: "auto", marginBottom: "10px" }}>
                      {pullCandidates.map((cand) => {
                        const checked = pullSelectedIds.has(String(cand.sourceRuleId));
                        return (
                          <label
                            key={cand.sourceRuleId}
                            style={{
                              display: "flex",
                              alignItems: "flex-start",
                              gap: "8px",
                              padding: "7px 9px",
                              borderRadius: "6px",
                              border: "1px solid #e2e8f0",
                              background: cand.canPull ? "#ffffff" : "#fffbeb",
                              cursor: cand.canPull ? "pointer" : "not-allowed",
                              opacity: cand.canPull ? 1 : 0.78,
                            }}
                          >
                            <input
                              type="checkbox"
                              disabled={!cand.canPull}
                              checked={checked}
                              onChange={() => {
                                setPullSelectedIds((prev) => {
                                  const next = new Set(prev);
                                  const k = String(cand.sourceRuleId);
                                  if (next.has(k)) next.delete(k);
                                  else next.add(k);
                                  return next;
                                });
                              }}
                              style={{ marginTop: "2px" }}
                            />
                            <div style={{ flex: 1, minWidth: 0 }}>
                              <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#1e293b" }}>
                                {describeRule(cand)}
                              </div>
                              {cand.label && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>{cand.label}</div>
                              )}
                              {!cand.canPull && cand.reason && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#b45309", fontWeight: 600, marginTop: "2px" }}>
                                  {cand.reason}
                                </div>
                              )}
                              {cand.conversionNote && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#4338ca", marginTop: "2px" }}>
                                  {cand.conversionNote}
                                </div>
                              )}
                              {Array.isArray(cand.unmatchedExclusions) && cand.unmatchedExclusions.length > 0 && (
                                <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#b45309", marginTop: "2px" }}>
                                  Excluded staff not matched: {cand.unmatchedExclusions.join(", ")}
                                </div>
                              )}
                            </div>
                          </label>
                        );
                      })}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                      <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "5px", gap: "2px" }}>
                        {[
                          { id: false, label: "Add to existing rules" },
                          { id: true, label: "Replace existing rules" },
                        ].map((opt) => (
                          <button
                            key={String(opt.id)}
                            type="button"
                            onClick={() => setPullReplaceExisting(opt.id)}
                            style={{
                              padding: "4px 9px",
                              borderRadius: "4px",
                              border: "none",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: pullReplaceExisting === opt.id ? 700 : 500,
                              background: pullReplaceExisting === opt.id ? "#ffffff" : "transparent",
                              color: pullReplaceExisting === opt.id ? "#312e81" : "#475569",
                              cursor: "pointer",
                            }}
                          >
                            {opt.label}
                          </button>
                        ))}
                      </div>
                      <div style={{ display: "flex", gap: "8px" }}>
                        <button
                          type="button"
                          onClick={() => setPullPanelOpen(false)}
                          style={{
                            padding: "5px 11px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: "#ffffff",
                            color: "#475569",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Cancel
                        </button>
                        <button
                          type="button"
                          disabled={readOnly || pullSelectedIds.size === 0}
                          onClick={handleImportPulledRules}
                          style={{
                            padding: "5px 12px",
                            borderRadius: "5px",
                            border: "none",
                            background: !readOnly && pullSelectedIds.size > 0 ? "#312e81" : "#94a3b8",
                            color: "#ffffff",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: !readOnly && pullSelectedIds.size > 0 ? "pointer" : "not-allowed",
                          }}
                        >
                          Import selected ({pullSelectedIds.size})
                        </button>
                      </div>
                    </div>
                  </>
                )}
              </div>
            )}

            {localRules.length === 0 ? (
              <div style={{ padding: "12px", background: "#f8fafc", border: "1px dashed #cbd5e1", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                No salary increase rules configured yet. Use the form below to add a company-wide or individual increase.
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                {localRules.map((r) => (
                  <div
                    key={r.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: "10px",
                      padding: "9px 12px",
                      borderRadius: "6px",
                      border: editingRuleId === r.id ? "1.5px solid #312e81" : "1px solid #e2e8f0",
                      background: editingRuleId === r.id ? "#eef2ff" : "#ffffff",
                    }}
                  >
                    <div>
                      <div style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e293b" }}>
                        {describeRule(r)}
                      </div>
                      {r.label && (
                        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                          {r.label}
                        </div>
                      )}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <button
                        type="button"
                        disabled={readOnly}
                        onClick={() => startEditRule(r)}
                        style={{
                          padding: "4px 9px",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: readOnly ? "#94a3b8" : "#312e81",
                          cursor: readOnly ? "not-allowed" : "pointer",
                        }}
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        disabled={readOnly}
                        onClick={() => {
                          if (readOnly) return;
                          setLocalRules((prev) => prev.filter((x) => x.id !== r.id));
                          if (editingRuleId === r.id) resetForm();
                        }}
                        style={{
                          padding: "4px 9px",
                          fontSize: "var(--pma-text-xs, 11.5px)",
                          fontWeight: 600,
                          borderRadius: "4px",
                          border: "1px solid #fecaca",
                          background: "#fef2f2",
                          color: readOnly ? "#94a3b8" : "#b91c1c",
                          cursor: readOnly ? "not-allowed" : "pointer",
                        }}
                      >
                        Delete
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Add / Edit Rule Form */}
          <div style={{ padding: "14px 16px", borderRadius: "8px", border: "1px solid #cbd5e1", background: "#f8fafc" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "12px" }}>
              <h4 style={{ margin: 0, fontSize: "var(--pma-text-base, 13.5px)", fontWeight: 700, color: "#1e293b" }}>
                {editingRuleId ? "Edit salary increase rule" : "Add salary increase rule"}
              </h4>
              {editingRuleId && (
                <button
                  type="button"
                  onClick={resetForm}
                  style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer" }}
                >
                  Cancel edit
                </button>
              )}
            </div>

            <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "3px", borderRadius: "6px", gap: "3px", marginBottom: "12px" }}>
              {[
                { id: "all", label: "All employees" },
                { id: "employee", label: "Specific employee" },
              ].map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => {
                    setScope(opt.id);
                    if (opt.id === "all" && adjustmentType === "target_salary") {
                      setAdjustmentType("pct");
                    }
                  }}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "4px",
                    border: "none",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: scope === opt.id ? 700 : 500,
                    background: scope === opt.id ? "#ffffff" : "transparent",
                    color: scope === opt.id ? "#312e81" : "#475569",
                    cursor: "pointer",
                  }}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(190px, 1fr))", gap: "10px", marginBottom: "12px" }}>
              {scope === "employee" && (
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Employee
                  </label>
                  <select
                    value={selectedEmpKey}
                    onChange={(e) => setSelectedEmpKey(e.target.value)}
                    style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
                  >
                    {activeEmployees.map((e) => {
                      const k = getSalaryModalEmpKey(e);
                      return (
                        <option key={k || e.name} value={k}>
                          {e.name} ({formatMoney2(getEmpBaseSalary(e))})
                        </option>
                      );
                    })}
                  </select>
                </div>
              )}

              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                  Increase type
                </label>
                <select
                  value={adjustmentType}
                  onChange={(e) => setAdjustmentType(e.target.value)}
                  style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff" }}
                >
                  <option value="pct">Percentage increase (%)</option>
                  <option value="fixed">Fixed increase (+{currencySymbol})</option>
                  {scope === "employee" && (
                    <option value="target_salary">
                      {useFteSalary ? `New target FTE salary (${currencySymbol})` : `New target equiv salary (${currencySymbol})`}
                    </option>
                  )}
                </select>
              </div>

              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                  {adjustmentType === "pct"
                    ? "Percentage (%)"
                    : adjustmentType === "fixed"
                      ? `Additional ${useFteSalary ? "FTE" : "equiv"} salary (${currencySymbol})`
                      : `New ${useFteSalary ? "FTE" : "equiv"} salary (${currencySymbol})`}
                </label>
                <input
                  type="text"
                  disabled={readOnly}
                  value={amountInput}
                  onChange={(e) => setAmountInput(e.target.value)}
                  placeholder={adjustmentType === "pct" ? "e.g. 5" : "e.g. 5000"}
                  style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
                />
              </div>

              <div>
                <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                  Effective date
                </label>
                <DateInput
                  value={effectiveDate}
                  outputFormat="sheet"
                  onChange={(e, formatted) => setEffectiveDate(formatted || e?.target?.value || "")}
                  style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", background: "#ffffff", boxSizing: "border-box" }}
                />
              </div>
            </div>

            <div style={{ marginBottom: "12px" }}>
              <label style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Optional note
              </label>
              <input
                type="text"
                value={label}
                onChange={(e) => setLabel(e.target.value)}
                placeholder="e.g. Annual pay review"
                style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12.5px)", boxSizing: "border-box" }}
              />
            </div>

            {scope === "all" && activeEmployees.length > 0 && (
              <div style={{ marginBottom: "12px", padding: "10px 12px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px", marginBottom: "8px" }}>
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155" }}>
                    Exclude specific employees ({excludedKeys.size} excluded)
                  </span>
                  <input
                    type="text"
                    value={empSearch}
                    onChange={(e) => setEmpSearch(e.target.value)}
                    placeholder="Filter staff..."
                    style={{ padding: "3px 8px", borderRadius: "4px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 11.5px)", width: "150px" }}
                  />
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))", gap: "6px", maxHeight: "110px", overflowY: "auto" }}>
                  {filteredEmployees.map((e) => {
                    const key = getSalaryModalEmpKey(e);
                    const isExcluded = excludedKeys.has(key);
                    return (
                      <label key={key} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", color: isExcluded ? "#94a3b8" : "#1e293b", cursor: "pointer" }}>
                        <input
                          type="checkbox"
                          checked={isExcluded}
                          onChange={() => {
                            setExcludedKeys((prev) => {
                              const next = new Set(prev);
                              if (next.has(key)) next.delete(key);
                              else next.add(key);
                              return next;
                            });
                          }}
                        />
                        <span style={{ textDecoration: isExcluded ? "line-through" : "none", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                          {e.name}
                        </span>
                      </label>
                    );
                  })}
                </div>
              </div>
            )}

            {previewImpact && (
              <div style={{ padding: "8px 12px", background: "#eef2ff", border: "1px solid #c7d2fe", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#312e81", marginBottom: "12px" }}>
                <strong>Preview ({previewImpact.label}):</strong>{" "}
                {useFteSalary ? "FTE salary" : "Equiv salary"} {formatMoney2(previewImpact.baseSal)} → <strong>{formatMoney2(previewImpact.nextSal)}</strong>{" "}
                · Monthly employer cost (incl. NIC &amp; pension) {formatMoney2(previewImpact.baseCostPm)} →{" "}
                <strong>{formatMoney2(previewImpact.nextCostPm)}</strong>
              </div>
            )}

            <button
              type="button"
              disabled={readOnly}
              onClick={handleAddOrUpdateRule}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "none",
                background: readOnly ? "#94a3b8" : "#4338ca",
                color: "#ffffff",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                cursor: readOnly ? "not-allowed" : "pointer",
              }}
            >
              {editingRuleId ? "Update rule in list" : "Add rule to list"}
            </button>
          </div>
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
            {!isLiveMode && (
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: readOnly ? "#94a3b8" : "#334155", cursor: readOnly ? "not-allowed" : "pointer" }}>
                <input
                  type="checkbox"
                  checked={alsoApplyToLive}
                  disabled={saving || readOnly}
                  onChange={(e) => setAlsoApplyToLive(e.target.checked)}
                />
                <span>Also apply to live salaries</span>
              </label>
            )}
            {isLiveMode && !isPortalSurface && hasBudget && (budgetSyncMeta?.availableFys || []).length > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={alsoApplyToBudget}
                    disabled={saving}
                    onChange={(e) => setAlsoApplyToBudget(e.target.checked)}
                  />
                  <span>Also apply to budget</span>
                </label>
                {alsoApplyToBudget && (
                  <div style={{ display: "inline-flex", gap: "6px", flexWrap: "wrap" }}>
                    {(budgetSyncMeta?.availableFys || []).map((fy) => {
                      const blocked = fy.locked || fy.liveSyncEnabled;
                      const checked = selectedBudgetFys.includes(fy.fyStartYm);
                      return (
                        <label
                          key={fy.fyStartYm}
                          title={fy.locked ? "Locked in budget" : fy.liveSyncEnabled ? "Synced automatically with live salaries" : `Apply to ${fy.label}`}
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                            padding: "2px 7px",
                            borderRadius: "4px",
                            border: "1px solid #cbd5e1",
                            background: blocked ? "#f1f5f9" : checked ? "#eef2ff" : "#ffffff",
                            color: blocked ? "#64748b" : "#1e293b",
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            cursor: blocked ? "not-allowed" : "pointer",
                          }}
                        >
                          {!blocked && (
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={saving}
                              onChange={(e) =>
                                setSelectedBudgetFys((prev) =>
                                  e.target.checked
                                    ? [...new Set([...prev, fy.fyStartYm])]
                                    : prev.filter((x) => x !== fy.fyStartYm)
                                )
                              }
                            />
                          )}
                          <span>
                            {fy.label}
                            {fy.locked ? " (Locked)" : fy.liveSyncEnabled ? " (Auto-synced)" : ""}
                          </span>
                        </label>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: hasUnsavedDraft ? "#4338ca" : "#64748b", fontWeight: hasUnsavedDraft ? 600 : 400 }}>
              {hasUnsavedDraft ? "Unsaved rule in the form will be included when you save." : ""}
            </span>
          </div>
          <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={onClose}
            style={{
              padding: "7px 14px",
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#334155",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={saving || readOnly}
            onClick={handleSaveRules}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: readOnly ? "#94a3b8" : "#312e81",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              cursor: saving ? "wait" : readOnly ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving && <Spinner size={13} color="#ffffff" />}
            <span>{isLiveMode ? "Save and recalculate salaries" : "Save and recalculate budget"}</span>
          </button>
          </div>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// COPY BUDGET SECTION ACROSS FINANCIAL YEARS MODAL
// ─────────────────────────────────────────────────────────────────────────────
export function CopyBudgetSectionModal({
  isOpen,
  onClose,
  selectedClient,
  section = "salary", // "salary" | "contractor" | "expense"
  targetFyIdx = 1,
  targetFyLabel = "",
  fyConfigs = [],
  existingTargetCount = 0,
  sourceRuleCountByFyIdx = [0, 0, 0],
  currencySymbol = "£",
  formatMoney,
  formatMoney2,
  onCopied,
  isSysAdmin = false,
}) {
  const mobileViewport = useMobileVisualViewport(isOpen);
  const sourceOptions = useMemo(() => {
    const arr = [];
    const totalFys = Array.isArray(fyConfigs) && fyConfigs.length > 0 ? fyConfigs.length : 3;
    for (let idx = 0; idx < totalFys; idx++) {
      if (idx === targetFyIdx) continue;
      arr.push({
        idx,
        label: formatCleanFyLabel(fyConfigs[idx]?.label, `FY${idx + 1}`),
      });
    }
    return arr;
  }, [fyConfigs, targetFyIdx]);

  const defaultSourceIdx = useMemo(() => {
    const preferred = targetFyIdx > 0 ? targetFyIdx - 1 : 1;
    if (sourceOptions.some((o) => o.idx === preferred)) return preferred;
    return sourceOptions[0]?.idx ?? 0;
  }, [sourceOptions, targetFyIdx]);

  const [sourceFyIdx, setSourceFyIdx] = useState(defaultSourceIdx);
  const [copySalaryIncreaseRules, setCopySalaryIncreaseRules] = useState(false);
  const [includeMonthlyAmounts, setIncludeMonthlyAmounts] = useState(true);
  const [excludeHistoricalLeavers, setExcludeHistoricalLeavers] = useState(true);
  const [replaceExisting, setReplaceExisting] = useState(true);
  const [initializedForOpen, setInitializedForOpen] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewError, setPreviewError] = useState("");
  const [preview, setPreview] = useState(null);
  const [copying, setCopying] = useState(false);
  const [error, setError] = useState("");
  const rulesCheckboxTouchedRef = useRef(false);

  const sourceOption = useMemo(
    () => sourceOptions.find((o) => o.idx === sourceFyIdx) || sourceOptions[0] || { idx: 0, label: "" },
    [sourceOptions, sourceFyIdx]
  );

  useEffect(() => {
    if (!isOpen) {
      setInitializedForOpen(false);
      setPreview(null);
      setPreviewLoading(false);
      setPreviewError("");
      setError("");
      rulesCheckboxTouchedRef.current = false;
      return;
    }
    setSourceFyIdx(defaultSourceIdx);
    const hasSrcRules = (Number(sourceRuleCountByFyIdx?.[defaultSourceIdx]) || 0) > 0;
    setCopySalaryIncreaseRules(section === "salary" && hasSrcRules);
    setIncludeMonthlyAmounts(true);
    setExcludeHistoricalLeavers(true);
    setReplaceExisting(true);
    setPreview(null);
    setPreviewError("");
    setError("");
    rulesCheckboxTouchedRef.current = false;
    setInitializedForOpen(true);
  }, [isOpen, defaultSourceIdx, section, sourceRuleCountByFyIdx]);

  useEffect(() => {
    if (!isOpen || !initializedForOpen || !selectedClient) return undefined;
    let cancelled = false;
    setPreviewLoading(true);
    setPreviewError("");
    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_copy_budget_section_from_prev_fy",
        clientName: selectedClient.clientName,
        clientId: selectedClient.clientId,
        section,
        targetFyIdx,
        sourceFyIdx: sourceOption.idx,
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) {
          throw new Error(d?.error || "Failed to load copy preview");
        }
        setPreview(d);
        if (section === "salary") {
          const ruleCount = Array.isArray(d.sourceRules) ? d.sourceRules.length : 0;
          if (ruleCount === 0) {
            setCopySalaryIncreaseRules(false);
          } else if (!rulesCheckboxTouchedRef.current) {
            setCopySalaryIncreaseRules(true);
          }
        }
      })
      .catch((err) => {
        if (cancelled) return;
        const msg = err?.message || "Failed to load copy preview";
        setPreviewError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        setPreview(null);
      })
      .finally(() => {
        if (!cancelled) setPreviewLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, initializedForOpen, selectedClient, section, targetFyIdx, sourceOption.idx, isSysAdmin]);

  const effectiveTargetCount =
    preview && Number.isInteger(preview.targetExistingCount)
      ? preview.targetExistingCount
      : existingTargetCount;

  const copyPlan = useMemo(() => {
    if (!preview) return null;
    return computeBudgetSectionCopyPlan({
      section,
      sourceItems: preview.sourceItems || [],
      sourceRules: preview.sourceRules || [],
      targetExistingNorms: preview.targetExistingNorms || [],
      targetExistingCount: preview.targetExistingCount ?? existingTargetCount,
      targetExistingRuleCount: preview.targetExistingRuleCount ?? 0,
      slotCapacity: preview.slotCapacity,
      usedTargetSlotCount: preview.usedTargetSlotCount ?? 0,
      excludeHistoricalLeavers: section === "salary" ? excludeHistoricalLeavers : false,
      copySalaryIncreaseRules: section === "salary" ? copySalaryIncreaseRules : false,
      includeMonthlyAmounts: section === "salary" ? false : includeMonthlyAmounts,
      replaceExisting: effectiveTargetCount > 0 ? replaceExisting : true,
    });
  }, [
    preview,
    section,
    existingTargetCount,
    effectiveTargetCount,
    excludeHistoricalLeavers,
    copySalaryIncreaseRules,
    includeMonthlyAmounts,
    replaceExisting,
  ]);

  const formatCurrency0 = useCallback(
    (val) => {
      if (typeof formatMoney === "function") return formatMoney(val);
      const n = Math.round(Number(val) || 0);
      const sign = n < 0 ? "-" : "";
      return `${sign}${currencySymbol}${Math.abs(n).toLocaleString("en-GB")}`;
    },
    [formatMoney, currencySymbol]
  );

  const formatCurrency2 = useCallback(
    (val) => {
      if (typeof formatMoney2 === "function") return formatMoney2(val);
      const n = Number(val) || 0;
      const sign = n < 0 ? "-" : "";
      return `${sign}${currencySymbol}${Math.abs(n).toLocaleString("en-GB", {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })}`;
    },
    [formatMoney2, currencySymbol]
  );

  useModalEscape(Boolean(isOpen), () => {
    if (!copying) onClose?.();
  }, { isSaving: copying });

  if (!isOpen) return null;

  const resolvedSourceLabel = preview?.sourceFyLabel || sourceOption.label;
  const resolvedTargetLabel = preview?.targetFyLabel || targetFyLabel || `FY${targetFyIdx + 1}`;
  const sourceRuleCount =
    preview && Array.isArray(preview.sourceRules)
      ? preview.sourceRules.length
      : Number(sourceRuleCountByFyIdx?.[sourceOption.idx]) || 0;

  const sectionNoun =
    section === "salary"
      ? "employees"
      : section === "contractor"
        ? "contractors"
        : "expense categories";
  const sectionNounSingular =
    section === "salary"
      ? "employee"
      : section === "contractor"
        ? "contractor"
        : "expense category";
  const sectionNounCap =
    section === "salary"
      ? "Employees"
      : section === "contractor"
        ? "Contractors"
        : "Other expenses";

  const availableSourceMap = new Map(
    (preview?.availableSourceFys || []).map((f) => [f.fyIdx, f])
  );
  const otherPopulatedSource = (preview?.availableSourceFys || []).find(
    (f) => f.fyIdx !== sourceOption.idx && (Number(f.itemCount) || 0) > 0
  );
  const historicalLeaverCount = (preview?.sourceItems || []).filter((i) => i.isHistoricalLeaver).length;

  const describeRuleAdjustment = (r) => {
    if (r.adjustmentType === "pct") {
      return `${r.value >= 0 ? "+" : ""}${r.value}%`;
    }
    if (r.adjustmentType === "fixed") {
      return `${r.value >= 0 ? "+" : ""}${formatCurrency2(r.value)} equiv salary`;
    }
    return `New equiv salary ${formatCurrency2(r.value)}`;
  };

  const formatRuleExclusionSummary = (names = []) => {
    if (!Array.isArray(names) || names.length === 0) return "";
    if (names.length <= 2) return `excl. ${names.join(", ")}`;
    return `excl. ${names.slice(0, 2).join(", ")} +${names.length - 2} more`;
  };

  const handleCopy = async () => {
    if (!selectedClient || copying || previewLoading || !copyPlan?.canCopy) return;
    setCopying(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "copy_budget_section_from_prev_fy",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          section,
          targetFyIdx,
          sourceFyIdx: sourceOption.idx,
          copySalaryIncreaseRules: section === "salary" ? Boolean(copySalaryIncreaseRules && sourceRuleCount > 0) : false,
          includeMonthlyAmounts: section === "salary" ? false : includeMonthlyAmounts,
          excludeHistoricalLeavers: section === "salary" ? excludeHistoricalLeavers : false,
          replaceExisting: effectiveTargetCount > 0 ? replaceExisting : true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || `Failed to copy ${sectionNoun}`);
      }
      const copiedCount = data.copiedCount || 0;
      const itemLabel = copiedCount === 1 ? sectionNounSingular : sectionNoun;
      const msg = `Copied ${copiedCount} ${itemLabel}${data.copiedRulesCount > 0 ? ` and ${data.copiedRulesCount} salary increase rule${data.copiedRulesCount === 1 ? "" : "s"}` : ""} from ${data.sourceFyLabel || resolvedSourceLabel} into ${data.targetFyLabel || resolvedTargetLabel}`;
      onCopied?.(data, msg);
      onClose?.();
    } catch (err) {
      const msg = err?.message || `Failed to copy ${sectionNoun}`;
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setCopying(false);
    }
  };

  const copiedItemCount = copyPlan ? copyPlan.itemsToCopy.length : 0;
  const copiedRuleCount = copyPlan ? copyPlan.rulesToCopy.length : 0;
  const notCopiedItems = copyPlan
    ? [
        ...copyPlan.excludedLeavers.map((item) => ({
          ...item,
          notCopiedReason: item.endDate
            ? `Left ${item.endDate} (before ${resolvedTargetLabel})`
            : `Left before ${resolvedTargetLabel}`,
        })),
        ...copyPlan.skippedExisting.map((item) => ({
          ...item,
          notCopiedReason:
            item.skipReason === "duplicate_in_source"
              ? `Duplicate name in ${resolvedSourceLabel}`
              : `Already in ${resolvedTargetLabel}`,
        })),
      ]
    : [];

  const footerSummary = (() => {
    if (previewLoading) return "Checking source financial year...";
    if (!preview || !copyPlan) return "";
    if (!copyPlan.canCopy) {
      if (copyPlan.exceedsSlotCap) {
        return `Exceeds ${copyPlan.freeSlotCount} available ${sectionNounSingular} slot${copyPlan.freeSlotCount === 1 ? "" : "s"}`;
      }
      return "Nothing to copy";
    }
    const parts = [
      `${copiedItemCount} ${copiedItemCount === 1 ? sectionNounSingular : sectionNoun}`,
    ];
    if (section === "salary" && copySalaryIncreaseRules && copiedRuleCount > 0) {
      parts.push(`${copiedRuleCount} salary increase rule${copiedRuleCount === 1 ? "" : "s"}`);
    }
    return `Will copy ${parts.join(" and ")}`;
  })();

  const disableCopyBtn = copying || previewLoading || !preview || !copyPlan?.canCopy;

  return (
    <div
      onClick={() => !copying && onClose?.()}
      style={{
        position: "fixed",
        top: mobileViewport ? `${mobileViewport.offsetTop}px` : 0,
        left: 0,
        right: 0,
        bottom: mobileViewport ? "auto" : 0,
        height: mobileViewport ? `${mobileViewport.height}px` : undefined,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: mobileViewport ? "stretch" : "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 6, 16),
        boxSizing: "border-box",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
          width: "100%",
          maxWidth: "780px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div
          style={{
            padding: "14px 20px",
            background: "#1e293b",
            color: "#ffffff",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexShrink: 0,
          }}
        >
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15.5px)", fontWeight: 700 }}>
              Copy {sectionNoun} into {resolvedTargetLabel}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#cbd5e1", marginTop: "2px" }}>
              {sectionNounCap} are managed independently per financial year
            </div>
          </div>
          <button
            type="button"
            disabled={copying}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div
          onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
          style={{ padding: "18px 20px", overflowY: "auto", overscrollBehavior: "contain", flex: 1, display: "flex", flexDirection: "column", gap: "14px" }}
        >
          {error && (
            <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
              {error}
            </div>
          )}

          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "6px" }}>
              Source financial year
            </label>
            <select
              value={sourceOption.idx}
              disabled={copying}
              onChange={(e) => {
                const nextIdx = Number(e.target.value);
                setSourceFyIdx(nextIdx);
                setError("");
                rulesCheckboxTouchedRef.current = false;
                if (section === "salary") {
                  setCopySalaryIncreaseRules((Number(sourceRuleCountByFyIdx?.[nextIdx]) || 0) > 0);
                }
              }}
              style={{
                width: "100%",
                padding: "8px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                background: "#ffffff",
                color: "#0f172a",
                fontWeight: 600,
              }}
            >
              {sourceOptions.map((opt) => {
                const meta = availableSourceMap.get(opt.idx);
                const optLabel = meta?.label || opt.label;
                let suffix = "";
                if (meta) {
                  const cnt = meta.itemCount || 0;
                  const noun = cnt === 1 ? sectionNounSingular : sectionNoun;
                  if (section === "salary" && meta.ruleCount > 0) {
                    suffix = ` (${cnt} ${noun} · ${meta.ruleCount} ${meta.ruleCount === 1 ? "rule" : "rules"})`;
                  } else {
                    suffix = ` (${cnt} ${noun})`;
                  }
                }
                return (
                  <option key={opt.idx} value={opt.idx}>
                    {optLabel}{suffix}
                  </option>
                );
              })}
            </select>
          </div>

          {section === "salary" ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
              <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e293b", cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={excludeHistoricalLeavers}
                  disabled={copying}
                  onChange={(e) => setExcludeHistoricalLeavers(e.target.checked)}
                  style={{ marginTop: "2px" }}
                />
                <span>
                  Exclude employees who left before {resolvedTargetLabel}
                  {preview?.targetFyStartDate ? ` (${preview.targetFyStartDate})` : ""}
                  {preview && historicalLeaverCount > 0 && (
                    <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                      {historicalLeaverCount} {historicalLeaverCount === 1 ? "employee in" : "employees in"} {resolvedSourceLabel} left before {resolvedTargetLabel}.
                    </span>
                  )}
                </span>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "flex-start",
                  gap: "8px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  color: sourceRuleCount === 0 && preview ? "#64748b" : "#1e293b",
                  cursor: sourceRuleCount === 0 && preview ? "not-allowed" : "pointer",
                }}
              >
                <input
                  type="checkbox"
                  checked={copySalaryIncreaseRules}
                  disabled={copying || (preview !== null && sourceRuleCount === 0)}
                  onChange={(e) => {
                    rulesCheckboxTouchedRef.current = true;
                    setCopySalaryIncreaseRules(e.target.checked);
                  }}
                  style={{ marginTop: "2px" }}
                />
                <span>
                  Also copy planned salary increase rules from {resolvedSourceLabel}
                  <span style={{ display: "block", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginTop: "2px" }}>
                    {sourceRuleCount > 0
                      ? `${sourceRuleCount} rule${sourceRuleCount === 1 ? "" : "s"} in ${resolvedSourceLabel}; effective dates will shift to match ${resolvedTargetLabel}.`
                      : `No planned salary increase rules currently configured in ${resolvedSourceLabel}.`}
                  </span>
                </span>
              </label>
            </div>
          ) : (
            <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e293b", cursor: "pointer" }}>
              <input
                type="checkbox"
                checked={includeMonthlyAmounts}
                disabled={copying}
                onChange={(e) => setIncludeMonthlyAmounts(e.target.checked)}
                style={{ marginTop: "2px" }}
              />
              <span>
                {section === "contractor"
                  ? "Copy monthly amounts as well as names"
                  : "Copy monthly amounts as well as categories"}
              </span>
            </label>
          )}

          {effectiveTargetCount > 0 && (
            <div style={{ padding: "10px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
              <div style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "8px" }}>
                {resolvedTargetLabel} already has {effectiveTargetCount} {effectiveTargetCount === 1 ? "entry" : "entries"}
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e293b", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="copyReplaceMode"
                    checked={replaceExisting}
                    disabled={copying}
                    onChange={() => setReplaceExisting(true)}
                  />
                  <span>Replace existing {sectionNoun} in {resolvedTargetLabel}</span>
                </label>
                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#1e293b", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="copyReplaceMode"
                    checked={!replaceExisting}
                    disabled={copying}
                    onChange={() => setReplaceExisting(false)}
                  />
                  <span>Add missing {sectionNoun} only</span>
                </label>
              </div>
            </div>
          )}

          {section === "expense" &&
            preview?.targetFyHasBudgetCommissions &&
            (preview?.sourceItems || []).some((it) => it.isCommissionLikeCategory) && (
              <div
                style={{
                  padding: "10px 12px",
                  borderRadius: "6px",
                  background: "#fffbeb",
                  border: "1px solid #fde68a",
                  color: "#92400e",
                  fontSize: "var(--pma-text-sm, 12px)",
                  lineHeight: 1.45,
                }}
              >
                <strong>Duplicate commission guard:</strong> Assumed commissions are enabled in {resolvedTargetLabel}. The source list contains commission-related categories (such as Commissions, Referral fees, Introducer fees, or Finder&apos;s fees) — review after copying so they are not double-counted.
              </div>
            )}

          {/* Live Copy Preview */}
          <div style={{ borderTop: "1px solid #e2e8f0", paddingTop: "12px", display: "flex", flexDirection: "column", gap: "12px" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#1e293b" }}>
                Preview of what will be copied
              </span>
              {preview && copyPlan && !previewLoading && (
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", fontWeight: 600 }}>
                  {copiedItemCount} {copiedItemCount === 1 ? sectionNounSingular : sectionNoun}
                  {section === "salary" && copySalaryIncreaseRules ? ` · ${copiedRuleCount} ${copiedRuleCount === 1 ? "rule" : "rules"}` : ""}
                </span>
              )}
            </div>

            {previewLoading ? (
              <div style={{ display: "flex", alignItems: "center", gap: "8px", padding: "18px 12px", justifyContent: "center", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                <Spinner size={15} color="#1e293b" />
                <span>Loading preview from {resolvedSourceLabel}...</span>
              </div>
            ) : previewError ? (
              <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                {previewError}
              </div>
            ) : preview && copyPlan ? (
              preview.sourceItems.length === 0 ? (
                <div style={{ padding: "12px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: 1.5 }}>
                  <div style={{ fontWeight: 600, color: "#1e293b" }}>
                    No {sectionNoun} found in {resolvedSourceLabel} to copy.
                  </div>
                  {otherPopulatedSource && (
                    <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                      {otherPopulatedSource.label} currently has {otherPopulatedSource.itemCount}{" "}
                      {otherPopulatedSource.itemCount === 1 ? sectionNounSingular : sectionNoun} — switch the source financial year above to copy from {otherPopulatedSource.label} instead.
                    </div>
                  )}
                </div>
              ) : (
                <>
                  {copyPlan.exceedsSlotCap && (
                    <div style={{ padding: "10px 12px", background: "#fef2f2", border: "1px solid #f87171", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600 }}>
                      Only {copyPlan.freeSlotCount} free {sectionNounSingular} slot{copyPlan.freeSlotCount === 1 ? "" : "s"} remaining in {resolvedTargetLabel} (need {copiedItemCount}).
                    </div>
                  )}

                  {copyPlan.replacingExistingCount > 0 && copiedItemCount > 0 && !copyPlan.exceedsSlotCap && (
                    <div style={{ padding: "9px 12px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45 }}>
                      Replacing will remove{" "}
                      <strong>{copyPlan.replacingExistingCount}</strong> existing {copyPlan.replacingExistingCount === 1 ? sectionNounSingular : sectionNoun}
                      {copyPlan.replacingExistingRuleCount > 0 ? (
                        <>
                          {" "}and <strong>{copyPlan.replacingExistingRuleCount}</strong> existing salary increase rule{copyPlan.replacingExistingRuleCount === 1 ? "" : "s"}
                        </>
                      ) : null}{" "}
                      in {resolvedTargetLabel} before copying.
                    </div>
                  )}

                  {copiedItemCount === 0 ? (
                    <div style={{ padding: "12px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569", lineHeight: 1.5 }}>
                      {copyPlan.eligibleItems.length === 0
                        ? `All ${preview.sourceItems.length} ${preview.sourceItems.length === 1 ? sectionNounSingular : sectionNoun} in ${resolvedSourceLabel} left before ${resolvedTargetLabel}. Uncheck "Exclude employees who left before ${resolvedTargetLabel}" above to include them.`
                        : `All ${copyPlan.eligibleItems.length} eligible ${copyPlan.eligibleItems.length === 1 ? sectionNounSingular : sectionNoun} from ${resolvedSourceLabel} already exist in ${resolvedTargetLabel}.`}
                    </div>
                  ) : (
                    <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflow: "hidden" }}>
                      <div style={{ maxHeight: "220px", overflowY: "auto" }}>
                        <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
                          <thead style={{ position: "sticky", top: 0, zIndex: 1 }}>
                            <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                              <th style={{ padding: "7px 10px" }}>
                                {section === "salary" ? "Employee" : section === "contractor" ? "Contractor" : "Category"}
                              </th>
                              {section === "salary" ? (
                                <>
                                  <th style={{ padding: "7px 10px", textAlign: "right" }}>Equiv salary</th>
                                  <th style={{ padding: "7px 10px", textAlign: "center" }}>Start</th>
                                  <th style={{ padding: "7px 10px", textAlign: "center" }}>End</th>
                                  <th style={{ padding: "7px 10px", textAlign: "center" }}>Del %</th>
                                </>
                              ) : (
                                <>
                                  <th style={{ padding: "7px 10px", textAlign: "center" }}>Del %</th>
                                  <th style={{ padding: "7px 10px", textAlign: "right" }}>
                                    {includeMonthlyAmounts ? `Annual total (${resolvedSourceLabel})` : "Monthly amounts"}
                                  </th>
                                </>
                              )}
                            </tr>
                          </thead>
                          <tbody>
                            {copyPlan.itemsToCopy.map((item) => (
                              <tr key={item.sourceKey} style={{ borderTop: "1px solid #f1f5f9", background: "#ffffff" }}>
                                <td style={{ padding: "7px 10px", fontWeight: 600, color: "#1e293b" }}>
                                  {item.name || "Unnamed"}
                                  {section === "salary" && !excludeHistoricalLeavers && item.isHistoricalLeaver && (
                                    <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", background: "#fef3c7", color: "#92400e", padding: "1px 6px", borderRadius: "4px", fontWeight: 600 }}>
                                      Left before {resolvedTargetLabel}
                                    </span>
                                  )}
                                  {effectiveTargetCount > 0 && !replaceExisting && (
                                    <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", background: "#ecfdf5", color: "#166534", padding: "1px 6px", borderRadius: "4px", fontWeight: 600 }}>
                                      New
                                    </span>
                                  )}
                                </td>
                                {section === "salary" ? (
                                  <>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                                      {formatCurrency2(item.equivSalary)}
                                    </td>
                                    <td style={{ padding: "7px 10px", textAlign: "center" }}>{item.startDate || "—"}</td>
                                    <td style={{ padding: "7px 10px", textAlign: "center" }}>{item.endDate || "—"}</td>
                                    <td style={{ padding: "7px 10px", textAlign: "center" }}>{item.deliveryPct}%</td>
                                  </>
                                ) : (
                                  <>
                                    <td style={{ padding: "7px 10px", textAlign: "center" }}>{item.deliveryPct}%</td>
                                    <td style={{ padding: "7px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: includeMonthlyAmounts ? "#1e293b" : "#64748b" }}>
                                      {includeMonthlyAmounts
                                        ? formatCurrency0(item.annualTotal)
                                        : section === "contractor"
                                          ? "Names only"
                                          : "Categories only"}
                                    </td>
                                  </>
                                )}
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    </div>
                  )}

                  {notCopiedItems.length > 0 && (
                    <div style={{ padding: "9px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px" }}>
                      <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 700, color: "#475569", marginBottom: "6px" }}>
                        Not copied ({notCopiedItems.length})
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: "4px", maxHeight: "110px", overflowY: "auto" }}>
                        {notCopiedItems.map((item) => (
                          <div key={item.sourceKey} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                            <span style={{ fontWeight: 600, color: "#334155" }}>{item.name || "Unnamed"}</span>
                            <span style={{ color: "#64748b", textAlign: "right" }}>{item.notCopiedReason}</span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {section === "salary" && preview.sourceRules.length > 0 && (
                    <div style={{ padding: "10px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", display: "flex", flexDirection: "column", gap: "8px" }}>
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                        <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>
                          Planned salary increase rules
                        </span>
                        {copySalaryIncreaseRules && (
                          <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569", fontWeight: 600 }}>
                            {copiedRuleCount} to copy{copyPlan.skippedRules.length > 0 ? ` · ${copyPlan.skippedRules.length} skipped` : ""}
                          </span>
                        )}
                      </div>

                      {!copySalaryIncreaseRules ? (
                        <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                          {preview.sourceRules.length} planned salary increase rule{preview.sourceRules.length === 1 ? "" : "s"} in {resolvedSourceLabel} will not be copied.
                        </div>
                      ) : (
                        <>
                          {copyPlan.rulesToCopy.length > 0 ? (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px", maxHeight: "140px", overflowY: "auto" }}>
                              {copyPlan.rulesToCopy.map((rule) => {
                                const scopeText =
                                  rule.scope === "all"
                                    ? `All employees${rule.remappedExcludedNames?.length ? ` (${formatRuleExclusionSummary(rule.remappedExcludedNames)})` : ""}`
                                    : rule.targetEmployeeName || rule.employeeName || "Specific employee";
                                const dateText =
                                  rule.effectiveDate && rule.shiftedEffectiveDate && rule.effectiveDate !== rule.shiftedEffectiveDate
                                    ? `${rule.effectiveDate} → ${rule.shiftedEffectiveDate}`
                                    : rule.shiftedEffectiveDate || rule.effectiveDate || "—";
                                return (
                                  <div key={rule.id || `${scopeText}-${dateText}`} style={{ padding: "7px 9px", background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "5px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                      <span style={{ fontWeight: 600, color: "#1e293b" }}>
                                        {scopeText}: {describeRuleAdjustment(rule)}
                                        {rule.enabled === false && (
                                          <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", background: "#f1f5f9", color: "#64748b", padding: "1px 5px", borderRadius: "4px" }}>
                                            Paused
                                          </span>
                                        )}
                                      </span>
                                      <span style={{ color: "#475569", fontVariantNumeric: "tabular-nums" }}>{dateText}</span>
                                    </div>
                                    {rule.label && (
                                      <div style={{ color: "#64748b", marginTop: "2px" }}>{rule.label}</div>
                                    )}
                                    {rule.scope === "all" && rule.droppedExcludedNames?.length > 0 && (
                                      <div style={{ color: "#64748b", marginTop: "2px" }}>
                                        Excluded staff not copied: {rule.droppedExcludedNames.join(", ")}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          ) : (
                            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                              No planned salary increase rules match the employees being copied.
                            </div>
                          )}

                          {copyPlan.skippedRules.length > 0 && (
                            <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", borderTop: "1px solid #e2e8f0", paddingTop: "6px", display: "flex", flexDirection: "column", gap: "3px" }}>
                              {copyPlan.skippedRules.map((rule) => {
                                const reasonText =
                                  rule.skipReason === "employee_left"
                                    ? `employee left before ${resolvedTargetLabel}`
                                    : rule.skipReason === "employee_exists"
                                      ? `employee already in ${resolvedTargetLabel}`
                                      : "employee not matched";
                                return (
                                  <div key={`skip-${rule.id || rule.employeeName}`}>
                                    Skipped rule for {rule.employeeName || "employee"} ({describeRuleAdjustment(rule)}): {reasonText}.
                                  </div>
                                );
                              })}
                            </div>
                          )}
                        </>
                      )}
                    </div>
                  )}
                </>
              )
            ) : null}
          </div>
        </div>

        <div
          style={{
            padding: "12px 20px",
            borderTop: "1px solid #e2e8f0",
            background: "#f8fafc",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "12px",
            flexShrink: 0,
          }}
        >
          <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: copyPlan?.exceedsSlotCap ? "#b91c1c" : "#475569", fontWeight: copyPlan?.exceedsSlotCap ? 600 : 400 }}>
            {footerSummary}
          </span>
          <div style={{ display: "flex", gap: "10px" }}>
            <button
              type="button"
              disabled={copying}
              onClick={onClose}
              style={{
                padding: "7px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={disableCopyBtn}
              onClick={handleCopy}
              style={{
                padding: "7px 16px",
                borderRadius: "6px",
                border: "none",
                background: disableCopyBtn ? "#94a3b8" : "#1e293b",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: copying ? "wait" : disableCopyBtn ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {copying && <Spinner size={13} color="#ffffff" />}
              <span>Copy from {resolvedSourceLabel}</span>
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
