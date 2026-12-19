import React, { useMemo, useState, useEffect, useCallback } from "react";
import { parseSalaryNum, formatSignedCurrency, hasEmployeeMonthAmounts } from "../../utils/salariesPeriodUtils";
import { getEmpKey } from "./SalariesMonthlyMatrix";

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

function getEaNetPay(ea) {
  if (typeof ea?.numeric?.netPayment === "number" && Number.isFinite(ea.numeric.netPayment)) {
    return ea.numeric.netPayment;
  }
  const gross = getEaNum(ea, "salary");
  return gross - getEaNum(ea, "eeNic") - getEaNum(ea, "studentLoan") - getEaNum(ea, "eePension") - getEaNum(ea, "paye");
}

function resolveEaStatus(ea) {
  if (ea?.isActual) return "actual";
  if (ea?.isForecastOverride) return "override";
  return "forecast";
}

function renderStatusBadge(status) {
  const cfg =
    status === "actual"
      ? { label: "Actual", bg: "#dcfce7", color: "#166534", border: "1px solid #86efac" }
      : status === "override"
        ? { label: "Edited", bg: "#e0e7ff", color: "#3730a3", border: "1px solid #c7d2fe" }
        : status === "mixed"
          ? { label: "Mixed", bg: "#fef3c7", color: "#92400e", border: "1px solid #fde68a" }
          : { label: "Forecast", bg: "#eff6ff", color: "#1d4ed8", border: "1px solid #bfdbfe" };
  return (
    <span
      style={{
        display: "inline-block",
        fontSize: "10.5px",
        fontWeight: 700,
        padding: "2px 8px",
        borderRadius: "999px",
        background: cfg.bg,
        color: cfg.color,
        border: cfg.border,
        whiteSpace: "nowrap",
      }}
    >
      {cfg.label}
    </span>
  );
}

/**
 * Pure helper to build filtered rows + totals for the 7-column Payroll breakdown view
 * (also reused for CSV export inside PortalSalariesView).
 */
