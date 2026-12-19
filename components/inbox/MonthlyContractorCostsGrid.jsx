import React, { useState, useMemo, useEffect } from "react";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { isPlaceholderExpense } from "../../utils/helpers";

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export function scoreMonthlyContractorMatch(contractorName = "", supplierName = "") {
  const c = String(contractorName || "").trim().toLowerCase();
  const s = String(supplierName || "").trim().toLowerCase();
  if (!c || !s) return 0;
  if (c === s) return 100;
  if (s.includes(c) || c.includes(s)) return 85;
  const cTokens = c.split(/[^a-z0-9]+/).filter((t) => t.length >= 3);
  const sTokens = new Set(s.split(/[^a-z0-9]+/).filter((t) => t.length >= 3));
  if (cTokens.length > 0 && cTokens.every((t) => sTokens.has(t))) return 75;
  return 0;
}

function deriveFyLabelFromMonths(months = [], fallbackIdx = 1) {
  const lastYm = months[months.length - 1]?.ym || "";
  const m = String(lastYm).match(/^(\d{4})-/);
  return m ? `FY${m[1].slice(-2)}` : `FY${fallbackIdx}`;
}

function isHiddenForFy(fyVisibility, fyIndex) {
  if (!fyVisibility || !Number.isInteger(fyIndex) || fyIndex < 1) return false;
  if (Array.isArray(fyVisibility)) {
    const val = fyVisibility[fyIndex - 1];
    return val === false;
  }
  if (typeof fyVisibility === "object") {
    if (Object.prototype.hasOwnProperty.call(fyVisibility, fyIndex)) {
      return fyVisibility[fyIndex] === false;
    }
    const key = String(fyIndex);
    if (Object.prototype.hasOwnProperty.call(fyVisibility, key)) {
      return fyVisibility[key] === false;
    }
  }
  return false;
}

function isPlaceholderContractorBlock(block) {
  if (!block) return false;
  const appId = String(block.appId || "").trim().toUpperCase();
  if (appId.startsWith("PLACE-COMM-")) return false;
  return isPlaceholderExpense(block.appId, block.description, block.status);
}

/**
 * Pure view-model builder for the monthly contractor context grid.
 */
