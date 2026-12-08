import React, { useState, useEffect, useMemo } from "react";
import Spinner from "../Spinner";
import { roundToIncrement } from "../../utils/budgetCalcHelper";

function parseLocalNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const n = parseFloat(cleaned);
  return Number.isFinite(n) ? (isNeg ? -Math.abs(n) : n) : 0;
}

/**
 * Pure bulk-copy planner for Budget Other expenses (mirrors ExpensesView.jsx computeBulkCopyPlan).
 */
export function computeBudgetExpenseBulkCopyPlan({
  matrix = [],
  fyConfigs = [],
  row0 = [],
  sourceMode = "month", // "month" | "fy"
  sourceFyIdx = 0,
  sourceMonthIdx = 0,
  targetFyIdx = 0,
  targetMonthIndices = [],
  categoryScope = "all", // "all" | "delivery" | "non-delivery"
  overwriteMode = "overwrite", // "overwrite" | "zero-only"
  overrideValuesByRow = null,
}) {
  const targetFy = fyConfigs[targetFyIdx] || null;
  const srcFy = fyConfigs[sourceFyIdx] || null;
  if (!targetFy || !Array.isArray(targetFy.monthCols)) {
    return { changes: [], changedCount: 0, overwrittenNonZeroCount: 0, targetMonthCount: 0, affectedCategoryCount: 0, projectedFyTotal: 0 };
  }

  const activeRows = [];
  for (let r = 149; r <= 251; r++) {
    const row = matrix[r - 1];
    if (!row) continue;
    const name = String(row[0]?.v || "").trim();
    if (!name || name.toLowerCase() === "hide") continue;
    const delRaw = String(row[4]?.v || "0%").replace(/%/g, "").trim();
    const delNum = parseFloat(delRaw);
    const isDelivery = Number.isFinite(delNum) && delNum > 0;
    if (categoryScope === "delivery" && !isDelivery) continue;
    if (categoryScope === "non-delivery" && isDelivery) continue;
    activeRows.push({ sheetRow: r, row, name, isDelivery });
  }

  const validTargetMonths = [...new Set(targetMonthIndices)]
    .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < targetFy.monthCols.length)
    .sort((a, b) => a - b);

  const changes = [];
  const changedMap = new Map();
  const affectedRows = new Set();
  const touchedMonths = new Set();
  let overwrittenNonZeroCount = 0;

  for (const exp of activeRows) {
    for (const mIdx of validTargetMonths) {
      const targetCol = targetFy.monthCols[mIdx];
      if (targetCol === undefined) continue;
      const oldNum = Math.round(parseLocalNum(exp.row[targetCol]?.v) * 100) / 100;
      if (overwriteMode === "zero-only" && Math.abs(oldNum) > 0.005) continue;

      let srcNum = 0;
      if (sourceMode === "month") {
        if (overrideValuesByRow && Object.prototype.hasOwnProperty.call(overrideValuesByRow, exp.sheetRow)) {
          srcNum = parseLocalNum(overrideValuesByRow[exp.sheetRow]);
        } else {
          const srcCol = srcFy?.monthCols?.[sourceMonthIdx];
          srcNum = srcCol !== undefined ? parseLocalNum(exp.row[srcCol]?.v) : 0;
        }
      } else {
        const srcCol = srcFy?.monthCols?.[mIdx];
        srcNum = srcCol !== undefined ? parseLocalNum(exp.row[srcCol]?.v) : 0;
      }

      const nextNum = Math.round(srcNum * 100) / 100;
      if (Math.abs(nextNum - oldNum) <= 0.005) continue;

      if (Math.abs(oldNum) > 0.005) overwrittenNonZeroCount++;

      changes.push({
        sheetRow: exp.sheetRow,
        colIdx: targetCol,
        value: nextNum,
      });
      changedMap.set(`${exp.sheetRow}_${mIdx}`, nextNum);
      affectedRows.add(exp.sheetRow);
      touchedMonths.add(mIdx);
    }
  }

  let projectedFyTotal = 0;
  for (let r = 149; r <= 251; r++) {
    const row = matrix[r - 1];
    if (!row) continue;
    const name = String(row[0]?.v || "").trim();
    if (!name || name.toLowerCase() === "hide") continue;
    targetFy.monthCols.forEach((cIdx, mIdx) => {
      const key = `${r}_${mIdx}`;
      projectedFyTotal += changedMap.has(key) ? changedMap.get(key) : parseLocalNum(row[cIdx]?.v);
    });
  }

  void row0;
  return {
    changes,
    changedCount: changes.length,
    overwrittenNonZeroCount,
    targetMonthCount: touchedMonths.size,
    affectedCategoryCount: affectedRows.size,
    projectedFyTotal,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. COPY EXPENSES MODAL (SINGLE MONTH / FULL FY)
// ─────────────────────────────────────────────────────────────────────────────
export function BudgetCopyExpensesModal({
  isOpen,
  onClose,
  matrix = [],
  fyConfigs = [],
  row0 = [],
  selectedFyIdx = 0,
  initialSourceMode = "month",
  initialSourceFyIdx = 0,
  initialSourceMonthIdx = 0,
  initialTargetFyIdx = 0,
  initialTargetMonthIndices = null,
  formatMoney,
  onApplyCopy,
}) {
  const [sourceMode, setSourceMode] = useState(initialSourceMode);
  const [sourceFyIdx, setSourceFyIdx] = useState(initialSourceFyIdx);
  const [sourceMonthIdx, setSourceMonthIdx] = useState(initialSourceMonthIdx);
  const [targetFyIdx, setTargetFyIdx] = useState(initialTargetFyIdx);
  const [targetMonthIndices, setTargetMonthIndices] = useState([]);
  const [categoryScope, setCategoryScope] = useState("all");
  const [overwriteMode, setOverwriteMode] = useState("overwrite");

  useEffect(() => {
    if (!isOpen) return;
    setSourceMode(initialSourceMode);
    setSourceFyIdx(initialSourceFyIdx);
    setSourceMonthIdx(initialSourceMonthIdx);
    setTargetFyIdx(initialTargetFyIdx);
    setTargetMonthIndices(
      Array.isArray(initialTargetMonthIndices)
        ? initialTargetMonthIndices
        : Array.from({ length: 12 }, (_, i) => i)
    );
    setCategoryScope("all");
    setOverwriteMode("overwrite");
  }, [isOpen, initialSourceMode, initialSourceFyIdx, initialSourceMonthIdx, initialTargetFyIdx, initialTargetMonthIndices]);

  const fyMonthTotals = useMemo(() => {
    return fyConfigs.map((fy) => {
      const mTotals = new Array(fy.monthCols?.length || 12).fill(0);
      for (let r = 149; r <= 251; r++) {
        const row = matrix[r - 1];
        if (!row || !String(row[0]?.v || "").trim()) continue;
        (fy.monthCols || []).forEach((cIdx, mIdx) => {
          mTotals[mIdx] += parseLocalNum(row[cIdx]?.v);
        });
      }
      return {
        months: mTotals,
        total: mTotals.reduce((s, n) => s + n, 0),
      };
    });
  }, [fyConfigs, matrix]);

  const plan = useMemo(() => {
    if (!isOpen) return null;
    return computeBudgetExpenseBulkCopyPlan({
      matrix,
      fyConfigs,
      row0,
      sourceMode,
      sourceFyIdx,
      sourceMonthIdx,
      targetFyIdx,
      targetMonthIndices,
      categoryScope,
      overwriteMode,
    });
  }, [isOpen, matrix, fyConfigs, row0, sourceMode, sourceFyIdx, sourceMonthIdx, targetFyIdx, targetMonthIndices, categoryScope, overwriteMode]);

  if (!isOpen) return null;

  const targetFyObj = fyConfigs[targetFyIdx] || fyConfigs[0] || {};
  const targetCols = targetFyObj.monthCols || [];
  const allIndices = targetCols.map((_, idx) => idx);
  const zeroMonthIndices = targetCols
    .map((cIdx, idx) => {
      let sum = 0;
      for (let r = 149; r <= 251; r++) {
        const row = matrix[r - 1];
        if (!row || !String(row[0]?.v || "").trim()) continue;
        sum += Math.abs(parseLocalNum(row[cIdx]?.v));
      }
      return sum === 0 ? idx : -1;
    })
    .filter((idx) => idx !== -1);
  const selectedSet = new Set(targetMonthIndices);
  const canApply = Boolean(plan && plan.changedCount > 0);

  return (
    <div
      onClick={onClose}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "16px",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          padding: "22px 24px",
          borderRadius: "10px",
          boxShadow: "0 15px 35px rgba(0,0,0,0.22)",
          width: "100%",
          maxWidth: "560px",
          maxHeight: "90vh",
          overflowY: "auto",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px" }}>
          <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#1e293b" }}>
            Copy expenses
          </h3>
          <button
            type="button"
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", fontSize: "18px", lineHeight: 1 }}
          >
            ✕
          </button>
        </div>

        {/* 1. Source */}
        <div style={{ marginBottom: "16px" }}>
          <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
            Copy from
          </label>
          <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "3px", borderRadius: "6px", gap: "3px", marginBottom: "10px" }}>
            {[
              { id: "month", label: "Single month" },
              { id: "fy", label: "Full financial year" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => setSourceMode(opt.id)}
                style={{
                  padding: "5px 12px",
                  borderRadius: "4px",
                  border: "none",
                  fontSize: "12px",
                  fontWeight: sourceMode === opt.id ? 700 : 500,
                  background: sourceMode === opt.id ? "#ffffff" : "transparent",
                  color: sourceMode === opt.id ? "#0047AB" : "#475569",
                  cursor: "pointer",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {sourceMode === "month" ? (
            <select
              value={`${sourceFyIdx}:${sourceMonthIdx}`}
              onChange={(e) => {
                const [fStr, mStr] = e.target.value.split(":");
                setSourceFyIdx(parseInt(fStr, 10));
                setSourceMonthIdx(parseInt(mStr, 10));
              }}
              style={{ width: "100%", padding: "8px 10px", fontSize: "13px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff" }}
            >
              {fyConfigs.map((fy, fIdx) => (
                <optgroup key={fIdx} label={fy.label || `FY${fIdx + 1}`}>
                  {(fy.monthCols || []).map((cIdx, mIdx) => {
                    const mLbl = row0[cIdx]?.v || `M${mIdx + 1}`;
                    const tot = fyMonthTotals[fIdx]?.months?.[mIdx] || 0;
                    return (
                      <option key={`${fIdx}_${mIdx}`} value={`${fIdx}:${mIdx}`}>
                        {mLbl} ({formatMoney(tot)})
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </select>
          ) : (
            <div>
              <select
                value={sourceFyIdx}
                onChange={(e) => setSourceFyIdx(parseInt(e.target.value, 10))}
                style={{ width: "100%", padding: "8px 10px", fontSize: "13px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff" }}
              >
                {fyConfigs.map((fy, fIdx) => (
                  <option key={fIdx} value={fIdx}>
                    {fy.label || `FY${fIdx + 1}`} ({formatMoney(fyMonthTotals[fIdx]?.total || 0)} annual total)
                  </option>
                ))}
              </select>
              <p style={{ margin: "6px 0 0", fontSize: "11.5px", color: "#64748b" }}>
                Copies month 1 to month 1, month 2 to month 2, and so on across the selected target months.
              </p>
            </div>
          )}
        </div>

        {/* 2. Target */}
        <div style={{ marginBottom: "16px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px", flexWrap: "wrap", gap: "8px" }}>
            <label style={{ fontSize: "12px", fontWeight: 700, color: "#334155" }}>Copy to</label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "11.5px" }}>
              <button type="button" onClick={() => setTargetMonthIndices(allIndices)} style={{ background: "none", border: "none", color: "#0047AB", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}>
                All months
              </button>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <button type="button" onClick={() => setTargetMonthIndices(zeroMonthIndices)} style={{ background: "none", border: "none", color: "#0047AB", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}>
                Empty months
              </button>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <button type="button" onClick={() => setTargetMonthIndices([])} style={{ background: "none", border: "none", color: "#64748b", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}>
                Clear
              </button>
            </div>
          </div>

          <select
            value={targetFyIdx}
            onChange={(e) => {
              setTargetFyIdx(parseInt(e.target.value, 10));
              setTargetMonthIndices(Array.from({ length: 12 }, (_, i) => i));
            }}
            style={{ width: "100%", padding: "8px 10px", fontSize: "13px", fontWeight: 600, borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#0047AB", marginBottom: "10px" }}
          >
            {fyConfigs.map((fy, fIdx) => (
              <option key={fIdx} value={fIdx}>
                {fy.label || `FY${fIdx + 1}`}
              </option>
            ))}
          </select>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "6px" }}>
            {targetCols.map((cIdx, mIdx) => {
              const isSelected = selectedSet.has(mIdx);
              const mLbl = row0[cIdx]?.v || `M${mIdx + 1}`;
              return (
                <button
                  key={cIdx}
                  type="button"
                  onClick={() => {
                    setTargetMonthIndices((prev) =>
                      prev.includes(mIdx) ? prev.filter((x) => x !== mIdx) : [...prev, mIdx].sort((a, b) => a - b)
                    );
                  }}
                  style={{
                    padding: "6px 8px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: isSelected ? 700 : 500,
                    border: isSelected ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: isSelected ? "#eff6ff" : "#ffffff",
                    color: isSelected ? "#0047AB" : "#334155",
                    cursor: "pointer",
                  }}
                >
                  {mLbl}
                </button>
              );
            })}
          </div>
        </div>

        {/* 3. Options */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "14px" }}>
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
              Categories
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {[
                { id: "all", label: "All categories" },
                { id: "delivery", label: "Delivery only" },
                { id: "non-delivery", label: "Non-delivery only" },
              ].map((opt) => (
                <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
                  <input type="radio" name="budExpScope" checked={categoryScope === opt.id} onChange={() => setCategoryScope(opt.id)} />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
          <div>
            <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
              Existing values
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {[
                { id: "overwrite", label: "Overwrite existing values" },
                { id: "zero-only", label: "Only fill zero amounts" },
              ].map((opt) => (
                <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
                  <input type="radio" name="budExpOverwrite" checked={overwriteMode === opt.id} onChange={() => setOverwriteMode(opt.id)} />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
        </div>

        <p style={{ margin: "0 0 14px", fontSize: "11.5px", color: "#64748b" }}>
          Amounts only — notes are not copied.
        </p>

        {/* 4. Preview */}
        <div
          style={{
            padding: "10px 12px",
            borderRadius: "6px",
            background: plan?.overwrittenNonZeroCount > 0 ? "#fffbeb" : "#f0fdf4",
            border: plan?.overwrittenNonZeroCount > 0 ? "1px solid #fde68a" : "1px solid #bbf7d0",
            fontSize: "12.5px",
            color: plan?.overwrittenNonZeroCount > 0 ? "#92400e" : "#166534",
            marginBottom: "18px",
          }}
        >
          {plan && plan.changedCount > 0 ? (
            <>
              <div>
                Will update <strong>{plan.changedCount}</strong> amount{plan.changedCount === 1 ? "" : "s"} across{" "}
                <strong>{plan.affectedCategoryCount}</strong> categor{plan.affectedCategoryCount === 1 ? "y" : "ies"} in{" "}
                <strong>{plan.targetMonthCount}</strong> month{plan.targetMonthCount === 1 ? "" : "s"} ({targetFyObj.label || `FY${targetFyIdx + 1}`} projected total:{" "}
                <strong>{formatMoney(plan.projectedFyTotal)}</strong>).
              </div>
              {plan.overwrittenNonZeroCount > 0 && (
                <div style={{ marginTop: "4px", fontSize: "12px" }}>
                  {plan.overwrittenNonZeroCount} existing non-zero amount{plan.overwrittenNonZeroCount === 1 ? "" : "s"} will be overwritten (Ctrl+Z to undo).
                </div>
              )}
            </>
          ) : (
            <div style={{ color: "#475569" }}>No changes to apply with the current selection.</div>
          )}
        </div>

        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            onClick={onClose}
            style={{ padding: "7px 14px", background: "#f1f5f9", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "12.5px", fontWeight: 600, color: "#334155", cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={!canApply}
            onClick={() => {
              if (!canApply) return;
              const sFyLabel = fyConfigs[sourceFyIdx]?.label || `FY${sourceFyIdx + 1}`;
              const sMonthLbl = row0[fyConfigs[sourceFyIdx]?.monthCols?.[sourceMonthIdx]]?.v || "month";
              const tFyLabel = targetFyObj.label || `FY${targetFyIdx + 1}`;
              const label =
                sourceMode === "month"
                  ? `Copied ${sMonthLbl} into ${plan.targetMonthCount} month${plan.targetMonthCount === 1 ? "" : "s"} of ${tFyLabel}`
                  : `Copied ${sFyLabel} month-for-month into ${tFyLabel}`;
              onApplyCopy?.(plan, label, targetFyIdx !== selectedFyIdx ? targetFyIdx : null);
              onClose();
            }}
            style={{
              padding: "7px 16px",
              background: canApply ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              fontSize: "12.5px",
              fontWeight: 600,
              cursor: canApply ? "pointer" : "not-allowed",
            }}
          >
            Apply copy
          </button>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. PULL CURRENT EXPENSES FOR ACTIVE FY MODAL
// ─────────────────────────────────────────────────────────────────────────────
export function PullCurrentExpensesModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  activeFyLabel,
  formatMoney,
  onApplied,
}) {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [selectedNames, setSelectedNames] = useState(new Set());
  const [overwriteMode, setOverwriteMode] = useState("overwrite");
  const [updateDeliveryPct, setUpdateDeliveryPct] = useState(true);

  useEffect(() => {
    if (!isOpen || !selectedClient) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setPreview(null);
    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_pull_expenses",
        clientName: selectedClient.clientName,
        clientSheetId: selectedClient.clientSheetId,
        masterSheetId: selectedClient.masterSheetId,
        selectedFyIdx,
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) throw new Error(d?.error || "Failed to load current expenses");
        setPreview(d);
        setSelectedNames(new Set((d.items || []).map((it) => it.name)));
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || "Failed to load current expenses");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedClient, selectedFyIdx]);

  if (!isOpen) return null;

  const handleApply = async () => {
    if (!preview || applying) return;
    const chosen = (preview.items || []).filter((it) => selectedNames.has(it.name));
    if (chosen.length === 0) return;
    setApplying(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_expenses",
          clientName: selectedClient.clientName,
          clientSheetId: selectedClient.clientSheetId,
          masterSheetId: selectedClient.masterSheetId,
          selectedFyIdx,
          overwriteMode,
          updateDeliveryPct,
          items: chosen.map((it) => ({
            name: it.name,
            deliveryPct: it.deliveryPct,
            monthlyValues: it.monthlyValues,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data?.error || "Failed to apply expenses to budget");
      onApplied?.(data);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to apply expenses to budget");
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      onClick={() => !applying && onClose()}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "16px",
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
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div style={{ padding: "14px 20px", background: "#334155", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
              Pull current expenses ({activeFyLabel})
            </h3>
            <div style={{ fontSize: "12px", color: "#cbd5e1", marginTop: "2px" }}>
              Import categories and monthly amounts from the Expenses screen for {activeFyLabel}
            </div>
          </div>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: "18px 20px", overflowY: "auto", flex: 1 }}>
          {loading ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "30px 0", justifyContent: "center", color: "#475569", fontSize: "13px" }}>
              <Spinner size={18} color="#334155" />
              <span>Loading current Expenses categories for {activeFyLabel}...</span>
            </div>
          ) : error ? (
            <div style={{ padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "13px" }}>
              {error}
            </div>
          ) : preview ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              <div style={{ display: "flex", flexWrap: "wrap", gap: "16px", padding: "10px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "12.5px" }}>
                <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                  <span style={{ fontWeight: 700, color: "#334155" }}>Existing values:</span>
                  <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                    <input type="radio" name="pullCurOv" checked={overwriteMode === "overwrite"} onChange={() => setOverwriteMode("overwrite")} />
                    <span>Overwrite existing</span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                    <input type="radio" name="pullCurOv" checked={overwriteMode === "zero-only"} onChange={() => setOverwriteMode("zero-only")} />
                    <span>Only fill zero months</span>
                  </label>
                </div>
                <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontWeight: 600, color: "#334155" }}>
                  <input type="checkbox" checked={updateDeliveryPct} onChange={(e) => setUpdateDeliveryPct(e.target.checked)} />
                  <span>Sync delivery %</span>
                </label>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12px" }}>
                <span style={{ color: "#475569", fontWeight: 600 }}>
                  {preview.items?.length || 0} categories available ({selectedNames.size} selected)
                </span>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button type="button" onClick={() => setSelectedNames(new Set((preview.items || []).map((i) => i.name)))} style={{ background: "none", border: "none", color: "#0047AB", fontWeight: 600, cursor: "pointer", padding: 0 }}>
                    Select all
                  </button>
                  <span style={{ color: "#cbd5e1" }}>|</span>
                  <button type="button" onClick={() => setSelectedNames(new Set())} style={{ background: "none", border: "none", color: "#64748b", fontWeight: 600, cursor: "pointer", padding: 0 }}>
                    Clear
                  </button>
                </div>
              </div>

              <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                      <th style={{ padding: "7px 8px", width: "32px" }} />
                      <th style={{ padding: "7px 8px" }}>Category</th>
                      <th style={{ padding: "7px 8px", textAlign: "center" }}>Status</th>
                      <th style={{ padding: "7px 8px", textAlign: "center" }}>Del %</th>
                      <th style={{ padding: "7px 8px", textAlign: "right" }}>Annual total ({preview.fyLabel})</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(preview.items || []).map((it) => {
                      const checked = selectedNames.has(it.name);
                      return (
                        <tr key={it.name} style={{ borderTop: "1px solid #f1f5f9" }}>
                          <td style={{ padding: "7px 8px", textAlign: "center" }}>
                            <input
                              type="checkbox"
                              checked={checked}
                              onChange={() => {
                                setSelectedNames((prev) => {
                                  const next = new Set(prev);
                                  if (next.has(it.name)) next.delete(it.name);
                                  else next.add(it.name);
                                  return next;
                                });
                              }}
                            />
                          </td>
                          <td style={{ padding: "7px 8px", fontWeight: 600, color: "#1e293b" }}>{it.name}</td>
                          <td style={{ padding: "7px 8px", textAlign: "center" }}>
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                borderRadius: "4px",
                                background: it.isNew ? "#dcfce7" : "#eff6ff",
                                color: it.isNew ? "#166534" : "#1d4ed8",
                              }}
                            >
                              {it.isNew ? "New" : "Matched"}
                            </span>
                          </td>
                          <td style={{ padding: "7px 8px", textAlign: "center" }}>{it.deliveryPct}%</td>
                          <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                            {formatMoney(it.annualTotal)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : null}
        </div>

        <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={applying || loading || selectedNames.size === 0}
            onClick={handleApply}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: selectedNames.size > 0 ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: 600,
              cursor: selectedNames.size > 0 && !applying ? "pointer" : "not-allowed",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {applying && <Spinner size={13} color="#ffffff" />}
            <span>Apply {selectedNames.size} categor{selectedNames.size === 1 ? "y" : "ies"} to {activeFyLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. PULL PREVIOUS FY ACTUALS & MONTHLY AVERAGES MODAL
// ─────────────────────────────────────────────────────────────────────────────
export function PullPrevFyActualsModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  activeFyLabel,
  currencySymbol = "£",
  formatMoney,
  onApplied,
}) {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [divisorMode, setDivisorMode] = useState("completed"); // "completed" | "full12"
  const [roundingInc, setRoundingInc] = useState(10); // 0=exact, 1, 5, 10 (default), 50, 100
  const [overwriteMode, setOverwriteMode] = useState("overwrite");
  const [selectedNames, setSelectedNames] = useState(new Set());
  const [manualAmounts, setManualAmounts] = useState({}); // { [name]: string }

  useEffect(() => {
    if (!isOpen || !selectedClient) return;
    let cancelled = false;
    setLoading(true);
    setError("");
    setPreview(null);
    setManualAmounts({});
    setDivisorMode("completed");
    setRoundingInc(10);
    setOverwriteMode("overwrite");

    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_pull_prev_fy_expenses",
        clientName: selectedClient.clientName,
        clientSheetId: selectedClient.clientSheetId,
        masterSheetId: selectedClient.masterSheetId,
        selectedFyIdx,
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) throw new Error(d?.error || "Failed to load previous year expenses");
        setPreview(d);
        setSelectedNames(new Set((d.categories || []).map((c) => c.name)));
      })
      .catch((err) => {
        if (!cancelled) setError(err.message || "Failed to load previous year expenses");
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedClient, selectedFyIdx]);

  const effectiveDivisor = useMemo(() => {
    if (!preview) return 12;
    if (divisorMode === "full12") return 12;
    return Math.max(1, Number(preview.completedMonthCount) || 12);
  }, [preview, divisorMode]);

  const computedCategories = useMemo(() => {
    if (!preview?.categories) return [];
    return preview.categories.map((cat) => {
      const total = divisorMode === "full12" ? cat.fullYearTotal : cat.completedTotal;
      const exactAvg = total / effectiveDivisor;
      const roundedAvg = roundToIncrement(exactAvg, roundingInc);
      const hasManual = Object.prototype.hasOwnProperty.call(manualAmounts, cat.name);
      const effectiveMonthly = hasManual ? parseLocalNum(manualAmounts[cat.name]) : roundedAvg;
      return {
        ...cat,
        priorTotal: total,
        exactAvg,
        roundedAvg,
        effectiveMonthly,
        inputVal: hasManual ? manualAmounts[cat.name] : String(roundedAvg),
      };
    });
  }, [preview, divisorMode, effectiveDivisor, roundingInc, manualAmounts]);

  if (!isOpen) return null;

  const handleApply = async () => {
    if (!preview || applying) return;
    const chosen = computedCategories.filter((c) => selectedNames.has(c.name));
    if (chosen.length === 0) return;
    setApplying(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_expenses",
          clientName: selectedClient.clientName,
          clientSheetId: selectedClient.clientSheetId,
          masterSheetId: selectedClient.masterSheetId,
          selectedFyIdx,
          overwriteMode,
          updateDeliveryPct: false,
          items: chosen.map((c) => ({
            name: c.name,
            deliveryPct: c.deliveryPct,
            monthlyAmount: c.effectiveMonthly,
          })),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data?.error || "Failed to apply previous year averages");
      onApplied?.(data);
      onClose();
    } catch (err) {
      setError(err.message || "Failed to apply previous year averages");
    } finally {
      setApplying(false);
    }
  };

  const totalAnnualised = computedCategories
    .filter((c) => selectedNames.has(c.name))
    .reduce((s, c) => s + c.effectiveMonthly * 12, 0);

  return (
    <div
      onClick={() => !applying && onClose()}
      style={{
        position: "fixed",
        inset: 0,
        background: "rgba(15, 23, 42, 0.55)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: "16px",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        style={{
          background: "#ffffff",
          borderRadius: "10px",
          boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
          width: "100%",
          maxWidth: "860px",
          maxHeight: "90vh",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div style={{ padding: "14px 20px", background: "#334155", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
              Pull previous FY actuals &amp; monthly averages
            </h3>
            <div style={{ fontSize: "12px", color: "#cbd5e1", marginTop: "2px" }}>
              Set monthly budget figures for {activeFyLabel} from {preview?.prevFyLabel || "prior year"} actual spend
            </div>
          </div>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
          >
            ✕
          </button>
        </div>

        <div style={{ padding: "18px 20px", overflowY: "auto", flex: 1 }}>
          {loading ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", padding: "30px 0", justifyContent: "center", color: "#475569", fontSize: "13px" }}>
              <Spinner size={18} color="#334155" />
              <span>Loading prior year expense actuals...</span>
            </div>
          ) : error ? (
            <div style={{ padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "13px" }}>
              {error}
            </div>
          ) : preview ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              {/* Controls Banner */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px", padding: "12px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", fontSize: "12.5px" }}>
                <div>
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "4px" }}>Source &amp; divisor</div>
                  <div style={{ fontSize: "11.5px", color: "#64748b", marginBottom: "6px" }}>{preview.sourceDescription}</div>
                  {preview.hasIncompleteYear ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input type="radio" name="prevFyDiv" checked={divisorMode === "completed"} onChange={() => { setDivisorMode("completed"); setManualAmounts({}); }} />
                        <span>Divide by completed months ({preview.completedMonthCount})</span>
                      </label>
                      <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                        <input type="radio" name="prevFyDiv" checked={divisorMode === "full12"} onChange={() => { setDivisorMode("full12"); setManualAmounts({}); }} />
                        <span>Divide by full 12 months</span>
                      </label>
                    </div>
                  ) : (
                    <span style={{ fontSize: "12px", color: "#15803d", fontWeight: 600 }}>Full 12 months available</span>
                  )}
                </div>

                <div>
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Monthly average rounding</div>
                  <select
                    value={roundingInc}
                    onChange={(e) => {
                      setRoundingInc(Number(e.target.value));
                      setManualAmounts({});
                    }}
                    style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "12.5px" }}
                  >
                    <option value={10}>Nearest {currencySymbol}10 (default)</option>
                    <option value={50}>Nearest {currencySymbol}50</option>
                    <option value={100}>Nearest {currencySymbol}100</option>
                    <option value={5}>Nearest {currencySymbol}5</option>
                    <option value={1}>Nearest {currencySymbol}1</option>
                    <option value={0}>Exact (2 decimal places)</option>
                  </select>
                </div>

                <div>
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Existing values in {activeFyLabel}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input type="radio" name="prevFyOv" checked={overwriteMode === "overwrite"} onChange={() => setOverwriteMode("overwrite")} />
                      <span>Overwrite all 12 months</span>
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input type="radio" name="prevFyOv" checked={overwriteMode === "zero-only"} onChange={() => setOverwriteMode("zero-only")} />
                      <span>Only fill zero months</span>
                    </label>
                  </div>
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12px" }}>
                <span style={{ color: "#475569", fontWeight: 600 }}>
                  {computedCategories.length} active categories found ({selectedNames.size} selected · annualised total: <strong>{formatMoney(totalAnnualised)}</strong>)
                </span>
                <div style={{ display: "flex", gap: "8px" }}>
                  <button type="button" onClick={() => setSelectedNames(new Set(computedCategories.map((c) => c.name)))} style={{ background: "none", border: "none", color: "#0047AB", fontWeight: 600, cursor: "pointer", padding: 0 }}>
                    Select all
                  </button>
                  <span style={{ color: "#cbd5e1" }}>|</span>
                  <button type="button" onClick={() => setSelectedNames(new Set())} style={{ background: "none", border: "none", color: "#64748b", fontWeight: 600, cursor: "pointer", padding: 0 }}>
                    Clear
                  </button>
                </div>
              </div>

              {computedCategories.length === 0 ? (
                <div style={{ padding: "20px", textAlign: "center", color: "#64748b", background: "#f8fafc", borderRadius: "6px", fontSize: "13px" }}>
                  No non-zero expense categories were found in {preview.prevFyLabel}.
                </div>
              ) : (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                    <thead>
                      <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                        <th style={{ padding: "7px 8px", width: "32px" }} />
                        <th style={{ padding: "7px 8px" }}>Category</th>
                        <th style={{ padding: "7px 8px", textAlign: "center" }}>Status</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Prior spend ({effectiveDivisor}m)</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Exact avg/mth</th>
                        <th style={{ padding: "7px 8px", textAlign: "right", width: "120px" }}>Monthly budget</th>
                        <th style={{ padding: "7px 8px", textAlign: "right" }}>Annualised</th>
                      </tr>
                    </thead>
                    <tbody>
                      {computedCategories.map((c) => {
                        const checked = selectedNames.has(c.name);
                        return (
                          <tr key={c.name} style={{ borderTop: "1px solid #f1f5f9", background: checked ? "#ffffff" : "#fafafa" }}>
                            <td style={{ padding: "7px 8px", textAlign: "center" }}>
                              <input
                                type="checkbox"
                                checked={checked}
                                onChange={() => {
                                  setSelectedNames((prev) => {
                                    const next = new Set(prev);
                                    if (next.has(c.name)) next.delete(c.name);
                                    else next.add(c.name);
                                    return next;
                                  });
                                }}
                              />
                            </td>
                            <td style={{ padding: "7px 8px", fontWeight: 600, color: "#1e293b" }}>
                              {c.name}
                              <span style={{ marginLeft: "6px", fontSize: "10.5px", color: c.isDelivery ? "#166534" : "#64748b" }}>
                                ({c.deliveryPct}% del)
                              </span>
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "center" }}>
                              <span
                                style={{
                                  fontSize: "10.5px",
                                  fontWeight: 600,
                                  padding: "1px 6px",
                                  borderRadius: "4px",
                                  background: c.isNew ? "#dcfce7" : "#eff6ff",
                                  color: c.isNew ? "#166534" : "#1d4ed8",
                                }}
                              >
                                {c.isNew ? "New" : "Matched"}
                              </span>
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#475569" }}>
                              {formatMoney(c.priorTotal)}
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#64748b" }}>
                              {currencySymbol}{c.exactAvg.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right" }}>
                              <input
                                type="text"
                                value={c.inputVal}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setManualAmounts((prev) => ({ ...prev, [c.name]: val }));
                                }}
                                style={{
                                  width: "96px",
                                  padding: "4px 6px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  border: "1px solid #cbd5e1",
                                  borderRadius: "4px",
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              />
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "right", fontWeight: 700, fontVariantNumeric: "tabular-nums", color: "#0047AB" }}>
                              {formatMoney(c.effectiveMonthly * 12)}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          ) : null}
        </div>

        <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "13px", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={applying || loading || selectedNames.size === 0}
            onClick={handleApply}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: selectedNames.size > 0 ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              fontSize: "13px",
              fontWeight: 600,
              cursor: selectedNames.size > 0 && !applying ? "pointer" : "not-allowed",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {applying && <Spinner size={13} color="#ffffff" />}
            <span>Set monthly amounts for {activeFyLabel}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
