import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Spinner from "../Spinner";
import { useModalEscape } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";
import { evaluatePmaExpenseFyRelevance } from "../../utils/outgoingFyVisibilityHelpers";
import { sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { toast } from "../../utils/toastManager";
import {
  getExpRowKey,
  parseNum,
  formatCurrency,
  formatMoneyRounded,
  extractSourceRechargedRecovery,
  computeBulkCopyPlan,
} from "./expensesCopyHelpers";
import CashTimingVatSection from "./CashTimingVatSection";
import { normalizeEffectiveVatRate } from "../../utils/outgoingsCashScheduleHelpers";

/**
 * Toolbar buttons for Admin & ClientManager expense bulk operations.
 */
export function ExpensesPowerToolbarButtons({
  canManageExpenses = false,
  isSaving = false,
  onOpenCopyModal,
  onOpenImportModal,
}) {
  if (!canManageExpenses) return null;
  return (
    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      <button
        type="button"
        onClick={() => onOpenCopyModal?.()}
        disabled={isSaving}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          color: "#1e293b",
          padding: "5px 11px",
          borderRadius: "6px",
          fontSize: "var(--pma-text-sm, 12.5px)",
          fontWeight: 600,
          cursor: isSaving ? "not-allowed" : "pointer",
          whiteSpace: "nowrap",
        }}
      >
        Copy expenses
      </button>
      <button
        type="button"
        onClick={() => onOpenImportModal?.()}
        disabled={isSaving}
        style={{
          display: "inline-flex",
          alignItems: "center",
          gap: "5px",
          background: "#ffffff",
          border: "1px solid #cbd5e1",
          color: "#1e293b",
          padding: "5px 11px",
          borderRadius: "6px",
          fontSize: "var(--pma-text-sm, 12.5px)",
          fontWeight: 600,
          cursor: isSaving ? "not-allowed" : "pointer",
          whiteSpace: "nowrap",
        }}
      >
        Import from file
      </button>
    </div>
  );
}

/**
 * Quick-start banner shown to Admin & ClientManager when the selected FY has £0 unlocked expenses.
 */
export function ExpensesEmptyFyQuickBanner({
  canManageExpenses = false,
  expensesData = null,
  budgetExpensesData = null,
  selectedFyIdx = 0,
  clientId = "",
  clientName = "",
  currencySymbol = "£",
  thousandsSeparator = ",",
  optimisticFyVis = {},
  togglingVisKey = null,
  saving = false,
  onSetFyVisibility,
  onOpenCopyModal,
  onExecuteBulkCopy,
  onOpenImportModal,
}) {
  const [dismissedKeys, setDismissedKeys] = useState({});
  const currentFy = expensesData?.fyConfigs?.[selectedFyIdx] || null;

  const allEditableExpenses = useMemo(
    () =>
      (expensesData?.expenses || []).filter(
        (e) =>
          e.isPopulated &&
          !e.isSystemRow &&
          ((e.sheetRow >= 126 && e.sheetRow <= 224) || (e.sheetRow == null && Boolean(e.outgoingItemUuid)))
      ),
    [expensesData?.expenses]
  );

  const unlockedMonthIndices = useMemo(() => {
    if (!currentFy?.monthCols) return [];
    const list = [];
    currentFy.monthCols.forEach((m, idx) => {
      if (!m.isReconciled) list.push(idx);
    });
    return list;
  }, [currentFy]);

  const currentFyIsEmpty = useMemo(() => {
    if (!canManageExpenses || !currentFy || allEditableExpenses.length === 0 || unlockedMonthIndices.length === 0) {
      return false;
    }
    return allEditableExpenses.every((exp) =>
      unlockedMonthIndices.every((mIdx) => parseNum(exp.fyData?.[currentFy.id]?.months?.[mIdx]?.value) === 0)
    );
  }, [canManageExpenses, currentFy, allEditableExpenses, unlockedMonthIndices]);

  const fyMonthTotals = useMemo(() => {
    const map = {};
    (expensesData?.fyConfigs || []).forEach((fy) => {
      const mTotals = new Array(fy.monthCols?.length || 0).fill(0);
      allEditableExpenses.forEach((exp) => {
        const months = exp.fyData?.[fy.id]?.months || [];
        months.forEach((m, idx) => {
          mTotals[idx] += parseNum(m?.value);
        });
      });
      map[fy.id] = {
        months: mTotals,
        total: mTotals.reduce((s, v) => s + v, 0),
      };
    });
    return map;
  }, [expensesData?.fyConfigs, allEditableExpenses]);

  const prevFyQuickMonthSource = useMemo(() => {
    if (selectedFyIdx <= 0 || !expensesData?.fyConfigs) return null;
    const prevFyIdx = selectedFyIdx - 1;
    const prevFy = expensesData.fyConfigs[prevFyIdx];
    if (!prevFy?.monthCols?.length) return null;
    const totalsArr = fyMonthTotals[prevFy.id]?.months || [];
    const lastIdx = prevFy.monthCols.length - 1;
    let chosenIdx = -1;
    if ((totalsArr[lastIdx] || 0) !== 0) {
      chosenIdx = lastIdx;
    } else {
      for (let i = lastIdx; i >= 0; i--) {
        if ((totalsArr[i] || 0) !== 0) {
          chosenIdx = i;
          break;
        }
      }
    }
    if (chosenIdx === -1) return null;
    return {
      fyIdx: prevFyIdx,
      fyLabel: prevFy.label,
      monthIdx: chosenIdx,
      monthLabel: prevFy.monthCols[chosenIdx].label,
      hasAnyNonZeroInFy: totalsArr.some((v) => v !== 0),
    };
  }, [selectedFyIdx, expensesData?.fyConfigs, fyMonthTotals]);

  const prevFyBringOverCandidates = useMemo(() => {
    const activeFyStartYm = String(currentFy?.fyStartYm || "").trim();
    if (!canManageExpenses || selectedFyIdx <= 0 || !expensesData?.fyConfigs?.length || !activeFyStartYm) return [];
    const prevFy = expensesData.fyConfigs[selectedFyIdx - 1];
    if (!prevFy) return [];
    return allEditableExpenses.filter((exp) => {
      const prevRel = evaluatePmaExpenseFyRelevance(exp, prevFy, {
        optimisticVis: optimisticFyVis[getExpRowKey(exp)] || null,
        thousandsSeparator,
      });
      const curRel = evaluatePmaExpenseFyRelevance(exp, currentFy, {
        optimisticVis: optimisticFyVis[getExpRowKey(exp)] || null,
        thousandsSeparator,
      });
      return prevRel.isRelevant && !curRel.isRelevant;
    });
  }, [canManageExpenses, selectedFyIdx, expensesData?.fyConfigs, currentFy, allEditableExpenses, optimisticFyVis, thousandsSeparator]);

  const budgetQuickPlan = useMemo(() => {
    if (!currentFyIsEmpty || !budgetExpensesData?.hasBudget) return null;
    return computeBulkCopyPlan({
      expensesData,
      budgetExpensesData,
      sourceMode: "budget",
      targetFyIdx: selectedFyIdx,
      targetMonthIndices: unlockedMonthIndices,
      categoryScope: "all",
      overwriteMode: "overwrite",
      currencySymbol,
      createMissingCategories: true,
    });
  }, [currentFyIsEmpty, budgetExpensesData, expensesData, selectedFyIdx, unlockedMonthIndices, currencySymbol]);

  const bannerKey = `${clientId || clientName}_${currentFy?.id || selectedFyIdx}`;
  if (!currentFyIsEmpty || !currentFy || dismissedKeys[bannerKey]) return null;

  return (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "12px",
        padding: "12px 16px",
        background: "#eff6ff",
        border: "1px solid #bfdbfe",
        borderRadius: "8px",
        color: "#1e3a8a",
      }}
    >
      <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
        <span style={{ fontSize: "var(--pma-text-base, 13px)", fontWeight: 700 }}>
          {currentFy.label} has no expenses entered yet.
        </span>
        <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#3b82f6" }}>
          Populate a starting point (amounts only, notes are not copied):
        </span>
      </div>

      <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
        {prevFyBringOverCandidates.length > 0 && expensesData?.fyConfigs?.[selectedFyIdx - 1] && (
          <button
            type="button"
            disabled={Boolean(togglingVisKey) || saving}
            onClick={() => onSetFyVisibility?.(prevFyBringOverCandidates, "pinned")}
            style={{
              padding: "6px 12px",
              background: "#ffffff",
              color: "#1e40af",
              border: "1px solid #93c5fd",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: togglingVisKey ? "wait" : "pointer",
            }}
          >
            Bring over active categories from {expensesData.fyConfigs[selectedFyIdx - 1].label} ({prevFyBringOverCandidates.length})
          </button>
        )}

        {prevFyQuickMonthSource && (
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              const rec = extractSourceRechargedRecovery({
                expensesData,
                sourceMode: "month",
                sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                targetMonthIndices: unlockedMonthIndices,
                categoryScope: "all",
              });
              if (rec.hasRecovery) {
                onOpenCopyModal?.({
                  sourceMode: "month",
                  sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                  sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                  targetFyIdx: selectedFyIdx,
                  targetMonthIndices: unlockedMonthIndices,
                });
                return;
              }
              const plan = computeBulkCopyPlan({
                expensesData,
                sourceMode: "month",
                sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                targetFyIdx: selectedFyIdx,
                targetMonthIndices: unlockedMonthIndices,
                categoryScope: "all",
                overwriteMode: "overwrite",
                currencySymbol,
              });
              onExecuteBulkCopy?.(
                plan,
                `Copied ${prevFyQuickMonthSource.monthLabel} into ${plan.targetMonthCount} month${plan.targetMonthCount === 1 ? "" : "s"} of ${currentFy.label}`,
                selectedFyIdx
              );
            }}
            style={{
              padding: "6px 12px",
              background: "#0047AB",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: saving ? "wait" : "pointer",
            }}
          >
            Copy {prevFyQuickMonthSource.monthLabel} into all {unlockedMonthIndices.length} months
          </button>
        )}

        {prevFyQuickMonthSource?.hasAnyNonZeroInFy && (
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              const rec = extractSourceRechargedRecovery({
                expensesData,
                sourceMode: "fy",
                sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                targetMonthIndices: unlockedMonthIndices,
                categoryScope: "all",
              });
              if (rec.hasRecovery) {
                onOpenCopyModal?.({
                  sourceMode: "fy",
                  sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                  targetFyIdx: selectedFyIdx,
                  targetMonthIndices: unlockedMonthIndices,
                });
                return;
              }
              const plan = computeBulkCopyPlan({
                expensesData,
                sourceMode: "fy",
                sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                targetFyIdx: selectedFyIdx,
                targetMonthIndices: unlockedMonthIndices,
                categoryScope: "all",
                overwriteMode: "overwrite",
                currencySymbol,
              });
              onExecuteBulkCopy?.(
                plan,
                `Copied ${prevFyQuickMonthSource.fyLabel} month-for-month into ${currentFy.label}`,
                selectedFyIdx
              );
            }}
            style={{
              padding: "6px 12px",
              background: "#ffffff",
              color: "#1e40af",
              border: "1px solid #93c5fd",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: saving ? "wait" : "pointer",
            }}
          >
            Copy {prevFyQuickMonthSource.fyLabel} month-for-month
          </button>
        )}

        {budgetQuickPlan && (budgetQuickPlan.changedCount > 0 || (budgetQuickPlan.budgetOnlyItems?.length || 0) > 0) && (
          <button
            type="button"
            disabled={saving}
            onClick={() => {
              if ((budgetQuickPlan.budgetOnlyItems?.length || 0) > 0 || (budgetQuickPlan.unnamedBudgetRowCount || 0) > 0) {
                onOpenCopyModal?.({
                  sourceMode: "budget",
                  targetFyIdx: selectedFyIdx,
                  targetMonthIndices: unlockedMonthIndices,
                  createMissingCategories: true,
                });
                return;
              }
              onExecuteBulkCopy?.(
                budgetQuickPlan,
                `Copied ${budgetQuickPlan.matchedCategoryCount} budget ${budgetQuickPlan.matchedCategoryCount === 1 ? "category" : "categories"} into ${currentFy.label}`,
                selectedFyIdx
              );
            }}
            style={{
              padding: "6px 12px",
              background: "#ffffff",
              color: "#1e40af",
              border: "1px solid #93c5fd",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: saving ? "wait" : "pointer",
            }}
          >
            Copy from budget ({currentFy.label})
          </button>
        )}

        <button
          type="button"
          disabled={saving}
          onClick={() => onOpenImportModal?.()}
          style={{
            padding: "6px 10px",
            background: "#ffffff",
            color: "#1e40af",
            border: "1px solid #93c5fd",
            borderRadius: "6px",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Import from file
        </button>

        <button
          type="button"
          onClick={() => setDismissedKeys((prev) => ({ ...prev, [bannerKey]: true }))}
          style={{
            padding: "6px 8px",
            background: "none",
            border: "none",
            color: "#64748b",
            fontSize: "var(--pma-text-sm, 12px)",
            fontWeight: 600,
            cursor: "pointer",
          }}
        >
          Dismiss
        </button>
      </div>
    </div>
  );
}

