import React, { useState, useEffect, useMemo, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import {
  getBudgetFyMetaCols,
  normalizeBudgetCategoryName,
  roundToIncrement,
  formatCleanFyLabel,
  allocateRechargedExpenseDeduction,
  allocateMonthlyRechargedDeductions,
  isExternalCommissionExpenseCategoryName,
  isSystemBudgetCommissionExpenseItem,
} from "../../utils/budgetCalcHelper";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { parseMoney, formatMoney as formatMoneyBase } from "../../utils/formatMoney";

function round2Local(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function RechargedRecoveryHelperBanner({
  recoveryAmount = 0,
  periodLabel = "",
  section = "delivery",
  source = "",
  grossTotal = 0,
  appliedTotal = 0,
  unallocatedTotal = 0,
  usedTimingLagCarryover = false,
  eligibleCategories = [],
  deductRecharged = true,
  onToggleDeduct,
  rechargedMode = "proportional",
  onChangeMode,
  effectiveMode = "proportional",
  effectiveTargetKey = "",
  onChangeTargetKey,
  currencySymbol = "£",
  formatMoney,
}) {
  if (!(recoveryAmount > 0.005)) return null;
  const fmt = (val) => (formatMoney ? formatMoney(val) : `${currencySymbol}${round2Local(val)}`);
  const sectionLabel =
    section === "delivery" ? "delivery" : section === "non-delivery" ? "non-delivery" : "expense";
  const netAfter = Math.max(0, round2Local(grossTotal - appliedTotal));

  return (
    <div
      style={{
        padding: "11px 14px",
        background: deductRecharged ? "#f0fdfa" : "#fffbeb",
        border: `1px solid ${deductRecharged ? "#99f6e4" : "#fde68a"}`,
        borderRadius: "8px",
        fontSize: "var(--pma-text-sm, 12.5px)",
        color: deductRecharged ? "#115e59" : "#92400e",
        display: "flex",
        flexDirection: "column",
        gap: "7px",
      }}
    >
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "baseline", justifyContent: "space-between", gap: "8px" }}>
        <div style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13px)" }}>
          Recharged expenses recovery{periodLabel ? ` in ${periodLabel}` : ""}
        </div>
        {source === "accounting_invoices" && (
          <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
            Detected from prior-year accounting invoices.
          </span>
        )}
      </div>

      <div style={{ fontSize: "var(--pma-text-sm, 12px)", lineHeight: 1.45 }}>
        <strong>{fmt(recoveryAmount)}</strong> of {sectionLabel} expenses were recharged
        {eligibleCategories.length > 0 ? (
          <>
            {" "}({fmt(grossTotal)} gross → <strong>{fmt(deductRecharged ? netAfter : grossTotal)}</strong> net)
          </>
        ) : null}
        .
      </div>

      <label style={{ display: "flex", alignItems: "center", gap: "7px", cursor: "pointer", fontWeight: 600 }}>
        <input
          type="checkbox"
          checked={Boolean(deductRecharged)}
          onChange={(e) => onToggleDeduct?.(e.target.checked)}
        />
        <span>
          Net off {fmt(recoveryAmount)} recharged recovery from {sectionLabel} categories
        </span>
      </label>

      {deductRecharged ? (
        eligibleCategories.length === 0 ? (
          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "21px" }}>
            No selected {sectionLabel} categories have positive spend to offset.
          </div>
        ) : eligibleCategories.length === 1 ? (
          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f766e", paddingLeft: "21px" }}>
            Deducting from <strong>{eligibleCategories[0].name}</strong> ({fmt(eligibleCategories[0].grossTotal)} →{" "}
            <strong>{fmt(Math.max(0, eligibleCategories[0].grossTotal - appliedTotal))}</strong>).
          </div>
        ) : (
          <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "12px", paddingLeft: "21px", fontSize: "var(--pma-text-sm, 12px)" }}>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
              <input
                type="radio"
                name={`rechMode_${periodLabel}_${section}`}
                checked={rechargedMode !== "single"}
                onChange={() => onChangeMode?.("proportional")}
              />
              <span>Proportional across selected {sectionLabel} categories</span>
            </label>
            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
              <input
                type="radio"
                name={`rechMode_${periodLabel}_${section}`}
                checked={rechargedMode === "single"}
                onChange={() => {
                  onChangeMode?.("single");
                  if (!effectiveTargetKey && eligibleCategories[0]?.key) {
                    onChangeTargetKey?.(eligibleCategories[0].key);
                  }
                }}
              />
              <span>Deduct from one category</span>
            </label>
            {rechargedMode === "single" && (
              <select
                value={effectiveTargetKey || eligibleCategories[0]?.key || ""}
                onChange={(e) => onChangeTargetKey?.(e.target.value)}
                style={{
                  padding: "4px 8px",
                  borderRadius: "5px",
                  border: "1px solid #99f6e4",
                  background: "#ffffff",
                  color: "#0f172a",
                  fontSize: "var(--pma-text-sm, 12px)",
                  maxWidth: "280px",
                }}
              >
                {eligibleCategories.map((c) => (
                  <option key={c.key} value={c.key}>
                    {c.name} ({fmt(c.grossTotal)})
                  </option>
                ))}
              </select>
            )}
          </div>
        )
      ) : (
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "21px" }}>
          Gross amounts will be applied without deducting recharged recovery.
        </div>
      )}

      {deductRecharged && eligibleCategories.length > 0 && unallocatedTotal > 0.005 && (
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "21px" }}>
          {fmt(unallocatedTotal)} of recovery exceeds the selected{" "}
          {effectiveMode === "single" ? "category" : `${sectionLabel} categories`} and was capped at {currencySymbol}0.
        </div>
      )}

      {deductRecharged && usedTimingLagCarryover && (
        <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f766e", paddingLeft: "21px" }}>
          Includes cross-month timing adjustment where recharged invoices fell in a different month from supplier costs.
        </div>
      )}
    </div>
  );
}