export function buildMonthlyContractorCostsGridModel({
  monthlyContractors = [],
  availableContractorMonths = [],
  selectedFyIdx = 0,
  selectedContractorId = "",
  selectedYm = "",
  search = "",
  hideZeroRows = false,
  supplierHint = "",
  thousandsSeparator = ",",
} = {}) {
  const normalizedMonths = (Array.isArray(availableContractorMonths) ? availableContractorMonths : [])
    .filter((m) => m && m.ym);

  const fyGroups = [];
  if (normalizedMonths.length > 0) {
    const hasExplicitFy = normalizedMonths.some((m) => Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1);
    if (hasExplicitFy) {
      for (const m of normalizedMonths) {
        const fyIndex = Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1 ? Number(m.fyIndex) : 1;
        const lastGroup = fyGroups[fyGroups.length - 1];
        if (lastGroup && lastGroup.fyIndex === fyIndex) {
          lastGroup.months.push(m);
        } else {
          fyGroups.push({
            fyIndex,
            fyLabel: String(m.fyLabel || "").trim(),
            months: [m],
          });
        }
      }
      for (let i = 0; i < fyGroups.length; i++) {
        if (!fyGroups[i].fyLabel) {
          fyGroups[i].fyLabel = deriveFyLabelFromMonths(fyGroups[i].months, fyGroups[i].fyIndex || i + 1);
        }
      }
    } else {
      for (let i = 0; i < normalizedMonths.length; i += 12) {
        const band = normalizedMonths.slice(i, i + 12);
        const fyIndex = Math.floor(i / 12) + 1;
        fyGroups.push({
          fyIndex,
          fyLabel: deriveFyLabelFromMonths(band, fyIndex),
          months: band,
        });
      }
    }
  }

  const maxFyIdx = Math.max(0, fyGroups.length - 1);
  const activeFyIdx = Math.min(Math.max(0, Number(selectedFyIdx) || 0), maxFyIdx);
  const activeFy = fyGroups[activeFyIdx] || { fyIndex: 1, fyLabel: "FY1", months: [] };
  const months = activeFy.months;

  const q = String(search || "").trim().toLowerCase();
  const seenIds = new Set();
  const visibleRows = [];

  for (const c of Array.isArray(monthlyContractors) ? monthlyContractors : []) {
    if (!c || c.isCategoryHeader || c.rowType === "header") continue;
    const id = String(c.outgoingItemUuid || c.name || "").trim();
    const name = String(c.name || "").trim();
    if (!id || !name || seenIds.has(id)) continue;
    seenIds.add(id);

    const categoryName = String(c.categoryName || "").trim();
    if (q) {
      const hay = `${name} ${categoryName}`.toLowerCase();
      if (!hay.includes(q)) continue;
    }

    const matchScore = supplierHint ? scoreMonthlyContractorMatch(name, supplierHint) : 0;
    const isSelected = Boolean(selectedContractorId && id === selectedContractorId);

    const cells = months.map((m, mIdx) => {
      const blocks = Array.isArray(c.blocksByYm?.[m.ym]) ? c.blocksByYm[m.ym] : [];
      let amount = 0;
      if (c.amountsByYm && Object.prototype.hasOwnProperty.call(c.amountsByYm, m.ym)) {
        amount = ROUND2(Number(c.amountsByYm[m.ym]) || 0);
      } else if (c.rawAllocations?.[activeFy.fyIndex]?.[mIdx] !== undefined) {
        amount = ROUND2(parseMoney(c.rawAllocations[activeFy.fyIndex][mIdx], thousandsSeparator) || 0);
      } else if (c.allocations?.[activeFy.fyIndex]?.[mIdx] !== undefined) {
        amount = ROUND2(parseMoney(c.allocations[activeFy.fyIndex][mIdx], thousandsSeparator) || 0);
      } else if (blocks.length > 0) {
        amount = ROUND2(blocks.reduce((sum, b) => sum + (parseMoney(b?.amount, thousandsSeparator) || 0), 0));
      }

      let hasPlaceholder = false;
      let placeholderTotal = 0;
      let placedBillCount = 0;
      for (const b of blocks) {
        if (isPlaceholderContractorBlock(b)) {
          hasPlaceholder = true;
          placeholderTotal = ROUND2(placeholderTotal + (parseMoney(b?.amount, thousandsSeparator) || 0));
        } else if (b) {
          placedBillCount += 1;
        }
      }

      return {
        ym: m.ym,
        label: m.label || m.ym,
        isReconciled: Boolean(m.isReconciled),
        amount,
        hasPlaceholder,
        placeholderTotal,
        placedBillCount,
      };
    });

    const rowTotal = ROUND2(cells.reduce((sum, cell) => sum + cell.amount, 0));
    const hasAnyActivity = cells.some((cell) => Math.abs(cell.amount) >= 0.005 || cell.hasPlaceholder || cell.placedBillCount > 0);

    if (isHiddenForFy(c.fyVisibility, activeFy.fyIndex) && !isSelected && matchScore < 75 && !hasAnyActivity) {
      continue;
    }

    if (hideZeroRows && Math.abs(rowTotal) < 0.005 && !isSelected && matchScore < 75 && !hasAnyActivity) {
      continue;
    }

    visibleRows.push({
      id,
      name,
      categoryName,
      matchScore,
      isSelected,
      cells,
      rowTotal,
    });
  }

  const hasCategories = visibleRows.some((r) => Boolean(r.categoryName));
  const sections = [];
  if (hasCategories) {
    const groupMap = new Map();
    for (const r of visibleRows) {
      const key = r.categoryName || "Other contractors";
      if (!groupMap.has(key)) groupMap.set(key, []);
      groupMap.get(key).push(r);
    }
    for (const [categoryName, rows] of groupMap.entries()) {
      sections.push({ categoryName, rows });
    }
  } else {
    sections.push({ categoryName: "", rows: visibleRows });
  }

  const monthTotals = months.map((_, mIdx) =>
    ROUND2(visibleRows.reduce((sum, r) => sum + (r.cells[mIdx]?.amount || 0), 0))
  );
  const grandTotal = ROUND2(visibleRows.reduce((sum, r) => sum + r.rowTotal, 0));
  const anyPlaceholderVisible = visibleRows.some((r) => r.cells.some((c) => c.hasPlaceholder));

  return {
    fyGroups,
    activeFyIdx,
    activeFy,
    months,
    sections,
    visibleRowCount: visibleRows.length,
    monthTotals,
    grandTotal,
    anyPlaceholderVisible,
    selectedYm,
  };
}