export function buildPayrollBreakdownViewModel({
  fyMonths = [],
  selectedMonthKey = "fy",
  employees = [],
  searchTerm = "",
  deliveryFilter = "all",
  showFormer = false,
}) {
  const empMetaByKey = new Map();
  for (const e of employees || []) {
    if (e.employeeUuid) empMetaByKey.set(String(e.employeeUuid), e);
    if (e.name) empMetaByKey.set(`name:${String(e.name).trim().toLowerCase()}`, e);
  }
  const resolveEmpMeta = (row) => {
    if (row?.employeeUuid && empMetaByKey.has(String(row.employeeUuid))) {
      return empMetaByKey.get(String(row.employeeUuid));
    }
    const nmKey = `name:${String(row?.name || "").trim().toLowerCase()}`;
    return empMetaByKey.get(nmKey) || null;
  };

  const isFyTotal = selectedMonthKey === "fy";
  const targetMonths = isFyTotal
    ? fyMonths
    : fyMonths.filter((m) => (m.isoMonth || m.label) === selectedMonthKey);

  const byKey = new Map();
  const order = [];

  for (const m of targetMonths) {
    for (const ea of m?.employeeAmounts || []) {
      const name = String(ea?.name || "").trim();
      if (!name) continue;
      const meta = resolveEmpMeta(ea);
      const key = meta ? getEmpKey(meta, meta.index) : getEmpKey(ea, ea.employeeIndex);
      const salary = getEaNum(ea, "salary");
      const eeNic = getEaNum(ea, "eeNic");
      const erNic = getEaNum(ea, "erNic");
      const studentLoan = getEaNum(ea, "studentLoan");
      const eePension = getEaNum(ea, "eePension");
      const erPension = getEaNum(ea, "erPension");
      const paye = getEaNum(ea, "paye");
      const netPayment = getEaNetPay(ea);
      const employerCost = salary + erNic + erPension;
      const hasValues =
        hasEmployeeMonthAmounts(ea) ||
        Math.abs(salary) > 0.005 ||
        Math.abs(erNic) > 0.005 ||
        Math.abs(erPension) > 0.005 ||
        Math.abs(paye) > 0.005 ||
        Boolean(ea.isActual);
      const status = resolveEaStatus(ea);

      let entry = byKey.get(key);
      if (!entry) {
        entry = {
          key,
          employeeUuid: ea.employeeUuid || meta?.employeeUuid || null,
          name,
          role: meta?.role || meta?.cells?.[1] || ea.role || "",
          deliveryPct: meta?.deliveryPct || meta?.cells?.[6] || ea.deliveryPct || "0%",
          isFormer: Boolean(meta?.isFormer),
          isSystemCommissionRow: Boolean(meta?.isSystemCommissionRow),
          salary: 0,
          eeNic: 0,
          erNic: 0,
          studentLoan: 0,
          eePension: 0,
          erPension: 0,
          paye: 0,
          netPayment: 0,
          employerCost: 0,
          hasAnyValues: false,
          hasActual: false,
          hasForecast: false,
          hasOverride: false,
          singleEa: !isFyTotal ? ea : null,
          employeeMeta: meta || null,
        };
        byKey.set(key, entry);
        order.push(key);
      }

      entry.salary += salary;
      entry.eeNic += eeNic;
      entry.erNic += erNic;
      entry.studentLoan += studentLoan;
      entry.eePension += eePension;
      entry.erPension += erPension;
      entry.paye += paye;
      entry.netPayment += netPayment;
      entry.employerCost += employerCost;
      if (hasValues) {
        entry.hasAnyValues = true;
        if (status === "actual") entry.hasActual = true;
        else if (status === "override") entry.hasOverride = true;
        else entry.hasForecast = true;
      }
      if (!isFyTotal) {
        entry.singleEa = ea;
      }
    }
  }

  const q = String(searchTerm || "").trim().toLowerCase();
  const rows = order
    .map((k) => byKey.get(k))
    .filter((row) => {
      if (!row.hasAnyValues) return false;
      if (!showFormer && row.isFormer && !row.hasAnyValues) return false;
      if (q) {
        const nm = row.name.toLowerCase();
        const rl = String(row.role || "").toLowerCase();
        if (!nm.includes(q) && !rl.includes(q)) return false;
      }
      const delPct = parseDelPct(row.deliveryPct);
      if (deliveryFilter === "delivery" && delPct <= 0) return false;
      if (deliveryFilter === "nonDelivery" && delPct > 0) return false;
      if (deliveryFilter === "commission" && !row.isSystemCommissionRow) return false;
      return true;
    })
    .map((row) => {
      let status = "forecast";
      if (row.hasActual && (row.hasForecast || row.hasOverride)) status = "mixed";
      else if (row.hasActual) status = "actual";
      else if (row.hasOverride) status = "override";
      return { ...row, status };
    });

  const totals = rows.reduce(
    (acc, r) => ({
      salary: acc.salary + r.salary,
      eeNic: acc.eeNic + r.eeNic,
      erNic: acc.erNic + r.erNic,
      studentLoan: acc.studentLoan + r.studentLoan,
      eePension: acc.eePension + r.eePension,
      erPension: acc.erPension + r.erPension,
      paye: acc.paye + r.paye,
      netPayment: acc.netPayment + r.netPayment,
      employerCost: acc.employerCost + r.employerCost,
    }),
    {
      salary: 0,
      eeNic: 0,
      erNic: 0,
      studentLoan: 0,
      eePension: 0,
      erPension: 0,
      paye: 0,
      netPayment: 0,
      employerCost: 0,
    }
  );

  const totalDueHmrc = totals.eeNic + totals.erNic + totals.studentLoan + totals.paye;
  const totalPension = totals.eePension + totals.erPension;

  return {
    rows,
    totals,
    totalDueHmrc,
    totalPension,
    isFyTotal,
    activeMonth: isFyTotal ? null : targetMonths[0] || null,
  };
}

/**
 * Clean full-width 7-column Payroll breakdown view showing Gross salary, Ee NICs, Er NICs,
 * Student loan, Ee pension, Er pension, PAYE, Net payment, Employer cost, and Actual/Forecast status.
 * Viewable by all non-Senior users; Edit actuals is gated to Admin & ClientManager.
 */