function parseLocalNum(val, thousandsSeparator = ",") {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-") return 0;
  return parseMoney(s, thousandsSeparator);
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
  overrideValuesByName = null,
  perFyListsEnabled = false,
}) {
  const targetFy = fyConfigs[targetFyIdx] || null;
  const srcFy = fyConfigs[sourceFyIdx] || null;
  if (!targetFy || !Array.isArray(targetFy.monthCols)) {
    return { changes: [], changedCount: 0, overwrittenNonZeroCount: 0, targetMonthCount: 0, affectedCategoryCount: 0, projectedFyTotal: 0 };
  }

  const targetMetaCols = getBudgetFyMetaCols(targetFyIdx, perFyListsEnabled);
  const srcMetaCols = getBudgetFyMetaCols(sourceFyIdx, perFyListsEnabled);
  const crossFy = Boolean(perFyListsEnabled && sourceFyIdx !== targetFyIdx);

  const srcRowByNorm = new Map();
  if (crossFy) {
    for (let r = 149; r <= 251; r++) {
      const row = matrix[r - 1];
      if (!row) continue;
      const srcName = String(row[srcMetaCols.nameCol]?.v || "").trim();
      const norm = normalizeBudgetCategoryName(srcName);
      if (norm && !srcRowByNorm.has(norm)) srcRowByNorm.set(norm, row);
    }
  }

  const activeRows = [];
  for (let r = 149; r <= 251; r++) {
    const row = matrix[r - 1];
    if (!row) continue;
    const name = String(row[targetMetaCols.nameCol]?.v || "").trim();
    if (!name || name.toLowerCase() === "hide" || isSystemBudgetCommissionExpenseItem({ name })) continue;
    const delRaw = String(row[targetMetaCols.delCol]?.v || "0%").replace(/%/g, "").trim();
    const delNum = parseFloat(delRaw);
    const isDelivery = Number.isFinite(delNum) && delNum > 0;
    if (categoryScope === "delivery" && !isDelivery) continue;
    if (categoryScope === "non-delivery" && isDelivery) continue;
    activeRows.push({ sheetRow: r, row, name, normName: normalizeBudgetCategoryName(name), isDelivery });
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
        if (crossFy && overrideValuesByName && exp.normName && Object.prototype.hasOwnProperty.call(overrideValuesByName, exp.normName)) {
          srcNum = parseLocalNum(overrideValuesByName[exp.normName]);
        } else if (!crossFy && overrideValuesByRow && Object.prototype.hasOwnProperty.call(overrideValuesByRow, exp.sheetRow)) {
          srcNum = parseLocalNum(overrideValuesByRow[exp.sheetRow]);
        } else if (crossFy) {
          const matchedSrcRow = exp.normName ? srcRowByNorm.get(exp.normName) : null;
          const srcCol = srcFy?.monthCols?.[sourceMonthIdx];
          srcNum = matchedSrcRow && srcCol !== undefined ? parseLocalNum(matchedSrcRow[srcCol]?.v) : 0;
        } else {
          const srcCol = srcFy?.monthCols?.[sourceMonthIdx];
          srcNum = srcCol !== undefined ? parseLocalNum(exp.row[srcCol]?.v) : 0;
        }
      } else {
        const srcRow = crossFy ? (exp.normName ? srcRowByNorm.get(exp.normName) : null) : exp.row;
        const srcCol = srcFy?.monthCols?.[mIdx];
        srcNum = srcRow && srcCol !== undefined ? parseLocalNum(srcRow[srcCol]?.v) : 0;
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
    const name = String(row[targetMetaCols.nameCol]?.v || "").trim();
    if (!name || name.toLowerCase() === "hide" || isSystemBudgetCommissionExpenseItem({ name })) continue;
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
// 1. COPY FROM ACTUAL EXPENSES (FULL MONTH-BY-MONTH TABLE FOR ACTIVE FY)
// ─────────────────────────────────────────────────────────────────────────────
export function PullCurrentExpensesModal({
  isOpen,
  onClose,
  selectedClient,
  selectedFyIdx,
  fyStartYm = "",
  activeFyLabel,
  targetMonthIdx = null,
  targetMonthLabel = "",
  currencySymbol = "£",
  formatMoney,
  onApplied,
  isSysAdmin = false,
}) {
  const isSingleMonth = Number.isInteger(targetMonthIdx) && targetMonthIdx >= 0 && targetMonthIdx < 12;
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [selectedNames, setSelectedNames] = useState(new Set());
  const [overwriteMode, setOverwriteMode] = useState("overwrite");
  const [updateDeliveryPct, setUpdateDeliveryPct] = useState(true);
  const [clearUnlisted, setClearUnlisted] = useState(!isSingleMonth);
  const [deductRecharged, setDeductRecharged] = useState(true);
  const [rechargedMode, setRechargedMode] = useState("proportional");
  const [rechargedTargetName, setRechargedTargetName] = useState("");
  const [searchQuery, setSearchQuery] = useState("");
  const baselineRef = useRef(null);
  const mobileViewport = useMobileVisualViewport(isOpen);

  useEffect(() => {
    if (!isOpen || !selectedClient) {
      baselineRef.current = null;
      return undefined;
    }
    let cancelled = false;
    baselineRef.current = null;
    setLoading(true);
    setError("");
    setPreview(null);
    setSearchQuery("");
    setOverwriteMode("overwrite");
    setUpdateDeliveryPct(true);
    setClearUnlisted(!isSingleMonth);
    setDeductRecharged(true);
    setRechargedMode("proportional");
    setRechargedTargetName("");
    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_pull_expenses",
        clientName: selectedClient.clientName,
        clientId: selectedClient.clientId,
        selectedFyIdx,
        ...(fyStartYm ? { fyStartYm } : {}),
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) throw new Error(d?.error || "Failed to load actual expenses");
        setPreview(d);
        const defaultSet = new Set(
          (d.items || [])
            .filter(
              (it) =>
                !(
                  d.targetFyHasBudgetCommissions &&
                  (it.isCommissionLikeCategory || isExternalCommissionExpenseCategoryName(it.name))
                )
            )
            .map((it) => it.name)
        );
        setSelectedNames(defaultSet);
        baselineRef.current = JSON.stringify({
          names: [...defaultSet].sort(),
          overwriteMode: "overwrite",
          updateDeliveryPct: true,
          clearUnlisted: !isSingleMonth,
          deductRecharged: true,
          rechargedMode: "proportional",
          rechargedTargetName: "",
        });
      })
      .catch((err) => {
        const msg = err.message || "Failed to load actual expenses";
        if (!cancelled) setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedClient, selectedFyIdx, fyStartYm, isSysAdmin, isSingleMonth]);

  const monthLabels = useMemo(() => {
    const raw = preview?.monthLabels;
    if (Array.isArray(raw) && raw.length >= 12) return raw.slice(0, 12);
    return Array.from({ length: 12 }, (_, i) => `M${i + 1}`);
  }, [preview]);

  const activeMonthLabel = isSingleMonth
    ? targetMonthLabel || monthLabels[targetMonthIdx] || `M${targetMonthIdx + 1}`
    : "";

  const { effectiveItems, rechargedInfo } = useMemo(() => {
    const rawItems = preview?.items || [];
    const rr = preview?.rechargedRecovery || null;
    const activeIndices = isSingleMonth ? [targetMonthIdx] : Array.from({ length: 12 }, (_, m) => m);
    const rawRecovery = rr
      ? isSingleMonth
        ? Math.max(0, round2Local(rr.monthlyAmounts?.[targetMonthIdx] || 0))
        : Math.max(0, round2Local(rr.annualTotal || 0))
      : 0;
    const section = rr?.section || "delivery";
    const matchesSection = (it) =>
      section === "all" ? true : section === "non-delivery" ? !it.isDelivery : Boolean(it.isDelivery);

    const eligibleCategories = rawItems
      .filter((it) => selectedNames.has(it.name) && matchesSection(it))
      .map((it) => {
        const grossTotal = round2Local(
          activeIndices.reduce((s, m) => s + Math.max(0, Number(it.monthlyValues?.[m]) || 0), 0)
        );
        return { key: it.name, name: it.name, grossTotal };
      })
      .filter((c) => c.grossTotal > 0.005)
      .sort((a, b) => b.grossTotal - a.grossTotal);

    const grossTotal = round2Local(eligibleCategories.reduce((s, c) => s + c.grossTotal, 0));

    if (rawRecovery <= 0.005) {
      return {
        effectiveItems: rawItems.map((it) => ({
          ...it,
          grossMonthlyValues: it.monthlyValues,
          grossAnnualTotal: it.annualTotal,
          rechargedDeductionTotal: 0,
        })),
        rechargedInfo: {
          hasRecovery: false,
          recoveryAmount: 0,
          section,
          source: rr?.source || "none",
          grossTotal,
          appliedTotal: 0,
          unallocatedTotal: 0,
          usedTimingLagCarryover: false,
          eligibleCategories,
          effectiveMode: "proportional",
          effectiveTargetKey: "",
        },
      };
    }

    const alloc = allocateMonthlyRechargedDeductions({
      items: rawItems.map((it) => ({
        key: it.name,
        name: it.name,
        isEligible: selectedNames.has(it.name) && matchesSection(it),
        monthlyValues: it.monthlyValues,
      })),
      monthlyRecoveries: rr?.monthlyAmounts || [],
      activeMonthIndices: activeIndices,
      mode: rechargedMode,
      targetKey: rechargedTargetName,
    });

    const mapped = rawItems.map((it) => {
      const grossVals = Array.from({ length: 12 }, (_, m) => Number(it.monthlyValues?.[m]) || 0);
      const grossAnnual = round2Local(grossVals.reduce((s, v) => s + v, 0));
      if (!deductRecharged) {
        return {
          ...it,
          grossMonthlyValues: grossVals,
          grossAnnualTotal: grossAnnual,
          rechargedDeductionTotal: 0,
        };
      }
      const nextVals = alloc.netByKeyMonth[it.name] || grossVals;
      const deds = alloc.deductionsByKeyMonth[it.name] || new Array(12).fill(0);
      const dedTotal = round2Local(deds.reduce((s, v) => s + v, 0));
      const nextAnnual = round2Local(nextVals.reduce((s, v) => s + v, 0));
      return {
        ...it,
        monthlyValues: nextVals,
        annualTotal: nextAnnual,
        grossMonthlyValues: grossVals,
        grossAnnualTotal: grossAnnual,
        rechargedDeductionTotal: dedTotal,
      };
    });

    return {
      effectiveItems: mapped,
      rechargedInfo: {
        hasRecovery: true,
        recoveryAmount: rawRecovery,
        section,
        source: rr?.source || "outgoings_recovery",
        grossTotal,
        appliedTotal: alloc.appliedTotal,
        unallocatedTotal: alloc.unallocatedTotal,
        usedTimingLagCarryover: alloc.usedTimingLagCarryover,
        eligibleCategories,
        effectiveMode: alloc.effectiveMode,
        effectiveTargetKey: alloc.effectiveTargetKey,
      },
    };
  }, [preview, isSingleMonth, targetMonthIdx, selectedNames, deductRecharged, rechargedMode, rechargedTargetName]);

  const visibleItems = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchQuery);
    if (parsedSearch.isEmpty) return effectiveItems;
    return effectiveItems.filter((it) => matchesCompiledSearchQuery(it.name, parsedSearch));
  }, [effectiveItems, searchQuery]);

  const selectedTotals = useMemo(() => {
    const monthly = new Array(12).fill(0);
    let annual = 0;
    let singleMonthExpenseTotal = 0;
    let singleMonthExistingTotal = 0;
    for (const it of effectiveItems) {
      if (!selectedNames.has(it.name)) continue;
      for (let m = 0; m < 12; m++) {
        monthly[m] += Number(it.monthlyValues?.[m]) || 0;
      }
      annual += Number(it.annualTotal) || 0;
      if (isSingleMonth) {
        const curVal = Number(it.existingMonthlyValues?.[targetMonthIdx]) || 0;
        const nextRaw = Number(it.monthlyValues?.[targetMonthIdx]) || 0;
        const effectiveNext = overwriteMode === "zero-only" && Math.abs(curVal) > 0.005 ? curVal : nextRaw;
        singleMonthExpenseTotal += effectiveNext;
        singleMonthExistingTotal += curVal;
      }
    }
    return { monthly, annual, singleMonthExpenseTotal, singleMonthExistingTotal };
  }, [effectiveItems, selectedNames, isSingleMonth, targetMonthIdx, overwriteMode]);

  const unlistedToClear = overwriteMode === "overwrite" && clearUnlisted ? (preview?.unlistedWithBudget || []) : [];
  const unnamedToClear = overwriteMode === "overwrite" && clearUnlisted ? (preview?.unnamedWithBudget || []) : [];
  const unnamedTotal = unnamedToClear.reduce((s, u) => s + (Number(u.currentAnnualTotal) || 0), 0);
  const canApply = selectedNames.size > 0 || unlistedToClear.length > 0 || unnamedToClear.length > 0;

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(applying),
    hasUnsavedChanges: Boolean(
      baselineRef.current &&
        JSON.stringify({
          names: [...selectedNames].sort(),
          overwriteMode,
          updateDeliveryPct,
          clearUnlisted,
          deductRecharged,
          rechargedMode,
          rechargedTargetName,
        }) !== baselineRef.current
    ),
  });

  if (!isOpen) return null;

  const handleApply = async () => {
    if (!preview || applying || !canApply) return;
    const chosen = effectiveItems.filter((it) => selectedNames.has(it.name));
    setApplying(true);
    setError("");
    try {
      const basePullPayload = {
        action: "apply_pull_expenses",
        clientName: selectedClient.clientName,
        clientId: selectedClient.clientId,
        selectedFyIdx,
        ...(fyStartYm ? { fyStartYm } : {}),
        overwriteMode,
        updateDeliveryPct,
        zeroUnlistedCategories: overwriteMode === "overwrite" && clearUnlisted,
        removeUnusedUnlistedCategories: overwriteMode === "overwrite" && clearUnlisted,
        preserveUncheckedNames: (preview.items || [])
          .filter((it) => !selectedNames.has(it.name))
          .map((it) => it.name),
        items: chosen.map((it) => ({
          name: it.name,
          deliveryPct: it.deliveryPct,
          monthlyValues: it.monthlyValues,
        })),
      };
      const pullPayload = isSingleMonth
        ? {
            ...basePullPayload,
            targetMonthIndices: [targetMonthIdx],
            targetMonthLabel: activeMonthLabel,
            removeUnusedUnlistedCategories: false,
          }
        : basePullPayload;
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(pullPayload),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data?.error || "Failed to copy expenses to budget");
      onApplied?.(data);
      onClose();
    } catch (err) {
      const msg = err.message || "Failed to copy expenses to budget";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setApplying(false);
    }
  };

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
          width: mobileViewport ? "100%" : "96vw",
          maxWidth: "1260px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div style={{ padding: "14px 20px", background: "#334155", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              {isSingleMonth ? `Copy from expenses (${activeMonthLabel})` : `Copy from actual expenses (${activeFyLabel})`}
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#cbd5e1", marginTop: "2px" }}>
              {isSingleMonth
                ? `Preview ${activeMonthLabel} expenses from the Expenses screen and copy selected categories into ${activeMonthLabel} (${activeFyLabel})`
                : `Preview month-by-month expenses from the Expenses screen and copy selected categories into ${activeFyLabel}`}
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
              <Spinner size={18} color="#334155" />
              <span>
                {isSingleMonth
                  ? `Loading actual expenses for ${activeMonthLabel}...`
                  : `Loading actual expenses for ${activeFyLabel}...`}
              </span>
            </div>
          ) : error ? (
            <div style={{ padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-base, 13px)" }}>
              {error}
            </div>
          ) : preview ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "12px", padding: "10px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "16px" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                    <span style={{ fontWeight: 700, color: "#334155" }}>Existing values:</span>
                    <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input type="radio" name="pullCurOv" checked={overwriteMode === "overwrite"} onChange={() => setOverwriteMode("overwrite")} />
                      <span>Overwrite existing</span>
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                      <input type="radio" name="pullCurOv" checked={overwriteMode === "zero-only"} onChange={() => setOverwriteMode("zero-only")} />
                      <span>{isSingleMonth ? (isSysAdmin ? "Only fill zero cells" : "Only fill zero values") : "Only fill zero months"}</span>
                    </label>
                  </div>
                  <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer", fontWeight: 600, color: "#334155" }}>
                    <input type="checkbox" checked={updateDeliveryPct} onChange={(e) => setUpdateDeliveryPct(e.target.checked)} />
                    <span>Sync delivery %</span>
                  </label>
                  <label
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "6px",
                      cursor: overwriteMode === "overwrite" ? "pointer" : "not-allowed",
                      fontWeight: 600,
                      color: overwriteMode === "overwrite" ? "#334155" : "#94a3b8",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={overwriteMode === "overwrite" && clearUnlisted}
                      disabled={overwriteMode !== "overwrite"}
                      onChange={(e) => setClearUnlisted(e.target.checked)}
                    />
                    <span>
                      {isSingleMonth
                        ? `Zero budget categories not in expenses for ${activeMonthLabel}`
                        : "Clear budget categories not in expenses"}
                    </span>
                  </label>
                </div>
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Filter categories..."
                  style={{ padding: "5px 8px", borderRadius: "5px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-sm, 12px)", width: "200px", background: "#ffffff" }}
                />
              </div>

              {preview.targetFyHasBudgetCommissions &&
                (preview.items || []).some(
                  (it) => it.isCommissionLikeCategory || isExternalCommissionExpenseCategoryName(it.name)
                ) && (
                  <div style={{ padding: "10px 14px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e", lineHeight: 1.45 }}>
                    <strong>Duplicate commission guard:</strong> Assumed commissions are enabled for {activeFyLabel}. Commission-related categories (such as Commissions, Referral fees, Introducer fees, or Finder&apos;s fees) have been unchecked by default so they are not double-counted. Re-tick any external-only category if you intend to include it alongside assumed commissions.
                  </div>
                )}

              {rechargedInfo.hasRecovery && (
                <RechargedRecoveryHelperBanner
                  recoveryAmount={rechargedInfo.recoveryAmount}
                  periodLabel={isSingleMonth ? activeMonthLabel : activeFyLabel}
                  section={rechargedInfo.section}
                  source={rechargedInfo.source}
                  grossTotal={rechargedInfo.grossTotal}
                  appliedTotal={rechargedInfo.appliedTotal}
                  unallocatedTotal={rechargedInfo.unallocatedTotal}
                  usedTimingLagCarryover={rechargedInfo.usedTimingLagCarryover}
                  eligibleCategories={rechargedInfo.eligibleCategories}
                  deductRecharged={deductRecharged}
                  onToggleDeduct={setDeductRecharged}
                  rechargedMode={rechargedMode}
                  onChangeMode={setRechargedMode}
                  effectiveMode={rechargedInfo.effectiveMode}
                  effectiveTargetKey={rechargedTargetName || rechargedInfo.effectiveTargetKey}
                  onChangeTargetKey={setRechargedTargetName}
                  currencySymbol={currencySymbol}
                  formatMoney={formatMoney}
                />
              )}

              {(unlistedToClear.length > 0 || unnamedToClear.length > 0) && (
                <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", display: "flex", flexDirection: "column", gap: "4px" }}>
                  {unlistedToClear.length > 0 && (
                    <div>
                      <strong>{unlistedToClear.length}</strong> budget categor{unlistedToClear.length === 1 ? "y is" : "ies are"} not in actual expenses and will be{" "}
                      {isSingleMonth
                        ? `zeroed in ${activeMonthLabel}`
                        : `cleared in ${activeFyLabel} (or removed if unused in other financial years)`}
                      :{" "}
                      <span>
                        {unlistedToClear.slice(0, 6).map((u) => u.name).join(", ")}
                        {unlistedToClear.length > 6 ? `, and ${unlistedToClear.length - 6} more` : ""}
                      </span>
                      .
                    </div>
                  )}
                  {unnamedToClear.length > 0 && (
                    <div>
                      <strong>{unnamedToClear.length}</strong> unnamed budget expense line{unnamedToClear.length === 1 ? "" : "s"} totalling{" "}
                      <strong>{formatMoney ? formatMoney(unnamedTotal) : `${currencySymbol}${unnamedTotal}`}</strong> in {activeFyLabel} will be{" "}
                      {isSingleMonth ? `zeroed in ${activeMonthLabel}` : "cleared"}.
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "var(--pma-text-sm, 12px)" }}>
                <span style={{ color: "#475569", fontWeight: 600 }}>
                  {preview.items?.length || 0} categories available ({selectedNames.size} selected ·{" "}
                  {isSingleMonth ? `${activeMonthLabel} total` : "annual total"}:{" "}
                  <strong>{formatMoney(isSingleMonth ? selectedTotals.singleMonthExpenseTotal : selectedTotals.annual)}</strong>)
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
                {isSingleMonth ? (
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)", minWidth: "560px" }}>
                    <thead>
                      <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                        <th style={{ padding: "8px 6px", width: "30px", textAlign: "center" }} />
                        <th style={{ padding: "8px 10px", minWidth: "200px" }}>Category</th>
                        <th style={{ padding: "8px 6px", textAlign: "center", width: "65px" }}>Del %</th>
                        <th style={{ padding: "8px 10px", textAlign: "right", borderLeft: "1px solid #e2e8f0" }}>
                          Current budget ({activeMonthLabel})
                        </th>
                        <th style={{ padding: "8px 10px", textAlign: "right", borderLeft: "1px solid #e2e8f0" }}>
                          Expenses ({activeMonthLabel})
                        </th>
                        <th style={{ padding: "8px 10px", textAlign: "right", borderLeft: "1px solid #cbd5e1", background: "#e2e8f0" }}>
                          Change
                        </th>
                      </tr>
                    </thead>
                    <tbody>
                      {visibleItems.map((it) => {
                        const checked = selectedNames.has(it.name);
                        const rowBg = checked ? "#ffffff" : "#f8fafc";
                        const curVal = Number(it.existingMonthlyValues?.[targetMonthIdx]) || 0;
                        const nextRaw = Number(it.monthlyValues?.[targetMonthIdx]) || 0;
                        const effectiveNext = overwriteMode === "zero-only" && Math.abs(curVal) > 0.005 ? curVal : nextRaw;
                        const delta = Math.round((effectiveNext - curVal) * 100) / 100;
                        return (
                          <tr key={it.name} style={{ borderTop: "1px solid #f1f5f9", background: rowBg, opacity: checked ? 1 : 0.65 }}>
                            <td style={{ padding: "6px", textAlign: "center" }}>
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
                            <td style={{ padding: "6px 10px", fontWeight: 600, color: "#1e293b" }}>
                              <span>{it.name}</span>
                              <span
                                style={{
                                  marginLeft: "6px",
                                  fontSize: "var(--pma-text-2xs, 10px)",
                                  fontWeight: 600,
                                  padding: "1px 5px",
                                  borderRadius: "4px",
                                  background: it.isNew ? "#dcfce7" : "#eff6ff",
                                  color: it.isNew ? "#166534" : "#1d4ed8",
                                }}
                              >
                                {it.isNew ? "New" : "Matched"}
                              </span>
                            </td>
                            <td style={{ padding: "6px", textAlign: "center", color: "#475569" }}>{it.deliveryPct}%</td>
                            <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", borderLeft: "1px solid #f1f5f9", color: curVal === 0 ? "#94a3b8" : "#475569" }}>
                              {formatMoney(curVal)}
                            </td>
                            <td style={{ padding: "6px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: 600, borderLeft: "1px solid #f1f5f9", color: nextRaw === 0 ? "#94a3b8" : "#1e293b" }}>
                              <div>{formatMoney(nextRaw)}</div>
                              {it.rechargedDeductionTotal > 0.005 && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#0f766e" }}>
                                  −{formatMoney(it.rechargedDeductionTotal)} rech.
                                </div>
                              )}
                            </td>
                            <td
                              style={{
                                padding: "6px 10px",
                                textAlign: "right",
                                fontWeight: 700,
                                fontVariantNumeric: "tabular-nums",
                                borderLeft: "1px solid #cbd5e1",
                                background: "#f8fafc",
                                color: delta > 0.005 ? "#b45309" : delta < -0.005 ? "#15803d" : "#94a3b8",
                              }}
                            >
                              {delta > 0.005 ? `+${formatMoney(delta)}` : delta < -0.005 ? formatMoney(delta) : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                    <tfoot>
                      <tr style={{ borderTop: "2px solid #cbd5e1", background: "#f1f5f9", fontWeight: 700, color: "#0f172a" }}>
                        <td style={{ padding: "8px 6px" }} />
                        <td style={{ padding: "8px 10px" }}>Selected total ({selectedNames.size})</td>
                        <td style={{ padding: "8px 6px" }} />
                        <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", borderLeft: "1px solid #e2e8f0" }}>
                          {formatMoney(selectedTotals.singleMonthExistingTotal)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", borderLeft: "1px solid #e2e8f0" }}>
                          {formatMoney(selectedTotals.singleMonthExpenseTotal)}
                        </td>
                        <td style={{ padding: "8px 10px", textAlign: "right", fontVariantNumeric: "tabular-nums", borderLeft: "1px solid #cbd5e1", background: "#e2e8f0" }}>
                          {formatMoney(selectedTotals.singleMonthExpenseTotal - selectedTotals.singleMonthExistingTotal)}
                        </td>
                      </tr>
                    </tfoot>
                  </table>
                ) : (
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 11.5px)", minWidth: "1080px" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", color: "#334155", textAlign: "left" }}>
                      <th style={{ padding: "8px 6px", width: "30px", textAlign: "center" }} />
                      <th
                        style={{
                          padding: "8px 10px",
                          minWidth: "200px",
                          position: "sticky",
                          left: 0,
                          background: "#f1f5f9",
                          zIndex: 2,
                          boxShadow: "2px 0 3px rgba(0,0,0,0.03)",
                        }}
                      >
                        Category
                      </th>
                      <th style={{ padding: "8px 6px", textAlign: "center", width: "55px" }}>Del %</th>
                      {monthLabels.map((lbl, mIdx) => (
                        <th key={mIdx} style={{ padding: "8px 6px", textAlign: "right", minWidth: "68px", borderLeft: "1px solid #e2e8f0" }}>
                          {lbl}
                        </th>
                      ))}
                      <th style={{ padding: "8px 8px", textAlign: "right", minWidth: "82px", borderLeft: "1px solid #cbd5e1", background: "#e2e8f0" }}>
                        Total
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {visibleItems.map((it) => {
                      const checked = selectedNames.has(it.name);
                      const rowBg = checked ? "#ffffff" : "#f8fafc";
                      return (
                        <tr key={it.name} style={{ borderTop: "1px solid #f1f5f9", background: rowBg, opacity: checked ? 1 : 0.65 }}>
                          <td style={{ padding: "6px", textAlign: "center" }}>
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
                          <td
                            style={{
                              padding: "6px 10px",
                              fontWeight: 600,
                              color: "#1e293b",
                              position: "sticky",
                              left: 0,
                              background: rowBg,
                              zIndex: 1,
                              boxShadow: "2px 0 3px rgba(0,0,0,0.03)",
                            }}
                          >
                            <span>{it.name}</span>
                            <span
                              style={{
                                marginLeft: "6px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 600,
                                padding: "1px 5px",
                                borderRadius: "4px",
                                background: it.isNew ? "#dcfce7" : "#eff6ff",
                                color: it.isNew ? "#166534" : "#1d4ed8",
                              }}
                            >
                              {it.isNew ? "New" : "Matched"}
                            </span>
                          </td>
                          <td style={{ padding: "6px", textAlign: "center", color: "#475569" }}>{it.deliveryPct}%</td>
                          {Array.from({ length: 12 }, (_, mIdx) => {
                            const mv = Number(it.monthlyValues?.[mIdx]) || 0;
                            return (
                              <td
                                key={mIdx}
                                style={{
                                  padding: "6px",
                                  textAlign: "right",
                                  fontVariantNumeric: "tabular-nums",
                                  borderLeft: "1px solid #f1f5f9",
                                  color: mv === 0 ? "#94a3b8" : "#1e293b",
                                }}
                              >
                                {formatMoney(mv)}
                              </td>
                            );
                          })}
                          <td
                            style={{
                              padding: "6px 8px",
                              textAlign: "right",
                              fontWeight: 700,
                              fontVariantNumeric: "tabular-nums",
                              borderLeft: "1px solid #cbd5e1",
                              background: "#f8fafc",
                            }}
                          >
                            <div>{formatMoney(it.annualTotal)}</div>
                            {it.rechargedDeductionTotal > 0.005 && (
                              <div style={{ fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 500, color: "#0f766e" }}>
                                −{formatMoney(it.rechargedDeductionTotal)} rech.
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                  <tfoot>
                    <tr style={{ borderTop: "2px solid #cbd5e1", background: "#f1f5f9", fontWeight: 700, color: "#0f172a" }}>
                      <td style={{ padding: "8px 6px" }} />
                      <td
                        style={{
                          padding: "8px 10px",
                          position: "sticky",
                          left: 0,
                          background: "#f1f5f9",
                          zIndex: 1,
                        }}
                      >
                        Selected total ({selectedNames.size})
                      </td>
                      <td style={{ padding: "8px 6px" }} />
                      {selectedTotals.monthly.map((mSum, mIdx) => (
                        <td
                          key={mIdx}
                          style={{
                            padding: "8px 6px",
                            textAlign: "right",
                            fontVariantNumeric: "tabular-nums",
                            borderLeft: "1px solid #e2e8f0",
                          }}
                        >
                          {formatMoney(mSum)}
                        </td>
                      ))}
                      <td
                        style={{
                          padding: "8px 8px",
                          textAlign: "right",
                          fontVariantNumeric: "tabular-nums",
                          borderLeft: "1px solid #cbd5e1",
                          background: "#e2e8f0",
                        }}
                      >
                        {formatMoney(selectedTotals.annual)}
                      </td>
                    </tr>
                  </tfoot>
                </table>
                )}
              </div>
            </div>
          ) : null}
        </div>

        <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            disabled={applying}
            onClick={onClose}
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={applying || loading || !canApply}
            onClick={handleApply}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: canApply ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              cursor: canApply && !applying ? "pointer" : "not-allowed",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {applying && <Spinner size={13} color="#ffffff" />}
            <span>
              {selectedNames.size > 0
                ? `Copy ${selectedNames.size} categor${selectedNames.size === 1 ? "y" : "ies"} to ${isSingleMonth ? activeMonthLabel : activeFyLabel}`
                : `${isSingleMonth ? `Zero unlisted categories in ${activeMonthLabel}` : `Clear unlisted categories in ${activeFyLabel}`}`}
            </span>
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
  fyStartYm = "",
  activeFyLabel,
  currencySymbol = "£",
  formatMoney,
  onApplied,
  isSysAdmin = false,
}) {
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [error, setError] = useState("");
  const [preview, setPreview] = useState(null);
  const [divisorMode, setDivisorMode] = useState("completed"); // "completed" | "full12"
  const [roundingInc, setRoundingInc] = useState(10); // 0=exact, 1, 5, 10 (default), 50, 100
  const [overwriteMode, setOverwriteMode] = useState("overwrite");
  const [clearUnlisted, setClearUnlisted] = useState(true);
  const [deductRecharged, setDeductRecharged] = useState(true);
  const [rechargedMode, setRechargedMode] = useState("proportional");
  const [rechargedTargetName, setRechargedTargetName] = useState("");
  const [selectedNames, setSelectedNames] = useState(new Set());
  const [manualAmounts, setManualAmounts] = useState({}); // { [name]: string }
  const mobileViewport = useMobileVisualViewport(isOpen);
  const baselineRef = useRef(null);

  useEffect(() => {
    if (!isOpen || !selectedClient) {
      baselineRef.current = null;
      return undefined;
    }
    let cancelled = false;
    baselineRef.current = null;
    setLoading(true);
    setError("");
    setPreview(null);
    setManualAmounts({});
    setDivisorMode("completed");
    setRoundingInc(10);
    setOverwriteMode("overwrite");
    setClearUnlisted(true);
    setDeductRecharged(true);
    setRechargedMode("proportional");
    setRechargedTargetName("");

    fetch("/api/pma/budget", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "preview_pull_prev_fy_expenses",
        clientName: selectedClient.clientName,
        clientId: selectedClient.clientId,
        selectedFyIdx,
        ...(fyStartYm ? { fyStartYm } : {}),
      }),
    })
      .then((r) => r.json().then((d) => ({ ok: r.ok, d })))
      .then(({ ok, d }) => {
        if (cancelled) return;
        if (!ok || !d?.success) throw new Error(d?.error || "Failed to load previous year expenses");
        setPreview(d);
        const defaultSet = new Set(
          (d.categories || [])
            .filter(
              (c) =>
                !(
                  d.targetFyHasBudgetCommissions &&
                  (c.isCommissionLikeCategory || isExternalCommissionExpenseCategoryName(c.name))
                )
            )
            .map((c) => c.name)
        );
        setSelectedNames(defaultSet);
        baselineRef.current = JSON.stringify({
          names: [...defaultSet].sort(),
          divisorMode: "completed",
          roundingInc: 10,
          overwriteMode: "overwrite",
          clearUnlisted: true,
          deductRecharged: true,
          rechargedMode: "proportional",
          rechargedTargetName: "",
          manualAmounts: {},
        });
      })
      .catch((err) => {
        const msg = err.message || "Failed to load previous year expenses";
        if (!cancelled) setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedClient, selectedFyIdx, fyStartYm, isSysAdmin]);

  const effectiveDivisor = useMemo(() => {
    if (!preview) return 12;
    if (divisorMode === "full12") return 12;
    return Math.max(1, Number(preview.completedMonthCount) || 12);
  }, [preview, divisorMode]);

  const { computedCategories, rechargedInfo } = useMemo(() => {
    if (!preview?.categories) {
      return {
        computedCategories: [],
        rechargedInfo: {
          hasRecovery: false,
          recoveryAmount: 0,
          section: "delivery",
          source: "none",
          grossTotal: 0,
          appliedTotal: 0,
          unallocatedTotal: 0,
          eligibleCategories: [],
          effectiveMode: "proportional",
          effectiveTargetKey: "",
        },
      };
    }

    const rr = preview?.rechargedRecovery || null;
    const rawRecovery = rr
      ? Math.max(0, round2Local(divisorMode === "full12" ? rr.fullYearTotal : rr.completedTotal))
      : 0;
    const section = rr?.section || "delivery";
    const matchesSection = (cat) =>
      section === "all" ? true : section === "non-delivery" ? !cat.isDelivery : Boolean(cat.isDelivery);

    const eligibleCategories = preview.categories
      .filter((cat) => selectedNames.has(cat.name) && matchesSection(cat))
      .map((cat) => ({
        key: cat.name,
        name: cat.name,
        grossTotal: round2Local(divisorMode === "full12" ? cat.fullYearTotal : cat.completedTotal),
      }))
      .filter((c) => c.grossTotal > 0.005)
      .sort((a, b) => b.grossTotal - a.grossTotal);

    const grossTotal = round2Local(eligibleCategories.reduce((s, c) => s + c.grossTotal, 0));

    const alloc =
      rawRecovery > 0.005
        ? allocateRechargedExpenseDeduction({
            items: preview.categories.map((cat) => ({
              key: cat.name,
              name: cat.name,
              grossAmount: divisorMode === "full12" ? cat.fullYearTotal : cat.completedTotal,
              isEligible: selectedNames.has(cat.name) && matchesSection(cat),
            })),
            recoveryAmount: rawRecovery,
            mode: rechargedMode,
            targetKey: rechargedTargetName,
          })
        : null;

    const cats = preview.categories.map((cat) => {
      const grossPriorTotal = round2Local(divisorMode === "full12" ? cat.fullYearTotal : cat.completedTotal);
      const rechargedDeduction =
        deductRecharged && alloc && rawRecovery > 0.005
          ? round2Local(alloc.deductionByKey[cat.name] || 0)
          : 0;
      const total = round2Local(grossPriorTotal - rechargedDeduction);
      const exactAvg = total / effectiveDivisor;
      const roundedAvg = roundToIncrement(exactAvg, roundingInc);
      const hasManual = Object.prototype.hasOwnProperty.call(manualAmounts, cat.name);
      const effectiveMonthly = hasManual ? parseLocalNum(manualAmounts[cat.name]) : roundedAvg;
      return {
        ...cat,
        grossPriorTotal,
        rechargedDeduction,
        priorTotal: total,
        exactAvg,
        roundedAvg,
        effectiveMonthly,
        inputVal: hasManual ? manualAmounts[cat.name] : String(roundedAvg),
      };
    });

    return {
      computedCategories: cats,
      rechargedInfo: {
        hasRecovery: rawRecovery > 0.005,
        recoveryAmount: rawRecovery,
        section,
        source: rr?.source || "none",
        grossTotal,
        appliedTotal: alloc ? alloc.appliedTotal : 0,
        unallocatedTotal: alloc ? alloc.unallocatedTotal : 0,
        eligibleCategories,
        effectiveMode: alloc ? alloc.effectiveMode : "proportional",
        effectiveTargetKey: alloc ? alloc.effectiveTargetKey : "",
      },
    };
  }, [
    preview,
    divisorMode,
    effectiveDivisor,
    roundingInc,
    manualAmounts,
    selectedNames,
    deductRecharged,
    rechargedMode,
    rechargedTargetName,
  ]);

  useModalEscape(Boolean(isOpen), () => onClose?.(), {
    isSaving: Boolean(applying),
    hasUnsavedChanges: Boolean(
      baselineRef.current &&
        JSON.stringify({
          names: [...selectedNames].sort(),
          divisorMode,
          roundingInc,
          overwriteMode,
          clearUnlisted,
          deductRecharged,
          rechargedMode,
          rechargedTargetName,
          manualAmounts,
        }) !== baselineRef.current
    ),
  });

  if (!isOpen) return null;

  const targetFyDisplay = preview?.targetFyLabel || formatCleanFyLabel(activeFyLabel, `FY${selectedFyIdx + 1}`);
  const unlistedToZero = overwriteMode === "overwrite" && clearUnlisted ? (preview?.unlistedWithBudget || []) : [];
  const unnamedToZero = overwriteMode === "overwrite" && clearUnlisted ? (preview?.unnamedWithBudget || []) : [];
  const unnamedZeroTotal = unnamedToZero.reduce((s, u) => s + (Number(u.currentAnnualTotal) || 0), 0);
  const canApply = selectedNames.size > 0 || unlistedToZero.length > 0 || unnamedToZero.length > 0;

  const handleApply = async () => {
    if (!preview || applying) return;
    const chosen = computedCategories.filter((c) => selectedNames.has(c.name));
    if (chosen.length === 0 && unlistedToZero.length === 0 && unnamedToZero.length === 0) return;
    setApplying(true);
    setError("");
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "apply_pull_expenses",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          selectedFyIdx,
          ...(fyStartYm ? { fyStartYm } : {}),
          overwriteMode,
          updateDeliveryPct: false,
          zeroUnlistedCategories: overwriteMode === "overwrite" && clearUnlisted,
          removeUnusedUnlistedCategories: false,
          preserveUncheckedNames: computedCategories
            .filter((c) => !selectedNames.has(c.name))
            .map((c) => c.name),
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
      const msg = err.message || "Failed to apply previous year averages";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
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
          maxWidth: "860px",
          maxHeight: mobileViewport ? "100%" : "min(90vh, 100%)",
          display: "flex",
          flexDirection: "column",
          overflow: "hidden",
          border: "1px solid #cbd5e1",
        }}
      >
        <div style={{ padding: "14px 20px", background: "#334155", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
          <div>
            <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              Pull previous FY actuals &amp; monthly averages
            </h3>
            <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#cbd5e1", marginTop: "2px" }}>
              Set monthly budget figures for {targetFyDisplay} from {preview?.prevFyLabel || "prior year"} actual spend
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
              <Spinner size={18} color="#334155" />
              <span>Loading prior year expense actuals...</span>
            </div>
          ) : error ? (
            <div style={{ padding: "12px 14px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-base, 13px)" }}>
              {error}
            </div>
          ) : preview ? (
            <div style={{ display: "flex", flexDirection: "column", gap: "14px" }}>
              {/* Controls Banner */}
              <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px", padding: "12px 14px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                <div>
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "4px" }}>Source &amp; divisor</div>
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b", marginBottom: "6px" }}>{preview.sourceDescription}</div>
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
                    <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#15803d", fontWeight: 600 }}>Full 12 months available</span>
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
                    style={{ width: "100%", padding: "6px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)" }}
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
                  <div style={{ fontWeight: 700, color: "#334155", marginBottom: "6px" }}>Existing values in {targetFyDisplay}</div>
                  <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input type="radio" name="prevFyOv" checked={overwriteMode === "overwrite"} onChange={() => setOverwriteMode("overwrite")} />
                      <span>Overwrite all 12 months</span>
                    </label>
                    <label style={{ display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                      <input type="radio" name="prevFyOv" checked={overwriteMode === "zero-only"} onChange={() => setOverwriteMode("zero-only")} />
                      <span>Only fill zero months</span>
                    </label>
                    <label
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        cursor: overwriteMode === "overwrite" ? "pointer" : "not-allowed",
                        marginTop: "4px",
                        color: overwriteMode === "overwrite" ? "#334155" : "#94a3b8",
                        fontWeight: 600,
                      }}
                    >
                      <input
                        type="checkbox"
                        checked={overwriteMode === "overwrite" && clearUnlisted}
                        disabled={overwriteMode !== "overwrite"}
                        onChange={(e) => setClearUnlisted(e.target.checked)}
                      />
                      <span>Clear categories without prior-year spend</span>
                    </label>
                  </div>
                </div>
              </div>

              {preview.targetFyHasBudgetCommissions &&
                (preview.categories || []).some(
                  (c) => c.isCommissionLikeCategory || isExternalCommissionExpenseCategoryName(c.name)
                ) && (
                  <div style={{ padding: "10px 14px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#92400e", lineHeight: 1.45 }}>
                    <strong>Duplicate commission guard:</strong> Assumed commissions are enabled for {targetFyDisplay}. Commission-related categories have been unchecked by default to avoid double-counting. Re-tick any category below if you intend to include it manually as well.
                  </div>
                )}

              {rechargedInfo.hasRecovery && (
                <RechargedRecoveryHelperBanner
                  recoveryAmount={rechargedInfo.recoveryAmount}
                  periodLabel={preview.prevFyLabel || "prior year"}
                  section={rechargedInfo.section}
                  source={rechargedInfo.source}
                  grossTotal={rechargedInfo.grossTotal}
                  appliedTotal={rechargedInfo.appliedTotal}
                  unallocatedTotal={rechargedInfo.unallocatedTotal}
                  usedTimingLagCarryover={false}
                  eligibleCategories={rechargedInfo.eligibleCategories}
                  deductRecharged={deductRecharged}
                  onToggleDeduct={(nextVal) => {
                    setDeductRecharged(nextVal);
                    setManualAmounts({});
                  }}
                  rechargedMode={rechargedMode}
                  onChangeMode={(nextMode) => {
                    setRechargedMode(nextMode);
                    setManualAmounts({});
                  }}
                  effectiveMode={rechargedInfo.effectiveMode}
                  effectiveTargetKey={rechargedTargetName || rechargedInfo.effectiveTargetKey}
                  onChangeTargetKey={(nextKey) => {
                    setRechargedTargetName(nextKey);
                    setManualAmounts({});
                  }}
                  currencySymbol={currencySymbol}
                  formatMoney={formatMoney}
                />
              )}

              {(unlistedToZero.length > 0 || unnamedToZero.length > 0) && (
                <div style={{ padding: "10px 12px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e", display: "flex", flexDirection: "column", gap: "4px" }}>
                  {unlistedToZero.length > 0 && (
                    <div>
                      <strong>{unlistedToZero.length}</strong> categor{unlistedToZero.length === 1 ? "y has" : "ies have"} existing amounts in {targetFyDisplay} with no spend in {preview.prevFyLabel} and will be set to <strong>{currencySymbol}0</strong>:{" "}
                      <span>
                        {unlistedToZero.slice(0, 6).map((u) => u.name).join(", ")}
                        {unlistedToZero.length > 6 ? `, and ${unlistedToZero.length - 6} more` : ""}
                      </span>
                    </div>
                  )}
                  {unnamedToZero.length > 0 && (
                    <div>
                      <strong>{unnamedToZero.length}</strong> unnamed budget expense line{unnamedToZero.length === 1 ? "" : "s"} totalling{" "}
                      <strong>{formatMoney ? formatMoney(unnamedZeroTotal) : `${currencySymbol}${unnamedZeroTotal}`}</strong> in {targetFyDisplay} will be cleared.
                    </div>
                  )}
                </div>
              )}

              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "var(--pma-text-sm, 12px)" }}>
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
                <div style={{ padding: "20px", textAlign: "center", color: "#64748b", background: "#f8fafc", borderRadius: "6px", fontSize: "var(--pma-text-base, 13px)" }}>
                  No non-zero expense categories were found in {preview.prevFyLabel}.
                </div>
              ) : (
                <div style={{ border: "1px solid #e2e8f0", borderRadius: "6px", overflowX: "auto" }}>
                  <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "var(--pma-text-xs, 12px)" }}>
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
                              <span style={{ marginLeft: "6px", fontSize: "var(--pma-text-2xs, 10.5px)", color: c.isDelivery ? "#166534" : "#64748b" }}>
                                ({c.deliveryPct}% del)
                              </span>
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "center" }}>
                              <span
                                style={{
                                  fontSize: "var(--pma-text-2xs, 10.5px)",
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
                              <div>{formatMoney(c.priorTotal)}</div>
                              {c.rechargedDeduction > 0.005 && (
                                <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#0f766e", marginTop: "1px" }}>
                                  {formatMoney(c.grossPriorTotal)} gross − {formatMoney(c.rechargedDeduction)} rech.
                                </div>
                              )}
                            </td>
                            <td style={{ padding: "7px 8px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#64748b" }}>
                              {formatMoneyBase(c.exactAvg, 2, currencySymbol)}
                            </td>
                            <td style={{ padding: "5px 8px", textAlign: "right" }}>
                              <input
                                type="text"
                                value={c.inputVal}
                                onFocus={(e) => e.target.select()}
                                onChange={(e) => {
                                  const val = e.target.value;
                                  setManualAmounts((prev) => ({ ...prev, [c.name]: val }));
                                }}
                                style={{
                                  width: "96px",
                                  padding: "4px 6px",
                                  fontSize: "var(--pma-text-sm, 12px)",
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
            style={{ padding: "7px 14px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#334155", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, cursor: "pointer" }}
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={applying || loading || !canApply}
            onClick={handleApply}
            style={{
              padding: "7px 16px",
              borderRadius: "6px",
              border: "none",
              background: canApply ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              fontSize: "var(--pma-text-base, 13px)",
              fontWeight: 600,
              cursor: canApply && !applying ? "pointer" : "not-allowed",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {applying && <Spinner size={13} color="#ffffff" />}
            <span>Set monthly amounts for {targetFyDisplay}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
