import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { parseSalaryNum, formatSignedCurrency, formatWholeCurrency, hasEmployeeMonthAmounts } from "../../utils/salariesPeriodUtils";
import { findAutoScrollMonthIndex } from "../../hooks/useMobilePortrait";
import PulseNoteTrigger from "../portal/PulseNoteTrigger";

export const getEmpKey = (emp, idx = 0) =>
  emp?.employeeUuid || (emp?.sheetRow ? `row_${emp.sheetRow}` : `idx_${emp?.employeeIndex ?? emp?.index ?? idx}`);

function parseDelPct(val) {
  if (val === null || val === undefined || val === "") return 0;
  const s = String(val).replace(/%/g, "").trim();
  const n = Number(s);
  if (!Number.isFinite(n)) return 0;
  return n > 0 && n <= 1 && !String(val).includes("%") ? n * 100 : Math.max(0, Math.min(100, n));
}

function getEaNum(ea, key) {
  const n = ea?.numeric?.[key];
  if (typeof n === "number" && Number.isFinite(n)) return n;
  return parseSalaryNum(ea?.[key]);
}

function computeEaDisplayAmount(ea, metric = "total") {
  const salary = getEaNum(ea, "salary");
  if (metric === "gross") return salary;
  const erNic = getEaNum(ea, "erNic");
  const erPension = getEaNum(ea, "erPension");
  return salary + erNic + erPension;
}

/**
 * Clean 12-month FY matrix showing monthly employee payroll costs or gross pay.
 * Viewable by all non-Senior users; edit actions (actuals, overrides, copy month)
 * are gated strictly to Admin & ClientManager.
 */