export default function SalariesPayrollBreakdownTable({
  salariesData = null,
  outgoingsData = null,
  employees = [],
  currencySymbol = "£",
  searchTerm = "",
  deliveryFilter = "all",
  showFormer = false,
  canManagePayroll = false,
  isReadOnly = false,
  selectedMonthKey: controlledMonthKey = "",
  onChangeMonthKey = null,
  onClickEmployeeCell = null,
  onOpenActuals = null,
  onExportRef = null,
}) {
  const allMonths = useMemo(
    () => (Array.isArray(salariesData?.months) ? salariesData.months : []),
    [salariesData?.months]
  );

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
      groups.push({ fyIdx: f, fyNum: f + 1, label, months: slice });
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

  const defaultMonthInFyKey = useCallback(
    (fyIdx) => {
      const grp = fyGroups[fyIdx] || fyGroups[0];
      if (!grp || grp.months.length === 0) return "fy";
      const defMonth = Number(salariesData?.defaultMonthIndex);
      if (Number.isInteger(defMonth) && defMonth >= fyIdx * 12 && defMonth < fyIdx * 12 + grp.months.length) {
        const m = grp.months[defMonth - fyIdx * 12];
        return m?.isoMonth || m?.label || "fy";
      }
      const first = grp.months[0];
      return first?.isoMonth || first?.label || "fy";
    },
    [fyGroups, salariesData?.defaultMonthIndex]
  );

  const [selectedFyIdx, setSelectedFyIdx] = useState(defaultFyIdx);
  const [internalMonthKey, setInternalMonthKey] = useState("");

  // Sync FY when controlled month belongs to another FY
  useEffect(() => {
    if (!controlledMonthKey || controlledMonthKey === "fy" || fyGroups.length === 0) return;
    const ownerIdx = fyGroups.findIndex((g) =>
      g.months.some((m) => (m.isoMonth || m.label) === controlledMonthKey)
    );
    if (ownerIdx >= 0 && ownerIdx !== selectedFyIdx) {
      setSelectedFyIdx(ownerIdx);
    }
  }, [controlledMonthKey, fyGroups, selectedFyIdx]);

  useEffect(() => {
    setSelectedFyIdx((prev) => (prev >= 0 && prev < fyGroups.length ? prev : defaultFyIdx));
  }, [fyGroups.length, defaultFyIdx]);

  const currentFy = fyGroups[selectedFyIdx] || fyGroups[0] || null;
  const fyMonths = useMemo(() => currentFy?.months || [], [currentFy?.months]);

  const effectiveMonthKey = useMemo(() => {
    const candidate = controlledMonthKey || internalMonthKey;
    if (candidate === "fy") return "fy";
    if (candidate && fyMonths.some((m) => (m.isoMonth || m.label) === candidate)) {
      return candidate;
    }
    return defaultMonthInFyKey(selectedFyIdx);
  }, [controlledMonthKey, internalMonthKey, fyMonths, defaultMonthInFyKey, selectedFyIdx]);

  const setMonthKey = useCallback(
    (nextKey) => {
      if (typeof onChangeMonthKey === "function") {
        onChangeMonthKey(nextKey);
      } else {
        setInternalMonthKey(nextKey);
      }
    },
    [onChangeMonthKey]
  );

  const model = useMemo(
    () =>
      buildPayrollBreakdownViewModel({
        fyMonths,
        selectedMonthKey: effectiveMonthKey,
        employees,
        searchTerm,
        deliveryFilter,
        showFormer,
      }),
    [fyMonths, effectiveMonthKey, employees, searchTerm, deliveryFilter, showFormer]
  );

  const fmt = (n) => formatSignedCurrency(n, currencySymbol);

  const activeMonthIdxInFy = model.isFyTotal
    ? -1
    : fyMonths.findIndex((m) => (m.isoMonth || m.label) === effectiveMonthKey);

  const handleStepMonth = (dir) => {
    if (fyMonths.length === 0) return;
    if (model.isFyTotal) {
      const target = dir < 0 ? fyMonths[fyMonths.length - 1] : fyMonths[0];
      if (target) setMonthKey(target.isoMonth || target.label);
      return;
    }
    const nextIdx = activeMonthIdxInFy + dir;
    if (nextIdx >= 0 && nextIdx < fyMonths.length) {
      const target = fyMonths[nextIdx];
      setMonthKey(target.isoMonth || target.label);
    } else if (dir < 0 && selectedFyIdx > 0) {
      const prevFy = fyGroups[selectedFyIdx - 1];
      const last = prevFy?.months?.[prevFy.months.length - 1];
      setSelectedFyIdx(selectedFyIdx - 1);
      if (last) setMonthKey(last.isoMonth || last.label);
    } else if (dir > 0 && selectedFyIdx < fyGroups.length - 1) {
      const nextFy = fyGroups[selectedFyIdx + 1];
      const first = nextFy?.months?.[0];
      setSelectedFyIdx(selectedFyIdx + 1);
      if (first) setMonthKey(first.isoMonth || first.label);
    }
  };

  const canStepPrev = model.isFyTotal || activeMonthIdxInFy > 0 || selectedFyIdx > 0;
  const canStepNext = model.isFyTotal || (activeMonthIdxInFy >= 0 && activeMonthIdxInFy < fyMonths.length - 1) || selectedFyIdx < fyGroups.length - 1;

  const actualMonthCount = useMemo(
    () => fyMonths.filter((m) => Boolean(m.isActualMonth)).length,
    [fyMonths]
  );
  const forecastMonthCount = Math.max(0, fyMonths.length - actualMonthCount);

  useEffect(() => {
    if (!onExportRef) return;
    onExportRef.current = {
      getCsvData: () => {
        const periodLabel = model.isFyTotal
          ? `${currentFy?.label || "FY"}_Total`
          : (model.activeMonth?.label || effectiveMonthKey).replace(/\s+/g, "_");
        const header = [
          "Employee",
          "Gross salary",
          "Ee NICs",
          "Er NICs",
          "Student loan",
          "Ee pension",
          "Er pension",
          "PAYE",
          "Net payment",
          "Employer cost",
          "Status",
        ];
        const dataRows = model.rows.map((r) => [
          r.name,
          fmt(r.salary),
          fmt(r.eeNic),
          fmt(r.erNic),
          fmt(r.studentLoan),
          fmt(r.eePension),
          fmt(r.erPension),
          fmt(r.paye),
          fmt(r.netPayment),
          fmt(r.employerCost),
          r.status === "actual" ? "Actual" : r.status === "override" ? "Edited" : r.status === "mixed" ? "Mixed" : "Forecast",
        ]);
        dataRows.push([
          "Total",
          fmt(model.totals.salary),
          fmt(model.totals.eeNic),
          fmt(model.totals.erNic),
          fmt(model.totals.studentLoan),
          fmt(model.totals.eePension),
          fmt(model.totals.erPension),
          fmt(model.totals.paye),
          fmt(model.totals.netPayment),
          fmt(model.totals.employerCost),
          "",
        ]);
        return { filename: `Pulse_Payroll_Breakdown_${periodLabel}.csv`, rows: [header, ...dataRows] };
      },
    };
  });

  if (!salariesData || allMonths.length === 0) {
    return (
      <div style={{ padding: "2rem", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
        No monthly payroll schedule is available for this client yet.
      </div>
    );
  }

  const numColStyle = {
    padding: "7px 8px",
    textAlign: "right",
    fontVariantNumeric: "tabular-nums",
    whiteSpace: "nowrap",
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "10px", width: "100%" }}>
      {/* Compact FY + Month selector bar */}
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
            <div
              role="tablist"
              aria-label="Financial year"
              style={{
                display: "inline-flex",
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "3px",
                gap: "3px",
              }}
            >
              {fyGroups.map((g, idx) => {
                const active = idx === selectedFyIdx;
                return (
                  <button
                    key={g.label || idx}
                    type="button"
                    role="tab"
                    aria-selected={active}
                    onClick={() => {
                      setSelectedFyIdx(idx);
                      if (effectiveMonthKey !== "fy") {
                        setMonthKey(defaultMonthInFyKey(idx));
                      }
                    }}
                    style={{
                      border: "none",
                      borderRadius: "6px",
                      padding: "4px 10px",
                      fontSize: "12px",
                      fontWeight: active ? 700 : 600,
                      background: active ? "#ffffff" : "transparent",
                      color: active ? "#0047AB" : "#475569",
                      boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      cursor: "pointer",
                      fontFamily: "inherit",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {g.label}
                  </button>
                );
              })}
            </div>
          )}

          {/* Month selector with prev / next */}
          <div
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "8px",
              padding: "2px 4px",
            }}
          >
            <button
              type="button"
              onClick={() => handleStepMonth(-1)}
              disabled={!canStepPrev}
              aria-label="Previous month"
              title="Previous month"
              style={{
                width: "26px",
                height: "26px",
                border: "none",
                borderRadius: "5px",
                background: "transparent",
                color: canStepPrev ? "#0047AB" : "#94a3b8",
                cursor: canStepPrev ? "pointer" : "default",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="15 18 9 12 15 6" />
              </svg>
            </button>

            <select
              aria-label="Select payroll month"
              value={effectiveMonthKey}
              onChange={(e) => setMonthKey(e.target.value)}
              style={{
                border: "none",
                background: "transparent",
                color: "#0f172a",
                fontSize: "12.5px",
                fontWeight: 700,
                padding: "3px 6px",
                cursor: "pointer",
                outline: "none",
                fontFamily: "inherit",
              }}
            >
              {fyMonths.map((m) => {
                const key = m.isoMonth || m.label;
                const tag = m.isActualMonth ? "Actual" : "Forecast";
                return (
                  <option key={key} value={key}>
                    {`${m.label} (${tag})`}
                  </option>
                );
              })}
              <option value="fy">{`FY total (${currentFy?.label || "all 12 months"})`}</option>
            </select>

            <button
              type="button"
              onClick={() => handleStepMonth(1)}
              disabled={!canStepNext}
              aria-label="Next month"
              title="Next month"
              style={{
                width: "26px",
                height: "26px",
                border: "none",
                borderRadius: "5px",
                background: "transparent",
                color: canStepNext ? "#0047AB" : "#94a3b8",
                cursor: canStepNext ? "pointer" : "default",
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
            >
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="9 18 15 12 9 6" />
              </svg>
            </button>
          </div>
        </div>

        {/* Status badge + Edit actuals button */}
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
          {model.isFyTotal ? (
            <span
              style={{
                fontSize: "12px",
                fontWeight: 600,
                color: "#475569",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "999px",
                padding: "3px 10px",
              }}
            >
              {`${actualMonthCount} actual · ${forecastMonthCount} forecast ${forecastMonthCount === 1 ? "month" : "months"}`}
            </span>
          ) : (
            model.activeMonth &&
            renderStatusBadge(model.activeMonth.isActualMonth ? "actual" : "forecast")
          )}

          {canManagePayroll && !isReadOnly && !model.isFyTotal && model.activeMonth && (
            <button
              type="button"
              onClick={() => onOpenActuals?.(model.activeMonth, null)}
              style={{
                background: "#0047AB",
                border: "none",
                color: "#ffffff",
                padding: "6px 12px",
                borderRadius: "6px",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontFamily: "inherit",
              }}
            >
              Edit actuals
            </button>
          )}
        </div>
      </div>

      {/* 7-column breakdown table */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          overflow: "hidden",
          width: "100%",
        }}
      >
        <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
          <table
            style={{
              width: "100%",
              minWidth: "980px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "12px",
            }}
          >
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th
                  style={{
                    padding: "8px 10px",
                    textAlign: "left",
                    fontWeight: 700,
                    fontSize: "11.5px",
                    position: "sticky",
                    left: 0,
                    background: "#0047AB",
                    zIndex: 4,
                    minWidth: "180px",
                    whiteSpace: "nowrap",
                  }}
                >
                  Employee
                </th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Gross salary</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Ee NICs</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Er NICs</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Student loan</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Ee pension</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Er pension</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>PAYE</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Net payment</th>
                <th style={{ ...numColStyle, fontWeight: 700, fontSize: "11.5px" }}>Employer cost</th>
                <th style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, fontSize: "11.5px", whiteSpace: "nowrap" }}>Status</th>
              </tr>
            </thead>
            <tbody>
              {model.rows.length === 0 ? (
                <tr>
                  <td colSpan={11} style={{ padding: "2.5rem", textAlign: "center", color: "#64748b", fontSize: "13px" }}>
                    No payroll entries match the current filters for this period.
                  </td>
                </tr>
              ) : (
                model.rows.map((row, idx) => {
                  const rowBg = idx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                  const canInspect = !model.isFyTotal && row.singleEa && model.activeMonth && typeof onClickEmployeeCell === "function";
                  return (
                    <tr
                      key={row.key}
                      onClick={
                        canInspect
                          ? () =>
                              onClickEmployeeCell({
                                employeeAmount: row.singleEa,
                                employeeMeta: row.employeeMeta,
                                month: model.activeMonth,
                              })
                          : undefined
                      }
                      style={{
                        background: rowBg,
                        borderBottom: "1px solid #f1f5f9",
                        cursor: canInspect ? "pointer" : "default",
                      }}
                    >
                      <td
                        style={{
                          padding: "7px 10px",
                          position: "sticky",
                          left: 0,
                          background: rowBg,
                          zIndex: 2,
                          borderRight: "1px solid #e2e8f0",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <div style={{ fontWeight: 600, color: "#0f172a" }}>{row.name}</div>
                        <div style={{ fontSize: "10.5px", color: "#64748b", marginTop: "1px" }}>
                          {row.role ? `${row.role} · ` : ""}
                          {`Del ${String(row.deliveryPct || "0%").trim()}`}
                        </div>
                      </td>
                      <td style={{ ...numColStyle, color: "#0f172a" }}>{fmt(row.salary)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.eeNic)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.erNic)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.studentLoan)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.eePension)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.erPension)}</td>
                      <td style={{ ...numColStyle, color: "#334155" }}>{fmt(row.paye)}</td>
                      <td style={{ ...numColStyle, color: "#1e293b", fontWeight: 600 }}>{fmt(row.netPayment)}</td>
                      <td style={{ ...numColStyle, color: "#0f172a", fontWeight: 700 }}>{fmt(row.employerCost)}</td>
                      <td style={{ padding: "7px 10px", textAlign: "center", whiteSpace: "nowrap" }}>
                        {renderStatusBadge(row.status)}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
            {model.rows.length > 0 && (
              <tfoot>
                <tr style={{ background: "#f1f5f9", borderTop: "2px solid #cbd5e1", fontWeight: 700, color: "#0f172a" }}>
                  <td
                    style={{
                      padding: "8px 10px",
                      position: "sticky",
                      left: 0,
                      background: "#f1f5f9",
                      zIndex: 2,
                      borderRight: "1px solid #e2e8f0",
                    }}
                  >
                    Total
                  </td>
                  <td style={numColStyle}>{fmt(model.totals.salary)}</td>
                  <td style={numColStyle}>{fmt(model.totals.eeNic)}</td>
                  <td style={numColStyle}>{fmt(model.totals.erNic)}</td>
                  <td style={numColStyle}>{fmt(model.totals.studentLoan)}</td>
                  <td style={numColStyle}>{fmt(model.totals.eePension)}</td>
                  <td style={numColStyle}>{fmt(model.totals.erPension)}</td>
                  <td style={numColStyle}>{fmt(model.totals.paye)}</td>
                  <td style={numColStyle}>{fmt(model.totals.netPayment)}</td>
                  <td style={{ ...numColStyle, color: "#0047AB" }}>{fmt(model.totals.employerCost)}</td>
                  <td style={{ padding: "8px 10px" }} />
                </tr>
              </tfoot>
            )}
          </table>
        </div>

        {/* Summary strip: Total due to HMRC & Total pension */}
        {model.rows.length > 0 && (
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "flex-end",
              flexWrap: "wrap",
              gap: "12px 24px",
              padding: "9px 14px",
              background: "#f8fafc",
              borderTop: "1px solid #e2e8f0",
              fontSize: "12px",
              color: "#334155",
            }}
          >
            <div>
              <span style={{ color: "#64748b", fontWeight: 600 }}>Total due to HMRC: </span>
              <strong style={{ color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>{fmt(model.totalDueHmrc)}</strong>
            </div>
            <div>
              <span style={{ color: "#64748b", fontWeight: 600 }}>Total pension: </span>
              <strong style={{ color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>{fmt(model.totalPension)}</strong>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