function findFyIdxForYm(availableContractorMonths = [], targetYm = "") {
  if (!targetYm) return 0;
  const list = (Array.isArray(availableContractorMonths) ? availableContractorMonths : []).filter((m) => m && m.ym);
  const hasExplicitFy = list.some((m) => Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1);
  if (hasExplicitFy) {
    const seenFy = [];
    for (const m of list) {
      const fyIndex = Number.isInteger(Number(m.fyIndex)) && Number(m.fyIndex) >= 1 ? Number(m.fyIndex) : 1;
      if (seenFy[seenFy.length - 1] !== fyIndex) seenFy.push(fyIndex);
      if (m.ym === targetYm) return seenFy.length - 1;
    }
    return 0;
  }
  const idx = list.findIndex((m) => m.ym === targetYm);
  return idx >= 0 ? Math.floor(idx / 12) : 0;
}

export default function MonthlyContractorCostsGrid({
  monthlyContractors = [],
  availableContractorMonths = [],
  selectedContractorId = "",
  selectedYm = "",
  search = "",
  supplierHint = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  canSelectReconciled = true,
  onSelectContractor,
  onSelectMonth,
  onSelectCell,
}) {
  const [selectedFyIdx, setSelectedFyIdx] = useState(() =>
    findFyIdxForYm(availableContractorMonths, selectedYm)
  );
  const [hideZeroRows, setHideZeroRows] = useState(false);

  useEffect(() => {
    if (!selectedYm) return;
    const nextIdx = findFyIdxForYm(availableContractorMonths, selectedYm);
    setSelectedFyIdx(nextIdx);
  }, [selectedYm, availableContractorMonths]);

  const model = useMemo(
    () =>
      buildMonthlyContractorCostsGridModel({
        monthlyContractors,
        availableContractorMonths,
        selectedFyIdx,
        selectedContractorId,
        selectedYm,
        search,
        hideZeroRows,
        supplierHint,
        thousandsSeparator,
      }),
    [
      monthlyContractors,
      availableContractorMonths,
      selectedFyIdx,
      selectedContractorId,
      selectedYm,
      search,
      hideZeroRows,
      supplierHint,
      thousandsSeparator,
    ]
  );

  const { fyGroups, activeFyIdx, activeFy, months, sections, visibleRowCount, monthTotals, grandTotal, anyPlaceholderVisible } = model;

  const canGoPrev = activeFyIdx > 0;
  const canGoNext = activeFyIdx < fyGroups.length - 1;

  return (
    <div
      data-testid="monthly-contractor-costs-grid"
      style={{ display: "flex", flexDirection: "column", gap: "8px", width: "100%", minWidth: 0 }}
    >
      {/* Top context bar */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          flexWrap: "wrap",
          gap: "8px",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          {fyGroups.length > 1 ? (
            <div
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "2px",
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "7px",
                padding: "2px",
              }}
            >
              <button
                type="button"
                aria-label="Previous year"
                disabled={!canGoPrev}
                onClick={() => setSelectedFyIdx((i) => Math.max(0, i - 1))}
                style={{
                  width: "24px",
                  height: "24px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  border: "none",
                  borderRadius: "5px",
                  background: "transparent",
                  color: canGoPrev ? "#0f172a" : "#cbd5e1",
                  cursor: canGoPrev ? "pointer" : "not-allowed",
                  padding: 0,
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="15 18 9 12 15 6" />
                </svg>
              </button>
              <span
                style={{
                  fontSize: "12.5px",
                  fontWeight: 700,
                  color: "#0047AB",
                  padding: "0 8px",
                  minWidth: "46px",
                  textAlign: "center",
                }}
              >
                {activeFy.fyLabel}
              </span>
              <button
                type="button"
                aria-label="Next year"
                disabled={!canGoNext}
                onClick={() => setSelectedFyIdx((i) => Math.min(fyGroups.length - 1, i + 1))}
                style={{
                  width: "24px",
                  height: "24px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  border: "none",
                  borderRadius: "5px",
                  background: "transparent",
                  color: canGoNext ? "#0f172a" : "#cbd5e1",
                  cursor: canGoNext ? "pointer" : "not-allowed",
                  padding: 0,
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <polyline points="9 18 15 12 9 6" />
                </svg>
              </button>
            </div>
          ) : (
            <span
              style={{
                fontSize: "12px",
                fontWeight: 700,
                color: "#0047AB",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "6px",
                padding: "3px 8px",
              }}
            >
              {activeFy.fyLabel}
            </span>
          )}
          <span style={{ fontSize: "11.5px", color: "#64748b" }}>
            Click any cell to select contractor and month
          </span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", fontSize: "11px", color: "#475569" }}>
          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
            <span style={{ width: "10px", height: "10px", borderRadius: "2px", background: "#dbeafe", border: "1.5px solid #0047AB" }} />
            <span>Target cell</span>
          </span>
          {anyPlaceholderVisible && (
            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
              <span style={{ width: "7px", height: "7px", borderRadius: "50%", background: "#d97706" }} />
              <span>Placeholder</span>
            </span>
          )}
          <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
            <span style={{ width: "10px", height: "10px", borderRadius: "2px", background: "#f1f5f9", border: "1px solid #cbd5e1" }} />
            <span>Reconciled</span>
          </span>
          <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer", fontWeight: 600, color: "#334155" }}>
            <input
              type="checkbox"
              checked={hideZeroRows}
              onChange={(e) => setHideZeroRows(e.target.checked)}
              style={{ margin: 0, cursor: "pointer" }}
            />
            <span>{`Hide ${currencySymbol}0 rows`}</span>
          </label>
        </div>
      </div>

      {/* Scrollable grid table */}
      {months.length === 0 ? (
        <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "12.5px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff" }}>
          No monthly periods available to display.
        </div>
      ) : visibleRowCount === 0 ? (
        <div style={{ padding: "24px 12px", textAlign: "center", color: "#64748b", fontSize: "12.5px", border: "1px solid #e2e8f0", borderRadius: "8px", background: "#ffffff" }}>
          No monthly contractors match the current filter.
        </div>
      ) : (
        <div
          style={{
            overflow: "auto",
            maxHeight: "380px",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            background: "#ffffff",
          }}
        >
          <table
            style={{
              width: "100%",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "11.5px",
              fontVariantNumeric: "tabular-nums",
            }}
          >
            <thead>
              <tr>
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    left: 0,
                    zIndex: 4,
                    background: "#0047AB",
                    color: "#ffffff",
                    textAlign: "left",
                    padding: "8px 10px",
                    minWidth: "185px",
                    maxWidth: "230px",
                    borderBottom: "1px solid #003a8c",
                    borderRight: "1px solid rgba(255,255,255,0.22)",
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                  }}
                >
                  Contractor
                </th>
                {months.map((m) => {
                  const isTargetCol = m.ym === selectedYm;
                  const canClickCol = canSelectReconciled || !m.isReconciled;
                  return (
                    <th
                      key={m.ym}
                      onClick={() => canClickCol && onSelectMonth?.(m.ym)}
                      title={
                        !canClickCol
                          ? `${m.label || m.ym} (reconciled)`
                          : `Select target month ${m.label || m.ym}`
                      }
                      style={{
                        position: "sticky",
                        top: 0,
                        zIndex: 3,
                        background: isTargetCol ? "#1d4ed8" : "#0047AB",
                        color: "#ffffff",
                        textAlign: "right",
                        padding: "6px 7px",
                        minWidth: "66px",
                        borderBottom: isTargetCol ? "3px solid #93c5fd" : "1px solid #003a8c",
                        borderRight: "1px solid rgba(255,255,255,0.12)",
                        fontWeight: 700,
                        whiteSpace: "nowrap",
                        cursor: canClickCol ? "pointer" : "default",
                      }}
                    >
                      <div>{m.label || m.ym}</div>
                      {m.isReconciled && (
                        <div style={{ fontSize: "9px", fontWeight: 600, opacity: 0.85, marginTop: "1px" }}>
                          Rec
                        </div>
                      )}
                    </th>
                  );
                })}
                <th
                  style={{
                    position: "sticky",
                    top: 0,
                    zIndex: 3,
                    background: "#003d94",
                    color: "#ffffff",
                    textAlign: "right",
                    padding: "8px 9px",
                    minWidth: "76px",
                    borderBottom: "1px solid #003075",
                    fontWeight: 700,
                    whiteSpace: "nowrap",
                  }}
                >
                  Total
                </th>
              </tr>
            </thead>
            <tbody>
              {sections.map((section) => (
                <React.Fragment key={section.categoryName || "__ungrouped"}>
                  {section.categoryName && (
                    <tr>
                      <td
                        colSpan={months.length + 2}
                        style={{
                          padding: "5px 10px",
                          background: "#f1f5f9",
                          color: "#334155",
                          fontWeight: 700,
                          fontSize: "11px",
                          borderBottom: "1px solid #cbd5e1",
                          position: "sticky",
                          left: 0,
                        }}
                      >
                        {section.categoryName}
                      </td>
                    </tr>
                  )}
                  {section.rows.map((row) => (
                    <tr key={row.id}>
                      <td
                        onClick={() => onSelectContractor?.(row.id)}
                        title={`Select contractor ${row.name}`}
                        style={{
                          position: "sticky",
                          left: 0,
                          zIndex: 2,
                          padding: "7px 10px",
                          background: row.isSelected ? "#eff6ff" : "#ffffff",
                          borderBottom: "1px solid #e2e8f0",
                          borderRight: "1px solid #cbd5e1",
                          minWidth: "185px",
                          maxWidth: "230px",
                          cursor: "pointer",
                          boxShadow: row.isSelected ? "inset 3px 0 0 #0047AB" : "none",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span
                            style={{
                              fontWeight: row.isSelected ? 700 : 600,
                              color: row.isSelected ? "#0047AB" : "#0f172a",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {row.name}
                          </span>
                          {row.matchScore >= 75 && (
                            <span
                              style={{
                                fontSize: "9.5px",
                                fontWeight: 700,
                                padding: "1px 5px",
                                borderRadius: "999px",
                                background: "#dbeafe",
                                color: "#1d4ed8",
                                border: "1px solid #93c5fd",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Potential match
                            </span>
                          )}
                        </div>
                      </td>
                      {row.cells.map((cell) => {
                        const isTargetCol = cell.ym === selectedYm;
                        const isTargetCell = row.isSelected && isTargetCol;
                        const canClickCell = canSelectReconciled || !cell.isReconciled;
                        const isZero = Math.abs(cell.amount) < 0.005;
                        const displayVal = isZero
                          ? "—"
                          : formatMoney(cell.amount, 0, currencySymbol, thousandsSeparator);

                        const parts = [`${row.name} · ${cell.label}: ${formatMoney(cell.amount, 0, currencySymbol, thousandsSeparator)}`];
                        if (cell.hasPlaceholder) {
                          parts.push(`(includes ${formatMoney(cell.placeholderTotal, 0, currencySymbol, thousandsSeparator)} placeholder)`);
                        } else if (cell.placedBillCount > 0) {
                          parts.push(`(${cell.placedBillCount} ${cell.placedBillCount === 1 ? "bill" : "bills"})`);
                        }
                        if (cell.isReconciled) parts.push("— reconciled");
                        if (canClickCell) parts.push("— click to select");

                        const bg = isTargetCell
                          ? "#dbeafe"
                          : row.isSelected
                            ? "#eff6ff"
                            : isTargetCol
                              ? "#f5f9ff"
                              : cell.isReconciled
                                ? "#f8fafc"
                                : "#ffffff";

                        const color = isTargetCell
                          ? "#0047AB"
                          : isZero
                            ? "#94a3b8"
                            : cell.isReconciled
                              ? "#64748b"
                              : "#0f172a";

                        return (
                          <td
                            key={cell.ym}
                            onClick={() => canClickCell && onSelectCell?.(row.id, cell.ym)}
                            title={parts.join(" ")}
                            style={{
                              padding: "7px 7px",
                              textAlign: "right",
                              background: bg,
                              color,
                              fontWeight: isTargetCell ? 700 : isZero ? 400 : 500,
                              borderBottom: "1px solid #e2e8f0",
                              borderRight: "1px solid #f1f5f9",
                              boxShadow: isTargetCell ? "inset 0 0 0 2px #0047AB" : "none",
                              cursor: canClickCell ? "pointer" : "not-allowed",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "4px" }}>
                              {cell.hasPlaceholder && (
                                <span
                                  aria-label="Placeholder entry"
                                  style={{
                                    width: "6px",
                                    height: "6px",
                                    borderRadius: "50%",
                                    background: "#d97706",
                                    flexShrink: 0,
                                  }}
                                />
                              )}
                              <span>{displayVal}</span>
                            </span>
                          </td>
                        );
                      })}
                      <td
                        style={{
                          padding: "7px 9px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0047AB",
                          background: row.isSelected ? "#eff6ff" : "#fbfcfe",
                          borderBottom: "1px solid #e2e8f0",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatMoney(row.rowTotal, 0, currencySymbol, thousandsSeparator)}
                      </td>
                    </tr>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td
                  style={{
                    position: "sticky",
                    bottom: 0,
                    left: 0,
                    zIndex: 3,
                    padding: "7px 10px",
                    background: "#f8fafc",
                    borderTop: "2px solid #cbd5e1",
                    borderRight: "1px solid #cbd5e1",
                    fontWeight: 700,
                    color: "#0f172a",
                  }}
                >
                  Total
                </td>
                {monthTotals.map((tot, mIdx) => {
                  const m = months[mIdx];
                  const isTargetCol = m.ym === selectedYm;
                  return (
                    <td
                      key={m.ym}
                      style={{
                        position: "sticky",
                        bottom: 0,
                        zIndex: 2,
                        padding: "7px 7px",
                        textAlign: "right",
                        background: isTargetCol ? "#eff6ff" : "#f8fafc",
                        borderTop: "2px solid #cbd5e1",
                        borderRight: "1px solid #e2e8f0",
                        fontWeight: 700,
                        color: "#0f172a",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(tot, 0, currencySymbol, thousandsSeparator)}
                    </td>
                  );
                })}
                <td
                  style={{
                    position: "sticky",
                    bottom: 0,
                    zIndex: 2,
                    padding: "7px 9px",
                    textAlign: "right",
                    background: "#f1f5f9",
                    borderTop: "2px solid #cbd5e1",
                    fontWeight: 800,
                    color: "#0047AB",
                    whiteSpace: "nowrap",
                  }}
                >
                  {formatMoney(grandTotal, 0, currencySymbol, thousandsSeparator)}
                </td>
              </tr>
            </tfoot>
          </table>
        </div>
      )}
    </div>
  );
}