export default function SalariesMonthlyMatrix({
  salariesData = null,
  outgoingsData = null,
  employees = [],
  currencySymbol = "£",
  searchTerm = "",
  deliveryFilter = "all",
  showFormer = false,
  canManagePayroll = false,
  isReadOnly = false,
  hideMobileManageActions = false,
  metric = "total", // "total" | "gross"
  onChangeMetric,
  controlledSelectedFyIdx = null,
  onChangeSelectedFyIdx = null,
  onClickEmployee,
  onClickCell,
  onClickMonthHeader,
  onOpenActuals,
  onOpenCopyMonth,
  buildRowNoteKey,
  buildCellNoteKey,
  getEntitySummary,
  openNotes,
}) {
  const allMonths = useMemo(() => (Array.isArray(salariesData?.months) ? salariesData.months : []), [salariesData?.months]);

  // Build 12-month FY groups matching outgoingsData headers/fyLabels when available
  const fyGroups = useMemo(() => {
    if (allMonths.length === 0) return [];
    const groups = [];
    const totalFys = Math.ceil(allMonths.length / 12);
    for (let f = 0; f < totalFys; f += 1) {
      const slice = allMonths.slice(f * 12, f * 12 + 12);
      if (slice.length === 0) continue;
      const fallbackLbl = (() => {
        const last = slice[slice.length - 1]?.label || "";
        const m = String(last).match(/(\d{2,4})/);
        return m ? `FY${m[1].slice(-2)}` : `FY${f + 1}`;
      })();
      const label = outgoingsData?.fyLabels?.[f + 1] || fallbackLbl;
      groups.push({
        fyIdx: f,
        fyNum: f + 1,
        label,
        months: slice,
      });
    }
    return groups;
  }, [allMonths, outgoingsData?.fyLabels]);

  const defaultFyIdx = useMemo(() => {
    const defMonth = Number(salariesData?.defaultMonthIndex);
    if (Number.isInteger(defMonth) && defMonth >= 0 && fyGroups.length > 0) {
      return Math.min(fyGroups.length - 1, Math.floor(defMonth / 12));
    }
    return 0;
  }, [salariesData?.defaultMonthIndex, fyGroups.length]);

  const [internalSelectedFyIdx, setInternalSelectedFyIdx] = useState(defaultFyIdx);

  useEffect(() => {
    setInternalSelectedFyIdx((prev) => (prev >= 0 && prev < fyGroups.length ? prev : defaultFyIdx));
  }, [fyGroups.length, defaultFyIdx]);

  const isFyControlled = Number.isInteger(controlledSelectedFyIdx) && fyGroups.length > 0;
  const selectedFyIdx = isFyControlled
    ? Math.min(fyGroups.length - 1, Math.max(0, controlledSelectedFyIdx))
    : internalSelectedFyIdx;

  const setSelectedFyIdx = useCallback(
    (next) => {
      const nextIdx = typeof next === "function" ? next(selectedFyIdx) : next;
      const clamped = fyGroups.length > 0 ? Math.min(fyGroups.length - 1, Math.max(0, nextIdx)) : 0;
      if (typeof onChangeSelectedFyIdx === "function") {
        onChangeSelectedFyIdx(clamped);
      } else {
        setInternalSelectedFyIdx(clamped);
      }
    },
    [selectedFyIdx, fyGroups.length, onChangeSelectedFyIdx]
  );

  const currentFy = fyGroups[selectedFyIdx] || fyGroups[0] || null;
  const fyMonths = useMemo(() => currentFy?.months || [], [currentFy?.months]);
  const matrixScrollRef = useRef(null);

  useEffect(() => {
    if (typeof window === "undefined" || window.innerWidth > 768) return;
    if (!matrixScrollRef.current || fyMonths.length === 0) return;
    const targetIdx = findAutoScrollMonthIndex(fyMonths);
    matrixScrollRef.current.scrollLeft = targetIdx > 0 ? targetIdx * 70 : 0;
  }, [selectedFyIdx, fyMonths]);

  const empMetaByKey = useMemo(() => {
    const map = new Map();
    for (const e of employees) {
      if (e.employeeUuid) map.set(String(e.employeeUuid), e);
      if (e.name) map.set(`name:${String(e.name).trim().toLowerCase()}`, e);
    }
    return map;
  }, [employees]);

  const resolveEmpMeta = useCallback((row) => {
    if (row.employeeUuid && empMetaByKey.has(String(row.employeeUuid))) {
      return empMetaByKey.get(String(row.employeeUuid));
    }
    const nmKey = `name:${String(row.name || "").trim().toLowerCase()}`;
    return empMetaByKey.get(nmKey) || null;
  }, [empMetaByKey]);

  // Build unique rows across this FY (preserving active roster order + historical rows in FY)
  const matrixRows = useMemo(() => {
    const byKey = new Map();
    const order = [];

    for (const emp of employees) {
      const name = String(emp.name || emp.cells?.[0] || "").trim();
      if (!name) continue;
      const key = getEmpKey(emp, emp.index);
      if (!byKey.has(key)) {
        byKey.set(key, {
          key,
          employeeUuid: emp.employeeUuid || null,
          sheetRow: emp.sheetRow ?? null,
          name,
          role: emp.role || emp.cells?.[1] || "",
          deliveryPct: emp.deliveryPct || emp.cells?.[6] || "0%",
          isFormer: Boolean(emp.isFormer),
          isSystemCommissionRow: Boolean(emp.isSystemCommissionRow),
          monthMap: new Map(),
        });
        order.push(key);
      }
    }

    fyMonths.forEach((m, mIdx) => {
      for (const ea of m.employeeAmounts || []) {
        const name = String(ea?.name || "").trim();
        if (!name) continue;
        const meta = resolveEmpMeta(ea);
        const key = meta
          ? getEmpKey(meta, meta.index)
          : getEmpKey(ea, ea.employeeIndex);
        let row = byKey.get(key);
        if (!row) {
          row = {
            key,
            employeeUuid: ea.employeeUuid || meta?.employeeUuid || null,
            sheetRow: ea.sheetRow ?? meta?.sheetRow ?? null,
            name,
            role: meta?.role || ea.role || "",
            deliveryPct: meta?.deliveryPct || ea.deliveryPct || "0%",
            isFormer: Boolean(meta?.isFormer),
            isSystemCommissionRow: Boolean(meta?.isSystemCommissionRow),
            monthMap: new Map(),
          };
          byKey.set(key, row);
          order.push(key);
        }
        row.monthMap.set(mIdx, ea);
      }
    });

    const q = String(searchTerm || "").trim().toLowerCase();
    return order
      .map((k) => byKey.get(k))
      .filter((row) => {
        const hasAnyValue = fyMonths.some((_, mIdx) => {
          const ea = row.monthMap.get(mIdx);
          if (!ea) return false;
          return hasEmployeeMonthAmounts(ea) || Math.abs(computeEaDisplayAmount(ea, metric)) > 0.005 || ea.isActual;
        });
        if (!showFormer && row.isFormer && !hasAnyValue) return false;
        if (!showFormer && !hasAnyValue && !employees.some((e) => getEmpKey(e, e.index) === row.key && !e.isFormer)) {
          return false;
        }
        if (q) {
          const nm = row.name.toLowerCase();
          const rl = String(row.role || "").toLowerCase();
          if (!nm.includes(q) && !rl.includes(q)) return false;
        }
        const delPct = parseDelPct(row.deliveryPct);
        if (deliveryFilter === "delivery" && delPct <= 0) return false;
        if (deliveryFilter === "nonDelivery" && delPct > 0) return false;
        if (deliveryFilter === "commission") {
          const hasComm = fyMonths.some((_, mIdx) => row.monthMap.get(mIdx)?.hasCommission) || row.isSystemCommissionRow;
          if (!hasComm) return false;
        }
        return true;
      });
  }, [employees, fyMonths, resolveEmpMeta, searchTerm, deliveryFilter, showFormer, metric]);

  const partialActualMonths = useMemo(() => {
    return fyMonths.filter((m) => {
      if (m.isPartialActualMonth) return true;
      if (!m.isActualMonth) return false;
      return (m.employeeAmounts || []).some((ea) => ea?.name && !ea.isActual && hasEmployeeMonthAmounts(ea));
    });
  }, [fyMonths]);

  const isMatrixFiltered = Boolean(String(searchTerm || "").trim() || (deliveryFilter && deliveryFilter !== "all"));

  // Footer totals per month in FY
  const monthFooterTotals = useMemo(() => {
    return fyMonths.map((m, mIdx) => {
      if (metric === "gross") {
        let delGross = 0;
        let nonDelGross = 0;
        for (const row of matrixRows) {
          const ea = row.monthMap.get(mIdx);
          if (!ea) continue;
          const gross = getEaNum(ea, "salary");
          const frac = parseDelPct(row.deliveryPct) / 100;
          delGross += gross * frac;
          nonDelGross += gross * (1 - frac);
        }
        return {
          delivery: delGross,
          nonDelivery: nonDelGross,
          credits: 0,
          profitShareRelease: 0,
          total: delGross + nonDelGross,
        };
      }
      if (isMatrixFiltered) {
        let del = 0;
        let nonDel = 0;
        for (const row of matrixRows) {
          const ea = row.monthMap.get(mIdx);
          if (!ea) continue;
          const tot = getEaNum(ea, "totalCost") || (
            getEaNum(ea, "salary") +
            getEaNum(ea, "erNic") +
            getEaNum(ea, "erPension")
          );
          const frac = parseDelPct(row.deliveryPct) / 100;
          del += tot * frac;
          nonDel += tot * (1 - frac);
        }
        return {
          delivery: del,
          nonDelivery: nonDel,
          credits: 0,
          profitShareRelease: 0,
          total: del + nonDel,
        };
      }
      const sn = m.summaryNum || {};
      const del = Number(sn.totalDeliveryStaffCostPostEA) || parseSalaryNum(m.summary?.totalDeliveryStaffCostPostEA);
      const nonDel = Number(sn.totalNonDeliveryStaffCostPostEA) || parseSalaryNum(m.summary?.totalNonDeliveryStaffCostPostEA);
      const eaUsage = Number(sn.employmentAllowanceUsage) || parseSalaryNum(m.summary?.employmentAllowanceUsage);
      const statRec = Number(sn.statutoryRecovery) || parseSalaryNum(m.summary?.statutoryRecovery);
      const psRel = Number(m.profitShare?.releasedInMonth) || 0;
      return {
        delivery: del,
        nonDelivery: nonDel,
        credits: eaUsage + statRec,
        profitShareRelease: psRel,
        total: del + nonDel - psRel,
      };
    });
  }, [fyMonths, matrixRows, metric, isMatrixFiltered]);

  const fyGrandTotals = useMemo(() => {
    return monthFooterTotals.reduce(
      (acc, col) => ({
        delivery: acc.delivery + col.delivery,
        nonDelivery: acc.nonDelivery + col.nonDelivery,
        credits: acc.credits + col.credits,
        profitShareRelease: acc.profitShareRelease + col.profitShareRelease,
        total: acc.total + col.total,
      }),
      { delivery: 0, nonDelivery: 0, credits: 0, profitShareRelease: 0, total: 0 }
    );
  }, [monthFooterTotals]);

  const hasAnyCredits = useMemo(
    () =>
      metric === "total" &&
      (salariesData?.employmentAllowanceConfig?.eligible ||
        Math.abs(fyGrandTotals.credits) > 0.005 ||
        (salariesData?.temporaryAdjustmentsActiveCount || 0) > 0),
    [metric, salariesData?.employmentAllowanceConfig?.eligible, fyGrandTotals.credits, salariesData?.temporaryAdjustmentsActiveCount]
  );

  const hasAnyPsRelease = useMemo(
    () => metric === "total" && Math.abs(fyGrandTotals.profitShareRelease) > 0.005,
    [metric, fyGrandTotals.profitShareRelease]
  );

  const formatCellVal = (n) => formatWholeCurrency(n, currencySymbol);

  if (!salariesData || allMonths.length === 0) {
    return (
      <div style={{ padding: "2rem", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
        No monthly payroll schedule is available for this client yet.
      </div>
    );
  }

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px", width: "100%" }}>
      {/* Sub-bar: FY segmented selector, Total cost | Gross pay toggle, Payroll actions */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px 12px",
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {fyGroups.length > 0 && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
              <button
                type="button"
                onClick={() => setSelectedFyIdx((prev) => Math.max(0, prev - 1))}
                disabled={selectedFyIdx <= 0}
                aria-label="Previous year"
                title="Previous year"
                style={{
                  width: "26px",
                  height: "26px",
                  border: "none",
                  borderRadius: "4px",
                  background: "transparent",
                  color: selectedFyIdx > 0 ? "#0047AB" : "#94a3b8",
                  cursor: selectedFyIdx > 0 ? "pointer" : "default",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
                {String(currentFy?.label || `FY${selectedFyIdx + 1}`).replace(/\s+total$/i, "").trim()}
              </span>
              <button
                type="button"
                onClick={() => setSelectedFyIdx((prev) => Math.min(fyGroups.length - 1, prev + 1))}
                disabled={selectedFyIdx >= fyGroups.length - 1}
                aria-label="Next year"
                title="Next year"
                style={{
                  width: "26px",
                  height: "26px",
                  border: "none",
                  borderRadius: "4px",
                  background: "transparent",
                  color: selectedFyIdx < fyGroups.length - 1 ? "#0047AB" : "#94a3b8",
                  cursor: selectedFyIdx < fyGroups.length - 1 ? "pointer" : "default",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            </div>
          )}

          <div
            role="tablist"
            aria-label="Payroll metric"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              padding: "3px",
              gap: "3px",
            }}
          >
            {[
              { id: "total", label: "Total cost" },
              { id: "gross", label: "Gross pay" },
            ].map((opt) => {
              const active = metric === opt.id;
              return (
                <button
                  key={opt.id}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => onChangeMetric?.(opt.id)}
                  style={{
                    border: "none",
                    borderRadius: "6px",
                    padding: "4px 11px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: active ? 700 : 600,
                    background: active ? "#ffffff" : "transparent",
                    color: active ? "#0047AB" : "#475569",
                    boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>
        </div>

        {canManagePayroll && fyMonths.length > 0 && (
          <div className={hideMobileManageActions ? "sal-mat-manage-actions sal-mat-hide-mobile" : "sal-mat-manage-actions"} style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <button
              type="button"
              onClick={() => {
                const preferred = [...fyMonths].reverse().find((m) => m.isActualMonth) || fyMonths[0];
                onOpenActuals?.(preferred, null);
              }}
              style={{
                padding: "5px 11px",
                borderRadius: "6px",
                border: "1px solid #0047AB",
                background: "#ffffff",
                color: "#0047AB",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Edit actuals
            </button>
            <button
              type="button"
              onClick={() => onOpenCopyMonth?.()}
              style={{
                padding: "5px 11px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#1e293b",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Copy month
            </button>
          </div>
        )}
      </div>

      {/* Partial actuals banner */}
      {partialActualMonths.length > 0 && (
        <div
          style={{
            padding: "9px 14px",
            borderRadius: "8px",
            background: "#fffbeb",
            border: "1px solid #fde68a",
            color: "#92400e",
            fontSize: "var(--pma-text-sm, 12px)",
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <span>
            Partial payroll actuals detected in{" "}
            <strong>{partialActualMonths.map((m) => m.label).join(", ")}</strong> (some staff still show forecast figures).
          </span>
          {canManagePayroll && (
            <button
              type="button"
              onClick={() => onOpenActuals?.(partialActualMonths[0], null)}
              style={{
                padding: "4px 10px",
                borderRadius: "5px",
                border: "1px solid #f59e0b",
                background: "#ffffff",
                color: "#92400e",
                fontSize: "var(--pma-text-xs, 11.5px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Review actuals
            </button>
          )}
        </div>
      )}

      {/* 12-Month Matrix Table */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
          overflow: "hidden",
          width: "100%",
        }}
      >
        <div ref={matrixScrollRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
          <table
            style={{
              width: "100%",
              minWidth: "960px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "var(--pma-text-xs, 11.5px)",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th
                  className="sal-mat-emp-col"
                  style={{
                    padding: "8px 10px",
                    textAlign: "left",
                    fontWeight: 700,
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    minWidth: "175px",
                    position: "sticky",
                    left: 0,
                    background: "#0047AB",
                    zIndex: 6,
                    borderRight: "1px solid rgba(255,255,255,0.16)",
                  }}
                >
                  Employee
                </th>
                {fyMonths.map((m, mIdx) => {
                  const isActual = Boolean(m.isActualMonth);
                  return (
                    <th
                      key={m.isoMonth || m.label || mIdx}
                      onClick={() => onClickMonthHeader?.(m)}
                      title={`Click to view ${m.label} payroll & bank outflow summary`}
                      style={{
                        padding: "6px 5px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11px)",
                        minWidth: "70px",
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "1px" }}>
                        <span style={{ textDecoration: "underline dotted rgba(255,255,255,0.5)", textUnderlineOffset: "2px" }}>
                          {m.label}
                        </span>
                        <span
                          style={{
                            fontSize: "var(--pma-text-2xs, 9px)",
                            fontWeight: 700,
                            padding: "0 4px",
                            borderRadius: "4px",
                            background: isActual ? "rgba(34, 197, 94, 0.25)" : "rgba(255, 255, 255, 0.14)",
                            color: isActual ? "#bbf7d0" : "#e2e8f0",
                          }}
                        >
                          {isActual ? "Actual" : "Forecast"}
                        </span>
                      </div>
                    </th>
                  );
                })}
                <th
                  style={{
                    padding: "8px 10px",
                    textAlign: "right",
                    fontWeight: 800,
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    minWidth: "86px",
                    background: "#003d94",
                    borderLeft: "1px solid rgba(255,255,255,0.18)",
                  }}
                >
                  {currentFy?.label || "FY"} total
                </th>
              </tr>
            </thead>
            <tbody>
              {matrixRows.length === 0 ? (
                <tr>
                  <td colSpan={fyMonths.length + 2} style={{ padding: "2.5rem", textAlign: "center", color: "#64748b" }}>
                    No employees match the current filter.
                  </td>
                </tr>
              ) : (
                matrixRows.map((row, rIdx) => {
                  const rowKey = row.key;
                  const meta = resolveEmpMeta(row);
                  const rowBg = rIdx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                  const rNoteKey = buildRowNoteKey ? buildRowNoteKey(row.name) : "";
                  const rNoteSum = rNoteKey && getEntitySummary ? getEntitySummary(rNoteKey) : null;

                  let rowFySum = 0;
                  fyMonths.forEach((_, mIdx) => {
                    const ea = row.monthMap.get(mIdx);
                    if (ea) rowFySum += computeEaDisplayAmount(ea, metric);
                  });

                  const delPctNum = parseDelPct(row.deliveryPct);

                  return (
                    <tr key={rowKey} style={{ background: rowBg, borderBottom: "1px solid #f1f5f9" }}>
                      <td
                        className="sal-mat-emp-col"
                        style={{
                          padding: "6px 10px",
                          position: "sticky",
                          left: 0,
                          background: rowBg,
                          zIndex: 4,
                          borderRight: "1px solid #e2e8f0",
                          borderBottom: "1px solid #f1f5f9",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          <div style={{ minWidth: 0, flex: "1 1 auto" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                              {!isReadOnly && !row.isSystemCommissionRow && meta && typeof onClickEmployee === "function" ? (
                                <button
                                  type="button"
                                  onClick={() => onClickEmployee(meta)}
                                  title="Click to edit employee details"
                                  style={{
                                    background: "none",
                                    border: "none",
                                    padding: 0,
                                    fontWeight: 600,
                                    fontSize: "var(--pma-text-sm, 12px)",
                                    color: row.isFormer ? "#64748b" : "#0f172a",
                                    cursor: "pointer",
                                    textDecoration: "underline dotted #94a3b8",
                                    textUnderlineOffset: "3px",
                                    textAlign: "left",
                                    fontFamily: "inherit",
                                  }}
                                >
                                  {row.name}
                                </button>
                              ) : (
                                <span style={{ fontWeight: 600, fontSize: "var(--pma-text-sm, 12px)", color: row.isFormer ? "#64748b" : "#0f172a" }}>
                                  {row.name}
                                </span>
                              )}
                              {row.isSystemCommissionRow && (
                                <span style={{ fontSize: "var(--pma-text-2xs, 9px)", fontWeight: 700, background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe", borderRadius: "4px", padding: "0 4px" }}>
                                  Auto
                                </span>
                              )}
                              {row.isFormer && (
                                <span style={{ fontSize: "var(--pma-text-2xs, 9px)", fontWeight: 700, background: "#f1f5f9", color: "#64748b", border: "1px solid #e2e8f0", borderRadius: "4px", padding: "0 4px" }}>
                                  Former
                                </span>
                              )}
                            </div>
                            <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#64748b", lineHeight: 1.25, marginTop: 1, whiteSpace: "normal" }}>
                              {`${row.role ? `${row.role} · ` : ""}${delPctNum > 0 ? `${Math.round(delPctNum)}% del` : "Overhead"}`}
                            </div>
                          </div>
                          {openNotes && rNoteKey && (
                            <div
                              data-pma-sum-ignore="true"
                              className={(rNoteSum?.count || 0) === 0 ? "salaries-empty-row-note" : undefined}
                            >
                              <PulseNoteTrigger
                                variant="row"
                                count={rNoteSum?.count || 0}
                                openNotifyCount={rNoteSum?.openNotifyCount || 0}
                                unreadReplyCount={rNoteSum?.unreadReplyCount || 0}
                                latestSnippet={rNoteSum?.latestSnippet || ""}
                                onClick={() =>
                                  openNotes({
                                    scopeType: "entity",
                                    entityType: "employee",
                                    entityKey: rNoteKey,
                                    entityLabel: row.name,
                                    drawerTitle: "Employee notes",
                                    contextMeta: { employeeName: row.name },
                                  })
                                }
                              />
                            </div>
                          )}
                        </div>
                      </td>

                      {fyMonths.map((m, mIdx) => {
                        const ea = row.monthMap.get(mIdx) || null;
                        const amt = ea ? computeEaDisplayAmount(ea, metric) : 0;
                        const isActual = Boolean(ea?.isActual);
                        const isOverride = Boolean(!isActual && ea?.isForecastOverride);
                        const hasMod = Boolean(ea?.hasOneOffBonus || ea?.hasTemporaryAdjustment || ea?.hasCommission);
                        const cNoteKey = buildCellNoteKey ? buildCellNoteKey(row.name, m.label) : "";
                        const cNoteSum = cNoteKey && getEntitySummary ? getEntitySummary(cNoteKey) : null;

                        return (
                          <td
                            key={m.isoMonth || mIdx}
                            className="pulse-note-cell"
                            data-sum-key={`sal_mat:${selectedFyIdx}:${rowKey}:${mIdx}`}
                            data-sum-value={amt}
                            data-sum-currency={currencySymbol}
                            data-sum-decimals="0"
                            onClick={() => {
                              if (!ea) return;
                              onClickCell?.({
                                employeeAmount: ea,
                                employeeMeta: meta || row,
                                month: m,
                              });
                            }}
                            title={ea ? `Click for ${row.name} (${m.label}) breakdown` : undefined}
                            style={{
                              position: "relative",
                              padding: "6px 6px",
                              textAlign: "right",
                              borderBottom: "1px solid #f1f5f9",
                              borderRight: "1px solid #f8fafc",
                              cursor: ea ? "pointer" : "default",
                              color: amt === 0 ? "#94a3b8" : isActual ? "#14532d" : "#0f172a",
                              fontWeight: isActual || isOverride ? 600 : 400,
                              background: isOverride ? "#f5f3ff" : undefined,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {openNotes && cNoteKey && ea && (
                              <div data-pma-sum-ignore="true">
                                <PulseNoteTrigger
                                  variant="cell"
                                  count={cNoteSum?.count || 0}
                                  openNotifyCount={cNoteSum?.openNotifyCount || 0}
                                  unreadReplyCount={cNoteSum?.unreadReplyCount || 0}
                                  latestSnippet={cNoteSum?.latestSnippet || ""}
                                  onClick={() =>
                                    openNotes({
                                      scopeType: "entity",
                                      entityType: "employee",
                                      entityKey: cNoteKey,
                                      parentEntityKey: rNoteKey,
                                      entityLabel: `${row.name} — ${m.label}`,
                                      drawerTitle: "Employee month notes",
                                      contextMeta: { employeeName: row.name, monthLabel: m.label },
                                    })
                                  }
                                />
                              </div>
                            )}
                            <span>{ea ? formatCellVal(amt) : "—"}</span>
                            {(isOverride || hasMod) && (
                              <span
                                data-pma-sum-ignore="true"
                                title={
                                  [
                                    isOverride ? "Edited forecast" : "",
                                    ea?.hasOneOffBonus ? `Bonus: ${ea.bonusFormatted}` : "",
                                    ea?.hasTemporaryAdjustment ? ea.temporaryAdjustmentSummary : "",
                                    ea?.hasCommission ? "Includes commission" : "",
                                  ]
                                    .filter(Boolean)
                                    .join(" · ")
                                }
                                style={{
                                  display: "inline-block",
                                  width: "5px",
                                  height: "5px",
                                  borderRadius: "50%",
                                  background: ea?.hasOneOffBonus ? "#10b981" : ea?.hasTemporaryAdjustment ? "#f59e0b" : "#4f46e5",
                                  marginLeft: "3px",
                                  verticalAlign: "middle",
                                }}
                              />
                            )}
                          </td>
                        );
                      })}

                      <td
                        data-sum-key={`sal_mat_tot:${selectedFyIdx}:${rowKey}`}
                        data-sum-value={rowFySum}
                        data-sum-currency={currencySymbol}
                        data-sum-decimals="0"
                        style={{
                          padding: "6px 10px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0047AB",
                          background: rowBg,
                          borderLeft: "1px solid #e2e8f0",
                          borderBottom: "1px solid #f1f5f9",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatCellVal(rowFySum)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>

            {fyMonths.length > 0 && (
              <tfoot>
                <tr style={{ background: "#f8fafc", color: "#166534", fontWeight: 600 }}>
                  <td style={{ padding: "6px 10px", position: "sticky", left: 0, background: "#f8fafc", zIndex: 4, borderTop: "1.5px solid #cbd5e1", borderRight: "1px solid #e2e8f0" }}>
                    {metric === "gross" ? "Delivery gross pay" : "Delivery staff cost"}
                  </td>
                  {monthFooterTotals.map((col, mIdx) => (
                    <td key={mIdx} data-sum-key={`sal_ft_del:${selectedFyIdx}:${mIdx}`} data-sum-value={col.delivery} data-sum-currency={currencySymbol} data-sum-decimals="0" style={{ padding: "6px 6px", textAlign: "right", borderTop: "1.5px solid #cbd5e1", whiteSpace: "nowrap" }}>
                      {formatCellVal(col.delivery)}
                    </td>
                  ))}
                  <td data-sum-key={`sal_ft_del_tot:${selectedFyIdx}`} data-sum-value={fyGrandTotals.delivery} data-sum-currency={currencySymbol} data-sum-decimals="0" style={{ padding: "6px 10px", textAlign: "right", borderTop: "1.5px solid #cbd5e1", borderLeft: "1px solid #e2e8f0", fontWeight: 700, whiteSpace: "nowrap" }}>
                    {formatCellVal(fyGrandTotals.delivery)}
                  </td>
                </tr>

                <tr style={{ background: "#f8fafc", color: "#475569", fontWeight: 600 }}>
                  <td style={{ padding: "6px 10px", position: "sticky", left: 0, background: "#f8fafc", zIndex: 4, borderRight: "1px solid #e2e8f0" }}>
                    {metric === "gross" ? "Non-delivery gross pay" : "Non-delivery staff cost"}
                  </td>
                  {monthFooterTotals.map((col, mIdx) => (
                    <td key={mIdx} data-sum-key={`sal_ft_nd:${selectedFyIdx}:${mIdx}`} data-sum-value={col.nonDelivery} data-sum-currency={currencySymbol} data-sum-decimals="0" style={{ padding: "6px 6px", textAlign: "right", whiteSpace: "nowrap" }}>
                      {formatCellVal(col.nonDelivery)}
                    </td>
                  ))}
                  <td data-sum-key={`sal_ft_nd_tot:${selectedFyIdx}`} data-sum-value={fyGrandTotals.nonDelivery} data-sum-currency={currencySymbol} data-sum-decimals="0" style={{ padding: "6px 10px", textAlign: "right", borderLeft: "1px solid #e2e8f0", fontWeight: 700, whiteSpace: "nowrap" }}>
                    {formatCellVal(fyGrandTotals.nonDelivery)}
                  </td>
                </tr>

                {hasAnyCredits && (
                  <tr style={{ background: "#f8fafc", color: "#0f766e", fontWeight: 600 }}>
                    <td style={{ padding: "6px 10px", position: "sticky", left: 0, background: "#f8fafc", zIndex: 4, borderRight: "1px solid #e2e8f0" }}>
                      Employment Allowance &amp; statutory credits
                    </td>
                    {monthFooterTotals.map((col, mIdx) => (
                      <td key={mIdx} onClick={() => onClickMonthHeader?.(fyMonths[mIdx])} style={{ padding: "6px 6px", textAlign: "right", cursor: "pointer", whiteSpace: "nowrap" }}>
                        {col.credits > 0.005 ? `-${formatCellVal(col.credits)}` : formatCellVal(0)}
                      </td>
                    ))}
                    <td style={{ padding: "6px 10px", textAlign: "right", borderLeft: "1px solid #e2e8f0", fontWeight: 700, whiteSpace: "nowrap" }}>
                      {fyGrandTotals.credits > 0.005 ? `-${formatCellVal(fyGrandTotals.credits)}` : formatCellVal(0)}
                    </td>
                  </tr>
                )}

                {hasAnyPsRelease && (
                  <tr style={{ background: "#f8fafc", color: "#3730a3", fontWeight: 600 }}>
                    <td style={{ padding: "6px 10px", position: "sticky", left: 0, background: "#f8fafc", zIndex: 4, borderRight: "1px solid #e2e8f0" }}>
                      Profit share accrual release
                    </td>
                    {monthFooterTotals.map((col, mIdx) => (
                      <td key={mIdx} onClick={() => onClickMonthHeader?.(fyMonths[mIdx])} style={{ padding: "6px 6px", textAlign: "right", cursor: "pointer", whiteSpace: "nowrap" }}>
                        {col.profitShareRelease > 0.005 ? `-${formatCellVal(col.profitShareRelease)}` : formatCellVal(0)}
                      </td>
                    ))}
                    <td style={{ padding: "6px 10px", textAlign: "right", borderLeft: "1px solid #e2e8f0", fontWeight: 700, whiteSpace: "nowrap" }}>
                      {fyGrandTotals.profitShareRelease > 0.005 ? `-${formatCellVal(fyGrandTotals.profitShareRelease)}` : formatCellVal(0)}
                    </td>
                  </tr>
                )}

                <tr style={{ background: "#eff6ff", color: "#0047AB", fontWeight: 800 }}>
                  <td style={{ padding: "8px 10px", position: "sticky", left: 0, background: "#eff6ff", zIndex: 4, borderTop: "1.5px solid #bfdbfe", borderRight: "1px solid #bfdbfe" }}>
                    {metric === "gross" ? "Total gross pay" : "Total net staff cost"}
                  </td>
                  {monthFooterTotals.map((col, mIdx) => (
                    <td
                      key={mIdx}
                      onClick={() => onClickMonthHeader?.(fyMonths[mIdx])}
                      data-sum-key={`sal_ft_tot:${selectedFyIdx}:${mIdx}`}
                      data-sum-value={col.total}
                      data-sum-currency={currencySymbol}
                      data-sum-decimals="0"
                      title={`Click for ${fyMonths[mIdx]?.label} summary`}
                      style={{ padding: "8px 6px", textAlign: "right", borderTop: "1.5px solid #bfdbfe", cursor: "pointer", whiteSpace: "nowrap" }}
                    >
                      {formatCellVal(col.total)}
                    </td>
                  ))}
                  <td data-sum-key={`sal_ft_grand:${selectedFyIdx}`} data-sum-value={fyGrandTotals.total} data-sum-currency={currencySymbol} data-sum-decimals="0" style={{ padding: "8px 10px", textAlign: "right", borderTop: "1.5px solid #bfdbfe", borderLeft: "1px solid #bfdbfe", fontWeight: 800, whiteSpace: "nowrap" }}>
                    {formatCellVal(fyGrandTotals.total)}
                  </td>
                </tr>
              </tfoot>
            )}
          </table>
        </div>
      </div>

      <style jsx>{`
        @media (max-width: 768px) {
          .sal-mat-hide-mobile {
            display: none !important;
          }
        }
        @media (max-width: 640px) {
          .sal-mat-emp-col {
            min-width: 142px !important;
            max-width: 148px !important;
            width: 142px !important;
            padding: 6px 8px !important;
          }
          .salaries-empty-row-note {
            display: none !important;
          }
        }
      `}</style>
    </div>
  );
}