/**
 * Full copy-expenses modal supporting Single month, Full financial year, Budget, and recharged netting.
 */
export function CopyExpensesModal({
  isOpen = false,
  initialOverrides = null,
  expensesData = null,
  budgetExpensesData = null,
  budgetLoading = false,
  budgetError = null,
  onLoadBudgetExpenses,
  selectedFyIdx = 0,
  currencySymbol = "£",
  thousandsSeparator = ",",
  isSysAdmin = false,
  saving = false,
  onClose,
  onExecuteBulkCopy,
  onExecuteBudgetCopyWithNewCategories,
}) {
  const mobileViewport = useMobileVisualViewport(Boolean(isOpen && expensesData));
  const fys = useMemo(() => expensesData?.fyConfigs || [], [expensesData?.fyConfigs]);
  const allEditableExpenses = useMemo(
    () =>
      (expensesData?.expenses || []).filter(
        (e) =>
          e.isPopulated &&
          !e.isSystemRow &&
          ((e.sheetRow >= 126 && e.sheetRow <= 224) || (e.sheetRow == null && Boolean(e.outgoingItemUuid)))
      ),
    [expensesData?.expenses]
  );

  const fyMonthTotals = useMemo(() => {
    const map = {};
    fys.forEach((fy) => {
      const mTotals = new Array(fy.monthCols?.length || 0).fill(0);
      allEditableExpenses.forEach((exp) => {
        const months = exp.fyData?.[fy.id]?.months || [];
        months.forEach((m, idx) => {
          mTotals[idx] += parseNum(m?.value, thousandsSeparator);
        });
      });
      map[fy.id] = {
        months: mTotals,
        total: mTotals.reduce((s, v) => s + v, 0),
      };
    });
    return map;
  }, [fys, allEditableExpenses, thousandsSeparator]);

  const [copyState, setCopyState] = useState({
    sourceMode: "month",
    sourceFyIdx: 0,
    sourceMonthIdx: 0,
    targetFyIdx: 0,
    targetMonthIndices: [],
    categoryScope: "all",
    overwriteMode: "overwrite",
    createMissingCategories: true,
    newCategoryVatMap: {},
    deductRecharged: true,
    rechargedMode: "proportional",
    rechargedTargetKey: "",
    showUnmatchedDetails: false,
  });
  const baselineRef = useRef("");

  const pickDefaultSource = useCallback(
    (tFyIdx) => {
      if (tFyIdx > 0 && fys[tFyIdx - 1]) {
        const prevFy = fys[tFyIdx - 1];
        const mTotals = fyMonthTotals[prevFy.id]?.months || [];
        for (let i = prevFy.monthCols.length - 1; i >= 0; i--) {
          if ((mTotals[i] || 0) !== 0) return { fyIdx: tFyIdx - 1, monthIdx: i };
        }
        return { fyIdx: tFyIdx - 1, monthIdx: Math.max(0, prevFy.monthCols.length - 1) };
      }
      for (let f = fys.length - 1; f >= 0; f--) {
        const mTotals = fyMonthTotals[fys[f].id]?.months || [];
        for (let i = fys[f].monthCols.length - 1; i >= 0; i--) {
          if ((mTotals[i] || 0) !== 0) return { fyIdx: f, monthIdx: i };
        }
      }
      return { fyIdx: tFyIdx, monthIdx: 0 };
    },
    [fys, fyMonthTotals]
  );

  useEffect(() => {
    if (!isOpen || !expensesData) return;
    const overrides = initialOverrides || {};
    const tFyIdx = overrides.targetFyIdx ?? selectedFyIdx;
    const tFy = fys[tFyIdx] || fys[0];
    const defaultUnlocked = (tFy?.monthCols || [])
      .map((m, idx) => (!m.isReconciled ? idx : -1))
      .filter((idx) => idx !== -1);
    const defaultSrc = pickDefaultSource(tFyIdx);
    const nextSourceMode = overrides.sourceMode || "month";
    const nextSourceFyIdx =
      overrides.sourceFyIdx !== undefined
        ? overrides.sourceFyIdx
        : nextSourceMode === "fy"
          ? Math.max(0, tFyIdx - 1)
          : defaultSrc.fyIdx;
    const nextSourceMonthIdx =
      overrides.sourceMonthIdx !== undefined ? overrides.sourceMonthIdx : defaultSrc.monthIdx;

    const next = {
      sourceMode: nextSourceMode,
      sourceFyIdx: nextSourceFyIdx,
      sourceMonthIdx: nextSourceMonthIdx,
      targetFyIdx: tFyIdx,
      targetMonthIndices: overrides.targetMonthIndices ?? defaultUnlocked,
      categoryScope: overrides.categoryScope || "all",
      overwriteMode: overrides.overwriteMode || "overwrite",
      createMissingCategories: overrides.createMissingCategories ?? true,
      newCategoryVatMap: overrides.newCategoryVatMap || {},
      deductRecharged: overrides.deductRecharged ?? true,
      rechargedMode: overrides.rechargedMode || "proportional",
      rechargedTargetKey: overrides.rechargedTargetKey || "",
      showUnmatchedDetails: false,
    };
    baselineRef.current = JSON.stringify({ ...next, showUnmatchedDetails: undefined });
    setCopyState(next);
    if (nextSourceMode === "budget") {
      onLoadBudgetExpenses?.(true);
    }
  }, [isOpen, initialOverrides, expensesData, selectedFyIdx, fys, pickDefaultSource, onLoadBudgetExpenses]);

  const hasUnsavedChanges = useMemo(() => {
    if (!isOpen || !baselineRef.current) return false;
    return JSON.stringify({ ...copyState, showUnmatchedDetails: undefined }) !== baselineRef.current;
  }, [isOpen, copyState]);

  useModalEscape(Boolean(isOpen && expensesData), () => onClose?.(), {
    isSaving: Boolean(saving),
    hasUnsavedChanges,
  });

  const copyModalPlan = useMemo(() => {
    if (!isOpen || !expensesData) return null;
    return computeBulkCopyPlan({
      expensesData,
      budgetExpensesData,
      sourceMode: copyState.sourceMode,
      sourceFyIdx: copyState.sourceFyIdx,
      sourceMonthIdx: copyState.sourceMonthIdx,
      targetFyIdx: copyState.targetFyIdx,
      targetMonthIndices: copyState.targetMonthIndices,
      categoryScope: copyState.categoryScope,
      overwriteMode: copyState.overwriteMode,
      currencySymbol,
      thousandsSeparator,
      createMissingCategories: copyState.createMissingCategories,
      newCategoryVatMap: copyState.newCategoryVatMap,
      deductRecharged: copyState.deductRecharged,
      rechargedMode: copyState.rechargedMode,
      rechargedTargetKey: copyState.rechargedTargetKey,
    });
  }, [isOpen, expensesData, budgetExpensesData, copyState, currencySymbol, thousandsSeparator]);

  if (!isOpen || !expensesData) return null;

  const targetFyObj = fys[copyState.targetFyIdx] || fys[0];
  const targetMonthCols = targetFyObj?.monthCols || [];
  const unlockedIndices = targetMonthCols
    .map((m, idx) => (!m.isReconciled ? idx : -1))
    .filter((idx) => idx !== -1);
  const zeroMonthIndices = targetMonthCols
    .map((m, idx) => {
      if (m.isReconciled) return -1;
      const totalForM = allEditableExpenses.reduce(
        (sum, exp) => sum + Math.abs(parseNum(exp.fyData?.[targetFyObj.id]?.months?.[idx]?.value, thousandsSeparator)),
        0
      );
      return totalForM === 0 ? idx : -1;
    })
    .filter((idx) => idx !== -1);

  const targetSelectedSet = new Set(copyState.targetMonthIndices);
  const categoriesToCreateCount = copyModalPlan?.categoriesToCreate?.length || 0;
  const canApply = Boolean(
    copyModalPlan &&
      (copyModalPlan.changedCount > 0 || categoriesToCreateCount > 0) &&
      !budgetLoading &&
      !saving
  );

  const handleApplyCopyModal = async () => {
    if (!canApply) return;
    if (copyState.sourceMode === "budget" && categoriesToCreateCount > 0) {
      await onExecuteBudgetCopyWithNewCategories?.(copyModalPlan, {
        targetFyIdx: copyState.targetFyIdx,
        targetFyLabel: targetFyObj?.label,
      });
      return;
    }
    let label = `Updated ${copyModalPlan.changedCount} expense values in ${targetFyObj?.label || "FY"}`;
    const rechSuffix =
      copyModalPlan?.rechargedInfo?.hasRecovery &&
      copyState.deductRecharged &&
      copyModalPlan.rechargedInfo.appliedTotal > 0.5
        ? " (net of recharged recovery)"
        : "";
    if (copyState.sourceMode === "month") {
      const sFy = fys[copyState.sourceFyIdx];
      const sMonth = sFy?.monthCols?.[copyState.sourceMonthIdx];
      label = `Copied ${sMonth?.label || "month"} into ${copyModalPlan.targetMonthCount} month${copyModalPlan.targetMonthCount === 1 ? "" : "s"} of ${targetFyObj?.label}${rechSuffix}`;
    } else if (copyState.sourceMode === "fy") {
      const sFy = fys[copyState.sourceFyIdx];
      label = `Copied ${sFy?.label || "FY"} month-for-month into ${targetFyObj?.label}${rechSuffix}`;
    } else if (copyState.sourceMode === "budget") {
      label = `Copied ${copyModalPlan.matchedCategoryCount} budget ${copyModalPlan.matchedCategoryCount === 1 ? "category" : "categories"} into ${copyModalPlan.targetMonthCount} month${copyModalPlan.targetMonthCount === 1 ? "" : "s"} of ${targetFyObj?.label}`;
    }
    const ok = await onExecuteBulkCopy?.(copyModalPlan, label, copyState.targetFyIdx);
    if (ok) onClose?.();
  };

  return (
    <div
      onClick={() => onClose?.()}
      style={{
        position: "fixed",
        inset: 0,
        ...(mobileViewport ? { top: `${mobileViewport.offsetTop}px`, height: `${mobileViewport.height}px`, bottom: "auto" } : {}),
        background: "rgba(0, 0, 0, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(mobileViewport, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#ffffff",
          padding: "22px 24px",
          borderRadius: "10px",
          boxShadow: "0 15px 35px rgba(0,0,0,0.22)",
          width: "100%",
          maxWidth: "560px",
          maxHeight: mobileViewport ? "100%" : "min(90dvh, 100%)",
          overflowY: "auto",
          WebkitOverflowScrolling: "touch",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px" }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-xl, 17px)", fontWeight: 700, color: "#1e293b" }}>Copy expenses</h3>
          <button
            type="button"
            onClick={() => onClose?.()}
            style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", fontSize: "var(--pma-text-xl, 18px)", lineHeight: 1 }}
            aria-label="Close"
          >
            ×
          </button>
        </div>

        {/* 1. Source selection */}
        <div style={{ marginBottom: "16px" }}>
          <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
            Copy from
          </label>
          <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "3px", borderRadius: "6px", gap: "3px", marginBottom: "10px" }}>
            {[
              { id: "month", label: "Single month" },
              { id: "fy", label: "Full financial year" },
              { id: "budget", label: "Budget" },
            ].map((opt) => (
              <button
                key={opt.id}
                type="button"
                onClick={() => {
                  setCopyState((prev) => ({
                    ...prev,
                    sourceMode: opt.id,
                    showUnmatchedDetails: false,
                  }));
                  if (opt.id === "budget") {
                    onLoadBudgetExpenses?.(true);
                  }
                }}
                style={{
                  padding: "5px 12px",
                  borderRadius: "4px",
                  border: "none",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: copyState.sourceMode === opt.id ? 700 : 500,
                  background: copyState.sourceMode === opt.id ? "#ffffff" : "transparent",
                  color: copyState.sourceMode === opt.id ? "#0047AB" : "#475569",
                  boxShadow: copyState.sourceMode === opt.id ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                  cursor: "pointer",
                }}
              >
                {opt.label}
              </button>
            ))}
          </div>

          {copyState.sourceMode === "month" && (
            <select
              value={`${copyState.sourceFyIdx}:${copyState.sourceMonthIdx}`}
              onChange={(e) => {
                const [fStr, mStr] = e.target.value.split(":");
                setCopyState((prev) => ({
                  ...prev,
                  sourceFyIdx: parseInt(fStr, 10),
                  sourceMonthIdx: parseInt(mStr, 10),
                }));
              }}
              style={{
                width: "100%",
                padding: "8px 10px",
                fontSize: "var(--pma-text-input, 13px)",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                outline: "none",
              }}
            >
              {fys.map((fy, fIdx) => (
                <optgroup key={fy.id} label={fy.label}>
                  {(fy.monthCols || []).map((m, mIdx) => {
                    const mTot = fyMonthTotals[fy.id]?.months?.[mIdx] || 0;
                    return (
                      <option key={`${fy.id}_${mIdx}`} value={`${fIdx}:${mIdx}`}>
                        {m.label} ({formatMoneyRounded(mTot, currencySymbol)})
                      </option>
                    );
                  })}
                </optgroup>
              ))}
            </select>
          )}

          {copyState.sourceMode === "fy" && (
            <div>
              <select
                value={copyState.sourceFyIdx}
                onChange={(e) =>
                  setCopyState((prev) => ({
                    ...prev,
                    sourceFyIdx: parseInt(e.target.value, 10),
                  }))
                }
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "var(--pma-text-input, 13px)",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0f172a",
                  outline: "none",
                }}
              >
                {fys.map((fy, fIdx) => (
                  <option key={fy.id} value={fIdx}>
                    {fy.label} ({formatMoneyRounded(fyMonthTotals[fy.id]?.total || 0, currencySymbol)} annual total)
                  </option>
                ))}
              </select>
              <p style={{ margin: "6px 0 0", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                Copies month 1 to month 1, month 2 to month 2, and so on across the selected target months.
              </p>
            </div>
          )}

          {copyState.sourceMode === "budget" && (
            <div style={{ padding: "10px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
              {budgetLoading ? (
                <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
                  <Spinner size={14} color="#0047AB" />
                  <span>Loading budget expense figures...</span>
                </div>
              ) : budgetError ? (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#b91c1c" }}>
                  <span>{budgetError}</span>
                  <button
                    type="button"
                    onClick={() => onLoadBudgetExpenses?.(true)}
                    style={{
                      padding: "4px 8px",
                      background: "#ffffff",
                      border: "1px solid #fca5a5",
                      borderRadius: "4px",
                      fontSize: "var(--pma-text-xs, 11.5px)",
                      cursor: "pointer",
                      color: "#b91c1c",
                    }}
                  >
                    Retry
                  </button>
                </div>
              ) : !budgetExpensesData?.hasBudget ? (
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>No budget expense figures found for this client.</div>
              ) : (
                <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                    <span>
                      <strong>{copyModalPlan?.matchedCategoryCount || 0}</strong> of{" "}
                      <strong>{copyModalPlan?.totalScopedCategories || 0}</strong> categories matched in budget (matched by month and category name).
                    </span>
                    {(copyModalPlan?.unmatchedExpenseNames?.length > 0 || copyModalPlan?.budgetOnlyNames?.length > 0) && (
                      <button
                        type="button"
                        onClick={() => setCopyState((prev) => ({ ...prev, showUnmatchedDetails: !prev.showUnmatchedDetails }))}
                        style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, cursor: "pointer", padding: 0 }}
                      >
                        {copyState.showUnmatchedDetails ? "Hide details" : "View unmatched"}
                      </button>
                    )}
                  </div>
                  {copyModalPlan && copyState.targetMonthIndices.length > 0 && (() => {
                    const totalDiff = Math.round((copyModalPlan.budgetFullSelectedTotal || 0) - (copyModalPlan.selectedSourceTotal || 0));
                    const diffReasons = [];
                    if ((copyModalPlan.skippedBudgetOnlyItems?.length || 0) > 0) {
                      diffReasons.push(
                        `${copyModalPlan.skippedBudgetOnlyItems.length} skipped budget-only ${copyModalPlan.skippedBudgetOnlyItems.length === 1 ? "category" : "categories"}`
                      );
                    }
                    if ((copyModalPlan.unnamedBudgetRowCount || 0) > 0) {
                      diffReasons.push(
                        `${copyModalPlan.unnamedBudgetRowCount} unnamed ${copyModalPlan.unnamedBudgetRowCount === 1 ? "line" : "lines"}`
                      );
                    }
                    if (copyState.overwriteMode === "zero-only" && diffReasons.length === 0) {
                      diffReasons.push("existing non-zero amounts kept");
                    }
                    return (
                      <div style={{ marginTop: "6px", fontSize: "var(--pma-text-sm, 12px)", color: "#475569", display: "flex", flexDirection: "column", gap: "2px" }}>
                        <div>
                          Selected {copyState.targetMonthIndices.length === 1 ? "month" : "months"} total:{" "}
                          <strong>{formatMoneyRounded(copyModalPlan.selectedCurrentTotal, currencySymbol)}</strong> current →{" "}
                          <strong>{formatMoneyRounded(copyModalPlan.selectedSourceTotal, currencySymbol)}</strong> after copy
                        </div>
                        <div style={{ color: Math.abs(totalDiff) >= 1 ? "#b45309" : "#15803d", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                          Full budget total: <strong>{formatMoneyRounded(copyModalPlan.budgetFullSelectedTotal, currencySymbol)}</strong>{" "}
                          {Math.abs(totalDiff) >= 1
                            ? `(${formatMoneyRounded(Math.abs(totalDiff), currencySymbol)} difference${diffReasons.length > 0 ? `: ${diffReasons.join(", ")}` : ""})`
                            : "(matches full budget)"}
                        </div>
                      </div>
                    );
                  })()}

                  {copyModalPlan?.budgetOnlyItems?.length > 0 && (
                    <div
                      style={{
                        marginTop: "8px",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        background: copyState.createMissingCategories ? "#eff6ff" : "#fffbeb",
                        border: copyState.createMissingCategories ? "1px solid #bfdbfe" : "1px solid #fde68a",
                        color: copyState.createMissingCategories ? "#1e3a8a" : "#92400e",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <label style={{ display: "flex", alignItems: "flex-start", gap: "7px", cursor: "pointer", fontWeight: 600 }}>
                        <input
                          type="checkbox"
                          checked={Boolean(copyState.createMissingCategories)}
                          onChange={(e) =>
                            setCopyState((prev) => ({
                              ...prev,
                              createMissingCategories: e.target.checked,
                            }))
                          }
                          style={{ marginTop: "2px" }}
                        />
                        <span>
                          Create {copyModalPlan.budgetOnlyItems.length} missing budget{" "}
                          {copyModalPlan.budgetOnlyItems.length === 1 ? "category" : "categories"} in expenses (
                          {formatMoneyRounded(copyModalPlan.budgetOnlyTotal, currencySymbol)})
                        </span>
                      </label>

                      {copyState.createMissingCategories ? (
                        <div style={{ marginTop: "6px", paddingLeft: "21px" }}>
                          <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#3b82f6", marginBottom: "6px" }}>
                            These categories have budgeted amounts in the selected months but are not in your expenses list yet.
                          </div>
                          <div style={{ maxHeight: "145px", overflowY: "auto", display: "flex", flexDirection: "column", gap: "4px" }}>
                            {copyModalPlan.categoriesToCreate.map((item) => (
                              <div
                                key={item.key}
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "8px",
                                  padding: "4px 8px",
                                  background: "#ffffff",
                                  border: "1px solid #dbeafe",
                                  borderRadius: "4px",
                                  fontSize: "var(--pma-text-xs, 11.5px)",
                                  color: "#1e293b",
                                }}
                              >
                                <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flex: 1 }}>
                                  <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                    {item.category}
                                  </span>
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      padding: "1px 5px",
                                      borderRadius: "4px",
                                      background: item.isDelivery ? "#dcfce7" : "#f1f5f9",
                                      color: item.isDelivery ? "#166534" : "#475569",
                                      flexShrink: 0,
                                    }}
                                  >
                                    {item.isDelivery ? "Delivery" : "Non-delivery"}
                                  </span>
                                </div>
                                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                                  <span style={{ fontWeight: 600, color: "#0f172a" }}>
                                    {formatMoneyRounded(item.total, currencySymbol)}
                                  </span>
                                  <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11px)", color: "#475569" }}>
                                    <span>VAT</span>
                                    <select
                                      value={item.vat}
                                      onChange={(e) => {
                                        const nextVat = e.target.value === "Yes" ? "Yes" : "No";
                                        setCopyState((prev) => ({
                                          ...prev,
                                          newCategoryVatMap: {
                                            ...(prev.newCategoryVatMap || {}),
                                            [item.key]: nextVat,
                                          },
                                        }));
                                      }}
                                      style={{ padding: "1px 4px", fontSize: "var(--pma-text-sm, 11px)", borderRadius: "4px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#0f172a" }}
                                    >
                                      <option value="No">No</option>
                                      <option value="Yes">Yes</option>
                                    </select>
                                  </label>
                                </div>
                              </div>
                            ))}
                          </div>
                          {copyModalPlan.missingSlotsShortfall > 0 && (
                            <div style={{ marginTop: "6px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#b45309", fontWeight: 600 }}>
                              Only {copyModalPlan.availableEmptySlots} empty expense{" "}
                              {copyModalPlan.availableEmptySlots === 1 ? "slot" : "slots"} available. The remaining{" "}
                              {copyModalPlan.missingSlotsShortfall}{" "}
                              {copyModalPlan.missingSlotsShortfall === 1 ? "category" : "categories"} (
                              {formatMoneyRounded(copyModalPlan.skippedBudgetOnlyTotal, currencySymbol)}) will be skipped.
                            </div>
                          )}
                        </div>
                      ) : (
                        <div style={{ marginTop: "4px", paddingLeft: "21px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                          {copyModalPlan.budgetOnlyItems.length} budget-only{" "}
                          {copyModalPlan.budgetOnlyItems.length === 1 ? "category" : "categories"} totalling{" "}
                          <strong>{formatMoneyRounded(copyModalPlan.budgetOnlyTotal, currencySymbol)}</strong> will be skipped because{" "}
                          {copyModalPlan.budgetOnlyItems.length === 1 ? "it does" : "they do"} not exist in expenses:{" "}
                          {copyModalPlan.budgetOnlyNames.join(", ")}.
                        </div>
                      )}
                    </div>
                  )}

                  {copyModalPlan?.unnamedBudgetRowCount > 0 && (
                    <div
                      style={{
                        marginTop: "8px",
                        padding: "8px 10px",
                        borderRadius: "6px",
                        background: "#fffbeb",
                        border: "1px solid #fde68a",
                        color: "#92400e",
                        fontSize: "var(--pma-text-sm, 12px)",
                      }}
                    >
                      <strong>{copyModalPlan.unnamedBudgetRowCount}</strong> unnamed budget expense{" "}
                      {copyModalPlan.unnamedBudgetRowCount === 1 ? "line" : "lines"} totalling{" "}
                      <strong>{formatMoneyRounded(copyModalPlan.unnamedBudgetTotal, currencySymbol)}</strong> in the selected{" "}
                      {copyState.targetMonthIndices.length === 1 ? "month" : "months"} cannot be copied because{" "}
                      {copyModalPlan.unnamedBudgetRowCount === 1 ? "it has" : "they have"} no category name. Budget totals will differ by this amount until those lines are named or cleared in Budget
                      {isSysAdmin && copyModalPlan.unnamedBudgetRows?.some((r) => Number.isInteger(r.sheetRow))
                        ? ` (Rows: ${copyModalPlan.unnamedBudgetRows.map((r) => r.sheetRow).filter(Number.isInteger).join(", ")})`
                        : ""}
                      .
                    </div>
                  )}

                  {copyState.showUnmatchedDetails && (
                    <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", fontSize: "var(--pma-text-xs, 11.5px)", color: "#475569" }}>
                      {copyModalPlan?.unmatchedExpenseNames?.length > 0 && (
                        <div style={{ marginBottom: "4px" }}>
                          <strong>Not in budget (left unchanged):</strong>{" "}
                          {copyModalPlan.unmatchedExpenseNames.join(", ")}
                        </div>
                      )}
                      {copyModalPlan?.budgetOnlyNames?.length > 0 && (
                        <div>
                          <strong>In budget only (not in expenses):</strong>{" "}
                          {copyModalPlan.budgetOnlyNames.join(", ")}
                        </div>
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}
        </div>

        {/* 2. Target FY & Month selection */}
        <div style={{ marginBottom: "16px" }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "6px", flexWrap: "wrap", gap: "8px" }}>
            <label style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155" }}>Copy to</label>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                onClick={() => setCopyState((prev) => ({ ...prev, targetMonthIndices: unlockedIndices }))}
                style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
              >
                All unlocked
              </button>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <button
                type="button"
                onClick={() => setCopyState((prev) => ({ ...prev, targetMonthIndices: zeroMonthIndices }))}
                style={{ background: "none", border: "none", color: "#0047AB", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
              >
                Empty ({currencySymbol}0) months
              </button>
              <span style={{ color: "#cbd5e1" }}>|</span>
              <button
                type="button"
                onClick={() => setCopyState((prev) => ({ ...prev, targetMonthIndices: [] }))}
                style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
              >
                Clear
              </button>
            </div>
          </div>

          <select
            value={copyState.targetFyIdx}
            onChange={(e) => {
              const nextFyIdx = parseInt(e.target.value, 10);
              const nextFy = fys[nextFyIdx];
              const nextUnlocked = (nextFy?.monthCols || [])
                .map((m, idx) => (!m.isReconciled ? idx : -1))
                .filter((idx) => idx !== -1);
              setCopyState((prev) => ({
                ...prev,
                targetFyIdx: nextFyIdx,
                targetMonthIndices: nextUnlocked,
              }));
            }}
            style={{
              width: "100%",
              padding: "8px 10px",
              fontSize: "var(--pma-text-input, 13px)",
              fontWeight: 600,
              borderRadius: "6px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#0047AB",
              outline: "none",
              marginBottom: "10px",
            }}
          >
            {fys.map((fy, fIdx) => (
              <option key={fy.id} value={fIdx}>
                {fy.label}
              </option>
            ))}
          </select>

          <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "6px" }}>
            {targetMonthCols.map((m, mIdx) => {
              const isLocked = Boolean(m.isReconciled);
              const isSelected = !isLocked && targetSelectedSet.has(mIdx);
              return (
                <button
                  key={m.colLetter || mIdx}
                  type="button"
                  disabled={isLocked}
                  onClick={() => {
                    if (isLocked) return;
                    setCopyState((prev) => {
                      const exists = prev.targetMonthIndices.includes(mIdx);
                      return {
                        ...prev,
                        targetMonthIndices: exists
                          ? prev.targetMonthIndices.filter((x) => x !== mIdx)
                          : [...prev.targetMonthIndices, mIdx].sort((a, b) => a - b),
                      };
                    });
                  }}
                  style={{
                    padding: "6px 8px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: isSelected ? 700 : 500,
                    border: isSelected ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: isLocked ? "#f8fafc" : isSelected ? "#eff6ff" : "#ffffff",
                    color: isLocked ? "#94a3b8" : isSelected ? "#0047AB" : "#334155",
                    cursor: isLocked ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    gap: "4px",
                  }}
                  title={isLocked ? `${m.label} is reconciled (locked)` : undefined}
                >
                  {isLocked && (
                    <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                      <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                      <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                    </svg>
                  )}
                  <span>{m.label}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* 3. Options */}
        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "14px" }}>
          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
              Categories
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {[
                { id: "all", label: "All categories" },
                { id: "delivery", label: "Delivery only" },
                { id: "non-delivery", label: "Non-delivery only" },
              ].map((opt) => (
                <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="expCopyScope"
                    checked={copyState.categoryScope === opt.id}
                    onChange={() => setCopyState((prev) => ({ ...prev, categoryScope: opt.id }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>

          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
              Existing values
            </label>
            <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
              {[
                { id: "overwrite", label: "Overwrite existing values" },
                { id: "zero-only", label: `Only fill ${currencySymbol}0 amounts` },
              ].map((opt) => (
                <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", cursor: "pointer" }}>
                  <input
                    type="radio"
                    name="expCopyOverwrite"
                    checked={copyState.overwriteMode === opt.id}
                    onChange={() => setCopyState((prev) => ({ ...prev, overwriteMode: opt.id }))}
                  />
                  <span>{opt.label}</span>
                </label>
              ))}
            </div>
          </div>
        </div>

        <p style={{ margin: "0 0 14px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
          Amounts only — notes are not copied. Reconciled months and auto-calculated items are skipped.
        </p>

        {/* Recharged recovery netting helper */}
        {copyModalPlan?.rechargedInfo?.hasRecovery && (() => {
          const ri = copyModalPlan.rechargedInfo;
          const sLbl = ri.sectionLabel;
          const eligCats = ri.eligibleCategories || [];
          const activeTarget = copyState.rechargedTargetKey || ri.effectiveTargetKey || eligCats[0]?.key || "";
          const targetCatObj = eligCats.find((c) => c.key === activeTarget) || eligCats[0] || null;
          return (
            <div
              style={{
                padding: "10px 12px",
                borderRadius: "6px",
                background: copyState.deductRecharged ? "#f0fdfa" : "#fffbeb",
                border: copyState.deductRecharged ? "1px solid #99f6e4" : "1px solid #fde68a",
                color: copyState.deductRecharged ? "#115e59" : "#92400e",
                fontSize: "var(--pma-text-sm, 12px)",
                marginBottom: "14px",
                display: "flex",
                flexDirection: "column",
                gap: "6px",
              }}
            >
              <div style={{ fontWeight: 700, fontSize: "var(--pma-text-sm, 12.5px)" }}>
                Recharged expenses recovery in {ri.sourceLabel}
              </div>
              <div>
                <strong>{formatMoneyRounded(ri.recoveryAmount, currencySymbol)}</strong> of {sLbl} expenses were recharged
                {eligCats.length > 0 ? (
                  <>
                    {" "}({formatMoneyRounded(ri.grossEligibleTotal, currencySymbol)} gross →{" "}
                    <strong>
                      {formatMoneyRounded(
                        copyState.deductRecharged ? ri.netEligibleTotal : ri.grossEligibleTotal,
                        currencySymbol
                      )}
                    </strong>{" "}
                    net{ri.isSingleMonthSource ? " per month" : ""})
                  </>
                ) : null}
                .
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: "6px", fontWeight: 600, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={Boolean(copyState.deductRecharged)}
                  onChange={(e) => setCopyState((prev) => ({ ...prev, deductRecharged: e.target.checked }))}
                />
                <span>
                  Net off {formatMoneyRounded(ri.recoveryAmount, currencySymbol)} recharged recovery from {sLbl} categories
                </span>
              </label>
              {copyState.deductRecharged ? (
                eligCats.length === 0 ? (
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "20px" }}>
                    No {sLbl} categories have positive spend to offset.
                  </div>
                ) : eligCats.length === 1 && targetCatObj ? (
                  <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f766e", paddingLeft: "20px" }}>
                    Deducting from <strong>{targetCatObj.category}</strong> (
                    {formatMoneyRounded(targetCatObj.grossTotal, currencySymbol)} →{" "}
                    <strong>
                      {formatMoneyRounded(Math.max(0, targetCatObj.grossTotal - ri.appliedTotal), currencySymbol)}
                    </strong>
                    ).
                  </div>
                ) : (
                  <div style={{ display: "flex", flexDirection: "column", gap: "6px", paddingLeft: "20px", fontSize: "var(--pma-text-xs, 11.5px)" }}>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: "12px" }}>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                        <input
                          type="radio"
                          name="expCopyRechMode"
                          checked={copyState.rechargedMode !== "single"}
                          onChange={() => setCopyState((prev) => ({ ...prev, rechargedMode: "proportional" }))}
                        />
                        <span>Proportional across {sLbl} categories</span>
                      </label>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                        <input
                          type="radio"
                          name="expCopyRechMode"
                          checked={copyState.rechargedMode === "single"}
                          onChange={() =>
                            setCopyState((prev) => ({
                              ...prev,
                              rechargedMode: "single",
                              rechargedTargetKey: prev.rechargedTargetKey || eligCats[0]?.key || "",
                            }))
                          }
                        />
                        <span>Deduct from one category</span>
                      </label>
                    </div>
                    {copyState.rechargedMode === "single" && (
                      <select
                        value={activeTarget}
                        onChange={(e) => setCopyState((prev) => ({ ...prev, rechargedTargetKey: e.target.value }))}
                        style={{
                          padding: "5px 8px",
                          borderRadius: "5px",
                          border: "1px solid #99f6e4",
                          background: "#ffffff",
                          color: "#0f172a",
                          fontSize: "var(--pma-text-sm, 12px)",
                          width: "100%",
                        }}
                      >
                        {eligCats.map((c) => (
                          <option key={c.key} value={c.key}>
                            {c.category} ({formatMoneyRounded(c.grossTotal, currencySymbol)})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )
              ) : (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "20px" }}>
                  Gross amounts will be copied without deducting recharged recovery.
                </div>
              )}
              {copyState.deductRecharged && eligCats.length > 0 && ri.unallocatedTotal > 0.5 && (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#92400e", paddingLeft: "20px" }}>
                  {formatMoneyRounded(ri.unallocatedTotal, currencySymbol)} of recovery exceeds the selected{" "}
                  {ri.effectiveMode === "single" ? "category" : `${sLbl} categories`} and was capped at {currencySymbol}0.
                </div>
              )}
              {copyState.deductRecharged && ri.usedTimingLagCarryover && (
                <div style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#0f766e", paddingLeft: "20px" }}>
                  Includes cross-month timing adjustment where recharged invoices fell in a different month from supplier costs.
                </div>
              )}
            </div>
          );
        })()}

        {/* 4. Live Preview */}
        <div
          style={{
            padding: "10px 12px",
            borderRadius: "6px",
            background: copyModalPlan?.overwrittenNonZeroCount > 0 ? "#fffbeb" : "#f0fdf4",
            border: copyModalPlan?.overwrittenNonZeroCount > 0 ? "1px solid #fde68a" : "1px solid #bbf7d0",
            fontSize: "var(--pma-text-sm, 12.5px)",
            color: copyModalPlan?.overwrittenNonZeroCount > 0 ? "#92400e" : "#166534",
            marginBottom: "18px",
          }}
        >
          {copyModalPlan && (copyModalPlan.changedCount > 0 || categoriesToCreateCount > 0) ? (
            <>
              <div>
                {categoriesToCreateCount > 0 && copyModalPlan.changedCount > 0 ? (
                  <>
                    Will create <strong>{categoriesToCreateCount}</strong> missing{" "}
                    {categoriesToCreateCount === 1 ? "category" : "categories"} and update{" "}
                    <strong>{copyModalPlan.changedCount}</strong> existing{" "}
                    {copyModalPlan.changedCount === 1 ? "amount" : "amounts"} across{" "}
                    <strong>{copyModalPlan.affectedCategoryCount}</strong>{" "}
                    {copyModalPlan.affectedCategoryCount === 1 ? "category" : "categories"} in{" "}
                    <strong>{copyModalPlan.targetMonthCount}</strong>{" "}
                    {copyModalPlan.targetMonthCount === 1 ? "month" : "months"} ({targetFyObj?.label} projected total:{" "}
                    <strong>{formatMoneyRounded(copyModalPlan.projectedFyTotal, currencySymbol)}</strong>).
                  </>
                ) : categoriesToCreateCount > 0 ? (
                  <>
                    Will create <strong>{categoriesToCreateCount}</strong> missing{" "}
                    {categoriesToCreateCount === 1 ? "category" : "categories"} (
                    <strong>{copyModalPlan.categoriesToCreateCellCount}</strong> monthly{" "}
                    {copyModalPlan.categoriesToCreateCellCount === 1 ? "amount" : "amounts"}) in{" "}
                    <strong>{copyModalPlan.targetMonthCount}</strong>{" "}
                    {copyModalPlan.targetMonthCount === 1 ? "month" : "months"} ({targetFyObj?.label} projected total:{" "}
                    <strong>{formatMoneyRounded(copyModalPlan.projectedFyTotal, currencySymbol)}</strong>).
                  </>
                ) : (
                  <>
                    Will update <strong>{copyModalPlan.changedCount}</strong>{" "}
                    {copyModalPlan.changedCount === 1 ? "amount" : "amounts"} across{" "}
                    <strong>{copyModalPlan.affectedCategoryCount}</strong>{" "}
                    {copyModalPlan.affectedCategoryCount === 1 ? "category" : "categories"} in{" "}
                    <strong>{copyModalPlan.targetMonthCount}</strong>{" "}
                    {copyModalPlan.targetMonthCount === 1 ? "month" : "months"} ({targetFyObj?.label} projected total:{" "}
                    <strong>{formatMoneyRounded(copyModalPlan.projectedFyTotal, currencySymbol)}</strong>).
                  </>
                )}
              </div>
              {copyModalPlan.overwrittenNonZeroCount > 0 && (
                <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)" }}>
                  {copyModalPlan.overwrittenNonZeroCount} existing non-zero{" "}
                  {copyModalPlan.overwrittenNonZeroCount === 1 ? "amount" : "amounts"} will be overwritten.
                </div>
              )}
              {copyModalPlan.skippedBudgetOnlyItems?.length > 0 && (
                <div style={{ marginTop: "4px", fontSize: "var(--pma-text-sm, 12px)", color: "#92400e" }}>
                  Note: {copyModalPlan.skippedBudgetOnlyItems.length} budget-only{" "}
                  {copyModalPlan.skippedBudgetOnlyItems.length === 1 ? "category" : "categories"} (
                  {formatMoneyRounded(copyModalPlan.skippedBudgetOnlyTotal, currencySymbol)}) will not be copied.
                </div>
              )}
            </>
          ) : (
            <div style={{ color: "#475569" }}>No changes to apply with the current selection.</div>
          )}
        </div>

        {/* Footer */}
        <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose?.()}
            style={{
              padding: "7px 14px",
              background: "#f1f5f9",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              color: "#334155",
              cursor: saving ? "not-allowed" : "pointer",
            }}
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={handleApplyCopyModal}
            disabled={!canApply}
            style={{
              padding: "7px 16px",
              background: canApply ? "#0047AB" : "#94a3b8",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              fontSize: "var(--pma-text-sm, 12.5px)",
              fontWeight: 600,
              cursor: canApply ? "pointer" : "not-allowed",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
          >
            {saving && <Spinner size={12} color="#ffffff" />}
            <span>{saving ? "Applying copy..." : "Apply copy"}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

/**
 * Clean modal for editing an expense category's name, VAT setting, and delivery percentage.
 */
export function EditExpenseCategoryModal({
  isOpen = false,
  item = null,
  clientId = "",
  clientName = "",
  fyStartYm = "",
  hasCash = true,
  isSysAdmin = false,
  onClose,
  onSaved,
}) {
  const editVp = useMobileVisualViewport(Boolean(isOpen && item));
  const [nameInput, setNameInput] = useState("");
  const [vatInput, setVatInput] = useState("No");
  const [deliveryPctInput, setDeliveryPctInput] = useState("0");
  const [cashScheduleMode, setCashScheduleMode] = useState("follow_pnl");
  const [cashScheduleConfig, setCashScheduleConfig] = useState({});
  const [effectiveVatPctInput, setEffectiveVatPctInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);

  const initialName = String(item?.name || item?.category || "");
  const initialVat = item?.vat === "Yes" ? "Yes" : "No";
  const initialDelNum = useMemo(() => {
    const raw = String(item?.deliveryPct ?? (item?.isDelivery ? "100%" : "0%")).replace(/%/g, "").trim();
    const num = Number(raw);
    return Number.isFinite(num) ? String(num) : item?.isDelivery ? "100" : "0";
  }, [item]);
  const initialCashMode = String(item?.cashScheduleMode || item?.cash_schedule_mode || "follow_pnl");
  const initialCashCfg = useMemo(
    () =>
      item?.cashScheduleConfig && typeof item.cashScheduleConfig === "object"
        ? item.cashScheduleConfig
        : item?.cash_schedule_config && typeof item.cash_schedule_config === "object"
          ? item.cash_schedule_config
          : {},
    [item]
  );
  const initialEffVatPct = useMemo(() => {
    const r = item?.effectiveVatRate ?? item?.effective_vat_rate;
    if (r === null || r === undefined || r === "") return "";
    const n = Number(r);
    return Number.isFinite(n) ? String(Math.round(n * 10000) / 100) : "";
  }, [item]);

  useEffect(() => {
    if (!isOpen || !item) return;
    setNameInput(initialName);
    setVatInput(initialVat);
    setDeliveryPctInput(initialDelNum);
    setCashScheduleMode(initialCashMode);
    setCashScheduleConfig(initialCashCfg);
    setEffectiveVatPctInput(initialEffVatPct);
    setError(null);
  }, [isOpen, item, initialName, initialVat, initialDelNum, initialCashMode, initialCashCfg, initialEffVatPct]);

  const hasUnsavedChanges = useMemo(() => {
    if (!isOpen || !item) return false;
    return (
      nameInput !== initialName ||
      vatInput !== initialVat ||
      String(deliveryPctInput).trim() !== String(initialDelNum).trim() ||
      cashScheduleMode !== initialCashMode ||
      JSON.stringify(cashScheduleConfig || {}) !== JSON.stringify(initialCashCfg || {}) ||
      String(effectiveVatPctInput).trim() !== String(initialEffVatPct).trim()
    );
  }, [
    isOpen,
    item,
    nameInput,
    initialName,
    vatInput,
    initialVat,
    deliveryPctInput,
    initialDelNum,
    cashScheduleMode,
    initialCashMode,
    cashScheduleConfig,
    initialCashCfg,
    effectiveVatPctInput,
    initialEffVatPct,
  ]);

  useModalEscape(Boolean(isOpen && item), () => onClose?.(), {
    isSaving: saving,
    hasUnsavedChanges,
  });

  if (!isOpen || !item) return null;

  const handleSubmit = async (e) => {
    e.preventDefault();
    const cleanName = nameInput.trim();
    if (!cleanName) {
      setError("Category name is required.");
      return;
    }
    const delNum = Number(String(deliveryPctInput || "0").replace(/%/g, "").trim());
    if (!Number.isFinite(delNum) || delNum < 0 || delNum > 100) {
      setError("Delivery % must be between 0 and 100.");
      return;
    }
    let resolvedEffVatRate = null;
    if (vatInput === "Yes" && String(effectiveVatPctInput ?? "").trim() !== "") {
      const pct = Number(String(effectiveVatPctInput).replace(/%/g, "").trim());
      if (!Number.isFinite(pct) || pct < 0 || pct > 100) {
        setError("Effective VAT rate must be between 0 and 100%.");
        return;
      }
      resolvedEffVatRate = normalizeEffectiveVatRate(pct / 100);
    }
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/portal/update-expense-category", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          ...(item.outgoingItemUuid ? { outgoingItemUuid: item.outgoingItemUuid } : {}),
          ...(item.sheetRow != null ? { sheetRow: item.sheetRow } : {}),
          category: cleanName,
          vat: vatInput,
          deliveryPct: `${Math.round(delNum * 100) / 100}%`,
          cashScheduleMode,
          cashScheduleConfig,
          effectiveVatRate: resolvedEffVatRate,
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update expense category.");
      }
      toast.success(`Updated expense category "${cleanName}".`, { duration: 3200 });
      onSaved?.({
        outgoingItemUuid: item.outgoingItemUuid || null,
        sheetRow: item.sheetRow ?? null,
        name: cleanName,
        category: cleanName,
        vat: vatInput,
        deliveryPct: `${Math.round(delNum * 100) / 100}%`,
        isDelivery: delNum > 0,
        cashScheduleMode: data.cashScheduleMode ?? cashScheduleMode,
        cashScheduleConfig: data.cashScheduleConfig ?? cashScheduleConfig,
        effectiveVatRate: data.effectiveVatRate !== undefined ? data.effectiveVatRate : resolvedEffVatRate,
      });
      onClose?.();
    } catch (err) {
      const msg = err?.message || "Failed to update expense category.";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div
      onClick={() => !saving && onClose?.()}
      style={{
        position: "fixed",
        inset: 0,
        ...(editVp ? { top: `${editVp.offsetTop}px`, height: `${editVp.height}px`, bottom: "auto" } : {}),
        background: "rgba(15, 23, 42, 0.5)",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        zIndex: 9999,
        padding: getSafeAreaOverlayPadding(editVp, 8, 16),
        boxSizing: "border-box",
        overscrollBehavior: "contain",
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, e.currentTarget)}
        style={{
          background: "#ffffff",
          borderRadius: "12px",
          padding: "20px 22px",
          width: "100%",
          maxWidth: "420px",
          maxHeight: editVp ? "100%" : "min(90dvh, 100%)",
          overflowY: "auto",
          WebkitOverflowScrolling: "touch",
          boxShadow: "0 18px 40px rgba(15, 23, 42, 0.22)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: "14px" }}>
          <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700, color: "#0f172a" }}>
            Edit expense category
          </h3>
          <button
            type="button"
            disabled={saving}
            onClick={() => onClose?.()}
            aria-label="Close"
            style={{ background: "none", border: "none", color: "#64748b", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
          >
            ×
          </button>
        </div>

        <form onSubmit={handleSubmit} style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <div>
            <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
              Category name
            </label>
            <input
              type="text"
              value={nameInput}
              onChange={(e) => setNameInput(e.target.value)}
              maxLength={120}
              required
              autoFocus
              style={{
                width: "100%",
                boxSizing: "border-box",
                padding: "8px 10px",
                fontSize: "var(--pma-text-input, 13px)",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                outline: "none",
              }}
            />
          </div>

          <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "10px" }}>
            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                VAT applicable
              </label>
              <select
                value={vatInput}
                onChange={(e) => setVatInput(e.target.value === "Yes" ? "Yes" : "No")}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "var(--pma-text-input, 13px)",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                }}
              >
                <option value="No">No (exempt / outside scope)</option>
                <option value="Yes">Yes (VAT included)</option>
              </select>
            </div>

            <div>
              <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#334155", marginBottom: "4px" }}>
                Delivery %
              </label>
              <input
                type="number"
                min="0"
                max="100"
                step="1"
                value={deliveryPctInput}
                onChange={(e) => setDeliveryPctInput(e.target.value)}
                style={{
                  width: "100%",
                  boxSizing: "border-box",
                  padding: "8px 10px",
                  fontSize: "var(--pma-text-input, 13px)",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                }}
              />
            </div>
          </div>

          <p style={{ margin: 0, fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
            Categories with 0% appear under non-delivery overheads; above 0% counts toward delivery costs.
          </p>

          {hasCash !== false && (
            <CashTimingVatSection
              vatApplicable={vatInput}
              cashScheduleMode={cashScheduleMode}
              cashScheduleConfig={cashScheduleConfig}
              effectiveVatPctInput={effectiveVatPctInput}
              fyStartYm={fyStartYm}
              onChangeMode={setCashScheduleMode}
              onChangeConfig={setCashScheduleConfig}
              onChangeEffectiveVatPct={setEffectiveVatPctInput}
            />
          )}

          {error && (
            <div style={{ padding: "8px 10px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "var(--pma-text-sm, 12px)" }}>
              {error}
            </div>
          )}

          <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", marginTop: "4px" }}>
            <button
              type="button"
              disabled={saving}
              onClick={() => onClose?.()}
              style={{
                padding: "7px 14px",
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                color: "#334155",
                cursor: saving ? "not-allowed" : "pointer",
              }}
            >
              Cancel
            </button>
            <button
              type="submit"
              disabled={saving}
              style={{
                padding: "7px 16px",
                background: saving ? "#94a3b8" : "#0047AB",
                border: "none",
                borderRadius: "6px",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                color: "#ffffff",
                cursor: saving ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {saving && <Spinner size={12} color="#ffffff" />}
              <span>{saving ? "Saving..." : "Save changes"}</span>
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
