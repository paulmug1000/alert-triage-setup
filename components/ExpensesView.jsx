import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaExpensesTableSkeleton } from "./Skeleton";
import CellNoteIndicator from "./CellNoteIndicator";
import EditClientSelector from "./EditClientSelector";
import DeepDivePopover from "./portal/DeepDivePopover";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import ImportExpensesSpreadsheetModal from "./expenses/ImportExpensesSpreadsheetModal";
import {
  parseMoney,
  buildExpenseCategoryDeepDiveData,
  buildDeepDiveData,
  DeepDiveEngine,
  buildPmaExpensesOutgoingsAdapter,
} from "../services/deepDiveHelper";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { resolveSpreadsheetKeyAction, findNextGridCoordinate, scrollGridCellIntoView } from "../utils/spreadsheetNav";
import { evaluatePmaExpenseFyRelevance, normalizeOutgoingMatchName } from "../utils/outgoingFyVisibilityHelpers";

const getExpRowKey = (e) => (e?.outgoingItemUuid ? `uuid:${e.outgoingItemUuid}` : `row:${e?.sheetRow}`);

const normalizeExpensesPayload = (payload) => {
  if (!payload || typeof payload !== "object") return payload;
  const fyConfigs = Array.isArray(payload.fyConfigs)
    ? payload.fyConfigs.map((fy, fyIdx) => ({
        ...fy,
        monthCols: Array.isArray(fy?.monthCols)
          ? fy.monthCols.map((m, mIdx) => ({
              ...m,
              colLetter: m?.colLetter || m?.isoMonth || `m_${fyIdx}_${mIdx}`,
            }))
          : fy?.monthCols,
      }))
    : payload.fyConfigs;
  const fyById = new Map((fyConfigs || []).map((fy) => [fy?.id, fy]));
  const expenses = Array.isArray(payload.expenses)
    ? payload.expenses.map((exp) => {
        if (!exp?.fyData || typeof exp.fyData !== "object") return exp;
        const nextFyData = {};
        for (const [fyId, fyEntry] of Object.entries(exp.fyData)) {
          const cfgMonths = fyById.get(fyId)?.monthCols || [];
          nextFyData[fyId] = fyEntry && typeof fyEntry === "object" && Array.isArray(fyEntry.months)
            ? {
                ...fyEntry,
                months: fyEntry.months.map((m, mIdx) => ({
                  ...m,
                  colLetter: m?.colLetter || cfgMonths[mIdx]?.colLetter || m?.isoMonth || `m_${fyId}_${mIdx}`,
                })),
              }
            : fyEntry;
        }
        return { ...exp, fyData: nextFyData };
      })
    : payload.expenses;
  return { ...payload, fyConfigs, expenses };
};

const parseNum = (val) => {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
};

const detectCurrencySymbol = (data) => {
  const expenses = data?.expenses || [];
  for (const exp of expenses) {
    for (const fyEntry of Object.values(exp?.fyData || {})) {
      for (const m of fyEntry?.months || []) {
        const s = String(m?.value || "").trim();
        if (s.startsWith("$") || s.startsWith("-$") || s.startsWith("($")) return "$";
        if (s.startsWith("€") || s.startsWith("-€") || s.startsWith("(€")) return "€";
        if (s.startsWith("£") || s.startsWith("-£") || s.startsWith("(£")) return "£";
      }
    }
  }
  return "£";
};

const detectThousandsSeparator = (data, currencySymbol = "£") => {
  const expenses = data?.expenses || [];
  for (const exp of expenses) {
    for (const fyEntry of Object.values(exp?.fyData || {})) {
      for (const m of fyEntry?.months || []) {
        const s = String(m?.value || "").trim();
        if (/\d\.\d{3}(?:,\d{1,2})?\)?$/.test(s)) return ".";
        if (/\d,\d{3}(?:\.\d{1,2})?\)?$/.test(s)) return ",";
      }
    }
  }
  return currencySymbol === "€" ? "." : ",";
};

const normalizeTxnCategoryName = (s) =>
  String(s || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .trim()
    .toLowerCase();

const formatCurrency = (val, currencySymbol = "£") => {
  const sym = currencySymbol || "£";
  if (val === null || val === undefined || val === "") return `${sym}0`;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-" || s === "—") return `${sym}0`;
  if (/^-?[£$€]/.test(s) || /^\([£$€]/.test(s)) return s;
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  const rounded = Math.round(num);
  if (rounded < 0) return `-${sym}` + Math.abs(rounded).toLocaleString("en-GB");
  return sym + rounded.toLocaleString("en-GB");
};

const formatMoneyRounded = (num, currencySymbol = "£") => {
  const sym = currencySymbol || "£";
  const rounded = Math.round(Number(num) || 0);
  if (rounded < 0) return `-${sym}` + Math.abs(rounded).toLocaleString("en-GB");
  return sym + rounded.toLocaleString("en-GB");
};

const formatCompactMonthHeader = (label) => {
  const s = String(label || "").trim();
  const m = s.match(/^([A-Za-z]{3})[a-z]*[\s\-]+20(\d{2})$/);
  if (m) return `${m[1]} ${m[2]}`;
  return s;
};

export const normalizeExpenseCategoryName = (name) =>
  String(name || "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");

const RECH_PROTOTYPE_KEYS_ = new Set(["__proto__", "constructor", "prototype"]);

const round2ExpHelper_ = (n) => {
  const v = Number(n);
  return Number.isFinite(v) ? Math.round(v * 100) / 100 : 0;
};

function allocateRechargedDeductionLocal_({
  items = [],
  recoveryAmount = 0,
  mode = "proportional",
  targetKey = "",
} = {}) {
  const cleanRecovery = Math.max(0, round2ExpHelper_(recoveryAmount));
  const safeItems = (Array.isArray(items) ? items : [])
    .map((it, idx) => {
      if (!it || typeof it !== "object") return null;
      const key = String(it.key ?? it.name ?? "");
      if (!key || RECH_PROTOTYPE_KEYS_.has(key)) return null;
      const name = String(it.name ?? key);
      const grossAmount = round2ExpHelper_(it.grossAmount);
      return {
        key,
        name,
        grossAmount,
        isEligible: Boolean(it.isEligible),
        idx,
      };
    })
    .filter(Boolean);

  const deductionByKey = {};
  const netByKey = {};
  for (const it of safeItems) {
    deductionByKey[it.key] = 0;
    netByKey[it.key] = it.grossAmount;
  }

  const positiveEligible = safeItems.filter((it) => it.isEligible && it.grossAmount > 0.005);
  const eligibleGrossTotal = round2ExpHelper_(
    positiveEligible.reduce((sum, it) => sum + it.grossAmount, 0)
  );

  if (cleanRecovery <= 0.005 || positiveEligible.length === 0) {
    return {
      deductionByKey,
      netByKey,
      eligibleGrossTotal,
      appliedTotal: 0,
      unallocatedTotal: cleanRecovery,
      effectiveMode: mode === "single" ? "single" : "proportional",
      effectiveTargetKey: "",
    };
  }

  const effectiveMode =
    positiveEligible.length === 1 ? "single" : mode === "single" ? "single" : "proportional";

  if (effectiveMode === "single") {
    const normTarget = normalizeExpenseCategoryName(targetKey);
    let target =
      positiveEligible.find((it) => it.key === targetKey) ||
      (normTarget
        ? positiveEligible.find((it) => normalizeExpenseCategoryName(it.name) === normTarget)
        : null);
    if (!target) {
      target = [...positiveEligible].sort(
        (a, b) => b.grossAmount - a.grossAmount || a.idx - b.idx
      )[0];
    }
    const applied = round2ExpHelper_(Math.min(target.grossAmount, cleanRecovery));
    deductionByKey[target.key] = applied;
    netByKey[target.key] = round2ExpHelper_(target.grossAmount - applied);
    return {
      deductionByKey,
      netByKey,
      eligibleGrossTotal,
      appliedTotal: applied,
      unallocatedTotal: round2ExpHelper_(Math.max(0, cleanRecovery - applied)),
      effectiveMode,
      effectiveTargetKey: target.key,
    };
  }

  const targetDeduction = round2ExpHelper_(Math.min(cleanRecovery, eligibleGrossTotal));
  const targetCents = Math.round(targetDeduction * 100);
  const rows = positiveEligible.map((it) => {
    const capCents = Math.round(it.grossAmount * 100);
    const exactCents =
      eligibleGrossTotal > 0 ? ((targetDeduction * it.grossAmount) / eligibleGrossTotal) * 100 : 0;
    const floorCents = Math.min(capCents, Math.floor(exactCents));
    return {
      it,
      capCents,
      cents: floorCents,
      frac: exactCents - floorCents,
    };
  });

  let rem = targetCents - rows.reduce((sum, r) => sum + r.cents, 0);
  if (rem > 0) {
    const byRemainder = [...rows].sort(
      (a, b) => b.frac - a.frac || b.it.grossAmount - a.it.grossAmount || a.it.idx - b.it.idx
    );
    while (rem > 0) {
      let progressed = false;
      for (const r of byRemainder) {
        if (rem <= 0) break;
        if (r.cents < r.capCents) {
          r.cents += 1;
          rem -= 1;
          progressed = true;
        }
      }
      if (!progressed) break;
    }
  }

  for (const r of rows) {
    const ded = round2ExpHelper_(r.cents / 100);
    deductionByKey[r.it.key] = ded;
    netByKey[r.it.key] = round2ExpHelper_(r.it.grossAmount - ded);
  }

  return {
    deductionByKey,
    netByKey,
    eligibleGrossTotal,
    appliedTotal: targetDeduction,
    unallocatedTotal: round2ExpHelper_(Math.max(0, cleanRecovery - targetDeduction)),
    effectiveMode,
    effectiveTargetKey: "",
  };
}

function allocateMonthlyRechargedDeductionsLocal_({
  items = [],
  monthlyRecoveries = [],
  activeMonthIndices = null,
  mode = "proportional",
  targetKey = "",
} = {}) {
  const activeIndices = Array.isArray(activeMonthIndices)
    ? Array.from(
        new Set(
          activeMonthIndices
            .map((v) => Number(v))
            .filter((n) => Number.isInteger(n) && n >= 0 && n < 12)
        )
      ).sort((a, b) => a - b)
    : Array.from({ length: 12 }, (_, m) => m);

  const safeItems = (Array.isArray(items) ? items : [])
    .map((it, idx) => {
      if (!it || typeof it !== "object") return null;
      const key = String(it.key ?? it.name ?? "");
      if (!key || RECH_PROTOTYPE_KEYS_.has(key)) return null;
      const name = String(it.name ?? key);
      const monthlyValues = Array.from({ length: 12 }, (_, m) =>
        round2ExpHelper_(Array.isArray(it.monthlyValues) ? it.monthlyValues[m] : 0)
      );
      return {
        key,
        name,
        isEligible: Boolean(it.isEligible),
        monthlyValues,
        idx,
      };
    })
    .filter(Boolean);

  const deductionsByKeyMonth = {};
  const netByKeyMonth = {};
  for (const it of safeItems) {
    deductionsByKeyMonth[it.key] = new Array(12).fill(0);
    netByKeyMonth[it.key] = [...it.monthlyValues];
  }

  const positiveEligibleTotals = [];
  let eligibleGrossTotal = 0;
  for (const it of safeItems) {
    if (!it.isEligible) continue;
    let itemPosSum = 0;
    for (const m of activeIndices) {
      if (it.monthlyValues[m] > 0.005) itemPosSum += it.monthlyValues[m];
    }
    itemPosSum = round2ExpHelper_(itemPosSum);
    if (itemPosSum > 0.005) {
      eligibleGrossTotal = round2ExpHelper_(eligibleGrossTotal + itemPosSum);
      positiveEligibleTotals.push({ key: it.key, name: it.name, grossAmount: itemPosSum, idx: it.idx });
    }
  }

  const effectiveMode =
    positiveEligibleTotals.length === 1 ? "single" : mode === "single" ? "single" : "proportional";
  let effectiveTargetKey = "";
  if (effectiveMode === "single" && positiveEligibleTotals.length > 0) {
    const normTarget = normalizeExpenseCategoryName(targetKey);
    const matched =
      positiveEligibleTotals.find((it) => it.key === targetKey) ||
      (normTarget
        ? positiveEligibleTotals.find((it) => normalizeExpenseCategoryName(it.name) === normTarget)
        : null) ||
      [...positiveEligibleTotals].sort(
        (a, b) => b.grossAmount - a.grossAmount || a.idx - b.idx
      )[0];
    effectiveTargetKey = matched.key;
  }

  const rawSum = activeIndices.reduce((s, m) => s + (Number(monthlyRecoveries?.[m]) || 0), 0);
  const requestedTotal = Math.max(0, round2ExpHelper_(rawSum));

  if (requestedTotal <= 0.005 || positiveEligibleTotals.length === 0 || activeIndices.length === 0) {
    return {
      deductionsByKeyMonth,
      netByKeyMonth,
      requestedTotal,
      appliedTotal: 0,
      unallocatedTotal: requestedTotal,
      eligibleGrossTotal,
      usedTimingLagCarryover: false,
      effectiveMode,
      effectiveTargetKey,
    };
  }

  const posMonthSum = activeIndices.reduce(
    (s, m) => s + Math.max(0, Number(monthlyRecoveries?.[m]) || 0),
    0
  );
  const scale = posMonthSum > requestedTotal + 0.005 ? requestedTotal / posMonthSum : 1;

  let pass1Applied = 0;
  for (const m of activeIndices) {
    const mRec = round2ExpHelper_(Math.max(0, Number(monthlyRecoveries?.[m]) || 0) * scale);
    if (mRec <= 0.005) continue;
    const monthAlloc = allocateRechargedDeductionLocal_({
      items: safeItems.map((it) => ({
        key: it.key,
        name: it.name,
        grossAmount: netByKeyMonth[it.key][m],
        isEligible:
          it.isEligible && (effectiveMode !== "single" || it.key === effectiveTargetKey),
      })),
      recoveryAmount: mRec,
      mode: effectiveMode,
      targetKey: effectiveTargetKey,
    });
    for (const it of safeItems) {
      const ded = monthAlloc.deductionByKey[it.key] || 0;
      if (ded > 0) {
        deductionsByKeyMonth[it.key][m] = round2ExpHelper_(deductionsByKeyMonth[it.key][m] + ded);
        netByKeyMonth[it.key][m] = round2ExpHelper_(netByKeyMonth[it.key][m] - ded);
        pass1Applied = round2ExpHelper_(pass1Applied + ded);
      }
    }
  }

  let pass2Applied = 0;
  const carryover = round2ExpHelper_(Math.max(0, requestedTotal - pass1Applied));
  if (activeIndices.length > 1 && carryover > 0.005) {
    const flatCells = [];
    for (const it of safeItems) {
      if (!it.isEligible) continue;
      if (effectiveMode === "single" && it.key !== effectiveTargetKey) continue;
      for (const m of activeIndices) {
        const remVal = netByKeyMonth[it.key][m];
        if (remVal > 0.005) {
          flatCells.push({
            key: `${it.key}::${m}`,
            itemKey: it.key,
            m,
            name: it.name,
            grossAmount: remVal,
            isEligible: true,
          });
        }
      }
    }
    if (flatCells.length > 0) {
      const pass2Alloc = allocateRechargedDeductionLocal_({
        items: flatCells,
        recoveryAmount: carryover,
        mode: "proportional",
      });
      for (const cell of flatCells) {
        const ded = pass2Alloc.deductionByKey[cell.key] || 0;
        if (ded > 0) {
          deductionsByKeyMonth[cell.itemKey][cell.m] = round2ExpHelper_(
            deductionsByKeyMonth[cell.itemKey][cell.m] + ded
          );
          netByKeyMonth[cell.itemKey][cell.m] = round2ExpHelper_(
            netByKeyMonth[cell.itemKey][cell.m] - ded
          );
          pass2Applied = round2ExpHelper_(pass2Applied + ded);
        }
      }
    }
  }

  const appliedTotal = round2ExpHelper_(pass1Applied + pass2Applied);
  const unallocatedTotal = round2ExpHelper_(Math.max(0, requestedTotal - appliedTotal));

  return {
    deductionsByKeyMonth,
    netByKeyMonth,
    requestedTotal,
    appliedTotal,
    unallocatedTotal,
    eligibleGrossTotal,
    usedTimingLagCarryover: pass2Applied > 0.005,
    effectiveMode,
    effectiveTargetKey,
  };
}

export function extractSourceRechargedRecovery({
  expensesData,
  sourceMode = "month",
  sourceFyIdx = 0,
  sourceMonthIdx = 0,
  targetMonthIndices = null,
  categoryScope = "all",
} = {}) {
  const allExpenses = Array.isArray(expensesData?.expenses) ? expensesData.expenses : [];
  const srcFy = expensesData?.fyConfigs?.[sourceFyIdx] || null;
  const row225 = allExpenses.find(
    (e) =>
      Number(e?.sheetRow) === 225 ||
      /^recharged expenses\s*\(forecast\)$/i.test(String(e?.category || "").trim())
  );
  const row226 = allExpenses.find(
    (e) =>
      Number(e?.sheetRow) === 226 ||
      /^recharged expenses recovery$/i.test(String(e?.category || "").trim())
  );
  const rechargedSection =
    expensesData?.useGpMethod === false
      ? "all"
      : (row226
            ? Boolean(row226.isDelivery) || parseNum(row226.deliveryPct) > 0
            : expensesData?.rechargedDeliveryPct !== 0)
        ? "delivery"
        : "non-delivery";
  const sectionLabel =
    rechargedSection === "delivery"
      ? "delivery"
      : rechargedSection === "non-delivery"
        ? "non-delivery"
        : "expense";
  const scopeApplies =
    rechargedSection === "all" || categoryScope === "all" || categoryScope === rechargedSection;

  const monthlyRecoveries = new Array(12).fill(0);
  let recoveryAmount = 0;

  if (srcFy && (row225 || row226)) {
    if (sourceMode === "month") {
      const r225 = parseNum(row225?.fyData?.[srcFy.id]?.months?.[sourceMonthIdx]?.value);
      const r226 = parseNum(row226?.fyData?.[srcFy.id]?.months?.[sourceMonthIdx]?.value);
      recoveryAmount = Math.max(0, round2ExpHelper_(-(r225 + r226)));
      if (Number.isInteger(sourceMonthIdx) && sourceMonthIdx >= 0 && sourceMonthIdx < 12) {
        monthlyRecoveries[sourceMonthIdx] = recoveryAmount;
      }
    } else if (sourceMode === "fy") {
      const mCount = Array.isArray(srcFy.monthCols) ? srcFy.monthCols.length : 12;
      const activeIndices =
        Array.isArray(targetMonthIndices) && targetMonthIndices.length > 0
          ? targetMonthIndices
          : Array.from({ length: mCount }, (_, i) => i);
      let sum = 0;
      for (const mIdx of activeIndices) {
        if (!Number.isInteger(mIdx) || mIdx < 0 || mIdx >= 12) continue;
        const r225 = parseNum(row225?.fyData?.[srcFy.id]?.months?.[mIdx]?.value);
        const r226 = parseNum(row226?.fyData?.[srcFy.id]?.months?.[mIdx]?.value);
        const netRec = round2ExpHelper_(-(r225 + r226));
        monthlyRecoveries[mIdx] = netRec;
        sum += netRec;
      }
      recoveryAmount = Math.max(0, round2ExpHelper_(sum));
    }
  }

  return {
    hasRecovery: Boolean(scopeApplies && recoveryAmount > 0.005),
    recoveryAmount,
    monthlyRecoveries,
    rechargedSection,
    sectionLabel,
    scopeApplies,
  };
}

/**
 * Pure planner for column, full-FY, and Budget expense copies.
 * Always skips Auto system rows and reconciled (locked) months, and NEVER copies notes.
 */
export function computeBulkCopyPlan({
  expensesData,
  budgetExpensesData = null,
  sourceMode = "month", // "month" | "fy" | "budget"
  sourceFyIdx = 0,
  sourceMonthIdx = 0,
  targetFyIdx = 0,
  targetMonthIndices = [],
  categoryScope = "all", // "all" | "delivery" | "non-delivery"
  overwriteMode = "overwrite", // "overwrite" | "zero-only"
  currencySymbol = "£",
  overrideValuesByRow = null, // optional Map/object of sheetRow -> numeric/formatted value for snapshot paste
  createMissingCategories = false,
  newCategoryVatMap = null,
  deductRecharged = false,
  rechargedMode = "proportional",
  rechargedTargetKey = "",
}) {
  const targetFy = expensesData?.fyConfigs?.[targetFyIdx] || null;
  const allExpenses = Array.isArray(expensesData?.expenses) ? expensesData.expenses : [];
  const rowKeyForExp = (e) => (e?.outgoingItemUuid ? `uuid:${e.outgoingItemUuid}` : `row:${e?.sheetRow}`);
  const allEditableRows = allExpenses.filter(
    (e) =>
      e.isPopulated &&
      !e.isSystemRow &&
      ((e.sheetRow >= 126 && e.sheetRow <= 224) || (e.sheetRow == null && Boolean(e.outgoingItemUuid)))
  );

  const occupiedRowNums = new Set();
  allExpenses.forEach((e) => {
    if (
      Number.isInteger(e?.sheetRow) &&
      e.sheetRow >= 126 &&
      e.sheetRow <= 224 &&
      (e.isSystemRow || String(e.category || "").trim() !== "")
    ) {
      occupiedRowNums.add(e.sheetRow);
    }
  });
  const availableEmptySlots = Math.max(0, 99 - occupiedRowNums.size);

  if (!targetFy || !Array.isArray(targetFy.monthCols)) {
    return {
      changes: [],
      changedCount: 0,
      overwrittenNonZeroCount: 0,
      targetMonthCount: 0,
      affectedCategoryCount: 0,
      projectedFyTotal: 0,
      matchedCategoryCount: 0,
      totalScopedCategories: 0,
      selectedCurrentTotal: 0,
      selectedSourceTotal: 0,
      unmatchedExpenseNames: [],
      budgetOnlyNames: [],
      unnamedBudgetRowCount: 0,
      unnamedBudgetTotal: 0,
      unnamedBudgetRows: [],
      availableEmptySlots,
      budgetOnlyItems: [],
      budgetOnlyTotal: 0,
      categoriesToCreate: [],
      categoriesToCreateTotal: 0,
      categoriesToCreateCellCount: 0,
      skippedBudgetOnlyItems: [],
      skippedBudgetOnlyTotal: 0,
      missingSlotsShortfall: 0,
      budgetFullSelectedTotal: 0,
      rechargedInfo: null,
    };
  }

  const scopedRows = allEditableRows.filter((exp) => {
    if (categoryScope === "delivery") return Boolean(exp.isDelivery);
    if (categoryScope === "non-delivery") return !exp.isDelivery;
    return true;
  });

  const unlockedTargetMonths = [...new Set(targetMonthIndices)]
    .filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < targetFy.monthCols.length)
    .sort((a, b) => a - b)
    .filter((idx) => !targetFy.monthCols[idx]?.isReconciled);

  const srcFy = expensesData?.fyConfigs?.[sourceFyIdx] || null;

  // Build Budget lookups if copying from Budget
  const budgetItems = Array.isArray(budgetExpensesData?.expenses) ? budgetExpensesData.expenses : [];
  const budgetByNormAndDel = new Map();
  const budgetByNorm = new Map();
  const budgetIsoMapList = budgetItems.map((bItem) => {
    const byIso = new Map();
    Object.values(bItem.fyData || {}).forEach((fyEntry) => {
      (fyEntry?.months || []).forEach((m) => {
        if (m?.isoMonth) {
          byIso.set(m.isoMonth, typeof m.amount === "number" ? m.amount : parseNum(m.value));
        }
      });
    });
    return byIso;
  });

  if (sourceMode === "budget") {
    budgetItems.forEach((bItem, bIdx) => {
      const norm = normalizeExpenseCategoryName(bItem.category);
      if (!norm) return;
      const delKey = `${norm}__${bItem.isDelivery ? "1" : "0"}`;
      if (!budgetByNormAndDel.has(delKey)) budgetByNormAndDel.set(delKey, []);
      budgetByNormAndDel.get(delKey).push({ bItem, bIdx });
      if (!budgetByNorm.has(norm)) budgetByNorm.set(norm, []);
      budgetByNorm.get(norm).push({ bItem, bIdx });
    });
  }

  const getBudgetMonthAmount = (bEntry, targetMonth, mIdx) => {
    const iso = targetMonth?.isoMonth;
    if (iso && budgetIsoMapList[bEntry.bIdx]?.has(iso)) {
      return budgetIsoMapList[bEntry.bIdx].get(iso) || 0;
    }
    const fallbackMonth = bEntry.bItem?.fyData?.[targetFy.id]?.months?.[mIdx];
    if (!fallbackMonth) return 0;
    return typeof fallbackMonth.amount === "number" ? fallbackMonth.amount : parseNum(fallbackMonth.value);
  };

  const matchedBudgetIndices = new Set();
  const unmatchedExpenseNames = [];
  let matchedCategoryCount = 0;

  const rowBudgetMatches = new Map();
  if (sourceMode === "budget") {
    // Pass 1: exact (normalised category name, delivery classification) match
    const unmatchedPass1 = [];
    scopedRows.forEach((exp) => {
      const norm = normalizeExpenseCategoryName(exp.category);
      const exactKey = `${norm}__${exp.isDelivery ? "1" : "0"}`;
      const exactMatches = (budgetByNormAndDel.get(exactKey) || []).filter(
        (m) => !matchedBudgetIndices.has(m.bIdx)
      );
      if (exactMatches.length > 0) {
        matchedCategoryCount++;
        exactMatches.forEach((m) => matchedBudgetIndices.add(m.bIdx));
        rowBudgetMatches.set(rowKeyForExp(exp), exactMatches);
      } else {
        unmatchedPass1.push(exp);
      }
    });

    // Pass 2: fallback on normalised category name across remaining unclaimed Budget lines
    unmatchedPass1.forEach((exp) => {
      const norm = normalizeExpenseCategoryName(exp.category);
      const fallbackMatches = (budgetByNorm.get(norm) || []).filter(
        (m) => !matchedBudgetIndices.has(m.bIdx)
      );
      if (fallbackMatches.length > 0) {
        matchedCategoryCount++;
        fallbackMatches.forEach((m) => matchedBudgetIndices.add(m.bIdx));
        rowBudgetMatches.set(rowKeyForExp(exp), fallbackMatches);
      } else {
        unmatchedExpenseNames.push(exp.category);
      }
    });
  }

  const allExistingNormSet = new Set(allEditableRows.map((e) => normalizeExpenseCategoryName(e.category)));
  const budgetOnlyItems = [];
  const budgetOnlyNames = [];
  const unnamedBudgetRows = [];
  let unnamedBudgetTotal = 0;
  if (sourceMode === "budget") {
    const budgetOnlyGroupMap = new Map();
    budgetItems.forEach((bItem, bIdx) => {
      if (matchedBudgetIndices.has(bIdx)) return;
      if (categoryScope === "delivery" && !bItem.isDelivery) return;
      if (categoryScope === "non-delivery" && bItem.isDelivery) return;
      const norm = normalizeExpenseCategoryName(bItem.category);
      if (!norm) return;
      if (categoryScope !== "all" && allExistingNormSet.has(norm)) return;
      const groupKey = `${norm}__${bItem.isDelivery ? "1" : "0"}`;
      if (!budgetOnlyGroupMap.has(groupKey)) {
        const pctNum = parseFloat(String(bItem.deliveryPct ?? (bItem.isDelivery ? "100%" : "0%")).replace(/%/g, "").trim());
        const normalizedDelPct = Number.isFinite(pctNum)
          ? `${Math.max(0, Math.min(100, pctNum))}%`
          : (bItem.isDelivery ? "100%" : "0%");
        budgetOnlyGroupMap.set(groupKey, {
          key: groupKey,
          category: String(bItem.category || "").trim(),
          isDelivery: Boolean(bItem.isDelivery),
          deliveryPct: normalizedDelPct,
          entries: [],
        });
      }
      budgetOnlyGroupMap.get(groupKey).entries.push({ bItem, bIdx });
    });

    budgetOnlyGroupMap.forEach((group) => {
      let hasNonZeroInTargets = false;
      let groupTotal = 0;
      const monthlyEntries = [];
      const monthlyAmounts = {};
      const touchedMonthIndices = [];

      unlockedTargetMonths.forEach((mIdx) => {
        const tm = targetFy.monthCols[mIdx];
        if (!tm) return;
        const rawSum = group.entries.reduce((sum, entry) => sum + getBudgetMonthAmount(entry, tm, mIdx), 0);
        if (Math.abs(rawSum) > 0.005) hasNonZeroInTargets = true;
        const roundedAmt = Math.round(rawSum);
        if (roundedAmt !== 0) {
          const formatted = formatMoneyRounded(roundedAmt, currencySymbol);
          monthlyEntries.push({
            colLetter: tm.colLetter,
            ...(tm.isoMonth ? { monthKey: tm.isoMonth } : {}),
            value: formatted,
          });
          monthlyAmounts[tm.colLetter] = formatted;
          groupTotal += roundedAmt;
          touchedMonthIndices.push(mIdx);
        }
      });

      if (hasNonZeroInTargets && monthlyEntries.length > 0) {
        const vat = newCategoryVatMap && newCategoryVatMap[group.key] === "Yes" ? "Yes" : "No";
        budgetOnlyItems.push({
          key: group.key,
          category: group.category,
          isDelivery: group.isDelivery,
          deliveryPct: group.deliveryPct,
          vat,
          total: groupTotal,
          changedMonthCount: monthlyEntries.length,
          touchedMonthIndices,
          monthlyEntries,
          monthlyAmounts,
        });
        budgetOnlyNames.push(group.category);
      }
    });

    const rawUnnamed = Array.isArray(budgetExpensesData?.unnamedExpenses) ? budgetExpensesData.unnamedExpenses : [];
    for (const u of rawUnnamed) {
      if (!u || typeof u !== "object") continue;
      if (categoryScope === "delivery" && !u.isDelivery) continue;
      if (categoryScope === "non-delivery" && u.isDelivery) continue;
      const byIso = new Map();
      Object.values(u.fyData || {}).forEach((fyEntry) => {
        (fyEntry?.months || []).forEach((m) => {
          if (m?.isoMonth) {
            byIso.set(m.isoMonth, typeof m.amount === "number" ? m.amount : parseNum(m.value));
          }
        });
      });
      let rowTotal = 0;
      let hasNonZeroInTargets = false;
      for (const mIdx of unlockedTargetMonths) {
        const tm = targetFy.monthCols[mIdx];
        const iso = tm?.isoMonth;
        let amt = 0;
        if (iso && byIso.has(iso)) {
          amt = byIso.get(iso) || 0;
        } else {
          const fb = u.fyData?.[targetFy.id]?.months?.[mIdx];
          amt = fb ? (typeof fb.amount === "number" ? fb.amount : parseNum(fb.value)) : 0;
        }
        rowTotal += amt;
        if (Math.abs(amt) > 0.005) hasNonZeroInTargets = true;
      }
      if (hasNonZeroInTargets) {
        const roundedRowTotal = Math.round(rowTotal * 100) / 100;
        unnamedBudgetTotal += roundedRowTotal;
        unnamedBudgetRows.push({
          ...(Number.isInteger(u.sheetRow) ? { sheetRow: u.sheetRow } : {}),
          isDelivery: Boolean(u.isDelivery),
          deliveryPct: u.deliveryPct || "0%",
          total: roundedRowTotal,
        });
      }
    }
    unnamedBudgetTotal = Math.round(unnamedBudgetTotal * 100) / 100;
  }

  const budgetOnlyTotal = budgetOnlyItems.reduce((sum, it) => sum + it.total, 0);
  const categoriesToCreate = sourceMode === "budget" && createMissingCategories
    ? budgetOnlyItems.slice(0, availableEmptySlots)
    : [];
  const skippedBudgetOnlyItems = sourceMode === "budget" && createMissingCategories
    ? budgetOnlyItems.slice(availableEmptySlots)
    : budgetOnlyItems;
  const missingSlotsShortfall = sourceMode === "budget" && createMissingCategories
    ? Math.max(0, budgetOnlyItems.length - availableEmptySlots)
    : 0;
  const categoriesToCreateTotal = categoriesToCreate.reduce((sum, it) => sum + it.total, 0);
  const skippedBudgetOnlyTotal = skippedBudgetOnlyItems.reduce((sum, it) => sum + it.total, 0);
  const categoriesToCreateCellCount = categoriesToCreate.reduce((sum, it) => sum + it.changedMonthCount, 0);

  let rechargedInfo = null;
  const singleMonthDeductionByKey = {};
  let fyDeductionsByKeyMonth = {};

  if ((sourceMode === "month" && !overrideValuesByRow) || sourceMode === "fy") {
    const extracted = extractSourceRechargedRecovery({
      expensesData,
      sourceMode,
      sourceFyIdx,
      sourceMonthIdx,
      targetMonthIndices: unlockedTargetMonths,
      categoryScope,
    });
    const matchesRechSection = (exp) =>
      extracted.rechargedSection === "all"
        ? true
        : extracted.rechargedSection === "non-delivery"
          ? !exp.isDelivery
          : Boolean(exp.isDelivery);

    if (extracted.hasRecovery) {
      if (sourceMode === "month") {
        const eligibleCategories = scopedRows
          .filter(matchesRechSection)
          .map((exp) => {
            const key = rowKeyForExp(exp);
            const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[sourceMonthIdx] : null;
            const grossTotal = Math.max(0, round2ExpHelper_(parseNum(srcCell?.value)));
            return { key, category: exp.category, name: exp.category, grossTotal };
          })
          .filter((c) => c.grossTotal > 0.005)
          .sort((a, b) => b.grossTotal - a.grossTotal);

        const alloc = allocateRechargedDeductionLocal_({
          items: scopedRows.map((exp) => {
            const key = rowKeyForExp(exp);
            const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[sourceMonthIdx] : null;
            return {
              key,
              name: exp.category,
              grossAmount: parseNum(srcCell?.value),
              isEligible: matchesRechSection(exp),
            };
          }),
          recoveryAmount: extracted.recoveryAmount,
          mode: rechargedMode,
          targetKey: rechargedTargetKey,
        });
        if (deductRecharged) {
          Object.assign(singleMonthDeductionByKey, alloc.deductionByKey);
        }
        rechargedInfo = {
          hasRecovery: true,
          isSingleMonthSource: true,
          sourceLabel: srcFy?.monthCols?.[sourceMonthIdx]?.label || "selected month",
          recoveryAmount: extracted.recoveryAmount,
          rechargedSection: extracted.rechargedSection,
          sectionLabel: extracted.sectionLabel,
          grossEligibleTotal: alloc.eligibleGrossTotal,
          appliedTotal: alloc.appliedTotal,
          netEligibleTotal: round2ExpHelper_(Math.max(0, alloc.eligibleGrossTotal - alloc.appliedTotal)),
          unallocatedTotal: alloc.unallocatedTotal,
          usedTimingLagCarryover: false,
          eligibleCategories,
          effectiveMode: alloc.effectiveMode,
          effectiveTargetKey: alloc.effectiveTargetKey,
        };
      } else {
        const eligibleCategories = scopedRows
          .filter(matchesRechSection)
          .map((exp) => {
            const key = rowKeyForExp(exp);
            const grossTotal = round2ExpHelper_(
              unlockedTargetMonths.reduce((sum, mIdx) => {
                const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[mIdx] : null;
                return sum + Math.max(0, parseNum(srcCell?.value));
              }, 0)
            );
            return { key, category: exp.category, name: exp.category, grossTotal };
          })
          .filter((c) => c.grossTotal > 0.005)
          .sort((a, b) => b.grossTotal - a.grossTotal);

        const alloc = allocateMonthlyRechargedDeductionsLocal_({
          items: scopedRows.map((exp) => ({
            key: rowKeyForExp(exp),
            name: exp.category,
            isEligible: matchesRechSection(exp),
            monthlyValues: Array.from({ length: 12 }, (_, mIdx) => {
              const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[mIdx] : null;
              return parseNum(srcCell?.value);
            }),
          })),
          monthlyRecoveries: extracted.monthlyRecoveries,
          activeMonthIndices: unlockedTargetMonths,
          mode: rechargedMode,
          targetKey: rechargedTargetKey,
        });
        if (deductRecharged) {
          fyDeductionsByKeyMonth = alloc.deductionsByKeyMonth;
        }
        rechargedInfo = {
          hasRecovery: true,
          isSingleMonthSource: false,
          sourceLabel: srcFy?.label || "source year",
          recoveryAmount: extracted.recoveryAmount,
          rechargedSection: extracted.rechargedSection,
          sectionLabel: extracted.sectionLabel,
          grossEligibleTotal: alloc.eligibleGrossTotal,
          appliedTotal: alloc.appliedTotal,
          netEligibleTotal: round2ExpHelper_(Math.max(0, alloc.eligibleGrossTotal - alloc.appliedTotal)),
          unallocatedTotal: alloc.unallocatedTotal,
          usedTimingLagCarryover: alloc.usedTimingLagCarryover,
          eligibleCategories,
          effectiveMode: alloc.effectiveMode,
          effectiveTargetKey: alloc.effectiveTargetKey,
        };
      }
    }
  }

  const changes = [];
  const changedCellValueMap = new Map();
  const affectedRows = new Set();
  const touchedMonths = new Set();
  let overwrittenNonZeroCount = 0;
  let selectedCurrentTotal = 0;
  let selectedSourceTotal = 0;
  let budgetMatchedRawTotal = 0;

  scopedRows.forEach((exp) => {
    const expRowKey = rowKeyForExp(exp);
    if (sourceMode === "budget" && !rowBudgetMatches.has(expRowKey)) {
      return;
    }

    unlockedTargetMonths.forEach((mIdx) => {
      const targetMonth = targetFy.monthCols[mIdx];
      if (!targetMonth) return;

      const currentCell = exp.fyData?.[targetFy.id]?.months?.[mIdx];
      const oldFormatted = currentCell?.value || formatMoneyRounded(0, currencySymbol);
      const oldNum = parseNum(oldFormatted);

      let srcNum = 0;
      if (sourceMode === "month") {
        if (overrideValuesByRow && Object.prototype.hasOwnProperty.call(overrideValuesByRow, expRowKey)) {
          srcNum = parseNum(overrideValuesByRow[expRowKey]);
        } else if (
          overrideValuesByRow &&
          exp.sheetRow != null &&
          Object.prototype.hasOwnProperty.call(overrideValuesByRow, exp.sheetRow)
        ) {
          srcNum = parseNum(overrideValuesByRow[exp.sheetRow]);
        } else {
          const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[sourceMonthIdx] : null;
          srcNum = parseNum(srcCell?.value);
          const ded = singleMonthDeductionByKey[expRowKey] || 0;
          if (deductRecharged && ded > 0) {
            srcNum = Math.max(0, round2ExpHelper_(srcNum - ded));
          }
        }
      } else if (sourceMode === "fy") {
        const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[mIdx] : null;
        srcNum = parseNum(srcCell?.value);
        const ded = fyDeductionsByKeyMonth[expRowKey]?.[mIdx] || 0;
        if (deductRecharged && ded > 0) {
          srcNum = Math.max(0, round2ExpHelper_(srcNum - ded));
        }
      } else if (sourceMode === "budget") {
        const matches = rowBudgetMatches.get(expRowKey) || [];
        srcNum = matches.reduce((sum, entry) => sum + getBudgetMonthAmount(entry, targetMonth, mIdx), 0);
      }

      const nextFormatted = formatMoneyRounded(srcNum, currencySymbol);
      const nextRoundedNum = Math.round(srcNum);
      if (sourceMode === "budget") {
        budgetMatchedRawTotal += nextRoundedNum;
      }
      const isSkippedZeroOnly = overwriteMode === "zero-only" && oldNum !== 0;

      selectedCurrentTotal += oldNum;
      selectedSourceTotal += isSkippedZeroOnly ? oldNum : nextRoundedNum;

      if (isSkippedZeroOnly) {
        return;
      }

      if (Math.abs(nextRoundedNum - oldNum) < 0.005) {
        return;
      }

      if (oldNum !== 0) {
        overwrittenNonZeroCount++;
      }

      changes.push({
        sheetRow: exp.sheetRow ?? null,
        outgoingItemUuid: exp.outgoingItemUuid || null,
        colLetter: targetMonth.colLetter,
        fyId: targetFy.id,
        value: nextFormatted,
      });
      changedCellValueMap.set(`${expRowKey}_${mIdx}`, nextRoundedNum);
      affectedRows.add(expRowKey);
      touchedMonths.add(mIdx);
    });
  });

  if (sourceMode === "budget" && createMissingCategories && categoriesToCreate.length > 0) {
    selectedSourceTotal += categoriesToCreateTotal;
    categoriesToCreate.forEach((item) => {
      item.touchedMonthIndices.forEach((mIdx) => touchedMonths.add(mIdx));
    });
  }

  // Compute projected FY total across all populated editable categories after applying changes
  let projectedFyTotal = 0;
  allEditableRows.forEach((exp) => {
    const expRowKey = rowKeyForExp(exp);
    const months = exp.fyData?.[targetFy.id]?.months || [];
    months.forEach((m, mIdx) => {
      const key = `${expRowKey}_${mIdx}`;
      if (changedCellValueMap.has(key)) {
        projectedFyTotal += changedCellValueMap.get(key);
      } else {
        projectedFyTotal += parseNum(m?.value);
      }
    });
  });
  if (sourceMode === "budget" && createMissingCategories && categoriesToCreate.length > 0) {
    projectedFyTotal += categoriesToCreateTotal;
  }

  const budgetFullSelectedTotal =
    sourceMode === "budget"
      ? budgetMatchedRawTotal + budgetOnlyTotal + Math.round(unnamedBudgetTotal)
      : 0;

  return {
    changes,
    changedCount: changes.length,
    overwrittenNonZeroCount,
    targetMonthCount: touchedMonths.size,
    affectedCategoryCount: affectedRows.size,
    projectedFyTotal,
    matchedCategoryCount,
    totalScopedCategories: scopedRows.length,
    selectedCurrentTotal,
    selectedSourceTotal,
    unmatchedExpenseNames,
    budgetOnlyNames,
    unnamedBudgetRowCount: unnamedBudgetRows.length,
    unnamedBudgetTotal,
    unnamedBudgetRows,
    availableEmptySlots,
    budgetOnlyItems,
    budgetOnlyTotal,
    categoriesToCreate,
    categoriesToCreateTotal,
    categoriesToCreateCellCount,
    skippedBudgetOnlyItems,
    skippedBudgetOnlyTotal,
    missingSlotsShortfall,
    budgetFullSelectedTotal,
    rechargedInfo,
  };
}

export default function ExpensesView({
  allOutgoingsClients = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager"));
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);

  // Client State (synchronous initial selection from managedClient or initialClient to eliminate flash)
  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient) {
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase();
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
    }
    return null;
  });
  const [clientSearch, setClientSearch] = useState("");

  // Data State (instant initialization from memory cache if preloaded)
  const [expensesData, setExpensesData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "expenses");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState("");
  const [saveStatus, setSaveStatus] = useState("idle"); // "idle" | "saving" | "saved" | "error"
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  // FY Navigation & Filters
  const [selectedFyIdx, setSelectedFyIdx] = useState(() => expensesData?.defaultFyIndex ?? 0);
  const [searchTerm, setSearchTerm] = useState("");
  const [activeTab, setActiveTab] = useState("all"); // "all" | "delivery" | "non-delivery"
  const [showUnusedExpenses, setShowUnusedExpenses] = useState(false);
  const [optimisticFyVis, setOptimisticFyVis] = useState({}); // { [rowKey]: { [fyStartYm]: "pinned"|"hidden" } }
  const [togglingVisKey, setTogglingVisKey] = useState(null);
  const [draggingRow, setDraggingRow] = useState(null); // { sheetRow, isDelivery }
  const [dragOverSection, setDragOverSection] = useState(null); // "delivery" | "nonDelivery"

  // Cell Selection, Copy/Paste, Drag-to-Fill, Undo/Redo
  const [activeCell, setActiveCell] = useState(null); // { sheetRow, colLetter }
  const [copiedCell, setCopiedCell] = useState(null); // { sheetRow, colLetter, value, note }
  const [copiedColumn, setCopiedColumn] = useState(null); // { fyIdx, fyId, fyLabel, colLetter, monthLabel, isoMonth, monthIdx, valuesByRow, categoryCount }
  const [columnMenu, setColumnMenu] = useState(null); // { x, y, fyIdx, fyId, monthIdx, colLetter, monthLabel, isoMonth, isReconciled }
  const [dragRange, setDragRange] = useState(null); // { startRowIdx, startMonthIdx, endRowIdx, endMonthIdx, axis }
  const [contextMenu, setContextMenu] = useState(null); // { x, y, sheetRow, colLetter, monthLabel, monthIdx, category, value, note, canEdit, canViewBreakdown, targetRect }
  const [activePopover, setActivePopover] = useState(null);
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  // Budget Copy Source & Copy Modal State
  const [budgetExpensesData, setBudgetExpensesData] = useState(null);
  const [budgetLoading, setBudgetLoading] = useState(false);
  const [budgetError, setBudgetError] = useState(null);
  const [dismissedEmptyBannerKeys, setDismissedEmptyBannerKeys] = useState({});
  const [copyModal, setCopyModal] = useState({
    isOpen: false,
    sourceMode: "month", // "month" | "fy" | "budget"
    sourceFyIdx: 0,
    sourceMonthIdx: 0,
    targetFyIdx: 0,
    targetMonthIndices: [],
    categoryScope: "all", // "all" | "delivery" | "non-delivery"
    overwriteMode: "overwrite", // "overwrite" | "zero-only"
    createMissingCategories: true,
    newCategoryVatMap: {},
    deductRecharged: true,
    rechargedMode: "proportional",
    rechargedTargetKey: "",
    showUnmatchedDetails: false,
  });
  const copyModalBaselineRef = useRef("");
  const [importSpreadsheetOpen, setImportSpreadsheetOpen] = useState(false);
  const budgetFetchedForClientRef = useRef(null);

  const expensesDataRef = useRef(expensesData);
  expensesDataRef.current = expensesData;
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;

  const isDraggingFillRef = useRef(false);
  const dragOriginWasMonthCellRef = useRef(false);
  const latestDragRangeRef = useRef(null);
  const internalClipboardRef = useRef(null); // { value, note, syncedToSystem }
  const pendingUpdatesRef = useRef(new Map()); // `${sheetRow}_${colLetter}` -> { sheetRow, colLetter, value }
  const pendingNotesRef = useRef(new Map()); // `${sheetRow}_${colLetter}` -> { sheetRow, colLetter, note }
  const saveTimeoutRef = useRef(null);
  const fetchReqSeqRef = useRef(0);
  const inFlightSavesRef = useRef(0);
  const mutationSeqRef = useRef(0);
  const budgetReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);
  const tableScrollRef = useRef(null);

  // Quick Inline/Modal Amount Editing
  const [editingCell, setEditingCell] = useState(null); // { sheetRow, colLetter, label, value, category, note, inline?, quickEntry?, selectAllOnOpen?, caretAtEnd? }
  const [cellInputValue, setCellInputValue] = useState("");
  const [cellNoteValue, setCellNoteValue] = useState("");
  const committedByKeyRef = useRef(false);

  // Category Edit State
  const [editingCategory, setEditingCategory] = useState(null); // { sheetRow, category, vat, deliveryPct }
  const [categoryNameInput, setCategoryNameInput] = useState("");

  // New Expense Input State (Always visible at bottom)
  const [newExpName, setNewExpName] = useState("");
  const [newExpVat, setNewExpVat] = useState("No");
  const [newExpDelivery, setNewExpDelivery] = useState("0%"); // "0%" | "100%"
  const [savingRowAction, setSavingRowAction] = useState(null);

  useModalEscape(Boolean(editingCell && !editingCell.inline), () => setEditingCell(null), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: Boolean(
      editingCell &&
        !editingCell.inline &&
        (String(cellInputValue ?? "") !== String(editingCell.value ?? "") ||
          String(cellNoteValue ?? "") !== String(editingCell.note ?? ""))
    ),
  });
  useModalEscape(Boolean(editingCategory), () => setEditingCategory(null), {
    isSaving: Boolean(saving || savingRowAction),
    hasUnsavedChanges: Boolean(editingCategory && categoryNameInput !== String(editingCategory.category ?? "")),
  });
  useModalEscape(
    Boolean(copyModal.isOpen && isAdmin && expensesData),
    () => setCopyModal((prev) => ({ ...prev, isOpen: false })),
    {
      isSaving: Boolean(saving),
      hasUnsavedChanges: Boolean(
        copyModal.isOpen &&
          copyModalBaselineRef.current &&
          JSON.stringify({
            sourceMode: copyModal.sourceMode,
            sourceFyIdx: copyModal.sourceFyIdx,
            sourceMonthIdx: copyModal.sourceMonthIdx,
            targetFyIdx: copyModal.targetFyIdx,
            targetMonthIndices: copyModal.targetMonthIndices,
            categoryScope: copyModal.categoryScope,
            overwriteMode: copyModal.overwriteMode,
            createMissingCategories: copyModal.createMissingCategories,
            newCategoryVatMap: copyModal.newCategoryVatMap,
            deductRecharged: copyModal.deductRecharged,
            rechargedMode: copyModal.rechargedMode,
            rechargedTargetKey: copyModal.rechargedTargetKey,
          }) !== copyModalBaselineRef.current
      ),
    }
  );
  useModalEscape(
    Boolean(contextMenu || columnMenu),
    () => {
      setContextMenu(null);
      setColumnMenu(null);
    },
    { priority: MODAL_ESCAPE_PRIORITY.POPOVER }
  );

  // Resolve active client
  useEffect(() => {
    if (managedClient) {
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setExpensesData(null);
          setLoading(true);
        }
        return match;
      });
      return;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase();
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient((prev) => {
          if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
            setExpensesData(null);
            setLoading(true);
          }
          return match;
        });
        return;
      }
    }
  }, [managedClient, initialClient, allOutgoingsClients]);

  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient(null);
      setExpensesData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_expenses_client");
      }
    }
  };

  // Reset grid interaction and search/filter state when switching clients
  useEffect(() => {
    setActiveCell(null);
    setCopiedCell(null);
    setCopiedColumn(null);
    setColumnMenu(null);
    setDragRange(null);
    setContextMenu(null);
    setActivePopover(null);
    setUndoStack([]);
    setRedoStack([]);
    setSaveStatus("idle");
    setSearchTerm("");
    setActiveTab("all");
    setShowUnusedExpenses(false);
    setOptimisticFyVis({});
    setTogglingVisKey(null);
    setBudgetExpensesData(null);
    setBudgetLoading(false);
    setBudgetError(null);
    setCopyModal((prev) => ({
      ...prev,
      isOpen: false,
      createMissingCategories: true,
      newCategoryVatMap: {},
    }));
    setImportSpreadsheetOpen(false);
    budgetFetchedForClientRef.current = null;
    inFlightSavesRef.current = 0;
    mutationSeqRef.current += 1;
    budgetReqSeqRef.current += 1;
    pendingUpdatesRef.current.clear();
    pendingNotesRef.current.clear();
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  useEffect(() => {
    return () => {
      if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    };
  }, []);

  // Fetch Expenses Data with caching
  const fetchExpenses = useCallback(async (client, bypassCache = false, silent = false, expectedMutSeq = null) => {
    const cid = getClientId(client);
    if (!client || !cid) return;
    const reqSeq = ++fetchReqSeqRef.current;
    const startMutSeq = expectedMutSeq !== null ? expectedMutSeq : mutationSeqRef.current;
    const isStale = () => fetchReqSeqRef.current !== reqSeq || activeClientIdRef.current !== cid;

    const cached = !bypassCache ? getCachedClientData(cid, "expenses") : null;
    if (cached?.data) {
      if (isStale()) return;
      if (mutationSeqRef.current === startMutSeq && inFlightSavesRef.current === 0) {
        setExpensesData(cached.data);
        if (!silent) {
          setSelectedFyIdx(cached.data.defaultFyIndex ?? 0);
        }
      }
      setLoading(false);
      if (!cached.isStale && cached.data?.transactionsByMonth) return;
    } else if (!silent) {
      setLoading(true);
    }

    if (!bypassCache && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`expenses_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (isStale()) return;
          const fresh = getCachedClientData(cid, "expenses");
          if (fresh?.data) {
            if (mutationSeqRef.current === startMutSeq && inFlightSavesRef.current === 0) {
              setExpensesData(fresh.data);
              if (!silent) {
                setSelectedFyIdx(fresh.data.defaultFyIndex ?? 0);
              }
            }
            setLoading(false);
            return;
          }
        } catch { }
      }
    }

    if (isStale()) return;
    if (!silent) setError(null);
    try {
      const res = await fetch(
        `/api/pma/expenses?clientName=${encodeURIComponent(client.clientName)}&clientId=${encodeURIComponent(
          cid
        )}${bypassCache ? "&bypassCache=true" : ""}`
      );
      const data = await res.json();
      if (isStale()) return;
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load expenses data");
      }
      // Avoid overwriting newer optimistic edits if a save or local mutation occurred while fetching
      if (
        mutationSeqRef.current !== startMutSeq ||
        inFlightSavesRef.current > 0 ||
        (silent && (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0))
      ) {
        return;
      }
      const normalizedData = normalizeExpensesPayload(data);
      setExpensesData(normalizedData);
      setOptimisticFyVis({});
      if (!silent) {
        setSelectedFyIdx(normalizedData.defaultFyIndex ?? 0);
      }
      setCachedClientData(cid, "expenses", normalizedData);
    } catch (err) {
      if (isStale()) return;
      console.error("Failed to fetch expenses:", err);
      if (!silent) {
        setError(err.message || "Failed to load expenses data");
      }
    } finally {
      if (!silent && !isStale()) setLoading(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    if (selectedClient) {
      if (typeof window !== "undefined") {
        sessionStorage.setItem("pma_expenses_client", selectedClient.clientName);
      }
      fetchExpenses(selectedClient);
    }
  }, [selectedClient, fetchExpenses]);

  useFocusRevalidate({
    enabled: Boolean(selectedClient?.clientId),
    resetKey: selectedClient?.clientId || "",
    canRevalidate: () =>
      !loading &&
      !saving &&
      saveStatus !== "saving" &&
      inFlightSavesRef.current === 0 &&
      pendingUpdatesRef.current.size === 0 &&
      pendingNotesRef.current.size === 0 &&
      !editingCell &&
      !editingCategory &&
      !copyModal.isOpen &&
      !newExpName.trim(),
    onRevalidate: () => {
      if (selectedClient?.clientId) {
        fetchExpenses(selectedClient, true, true);
      }
    },
  });

  const showSuccess = useCallback((msg) => {
    setSaveSuccessMsg(msg);
    setTimeout(() => setSaveSuccessMsg(""), 4000);
  }, []);

  // Filtered clients list
  const filteredClients = useMemo(() => {
    if (!clientSearch.trim()) return allOutgoingsClients;
    const q = clientSearch.toLowerCase().trim();
    return allOutgoingsClients.filter((c) => c.clientName?.toLowerCase().includes(q));
  }, [allOutgoingsClients, clientSearch]);

  const currentFy = expensesData?.fyConfigs?.[selectedFyIdx] || null;
  const currentTotals = expensesData?.totals?.[currentFy?.id] || null;
  const activeFyStartYm = String(currentFy?.fyStartYm || currentFy?.monthCols?.[0]?.isoMonth || "").trim();

  const currencySymbol = useMemo(() => detectCurrencySymbol(expensesData), [expensesData]);
  const thousandsSeparator = useMemo(
    () => detectThousandsSeparator(expensesData, currencySymbol),
    [expensesData, currencySymbol]
  );

  const txnCategoriesByFyMonth = useMemo(() => {
    const map = {};
    const txByMonth = expensesData?.transactionsByMonth || {};
    const fyKeys = Object.keys(txByMonth)
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1);
    const years = fyKeys.length > 0 ? fyKeys : [1, 2, 3];
    years.forEach((yr) => {
      const monthsArr = Array.isArray(txByMonth[yr]) ? txByMonth[yr] : [];
      map[yr] = monthsArr.map((txns) => {
        const set = new Set();
        (Array.isArray(txns) ? txns : []).forEach((t) => {
          const norm = normalizeTxnCategoryName(t?.c);
          if (norm) set.add(norm);
        });
        return set;
      });
    });
    return map;
  }, [expensesData?.transactionsByMonth]);

  const fyTxnCategorySet = useMemo(() => {
    const out = new Set();
    const yrMonths = txnCategoriesByFyMonth?.[selectedFyIdx + 1] || [];
    for (const mSet of yrMonths) {
      if (!(mSet instanceof Set)) continue;
      for (const item of mSet) out.add(item);
    }
    return out;
  }, [txnCategoriesByFyMonth, selectedFyIdx]);

  const expenseRelevanceByKey = useMemo(() => {
    const map = new Map();
    const unusedNonSystemExpenses = [];
    let unusedCount = 0;
    const populated = (expensesData?.expenses || []).filter((e) => e.isPopulated);
    for (const exp of populated) {
      const rKey = getExpRowKey(exp);
      const rel = evaluatePmaExpenseFyRelevance(exp, currentFy, {
        txnCategorySetForFy: fyTxnCategorySet,
        optimisticVis: optimisticFyVis[rKey] || null,
        thousandsSeparator,
      });
      map.set(rKey, rel);
      if (!rel.isRelevant) {
        unusedCount += 1;
        if (!exp.isSystemRow) {
          unusedNonSystemExpenses.push(exp);
        }
      }
    }
    return { map, unusedCount, unusedNonSystemExpenses };
  }, [expensesData?.expenses, currentFy, fyTxnCategorySet, optimisticFyVis, thousandsSeparator]);

  const unusedExpensesCount = expenseRelevanceByKey.unusedCount;
  const unusedNonSystemExpenses = expenseRelevanceByKey.unusedNonSystemExpenses;

  // Split populated expenses into Delivery and Non-Delivery (filtered per FY relevance)
  const { deliveryExpenses, nonDeliveryExpenses } = useMemo(() => {
    const list = (expensesData?.expenses || []).filter((e) => e.isPopulated);
    const q = searchTerm.toLowerCase().trim();

    const del = [];
    const nonDel = [];

    list.forEach((e) => {
      const rel = expenseRelevanceByKey.map.get(getExpRowKey(e));
      const isRel = rel ? rel.isRelevant : true;
      const matches = !q || e.category.toLowerCase().includes(q) || String(e.sheetRow).includes(q);
      if (!matches) return;
      if (!isRel && !showUnusedExpenses && !q) return;

      if (e.isDelivery) {
        del.push(e);
      } else {
        nonDel.push(e);
      }
    });

    return { deliveryExpenses: del, nonDeliveryExpenses: nonDel };
  }, [expensesData?.expenses, searchTerm, expenseRelevanceByKey, showUnusedExpenses]);

  // Visual row order and index maps for keyboard navigation and vertical/horizontal drag-to-fill
  const visibleRows = useMemo(() => {
    const rows = [];
    if (activeTab === "all" || activeTab === "delivery") {
      rows.push(...deliveryExpenses);
    }
    if (activeTab === "all" || activeTab === "non-delivery") {
      rows.push(...nonDeliveryExpenses);
    }
    return rows;
  }, [activeTab, deliveryExpenses, nonDeliveryExpenses]);

  const rowIndexMap = useMemo(() => {
    const map = new Map();
    visibleRows.forEach((exp, idx) => {
      map.set(getExpRowKey(exp), idx);
      if (exp.sheetRow != null) map.set(exp.sheetRow, idx);
    });
    return map;
  }, [visibleRows]);

  const monthIndexMap = useMemo(() => {
    const map = new Map();
    (currentFy?.monthCols || []).forEach((m, idx) => map.set(m.colLetter, idx));
    return map;
  }, [currentFy]);

  const loadBudgetExpenses = useCallback(async (forceRefresh = false) => {
    const client = selectedClientRef.current;
    const cid = getClientId(client);
    if (!cid) return null;
    if (!forceRefresh && budgetExpensesData && budgetFetchedForClientRef.current === cid) {
      return budgetExpensesData;
    }
    const reqSeq = ++budgetReqSeqRef.current;
    setBudgetLoading(true);
    setBudgetError(null);
    budgetFetchedForClientRef.current = cid;
    try {
      const res = await fetch(
        `/api/pma/expenses?clientName=${encodeURIComponent(client.clientName)}&clientId=${encodeURIComponent(
          cid
        )}&mode=budget${forceRefresh ? "&bypassCache=true" : ""}`
      );
      const data = await res.json();
      if (budgetReqSeqRef.current !== reqSeq || getClientId(selectedClientRef.current) !== cid) {
        return null;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load budget expenses");
      }
      setBudgetExpensesData(data);
      return data;
    } catch (err) {
      console.error("Failed to fetch budget expenses:", err);
      if (budgetReqSeqRef.current === reqSeq && getClientId(selectedClientRef.current) === cid) {
        const msg = err.message || "Failed to load budget expenses";
        setBudgetError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
      return null;
    } finally {
      if (budgetReqSeqRef.current === reqSeq && getClientId(selectedClientRef.current) === cid) {
        setBudgetLoading(false);
      }
    }
  }, [budgetExpensesData, getClientId, isSysAdmin]);

  // ── BATCH SAVE ENGINE (DEBOUNCED OR IMMEDIATE) ─────────────────────────────
  const triggerBatchSave = useCallback(async ({ confirmFormulaOverride = false } = {}) => {
    const client = selectedClientRef.current;
    const cid = getClientId(client);
    if (!cid) return;
    if (inFlightSavesRef.current > 0) return;

    const BATCH_CHUNK_LIMIT = 1200;
    const updateEntries = Array.from(pendingUpdatesRef.current.entries()).slice(0, BATCH_CHUNK_LIMIT);
    const noteEntries = Array.from(pendingNotesRef.current.entries()).slice(0, BATCH_CHUNK_LIMIT);
    if (updateEntries.length === 0 && noteEntries.length === 0) return;

    const isConfirmedOverride = confirmFormulaOverride === true;
    inFlightSavesRef.current += 1;
    setSaveStatus("saving");
    setError(null);

    let shouldFlushMore = false;
    let shouldReloadAfterSave = false;
    let completedMutSeq = 0;

    try {
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_batch",
          clientName: client.clientName,
          clientId: cid,
          updates: updateEntries.map(([, v]) => v),
          cellNotes: noteEntries.map(([, v]) => v),
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setSaveStatus("idle");
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => triggerBatchSave({ confirmFormulaOverride: true }),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save expense changes");
      }

      const isSameActiveClient = activeClientIdRef.current === cid;
      // Only clear entries that haven't been superseded while the request was in flight
      if (isSameActiveClient) {
        updateEntries.forEach(([k, sentItem]) => {
          if (pendingUpdatesRef.current.get(k) === sentItem) {
            pendingUpdatesRef.current.delete(k);
          }
        });
        noteEntries.forEach(([k, sentItem]) => {
          if (pendingNotesRef.current.get(k) === sentItem) {
            pendingNotesRef.current.delete(k);
          }
        });
      }

      if (isSameActiveClient && (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0)) {
        shouldFlushMore = true;
      } else if (isSameActiveClient) {
        shouldReloadAfterSave = true;
        completedMutSeq = mutationSeqRef.current;
      }
    } catch (err) {
      console.error("Batch save error:", err);
      if (activeClientIdRef.current === cid) {
        setSaveStatus("error");
        const msg = err.message || "Failed to save expense changes";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    } finally {
      inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1);
    }

    if (shouldFlushMore) {
      triggerBatchSave();
    } else if (shouldReloadAfterSave) {
      setSaveStatus("saved");
      fetchExpenses(client, true, true, completedMutSeq);
      setTimeout(() => {
        setSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
      }, 2500);
    }
  }, [fetchExpenses, getClientId, isSysAdmin]);

  const queueBatchSave = useCallback((cellUpdates = [], noteUpdates = [], immediate = false) => {
    cellUpdates.forEach((up) => {
      pendingUpdatesRef.current.set(`${up.outgoingItemUuid || up.sheetRow}_${up.colLetter}`, up);
    });
    noteUpdates.forEach((nu) => {
      pendingNotesRef.current.set(`${nu.outgoingItemUuid || nu.sheetRow}_${nu.colLetter}`, nu);
    });

    if (cellUpdates.length === 0 && noteUpdates.length === 0) return;

    setSaveStatus("saving");
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }

    if (immediate) {
      triggerBatchSave();
    } else {
      saveTimeoutRef.current = setTimeout(() => {
        saveTimeoutRef.current = null;
        triggerBatchSave();
      }, 450);
    }
  }, [triggerBatchSave]);

  // ── APPLY CELL CHANGES (OPTIMISTIC UI + TOTALS + UNDO/REDO) ────────────────
  const applyCellChanges = useCallback((changes = [], { isUndoRedo = false, immediate = false } = {}) => {
    const prevData = expensesDataRef.current;
    if (!changes.length || !prevData?.expenses) return false;

    const fallbackFyId = prevData?.fyConfigs?.[selectedFyIdx]?.id;
    const curSym = detectCurrencySymbol(prevData);
    const undoRecord = [];
    const queuedValues = [];
    const queuedNotes = [];

    // Clone expenses array and track per-row / per-section numeric deltas
    const nextExpenses = prevData.expenses.map((exp) => ({ ...exp }));
    const expByRow = new Map();
    nextExpenses.forEach((exp, idx) => {
      expByRow.set(getExpRowKey(exp), { exp, idx });
      if (exp.sheetRow != null) expByRow.set(exp.sheetRow, { exp, idx });
    });

    const fyTotalDeltas = new Map(); // `${rowKey}::${fyId}` -> delta
    const sectionMonthDeltas = new Map(); // `${fyId}_${sectionKey}_${monthIdx}` -> delta
    const sectionFyDeltas = new Map(); // `${fyId}_${sectionKey}` -> delta

    changes.forEach(({ sheetRow, outgoingItemUuid, colLetter, fyId = fallbackFyId, value, note }) => {
      if (!fyId) return;
      const targetKey = outgoingItemUuid ? `uuid:${outgoingItemUuid}` : `row:${sheetRow}`;
      const found = expByRow.get(targetKey) || expByRow.get(sheetRow);
      if (!found) return;
      const { exp, idx } = found;
      const hasValidBounds =
        (exp.sheetRow >= 126 && exp.sheetRow <= 224) ||
        (exp.sheetRow == null && Boolean(exp.outgoingItemUuid));
      if (exp.isSystemRow || !hasValidBounds) return;

      const fyEntry = exp.fyData?.[fyId];
      if (!fyEntry || !Array.isArray(fyEntry.months)) return;

      const mIdx = fyEntry.months.findIndex((m) => m.colLetter === colLetter);
      if (mIdx === -1) return;

      const currentMonth = fyEntry.months[mIdx];
      if (currentMonth.isReconciled) return;

      const oldValue = currentMonth.value || formatCurrency(0, curSym);
      const oldNote = currentMonth.note || "";
      const updatedValue = value !== undefined ? formatCurrency(value, curSym) : oldValue;
      const updatedNote = note !== undefined ? String(note).trim() : oldNote;
      const isFormulaChange =
        value !== undefined &&
        (/^=/.test(String(value).trim()) || /^=/.test(String(oldValue).trim()));
      const valueUnchanged =
        value === undefined ||
        updatedValue === oldValue ||
        (!isFormulaChange && Math.abs(parseNum(updatedValue) - parseNum(oldValue)) < 0.005);

      if (valueUnchanged && updatedNote === oldNote) return;

      const finalCellValue = valueUnchanged ? oldValue : updatedValue;

      // Clone nested fyData and months for this row before mutating
      const clonedMonths = fyEntry.months.slice();
      clonedMonths[mIdx] = {
        ...currentMonth,
        value: finalCellValue,
        note: updatedNote,
      };
      nextExpenses[idx] = {
        ...exp,
        fyData: {
          ...exp.fyData,
          [fyId]: {
            ...fyEntry,
            months: clonedMonths,
          },
        },
      };
      const resolvedRowKey = getExpRowKey(nextExpenses[idx]);
      expByRow.set(resolvedRowKey, { exp: nextExpenses[idx], idx });
      if (exp.sheetRow != null) expByRow.set(exp.sheetRow, { exp: nextExpenses[idx], idx });

      if (value !== undefined && !valueUnchanged) {
        queuedValues.push({
          ...(exp.sheetRow != null ? { sheetRow: exp.sheetRow } : {}),
          ...(exp.outgoingItemUuid ? { outgoingItemUuid: exp.outgoingItemUuid } : {}),
          ...(/^[A-Z]{1,2}$/.test(String(colLetter || "")) ? { colLetter } : {}),
          ...(currentMonth.isoMonth ? { monthKey: currentMonth.isoMonth } : {}),
          value: updatedValue,
        });
        const delta = parseNum(updatedValue) - parseNum(oldValue);
        if (delta !== 0) {
          const rowKey = `${resolvedRowKey}::${fyId}`;
          fyTotalDeltas.set(rowKey, (fyTotalDeltas.get(rowKey) || 0) + delta);

          const sectionKey = exp.isDelivery ? "delivery" : "nonDelivery";
          const secMonthKey = `${fyId}_${sectionKey}_${mIdx}`;
          sectionMonthDeltas.set(secMonthKey, (sectionMonthDeltas.get(secMonthKey) || 0) + delta);
          const secFyKey = `${fyId}_${sectionKey}`;
          sectionFyDeltas.set(secFyKey, (sectionFyDeltas.get(secFyKey) || 0) + delta);
        }
      }

      if (note !== undefined && updatedNote !== oldNote) {
        queuedNotes.push({
          ...(exp.sheetRow != null ? { sheetRow: exp.sheetRow } : {}),
          ...(exp.outgoingItemUuid ? { outgoingItemUuid: exp.outgoingItemUuid } : {}),
          ...(/^[A-Z]{1,2}$/.test(String(colLetter || "")) ? { colLetter } : {}),
          ...(currentMonth.isoMonth ? { monthKey: currentMonth.isoMonth } : {}),
          note: updatedNote,
        });
      }

      undoRecord.push({
        sheetRow: exp.sheetRow,
        outgoingItemUuid: exp.outgoingItemUuid || null,
        colLetter,
        fyId,
        oldValue,
        newValue: finalCellValue,
        oldNote,
        newNote: updatedNote,
      });
    });

    if (undoRecord.length === 0) return false;

    // Apply row FY total deltas
    fyTotalDeltas.forEach((delta, key) => {
      const [rowKeyPart, fyId] = key.split("::");
      const found = expByRow.get(rowKeyPart);
      if (!found) return;
      const { exp, idx } = found;
      const fyEntry = exp.fyData?.[fyId];
      if (!fyEntry) return;
      const sumMonths = (fyEntry.months || []).reduce((acc, m) => acc + parseNum(m?.value), 0);
      const nextTotal = formatCurrency(sumMonths, curSym);
      nextExpenses[idx] = {
        ...exp,
        fyData: {
          ...exp.fyData,
          [fyId]: {
            ...fyEntry,
            total: nextTotal,
          },
        },
      };
      expByRow.set(getExpRowKey(nextExpenses[idx]), { exp: nextExpenses[idx], idx });
      if (exp.sheetRow != null) expByRow.set(exp.sheetRow, { exp: nextExpenses[idx], idx });
    });

    // Apply section totals deltas
    let nextTotals = prevData.totals;
    if (prevData.totals && (sectionMonthDeltas.size > 0 || sectionFyDeltas.size > 0)) {
      nextTotals = { ...prevData.totals };
      sectionMonthDeltas.forEach((delta, key) => {
        const [fyId, sectionKey, mIdxStr] = key.split("_");
        const mIdx = parseInt(mIdxStr, 10);
        if (!nextTotals[fyId]?.[sectionKey]) return;
        const sec = nextTotals[fyId][sectionKey];
        const nextMonths = sec.months.slice();
        nextMonths[mIdx] = formatCurrency(parseNum(nextMonths[mIdx]) + delta, curSym);
        nextTotals[fyId] = {
          ...nextTotals[fyId],
          [sectionKey]: {
            ...sec,
            months: nextMonths,
          },
        };
      });
      sectionFyDeltas.forEach((delta, key) => {
        const [fyId, sectionKey] = key.split("_");
        if (!nextTotals[fyId]?.[sectionKey]) return;
        const sec = nextTotals[fyId][sectionKey];
        nextTotals[fyId] = {
          ...nextTotals[fyId],
          [sectionKey]: {
            ...sec,
            total: formatCurrency(parseNum(sec.total) + delta, curSym),
          },
        };
      });
    }

    const nextData = {
      ...prevData,
      expenses: nextExpenses,
      totals: nextTotals,
    };

    expensesDataRef.current = nextData;
    setExpensesData(nextData);
    mutationSeqRef.current += 1;
    const activeCid = getClientId(selectedClientRef.current);
    if (activeCid && typeof invalidateCachedClientData === "function") {
      invalidateCachedClientData(activeCid, "expenses");
    }

    if (!isUndoRedo) {
      setUndoStack((prev) => [...prev, undoRecord]);
      setRedoStack([]);
    }

    queueBatchSave(queuedValues, queuedNotes, immediate);
    return true;
  }, [selectedFyIdx, queueBatchSave, getClientId, invalidateCachedClientData]);

  // ── UNDO & REDO ────────────────────────────────────────────────────────────
  const handleUndo = useCallback(() => {
    if (undoStack.length === 0 || !isAdmin) return;
    const lastAction = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));

    const reverseChanges = lastAction.map((item) => ({
      sheetRow: item.sheetRow,
      outgoingItemUuid: item.outgoingItemUuid || null,
      colLetter: item.colLetter,
      fyId: item.fyId,
      value: item.oldValue,
      note: item.oldNote,
    }));

    applyCellChanges(reverseChanges, { isUndoRedo: true });
    setRedoStack((prev) => [...prev, lastAction]);
  }, [undoStack, isAdmin, applyCellChanges]);

  const handleRedo = useCallback(() => {
    if (redoStack.length === 0 || !isAdmin) return;
    const actionToRedo = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));

    const applyAgain = actionToRedo.map((item) => ({
      sheetRow: item.sheetRow,
      outgoingItemUuid: item.outgoingItemUuid || null,
      colLetter: item.colLetter,
      fyId: item.fyId,
      value: item.newValue,
      note: item.newNote,
    }));

    applyCellChanges(applyAgain, { isUndoRedo: true });
    setUndoStack((prev) => [...prev, actionToRedo]);
  }, [redoStack, isAdmin, applyCellChanges]);

  // ── COPY & PASTE HELPERS ───────────────────────────────────────────────────
  const getCellDetails = useCallback((sheetRow, colLetter, fyId = currentFy?.id, outgoingItemUuid = null) => {
    if (!fyId) return null;
    const exp = (expensesDataRef.current?.expenses || []).find((e) =>
      outgoingItemUuid && e.outgoingItemUuid ? e.outgoingItemUuid === outgoingItemUuid : e.sheetRow === sheetRow
    );
    const month = exp?.fyData?.[fyId]?.months?.find((m) => m.colLetter === colLetter);
    if (!exp || !month) return null;
    return { exp, month };
  }, [currentFy?.id]);

  const handleCopyCell = useCallback((target = activeCell, writeSystemClipboard = true) => {
    if (!target || !currentFy) return false;
    const details = getCellDetails(target.sheetRow, target.colLetter, currentFy.id, target.outgoingItemUuid);
    if (!details) return false;
    const val = details.month.value || "£0";
    const note = details.month.note || "";

    const clipEntry = {
      value: val,
      note,
      syncedToSystem: false,
    };
    internalClipboardRef.current = clipEntry;
    setCopiedCell({
      sheetRow: target.sheetRow,
      outgoingItemUuid: target.outgoingItemUuid || null,
      colLetter: target.colLetter,
      value: val,
      note,
    });

    if (writeSystemClipboard && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(val).then(() => {
        if (internalClipboardRef.current === clipEntry) {
          clipEntry.syncedToSystem = true;
        }
      }).catch(() => { });
    }
    return true;
  }, [activeCell, currentFy, getCellDetails]);

  const applyPasteToActiveCell = useCallback((clipText = "", fromButton = false) => {
    if (!isAdmin || !activeCell || !currentFy) return;
    const details = getCellDetails(activeCell.sheetRow, activeCell.colLetter, currentFy.id, activeCell.outgoingItemUuid);
    if (!details) return;

    const internal = internalClipboardRef.current;
    const trimmedClip = String(clipText ?? "").trim();
    const useInternal = Boolean(
      internal &&
      (
        (fromButton && (!trimmedClip || !internal.syncedToSystem || trimmedClip === String(internal.value).trim())) ||
        (!fromButton && (trimmedClip === "" || !internal.syncedToSystem || trimmedClip === String(internal.value).trim()))
      )
    );

    if (useInternal) {
      if (details.exp.isSystemRow || details.month.isReconciled) {
        setError(
          details.exp.isSystemRow
            ? "Cannot paste into an automatically calculated row."
            : `${details.month.monthLabel} is reconciled and locked.`
        );
        return;
      }
      applyCellChanges([{
        sheetRow: activeCell.sheetRow,
        outgoingItemUuid: details.exp.outgoingItemUuid || activeCell.outgoingItemUuid || null,
        colLetter: activeCell.colLetter,
        fyId: currentFy.id,
        value: internal.value,
        note: internal.note,
      }]);
      return;
    }

    if (!trimmedClip) return;

    // Support pasting 1x1 or multi-cell TSV text from external spreadsheets
    const startRowIdx = rowIndexMap.get(activeCell.outgoingItemUuid ? `uuid:${activeCell.outgoingItemUuid}` : `row:${activeCell.sheetRow}`) ?? rowIndexMap.get(activeCell.sheetRow);
    const startMonthIdx = monthIndexMap.get(activeCell.colLetter);
    if (startRowIdx === undefined || startMonthIdx === undefined) return;

    const normalized = String(clipText).replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n$/, "");
    const grid = normalized.split("\n").map((line) => line.split("\t"));

    const changes = [];
    let skippedLocked = 0;

    for (let rOff = 0; rOff < grid.length; rOff++) {
      const targetRow = visibleRows[startRowIdx + rOff];
      if (!targetRow) continue;
      for (let cOff = 0; cOff < grid[rOff].length; cOff++) {
        const targetMonth = currentFy.monthCols[startMonthIdx + cOff];
        if (!targetMonth) continue;
        if (targetRow.isSystemRow || targetMonth.isReconciled) {
          skippedLocked++;
          continue;
        }
        changes.push({
          sheetRow: targetRow.sheetRow,
          outgoingItemUuid: targetRow.outgoingItemUuid || null,
          colLetter: targetMonth.colLetter,
          fyId: currentFy.id,
          value: grid[rOff][cOff].trim(),
        });
      }
    }

    if (changes.length > 0) {
      applyCellChanges(changes);
    } else if (skippedLocked > 0) {
      setError("This entry is reconciled or read-only.");
    }
  }, [isAdmin, activeCell, currentFy, getCellDetails, rowIndexMap, monthIndexMap, visibleRows, applyCellChanges]);

  const handlePasteFromMenuOrButton = useCallback(async () => {
    if (!isAdmin || !activeCell || !currentFy) return;
    let clipText = "";
    if (typeof navigator !== "undefined" && navigator.clipboard?.readText) {
      try {
        clipText = await navigator.clipboard.readText();
      } catch {
        clipText = "";
      }
    }
    applyPasteToActiveCell(clipText, true);
  }, [isAdmin, activeCell, currentFy, applyPasteToActiveCell]);

  // ── KEYBOARD SHORTCUTS, CLIPBOARD EVENTS & NAVIGATION ──────────────────────
  useEffect(() => {
    const isTypingInFormControl = () => {
      const el = document.activeElement;
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    };

    const handleKeyDown = (e) => {
      if (editingCell || editingCategory || importSpreadsheetOpen || isTypingInFormControl()) return;

      // Close menus/modals or clear selection on Escape
      if (e.key === "Escape") {
        if (activePopover?.isOpen) {
          setActivePopover(null);
          return;
        }
        if (columnMenu) {
          setColumnMenu(null);
          return;
        }
        if (contextMenu) {
          setContextMenu(null);
          return;
        }
        if (copiedColumn) {
          setCopiedColumn(null);
          return;
        }
        if (copiedCell) {
          setCopiedCell(null);
          return;
        }
        if (activeCell) {
          setActiveCell(null);
        }
        return;
      }

      if (copyModal.isOpen || importSpreadsheetOpen || activePopover?.isOpen) return;

      // Undo: Ctrl+Z / Cmd+Z
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (!isAdmin) return;
        e.preventDefault();
        handleUndo();
        return;
      }

      // Redo: Ctrl+Y / Cmd+Y or Ctrl+Shift+Z / Cmd+Shift+Z
      if (
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")
      ) {
        if (!isAdmin) return;
        e.preventDefault();
        handleRedo();
        return;
      }

      if (!activeCell || !currentFy) return;
      const curRowIdx = rowIndexMap.get(getExpRowKey(activeCell)) ?? rowIndexMap.get(activeCell.sheetRow);
      const curMonthIdx = monthIndexMap.get(activeCell.colLetter);

      // Copy fallback if copy event isn't triggered (or ensures state updates immediately)
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!selection) {
          handleCopyCell(activeCell, true);
        }
        return;
      }

      // Tab & Arrow Navigation
      if (curRowIdx !== undefined && curMonthIdx !== undefined && currentFy?.monthCols?.length) {
        let navDir = null;
        if (e.key === "Tab") navDir = e.shiftKey ? "left" : "right";
        else if (e.key === "ArrowRight") navDir = "right";
        else if (e.key === "ArrowLeft") navDir = "left";
        else if (e.key === "ArrowDown") navDir = "down";
        else if (e.key === "ArrowUp") navDir = "up";

        if (navDir) {
          const nextCoord = findNextGridCoordinate({
            row: curRowIdx,
            col: curMonthIdx,
            rowCount: visibleRows.length,
            colCount: currentFy.monthCols.length,
            dir: navDir,
            wrapHorizontal: e.key === "Tab",
            isEditable: () => true,
          });
          if (nextCoord) {
            e.preventDefault();
            setContextMenu(null);
            const targetExp = visibleRows[nextCoord.row];
            const targetCol = currentFy.monthCols[nextCoord.col];
            setActiveCell({
              sheetRow: targetExp.sheetRow,
              outgoingItemUuid: targetExp.outgoingItemUuid || null,
              colLetter: targetCol.colLetter,
            });
            scrollGridCellIntoView('[data-exp-active="true"]');
          }
          return;
        }
      }

      if (!isAdmin) return;
      const details = getCellDetails(activeCell.sheetRow, activeCell.colLetter, currentFy.id, activeCell.outgoingItemUuid);
      if (!details) return;
      const canEdit = !details.exp.isSystemRow && !details.month.isReconciled;

      // Enter / F2 opens inline edit box
      if ((e.key === "Enter" || e.key === "F2") && canEdit) {
        e.preventDefault();
        setContextMenu(null);
        committedByKeyRef.current = false;
        setEditingCell({
          sheetRow: details.exp.sheetRow,
          outgoingItemUuid: details.exp.outgoingItemUuid || null,
          colLetter: details.month.colLetter,
          label: details.month.monthLabel,
          value: details.month.value,
          category: details.exp.category,
          note: details.month.note || "",
          isReconciled: Boolean(details.month.isReconciled),
          inline: true,
          quickEntry: e.key === "Enter",
          selectAllOnOpen: true,
          caretAtEnd: false,
        });
        setCellInputValue(details.month.value || "");
        setCellNoteValue(details.month.note || "");
        return;
      }

      // Delete / Backspace clears numeric value
      if ((e.key === "Delete" || e.key === "Backspace") && canEdit) {
        e.preventDefault();
        applyCellChanges([{
          sheetRow: details.exp.sheetRow,
          outgoingItemUuid: details.exp.outgoingItemUuid || null,
          colLetter: details.month.colLetter,
          fyId: currentFy.id,
          value: "£0",
        }]);
        return;
      }

      // Direct numeric/currency key opens inline edit prefilled with typed character
      const curSym = detectCurrencySymbol(expensesData);
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (/^[0-9.\-]$/.test(e.key) || e.key === curSym || (isSysAdmin && e.key === "=")) &&
        canEdit
      ) {
        e.preventDefault();
        setContextMenu(null);
        committedByKeyRef.current = false;
        setEditingCell({
          sheetRow: details.exp.sheetRow,
          outgoingItemUuid: details.exp.outgoingItemUuid || null,
          colLetter: details.month.colLetter,
          label: details.month.monthLabel,
          value: details.month.value,
          category: details.exp.category,
          note: details.month.note || "",
          isReconciled: Boolean(details.month.isReconciled),
          inline: true,
          quickEntry: true,
          selectAllOnOpen: false,
          caretAtEnd: true,
        });
        setCellInputValue(e.key === curSym ? "" : e.key);
        setCellNoteValue(details.month.note || "");
      }
    };

    const handleCopyEvent = (e) => {
      if (editingCell || editingCategory || isTypingInFormControl() || !activeCell || !currentFy) return;
      const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (selection) return;

      const details = getCellDetails(
        activeCell.sheetRow,
        activeCell.colLetter,
        currentFy.id,
        activeCell.outgoingItemUuid || null
      );
      if (!details) return;

      const val = details.month.value || "£0";
      const note = details.month.note || "";
      if (e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData("text/plain", val);
      }
      internalClipboardRef.current = { value: val, note, syncedToSystem: true };
      setCopiedCell({
        sheetRow: activeCell.sheetRow,
        outgoingItemUuid: activeCell.outgoingItemUuid || null,
        colLetter: activeCell.colLetter,
        value: val,
        note,
      });
    };

    const handlePasteEvent = (e) => {
      if (editingCell || editingCategory || isTypingInFormControl() || !activeCell || !currentFy || !isAdmin) return;
      e.preventDefault();
      const clipText = e.clipboardData?.getData("text/plain") ?? "";
      applyPasteToActiveCell(clipText, false);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("copy", handleCopyEvent);
    window.addEventListener("paste", handlePasteEvent);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("copy", handleCopyEvent);
      window.removeEventListener("paste", handlePasteEvent);
    };
  }, [
    activeCell,
    activePopover?.isOpen,
    copiedCell,
    copiedColumn,
    columnMenu,
    contextMenu,
    copyModal.isOpen,
    importSpreadsheetOpen,
    currentFy,
    editingCell,
    editingCategory,
    isAdmin,
    isSysAdmin,
    expensesData,
    visibleRows,
    rowIndexMap,
    monthIndexMap,
    getCellDetails,
    handleCopyCell,
    applyPasteToActiveCell,
    applyCellChanges,
    handleUndo,
    handleRedo,
  ]);

  // Close context menu and column menu on outside click or scroll
  useEffect(() => {
    if (!contextMenu && !columnMenu) return undefined;
    const closeMenus = () => {
      setContextMenu(null);
      setColumnMenu(null);
    };
    window.addEventListener("click", closeMenus);
    window.addEventListener("scroll", closeMenus, true);
    return () => {
      window.removeEventListener("click", closeMenus);
      window.removeEventListener("scroll", closeMenus, true);
    };
  }, [contextMenu, columnMenu]);

  // ── COLUMN / FY / BUDGET BULK COPY ENGINE ──────────────────────────────────
  const outgoingsAdapter = useMemo(
    () => buildPmaExpensesOutgoingsAdapter(expensesData, thousandsSeparator),
    [expensesData, thousandsSeparator]
  );

  const { allPopulatedDelivery, allPopulatedNonDelivery } = useMemo(() => {
    const del = [];
    const nonDel = [];
    (expensesData?.expenses || []).forEach((exp) => {
      if (!exp?.isPopulated) return;
      if (exp.isDelivery) del.push(exp);
      else nonDel.push(exp);
    });
    return { allPopulatedDelivery: del, allPopulatedNonDelivery: nonDel };
  }, [expensesData?.expenses]);

  const computePopoverPayload = useCallback((params) => {
    if (!outgoingsAdapter || !params) return null;
    if (params.kind === "total") {
      return buildDeepDiveData({
        ddType: params.isDelivery ? "expDel" : "expNonDel",
        periodLabel: params.periodLabel,
        monthIndex: params.monthIdx,
        cellValue: parseMoney(params.cellValue, thousandsSeparator),
        yearIndex: params.yearIndex,
        targetDate: DeepDiveEngine.parseHeaderDate(params.periodLabel),
        keyData: { outgoings: outgoingsAdapter },
      });
    }
    return buildExpenseCategoryDeepDiveData({
      categoryName: params.categoryName,
      periodLabel: params.periodLabel,
      monthIndex: params.monthIdx,
      yearIndex: params.yearIndex,
      cellValue: parseMoney(params.cellValue, thousandsSeparator),
      outgoingsData: outgoingsAdapter,
    });
  }, [outgoingsAdapter, thousandsSeparator]);

  const openCategoryBreakdownPopover = useCallback((rect, { categoryName, periodLabel, monthIdx, cellValue }) => {
    if (!outgoingsAdapter) return;
    const params = {
      kind: "category",
      categoryName,
      periodLabel,
      monthIdx,
      yearIndex: selectedFyIdx + 1,
      cellValue,
    };
    const ddData = computePopoverPayload(params);
    if (!ddData) return;
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: null,
      isLoading: false,
      _clickParams: params,
    });
  }, [outgoingsAdapter, selectedFyIdx, computePopoverPayload]);

  const openTotalBreakdownPopover = useCallback((rect, { isDelivery, periodLabel, monthIdx, cellValue }) => {
    if (!outgoingsAdapter) return;
    const params = {
      kind: "total",
      isDelivery: Boolean(isDelivery),
      periodLabel,
      monthIdx,
      yearIndex: selectedFyIdx + 1,
      cellValue,
    };
    const ddData = computePopoverPayload(params);
    if (!ddData) return;
    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: null,
      isLoading: false,
      _clickParams: params,
    });
  }, [outgoingsAdapter, selectedFyIdx, computePopoverPayload]);

  // Close popover when switching FY, filter tab, search, or opening copy/context menus
  useEffect(() => {
    setActivePopover(null);
  }, [selectedFyIdx, activeTab, searchTerm, copyModal.isOpen]);

  // Keep open popover synced if expensesData refreshes
  useEffect(() => {
    setActivePopover((prev) => {
      if (!prev?.isOpen || !prev._clickParams || !outgoingsAdapter) return prev;
      const ddData = computePopoverPayload(prev._clickParams);
      if (!ddData) return prev;
      return {
        ...prev,
        title: ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: null,
        isLoading: false,
      };
    });
  }, [outgoingsAdapter, computePopoverPayload]);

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

  const currentFyUnlockedMonthIndices = useMemo(() => {
    if (!currentFy?.monthCols) return [];
    const list = [];
    currentFy.monthCols.forEach((m, idx) => {
      if (!m.isReconciled) list.push(idx);
    });
    return list;
  }, [currentFy]);

  const currentFyIsEmpty = useMemo(() => {
    if (!isAdmin || !currentFy || allEditableExpenses.length === 0 || currentFyUnlockedMonthIndices.length === 0) {
      return false;
    }
    return allEditableExpenses.every((exp) =>
      currentFyUnlockedMonthIndices.every((mIdx) => parseNum(exp.fyData?.[currentFy.id]?.months?.[mIdx]?.value) === 0)
    );
  }, [isAdmin, currentFy, allEditableExpenses, currentFyUnlockedMonthIndices]);

  // Preload Budget expense figures in background when viewing an empty FY
  useEffect(() => {
    const cid = getClientId(selectedClient);
    if (!currentFyIsEmpty || !cid) return;
    if (budgetFetchedForClientRef.current === cid) return;
    loadBudgetExpenses(true);
  }, [currentFyIsEmpty, selectedClient, getClientId, loadBudgetExpenses]);

  // Compute monthly totals per FY for dropdown labels & smart defaults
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
    if (!isAdmin || selectedFyIdx <= 0 || !expensesData?.fyConfigs?.length || !activeFyStartYm) return [];
    const prevFy = expensesData.fyConfigs[selectedFyIdx - 1];
    if (!prevFy) return [];
    const prevTxnSet = new Set();
    for (const mSet of txnCategoriesByFyMonth?.[selectedFyIdx] || []) {
      if (!(mSet instanceof Set)) continue;
      for (const name of mSet) prevTxnSet.add(name);
    }
    return unusedNonSystemExpenses.filter((exp) => {
      const prevRel = evaluatePmaExpenseFyRelevance(exp, prevFy, {
        txnCategorySetForFy: prevTxnSet,
        optimisticVis: optimisticFyVis[getExpRowKey(exp)] || null,
        thousandsSeparator,
      });
      return prevRel.isRelevant;
    });
  }, [isAdmin, selectedFyIdx, expensesData?.fyConfigs, activeFyStartYm, txnCategoriesByFyMonth, unusedNonSystemExpenses, optimisticFyVis, thousandsSeparator]);

  const budgetQuickPlan = useMemo(() => {
    if (!currentFyIsEmpty || !budgetExpensesData?.hasBudget) return null;
    return computeBulkCopyPlan({
      expensesData,
      budgetExpensesData,
      sourceMode: "budget",
      targetFyIdx: selectedFyIdx,
      targetMonthIndices: currentFyUnlockedMonthIndices,
      categoryScope: "all",
      overwriteMode: "overwrite",
      currencySymbol,
      createMissingCategories: true,
    });
  }, [
    currentFyIsEmpty,
    budgetExpensesData,
    expensesData,
    selectedFyIdx,
    currentFyUnlockedMonthIndices,
    currencySymbol,
  ]);

  const copyModalPlan = useMemo(() => {
    if (!copyModal.isOpen || !expensesData) return null;
    return computeBulkCopyPlan({
      expensesData,
      budgetExpensesData,
      sourceMode: copyModal.sourceMode,
      sourceFyIdx: copyModal.sourceFyIdx,
      sourceMonthIdx: copyModal.sourceMonthIdx,
      targetFyIdx: copyModal.targetFyIdx,
      targetMonthIndices: copyModal.targetMonthIndices,
      categoryScope: copyModal.categoryScope,
      overwriteMode: copyModal.overwriteMode,
      currencySymbol,
      createMissingCategories: copyModal.createMissingCategories,
      newCategoryVatMap: copyModal.newCategoryVatMap,
      deductRecharged: copyModal.deductRecharged,
      rechargedMode: copyModal.rechargedMode,
      rechargedTargetKey: copyModal.rechargedTargetKey,
    });
  }, [copyModal, expensesData, budgetExpensesData, currencySymbol]);

  const getDefaultSingleMonthSource = useCallback((targetIdx = selectedFyIdx) => {
    const fys = expensesData?.fyConfigs || [];
    if (targetIdx > 0 && fys[targetIdx - 1]) {
      const prevFy = fys[targetIdx - 1];
      const mTotals = fyMonthTotals[prevFy.id]?.months || [];
      for (let i = prevFy.monthCols.length - 1; i >= 0; i--) {
        if ((mTotals[i] || 0) !== 0) {
          return { fyIdx: targetIdx - 1, monthIdx: i };
        }
      }
      return { fyIdx: targetIdx - 1, monthIdx: Math.max(0, prevFy.monthCols.length - 1) };
    }
    if (copiedColumn) {
      return { fyIdx: copiedColumn.fyIdx, monthIdx: copiedColumn.monthIdx };
    }
    for (let f = fys.length - 1; f >= 0; f--) {
      const mTotals = fyMonthTotals[fys[f].id]?.months || [];
      for (let i = fys[f].monthCols.length - 1; i >= 0; i--) {
        if ((mTotals[i] || 0) !== 0) {
          return { fyIdx: f, monthIdx: i };
        }
      }
    }
    return { fyIdx: targetIdx, monthIdx: 0 };
  }, [expensesData?.fyConfigs, fyMonthTotals, selectedFyIdx, copiedColumn]);

  const openCopyModal = useCallback((overrides = {}) => {
    const fys = expensesData?.fyConfigs || [];
    const tFyIdx = overrides.targetFyIdx ?? selectedFyIdx;
    const tFy = fys[tFyIdx];
    const defaultUnlocked = (tFy?.monthCols || [])
      .map((m, idx) => (!m.isReconciled ? idx : -1))
      .filter((idx) => idx !== -1);
    const defaultSrc = getDefaultSingleMonthSource(tFyIdx);
    const nextSourceMode = overrides.sourceMode || "month";
    const nextSourceFyIdx =
      overrides.sourceFyIdx !== undefined
        ? overrides.sourceFyIdx
        : nextSourceMode === "fy"
          ? Math.max(0, tFyIdx - 1)
          : defaultSrc.fyIdx;
    const nextSourceMonthIdx =
      overrides.sourceMonthIdx !== undefined ? overrides.sourceMonthIdx : defaultSrc.monthIdx;

    setColumnMenu(null);
    setContextMenu(null);
    const nextCopyModal = {
      isOpen: true,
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
    copyModalBaselineRef.current = JSON.stringify({
      sourceMode: nextCopyModal.sourceMode,
      sourceFyIdx: nextCopyModal.sourceFyIdx,
      sourceMonthIdx: nextCopyModal.sourceMonthIdx,
      targetFyIdx: nextCopyModal.targetFyIdx,
      targetMonthIndices: nextCopyModal.targetMonthIndices,
      categoryScope: nextCopyModal.categoryScope,
      overwriteMode: nextCopyModal.overwriteMode,
      createMissingCategories: nextCopyModal.createMissingCategories,
      newCategoryVatMap: nextCopyModal.newCategoryVatMap,
      deductRecharged: nextCopyModal.deductRecharged,
      rechargedMode: nextCopyModal.rechargedMode,
      rechargedTargetKey: nextCopyModal.rechargedTargetKey,
    });
    setCopyModal(nextCopyModal);

    if (nextSourceMode === "budget") {
      loadBudgetExpenses(true);
    }
  }, [expensesData?.fyConfigs, selectedFyIdx, getDefaultSingleMonthSource, loadBudgetExpenses]);

  const handleCopyMonthColumn = useCallback((fyIdx, monthIdx) => {
    const fy = expensesDataRef.current?.fyConfigs?.[fyIdx];
    const mCol = fy?.monthCols?.[monthIdx];
    if (!fy || !mCol) return;
    const valuesByRow = {};
    let categoryCount = 0;
    allEditableExpenses.forEach((exp) => {
      const m = exp.fyData?.[fy.id]?.months?.[monthIdx];
      const v = m?.value || formatMoneyRounded(0, currencySymbol);
      valuesByRow[getExpRowKey(exp)] = v;
      if (exp.sheetRow != null) valuesByRow[exp.sheetRow] = v;
      categoryCount++;
    });
    setCopiedColumn({
      fyIdx,
      fyId: fy.id,
      fyLabel: fy.label,
      colLetter: mCol.colLetter,
      monthLabel: mCol.label,
      isoMonth: mCol.isoMonth || null,
      monthIdx,
      valuesByRow,
      categoryCount,
    });
    showSuccess(`Copied ${mCol.label} (${categoryCount} categories, amounts only).`);
  }, [allEditableExpenses, currencySymbol, showSuccess]);

  const executeBulkCopy = useCallback((plan, summaryLabel, switchToFyIdx = null) => {
    if (!plan || !plan.changes?.length) {
      setError("No unlocked expense amounts matched to update.");
      return false;
    }
    const applied = applyCellChanges(plan.changes, { immediate: true });
    if (!applied) return false;
    if (switchToFyIdx !== null && switchToFyIdx !== selectedFyIdx) {
      setSelectedFyIdx(switchToFyIdx);
    }
    const extraParts = [];
    if (plan.unmatchedExpenseNames?.length > 0) {
      extraParts.push(`${plan.unmatchedExpenseNames.length} unmatched left as-is`);
    }
    if (plan.skippedBudgetOnlyItems?.length > 0) {
      extraParts.push(
        `${plan.skippedBudgetOnlyItems.length} budget-only skipped (${formatMoneyRounded(plan.skippedBudgetOnlyTotal || 0, currencySymbol)})`
      );
    }
    if ((plan.unnamedBudgetRowCount || 0) > 0) {
      extraParts.push(
        `${plan.unnamedBudgetRowCount} unnamed budget ${plan.unnamedBudgetRowCount === 1 ? "line" : "lines"} skipped (${formatMoneyRounded(plan.unnamedBudgetTotal || 0, currencySymbol)})`
      );
    }
    const suffix = extraParts.length > 0 ? ` (${extraParts.join(", ")})` : "";
    showSuccess(`${summaryLabel}${suffix}. Press Ctrl+Z to undo.`);
    return true;
  }, [applyCellChanges, selectedFyIdx, showSuccess, currencySymbol]);

  const executeBudgetCopyWithNewCategories = useCallback(
    async (plan, { targetFyIdx, targetFyLabel, confirmFormulaOverride = false } = {}) => {
      const client = selectedClientRef.current;
      const cid = getClientId(client);
      if (!client || !cid || !plan) return false;

      const hasUpdates = Array.isArray(plan.changes) && plan.changes.length > 0;
      const hasNewCats = Array.isArray(plan.categoriesToCreate) && plan.categoriesToCreate.length > 0;
      if (!hasUpdates && !hasNewCats) {
        setError("No unlocked expense amounts or missing categories matched to apply.");
        return false;
      }

      const expByKey = new Map();
      for (const e of expensesDataRef.current?.expenses || []) {
        if (e?.outgoingItemUuid) expByKey.set(`uuid:${e.outgoingItemUuid}`, e);
        if (e?.sheetRow != null) expByKey.set(`row:${e.sheetRow}`, e);
      }
      const curSym = detectCurrencySymbol(expensesDataRef.current);
      const updates = (plan.changes || []).map((ch) => {
        const exp =
          (ch.outgoingItemUuid ? expByKey.get(`uuid:${ch.outgoingItemUuid}`) : null) ||
          (ch.sheetRow != null ? expByKey.get(`row:${ch.sheetRow}`) : null);
        const monthObj = exp?.fyData?.[ch.fyId]?.months?.find((m) => m.colLetter === ch.colLetter);
        return {
          ...(ch.sheetRow != null ? { sheetRow: ch.sheetRow } : {}),
          ...(exp?.outgoingItemUuid || ch.outgoingItemUuid
            ? { outgoingItemUuid: exp?.outgoingItemUuid || ch.outgoingItemUuid }
            : {}),
          colLetter: ch.colLetter,
          ...(monthObj?.isoMonth ? { monthKey: monthObj.isoMonth } : {}),
          value: formatCurrency(ch.value, curSym),
        };
      });

      const newCategories = (plan.categoriesToCreate || []).map((nc) => ({
        category: nc.category,
        vat: nc.vat || "No",
        deliveryPct: nc.deliveryPct || "0%",
        monthlyEntries: (nc.monthlyEntries || []).map((me) => ({
          colLetter: me.colLetter,
          ...(me.monthKey ? { monthKey: me.monthKey } : {}),
          value: me.value,
        })),
      }));

      const targetFyObj = expensesDataRef.current?.fyConfigs?.[targetFyIdx ?? selectedFyIdx];
      const targetFyStartYm = String(targetFyObj?.fyStartYm || targetFyObj?.monthCols?.[0]?.isoMonth || "").trim();

      setSaving(true);
      setSaveStatus("saving");
      setError(null);
      inFlightSavesRef.current += 1;
      let shouldReload = false;
      let completedMutSeq = 0;

      try {
        const res = await fetch("/api/pma/expenses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_batch",
            clientName: client.clientName,
            clientId: cid,
            ...(targetFyStartYm ? { fyStartYm: targetFyStartYm } : {}),
            updates,
            cellNotes: [],
            newCategories,
            ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const data = await res.json();
        if (data?.requiresFormulaOverride) {
          setCopyModal((prev) => ({ ...prev, isOpen: false }));
          setSaveStatus("idle");
          setFormulaOverridePrompt({
            conflicts: data.formulaConflicts || [],
            message: data.error || "",
            onConfirmAction: () =>
              executeBudgetCopyWithNewCategories(plan, {
                targetFyIdx,
                targetFyLabel,
                confirmFormulaOverride: true,
              }),
          });
          return false;
        }
        if (!res.ok || !data.success) {
          throw new Error(data.error || "Failed to apply budget copy");
        }

        if (activeClientIdRef.current === cid) {
          mutationSeqRef.current += 1;
          completedMutSeq = mutationSeqRef.current;
          shouldReload = true;
          invalidateCachedClientData?.(cid, "expenses");
          setUndoStack([]);
          setRedoStack([]);
          if (targetFyIdx !== undefined && targetFyIdx !== null && targetFyIdx !== selectedFyIdx) {
            setSelectedFyIdx(targetFyIdx);
          }
          setCopyModal((prev) => ({ ...prev, isOpen: false }));

          const createdCount = Number(data.createdCategoriesCount ?? newCategories.length);
          const parts = [];
          if (createdCount > 0) {
            parts.push(`Created ${createdCount} missing ${createdCount === 1 ? "category" : "categories"}`);
          }
          if (plan.affectedCategoryCount > 0) {
            parts.push(
              `updated ${plan.affectedCategoryCount} existing ${plan.affectedCategoryCount === 1 ? "category" : "categories"}`
            );
          }
          const extraParts = [];
          if (plan.unmatchedExpenseNames?.length > 0) {
            extraParts.push(`${plan.unmatchedExpenseNames.length} unmatched left as-is`);
          }
          if (plan.skippedBudgetOnlyItems?.length > 0) {
            extraParts.push(
              `${plan.skippedBudgetOnlyItems.length} budget-only skipped (${formatMoneyRounded(plan.skippedBudgetOnlyTotal || 0, curSym)})`
            );
          }
          if ((plan.unnamedBudgetRowCount || 0) > 0) {
            extraParts.push(
              `${plan.unnamedBudgetRowCount} unnamed budget ${plan.unnamedBudgetRowCount === 1 ? "line" : "lines"} skipped (${formatMoneyRounded(plan.unnamedBudgetTotal || 0, curSym)})`
            );
          }
          const mainText = parts.length > 0
            ? `${parts.join(" and ")} in ${targetFyLabel || "selected financial year"}`
            : `Applied budget copy in ${targetFyLabel || "selected financial year"}`;
          const suffix = extraParts.length > 0 ? ` (${extraParts.join(", ")})` : "";
          showSuccess(`${mainText}${suffix}.`);
          setSaveStatus("saved");
          setTimeout(() => {
            setSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
          }, 2500);
        }
        return true;
      } catch (err) {
        console.error("Budget copy with new categories failed:", err);
        if (activeClientIdRef.current === cid) {
          setSaveStatus("error");
          setError(err.message || "Failed to apply budget copy");
        }
        return false;
      } finally {
        inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1);
        setSaving(false);
        if (shouldReload && activeClientIdRef.current === cid) {
          fetchExpenses(client, true, true, completedMutSeq);
        }
      }
    },
    [getClientId, invalidateCachedClientData, selectedFyIdx, showSuccess, fetchExpenses]
  );

  // Reset month-cell mouse origin flag on window mouseup
  useEffect(() => {
    const handleMouseUpReset = () => {
      dragOriginWasMonthCellRef.current = false;
    };
    window.addEventListener("mouseup", handleMouseUpReset);
    return () => window.removeEventListener("mouseup", handleMouseUpReset);
  }, []);

  // ── DRAG-TO-FILL HANDLERS (ROW & COLUMN) ───────────────────────────────────
  const handleDragFillMouseDown = (e, exp, monthCol, rowIdx, monthIdx) => {
    if (!isAdmin || exp.isSystemRow || !currentFy) return;
    e.stopPropagation();
    e.preventDefault();
    setContextMenu(null);

    isDraggingFillRef.current = true;
    const initialRange = {
      startRowIdx: rowIdx,
      startMonthIdx: monthIdx,
      endRowIdx: rowIdx,
      endMonthIdx: monthIdx,
      axis: "row",
    };
    latestDragRangeRef.current = initialRange;
    setDragRange(initialRange);

    const handleWindowMouseMove = (moveEvent) => {
      if (!isDraggingFillRef.current) return;

      // Auto-scroll horizontal container near edges
      const scroller = tableScrollRef.current;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (moveEvent.clientX > rect.right - 40) {
          scroller.scrollLeft += 18;
        } else if (moveEvent.clientX < rect.left + 40) {
          scroller.scrollLeft -= 18;
        }
      }

      const targetElem = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const cellElem = targetElem?.closest("[data-exp-row-idx][data-exp-month-idx]");
      if (cellElem) {
        const hoverRowIdx = parseInt(cellElem.getAttribute("data-exp-row-idx"), 10);
        const hoverMonthIdx = parseInt(cellElem.getAttribute("data-exp-month-idx"), 10);
        if (!isNaN(hoverRowIdx) && !isNaN(hoverMonthIdx)) {
          const dRow = Math.abs(hoverRowIdx - rowIdx);
          const dCol = Math.abs(hoverMonthIdx - monthIdx);
          const nextRange = dCol >= dRow
            ? { startRowIdx: rowIdx, startMonthIdx: monthIdx, endRowIdx: rowIdx, endMonthIdx: hoverMonthIdx, axis: "row" }
            : { startRowIdx: rowIdx, startMonthIdx: monthIdx, endRowIdx: hoverRowIdx, endMonthIdx: monthIdx, axis: "col" };
          latestDragRangeRef.current = nextRange;
          setDragRange(nextRange);
        }
      }
    };

    const handleWindowMouseUp = () => {
      isDraggingFillRef.current = false;
      dragOriginWasMonthCellRef.current = false;
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);

      const finalRange = latestDragRangeRef.current;
      latestDragRangeRef.current = null;
      setDragRange(null);

      if (!finalRange) return;
      const srcRow = visibleRows[finalRange.startRowIdx];
      const srcMonthData = srcRow?.fyData?.[currentFy.id]?.months?.[finalRange.startMonthIdx];
      if (!srcRow || !srcMonthData) return;

      const srcValue = srcMonthData.value || "£0";
      const srcNote = srcMonthData.note || "";
      const changes = [];

      if (finalRange.axis === "row") {
        const minM = Math.min(finalRange.startMonthIdx, finalRange.endMonthIdx);
        const maxM = Math.max(finalRange.startMonthIdx, finalRange.endMonthIdx);
        for (let mIdx = minM; mIdx <= maxM; mIdx++) {
          if (mIdx === finalRange.startMonthIdx) continue;
          const targetMonth = currentFy.monthCols[mIdx];
          if (!targetMonth || targetMonth.isReconciled || srcRow.isSystemRow) continue;
          changes.push({
            sheetRow: srcRow.sheetRow,
            colLetter: targetMonth.colLetter,
            fyId: currentFy.id,
            value: srcValue,
            note: srcNote,
          });
        }
      } else {
        const minR = Math.min(finalRange.startRowIdx, finalRange.endRowIdx);
        const maxR = Math.max(finalRange.startRowIdx, finalRange.endRowIdx);
        const targetMonth = currentFy.monthCols[finalRange.startMonthIdx];
        if (targetMonth && !targetMonth.isReconciled) {
          for (let rIdx = minR; rIdx <= maxR; rIdx++) {
            if (rIdx === finalRange.startRowIdx) continue;
            const targetRow = visibleRows[rIdx];
            if (!targetRow || targetRow.isSystemRow) continue;
            changes.push({
              sheetRow: targetRow.sheetRow,
              outgoingItemUuid: targetRow.outgoingItemUuid || null,
              colLetter: targetMonth.colLetter,
              fyId: currentFy.id,
              value: srcValue,
              note: srcNote,
            });
          }
        }
      }

      if (changes.length > 0) {
        applyCellChanges(changes);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
  };

  // ── HANDLER: TOGGLE VAT (Col B) ──────────────────────────────────────────
  const handleToggleVat = async (exp, newVat) => {
    if (!selectedClient || !isAdmin) return;
    const expKey = getExpRowKey(exp);
    setSaving(true);
    setSavingRowAction(`vat-${expKey}`);
    setError(null);
    try {
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_metadata",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: exp.sheetRow,
          ...(exp.outgoingItemUuid ? { outgoingItemUuid: exp.outgoingItemUuid } : {}),
          category: exp.category,
          vat: newVat,
          deliveryPct: exp.deliveryPct,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to update VAT");
      setExpensesData((prev) => {
        if (!prev?.expenses) return prev;
        return {
          ...prev,
          expenses: prev.expenses.map((e) =>
            getExpRowKey(e) === expKey ? { ...e, vat: newVat } : e
          ),
        };
      });
      mutationSeqRef.current += 1;
      invalidateCachedClientData?.(getClientId(selectedClient), "expenses");
      showSuccess(`Updated VAT for "${exp.category}" to ${newVat}.`);
      fetchExpenses(selectedClient, true, true, mutationSeqRef.current);
    } catch (err) {
      console.error("Update VAT error:", err);
      const msg = err.message || "Failed to update VAT";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
      setSavingRowAction(null);
    }
  };

  // ── HANDLER: MOVE EXPENSE (Delivery vs Non-Delivery) ─────────────────────
  const handleMoveDelivery = async (exp, targetIsDelivery) => {
    if (!selectedClient || !isAdmin) return;
    const expKey = getExpRowKey(exp);
    setSaving(true);
    setSavingRowAction(`move-${expKey}`);
    setError(null);
    try {
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "toggle_delivery",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: exp.sheetRow,
          ...(exp.outgoingItemUuid ? { outgoingItemUuid: exp.outgoingItemUuid } : {}),
          targetDelivery: targetIsDelivery,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to move expense");
      setExpensesData((prev) => {
        if (!prev?.expenses) return prev;
        return {
          ...prev,
          expenses: prev.expenses.map((e) =>
            getExpRowKey(e) === expKey
              ? {
                ...e,
                deliveryPct: targetIsDelivery ? "100%" : "0%",
                isDelivery: targetIsDelivery,
              }
              : e
          ),
        };
      });
      mutationSeqRef.current += 1;
      invalidateCachedClientData?.(getClientId(selectedClient), "expenses");
      showSuccess(`Moved "${exp.category}" to ${targetIsDelivery ? "Delivery" : "Non-delivery"}.`);
      fetchExpenses(selectedClient, true, true, mutationSeqRef.current);
    } catch (err) {
      console.error("Move expense error:", err);
      const msg = err.message || "Failed to move expense";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
      setSavingRowAction(null);
      setDraggingRow(null);
      setDragOverSection(null);
    }
  };

  // ── HANDLER: SAVE CATEGORY NAME ──────────────────────────────────────────
  const handleSaveCategoryName = async () => {
    if (!selectedClient || !editingCategory || !isAdmin) return;
    const editExpKey = getExpRowKey(editingCategory);
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_metadata",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: editingCategory.sheetRow,
          ...(editingCategory.outgoingItemUuid ? { outgoingItemUuid: editingCategory.outgoingItemUuid } : {}),
          category: categoryNameInput,
          vat: editingCategory.vat,
          deliveryPct: editingCategory.deliveryPct,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to update category name");
      setExpensesData((prev) => {
        if (!prev?.expenses) return prev;
        return {
          ...prev,
          expenses: prev.expenses.map((e) =>
            getExpRowKey(e) === editExpKey
              ? { ...e, category: categoryNameInput.trim() }
              : e
          ),
        };
      });
      mutationSeqRef.current += 1;
      invalidateCachedClientData?.(getClientId(selectedClient), "expenses");
      setEditingCategory(null);
      showSuccess(`Updated category to "${categoryNameInput}".`);
      fetchExpenses(selectedClient, true, true, mutationSeqRef.current);
    } catch (err) {
      console.error("Save category name error:", err);
      const msg = err.message || "Failed to update category name";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  // ── HANDLER: SAVE SINGLE MONTH AMOUNT ─────────────────────────────────────
  const handleSaveAmount = async () => {
    if (!selectedClient || !editingCell || !isAdmin || !currentFy) return;
    setError(null);
    const changed = applyCellChanges(
      [{
        sheetRow: editingCell.sheetRow,
        outgoingItemUuid: editingCell.outgoingItemUuid || null,
        colLetter: editingCell.colLetter,
        fyId: currentFy.id,
        value: cellInputValue,
        note: cellNoteValue,
      }],
      { immediate: true }
    );
    const label = editingCell.label;
    const category = editingCell.category;
    setEditingCell(null);
    if (changed) {
      showSuccess(`Updated ${label} amount for "${category}".`);
    }
  };

  // ── HANDLER: SET EXPENSE PER-FY VISIBILITY (PIN / HIDE) ─────────────────
  const handleSetExpenseFyVisibility = useCallback(
    async (targetExpenses = [], visibility = "pinned", fyStartYmOverride = activeFyStartYm) => {
      const client = selectedClientRef.current;
      const cid = getClientId(client);
      if (!client || !cid || !isAdmin || !fyStartYmOverride || !Array.isArray(targetExpenses) || targetExpenses.length === 0) {
        return false;
      }
      const cleanVis = visibility === "hidden" ? "hidden" : "pinned";
      const items = targetExpenses
        .filter((e) => e && !e.isSystemRow)
        .map((e) => ({
          ...(e.outgoingItemUuid ? { outgoingItemUuid: e.outgoingItemUuid } : {}),
          ...(e.sheetRow != null ? { sheetRow: e.sheetRow } : {}),
          section: "expense",
          name: e.category || "",
        }));
      if (items.length === 0) return false;

      const prevSnapshot = {};
      const keyLabel = targetExpenses.length === 1 ? getExpRowKey(targetExpenses[0]) : `batch:${targetExpenses.length}`;
      setTogglingVisKey(keyLabel);
      setError(null);

      setOptimisticFyVis((prev) => {
        const next = { ...prev };
        for (const e of targetExpenses) {
          if (!e || e.isSystemRow) continue;
          const k = getExpRowKey(e);
          prevSnapshot[k] = prev[k];
          next[k] = { ...(prev[k] || {}), [fyStartYmOverride]: cleanVis };
        }
        return next;
      });

      try {
        const res = await fetch("/api/pma/expenses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_fy_visibility",
            clientName: client.clientName,
            clientId: cid,
            fyStartYm: fyStartYmOverride,
            visibility: cleanVis,
            items,
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to update visibility");
        }
        mutationSeqRef.current += 1;
        invalidateCachedClientData?.(cid, "expenses");
        if (targetExpenses.length === 1) {
          const singleName = targetExpenses[0].category;
          showSuccess(
            cleanVis === "pinned"
              ? `Pinned "${singleName}" to ${currentFy?.label || "this financial year"}.`
              : `Hid "${singleName}" from ${currentFy?.label || "this financial year"}.`
          );
        } else {
          showSuccess(
            cleanVis === "pinned"
              ? `Brought over ${items.length} ${items.length === 1 ? "category" : "categories"} to ${currentFy?.label || "this financial year"}.`
              : `Hid ${items.length} unused ${items.length === 1 ? "category" : "categories"}.`
          );
        }
        fetchExpenses(client, true, true, mutationSeqRef.current);
        return true;
      } catch (err) {
        console.error("Set expense FY visibility error:", err);
        setOptimisticFyVis((prev) => {
          const next = { ...prev };
          for (const [k, oldVal] of Object.entries(prevSnapshot)) {
            if (oldVal === undefined) delete next[k];
            else next[k] = oldVal;
          }
          return next;
        });
        const msg = err?.message || "Failed to update visibility";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return false;
      } finally {
        setTogglingVisKey(null);
      }
    },
    [activeFyStartYm, currentFy?.label, fetchExpenses, getClientId, invalidateCachedClientData, isAdmin, isSysAdmin, showSuccess]
  );

  // ── HANDLER: ADD NEW EXPENSE (writes to next empty row or re-pins existing) ─
  const handleAddNewExpense = async (e) => {
    e?.preventDefault();
    if (!selectedClient || !isAdmin || !newExpName.trim()) return;
    setSaving(true);
    setError(null);
    try {
      const trimmedName = newExpName.trim();
      const res = await fetch("/api/pma/expenses", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_expense",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          category: trimmedName,
          vat: newExpVat,
          deliveryPct: newExpDelivery,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to add expense");
      mutationSeqRef.current += 1;
      invalidateCachedClientData?.(getClientId(selectedClient), "expenses");
      setNewExpName("");
      showSuccess(
        data.alreadyExisted
          ? `Pinned existing category "${trimmedName}" to ${currentFy?.label || "this financial year"}.`
          : `Added new expense "${trimmedName}" successfully.`
      );
      fetchExpenses(selectedClient, true, true, mutationSeqRef.current);
    } catch (err) {
      console.error("Add expense error:", err);
      const msg = err.message || "Failed to add expense";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setSaving(false);
    }
  };

  // Drag and drop handlers
  const handleDragStart = (e, exp) => {
    setDraggingRow(exp);
    e.dataTransfer.setData("text/plain", String(exp.sheetRow));
    e.dataTransfer.effectAllowed = "move";
  };

  const handleDragOver = (e, section) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    if (dragOverSection !== section) setDragOverSection(section);
  };

  const handleDrop = (e, targetSection) => {
    e.preventDefault();
    if (!draggingRow) return;
    const targetIsDelivery = targetSection === "delivery";
    if (draggingRow.isDelivery !== targetIsDelivery) {
      handleMoveDelivery(draggingRow, targetIsDelivery);
    }
    setDraggingRow(null);
    setDragOverSection(null);
  };

  // Render an expense table row
  const renderExpenseRow = (exp) => {
    const months = exp.fyData?.[currentFy?.id]?.months || [];
    const fyTotal = exp.fyData?.[currentFy?.id]?.total || "£0";
    const isSystemRow = Boolean(exp.isSystemRow);
    const canDragRow = isAdmin && !isSystemRow;
    const rowKey = getExpRowKey(exp);
    const rowIdx = rowIndexMap.get(rowKey) ?? rowIndexMap.get(exp.sheetRow);
    const rel = expenseRelevanceByKey.map.get(rowKey);
    const isUnusedRow = Boolean(rel && !rel.isRelevant);
    const isTogglingThis = togglingVisKey === rowKey;

    return (
      <tr
        key={getExpRowKey(exp)}
        draggable={canDragRow}
        onDragStart={(e) => {
          if (!canDragRow || isDraggingFillRef.current || dragOriginWasMonthCellRef.current) {
            e.preventDefault();
            return;
          }
          handleDragStart(e, exp);
        }}
        onDragEnd={() => {
          setDraggingRow(null);
          setDragOverSection(null);
        }}
        style={{
          background: isSystemRow ? "#f8fafc" : "#ffffff",
          borderBottom: "1px solid #f1f5f9",
          transition: "background 0.1s",
          opacity: draggingRow && getExpRowKey(draggingRow) === getExpRowKey(exp) ? 0.4 : 1,
        }}
      >
        {/* Drag / Move Control */}
        <td className="pma-exp-td-move" style={{ textAlign: "center", cursor: canDragRow ? "grab" : "default" }}>
          {isAdmin && !isSystemRow && (
            <button
              type="button"
              onClick={() => handleMoveDelivery(exp, !exp.isDelivery)}
              disabled={saving}
              style={{
                background: "#f1f5f9",
                border: "1px solid #cbd5e1",
                borderRadius: "4px",
                padding: "2px 6px",
                fontSize: "11px",
                cursor: saving ? "default" : "pointer",
                color: exp.isDelivery ? "#475569" : "#166534",
                fontWeight: 700,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
              }}
              title={exp.isDelivery ? "Click to move to non-delivery" : "Click to move to delivery"}
            >
              {savingRowAction === `move-${getExpRowKey(exp)}` ? <Spinner size={10} color="#2563eb" /> : (exp.isDelivery ? "↓" : "↑")}
            </button>
          )}
        </td>

        {/* Category Name (Col A) */}
        <td className="pma-exp-td-cat" title={exp.category} style={{ textAlign: "left", fontWeight: 600, color: isUnusedRow ? "#64748b" : "#1e293b", cursor: canDragRow ? "grab" : "default", opacity: isUnusedRow ? 0.85 : 1 }}>
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: "5px", minWidth: 0, flex: 1 }}>
              <span
                className="pma-exp-cat-name"
                onClick={() => {
                  if (isAdmin && !isSystemRow) {
                    setEditingCategory(exp);
                    setCategoryNameInput(exp.category);
                  }
                }}
                style={{ cursor: isAdmin && !isSystemRow ? "pointer" : "default" }}
                title={isAdmin && !isSystemRow ? `${exp.category} (click to edit)` : exp.category}
              >
                {exp.category}
              </span>
              {isSystemRow && (
                <span
                  title={
                    isSysAdmin
                      ? `System row (Row ${exp.sheetRow}) — controlled automatically from Confirmed recharged expenses and Client settings`
                      : "Calculated automatically from recharged expenses on confirmed jobs"
                  }
                  style={{
                    fontSize: "10px",
                    fontWeight: 600,
                    color: "#475569",
                    background: "#e2e8f0",
                    borderRadius: "4px",
                    padding: "1px 6px",
                  }}
                >
                  Auto
                </span>
              )}
              {isUnusedRow && (
                <span
                  style={{
                    fontSize: "10px",
                    fontWeight: 600,
                    color: "#64748b",
                    background: "#f1f5f9",
                    border: "1px solid #cbd5e1",
                    borderRadius: "999px",
                    padding: "0px 6px",
                    flexShrink: 0,
                  }}
                >
                  Unused
                </span>
              )}
            </div>
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexShrink: 0 }}>
              {isAdmin && rel?.canPin && activeFyStartYm && (
                <button
                  type="button"
                  disabled={Boolean(togglingVisKey)}
                  onClick={() => handleSetExpenseFyVisibility([exp], "pinned")}
                  title={`Keep visible in ${currentFy?.label || "this financial year"}`}
                  style={{
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    color: "#1d4ed8",
                    borderRadius: "4px",
                    fontSize: "10.5px",
                    fontWeight: 600,
                    padding: "1px 6px",
                    cursor: togglingVisKey ? "wait" : "pointer",
                  }}
                >
                  {isTogglingThis ? "..." : "Pin"}
                </button>
              )}
              {isAdmin && rel?.canHide && activeFyStartYm && (
                <button
                  type="button"
                  disabled={Boolean(togglingVisKey)}
                  onClick={() => handleSetExpenseFyVisibility([exp], "hidden")}
                  title={`Hide unused category in ${currentFy?.label || "this financial year"}`}
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #cbd5e1",
                    color: "#475569",
                    borderRadius: "4px",
                    fontSize: "10.5px",
                    fontWeight: 600,
                    padding: "1px 6px",
                    cursor: togglingVisKey ? "wait" : "pointer",
                  }}
                >
                  {isTogglingThis ? "..." : "Hide"}
                </button>
              )}
              {isAdmin && !isSystemRow && (
                <button
                  type="button"
                  onClick={() => {
                    setEditingCategory(exp);
                    setCategoryNameInput(exp.category);
                  }}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#94a3b8",
                    cursor: "pointer",
                    fontSize: "12px",
                    padding: 0,
                  }}
                  title="Edit category name"
                >
                  ✎
                </button>
              )}
            </div>
          </div>
        </td>

        {/* VAT? Chooser (Col B) */}
        <td className="pma-exp-td-vat" style={{ textAlign: "center" }}>
          {isAdmin && !isSystemRow ? (
            <select
              className="pma-exp-vat-select"
              value={exp.vat}
              onChange={(e) => handleToggleVat(exp, e.target.value)}
              disabled={saving}
              style={{
                fontSize: "11px",
                fontWeight: 700,
                borderRadius: "4px",
                border: "1px solid #cbd5e1",
                background: exp.vat === "Yes" ? "#eff6ff" : "#f8fafc",
                color: exp.vat === "Yes" ? "#1d4ed8" : "#475569",
                cursor: "pointer",
                outline: "none",
              }}
            >
              <option value="No">No</option>
              <option value="Yes">Yes</option>
            </select>
          ) : (
            <span
              style={{
                fontSize: "11px",
                fontWeight: 700,
                color: exp.vat === "Yes" ? "#1d4ed8" : "#64748b",
              }}
            >
              {exp.vat}
            </span>
          )}
        </td>

        {/* 12 Months Columns */}
        {months.map((m, monthIdx) => {
          const isLocked = Boolean(m.isReconciled);
          const canEditCell = isAdmin && !isLocked && !isSystemRow;
          const isSameExpCellRow = (cellObj) =>
            Boolean(
              cellObj &&
                (exp.outgoingItemUuid && cellObj.outgoingItemUuid
                  ? cellObj.outgoingItemUuid === exp.outgoingItemUuid
                  : exp.sheetRow != null && cellObj.sheetRow === exp.sheetRow)
            );
          const isActive = isSameExpCellRow(activeCell) && activeCell?.colLetter === m.colLetter;
          const isCopied = isSameExpCellRow(copiedCell) && copiedCell?.colLetter === m.colLetter;
          const yearIndex = selectedFyIdx + 1;
          const parsedVal = parseMoney(m.value, thousandsSeparator);
          const hasCatTxns = Boolean(
            txnCategoriesByFyMonth?.[yearIndex]?.[monthIdx]?.has(normalizeTxnCategoryName(exp.category))
          );
          const canViewBreakdown = Boolean(
            isLocked &&
            outgoingsAdapter &&
            ((m.value && m.value !== "—" && m.value !== "" && Math.abs(parsedVal) >= 0.001) || hasCatTxns)
          );

          const isDragTarget = Boolean(
            dragRange &&
            rowIdx !== undefined &&
            (
              (dragRange.axis === "row" &&
                rowIdx === dragRange.startRowIdx &&
                monthIdx >= Math.min(dragRange.startMonthIdx, dragRange.endMonthIdx) &&
                monthIdx <= Math.max(dragRange.startMonthIdx, dragRange.endMonthIdx)) ||
              (dragRange.axis === "col" &&
                monthIdx === dragRange.startMonthIdx &&
                rowIdx >= Math.min(dragRange.startRowIdx, dragRange.endRowIdx) &&
                rowIdx <= Math.max(dragRange.startRowIdx, dragRange.endRowIdx))
            )
          );

          const isDragSource = Boolean(
            dragRange &&
            rowIdx === dragRange.startRowIdx &&
            monthIdx === dragRange.startMonthIdx
          );

          let cellBg = isLocked ? "#f8fafc" : "transparent";
          if (isDragTarget && !isDragSource) {
            cellBg = canEditCell ? "#dbeafe" : "#f1f5f9";
          } else if (isActive) {
            cellBg = "#eff6ff";
          }

          let cellShadow = "none";
          if (isActive) {
            cellShadow = "inset 0 0 0 2px #0066cc";
          } else if (isDragTarget) {
            cellShadow = canEditCell ? "inset 0 0 0 1.5px #3b82f6" : "inset 0 0 0 1px #94a3b8";
          } else if (isCopied) {
            cellShadow = "inset 0 0 0 2px dashed #16a34a";
          }

          const openInlineEdit = () => {
            if (!canEditCell) return;
            committedByKeyRef.current = false;
            setEditingCell({
              sheetRow: exp.sheetRow,
              outgoingItemUuid: exp.outgoingItemUuid || null,
              colLetter: m.colLetter,
              label: m.monthLabel,
              value: m.value,
              category: exp.category,
              note: m.note || "",
              isReconciled: isLocked,
              inline: true,
              quickEntry: false,
              selectAllOnOpen: true,
              caretAtEnd: false,
            });
            setCellInputValue(m.value || "");
            setCellNoteValue(m.note || "");
          };

          const isInlineEditing = Boolean(
            editingCell?.inline &&
            editingCell?.sheetRow === exp.sheetRow &&
            editingCell?.colLetter === m.colLetter &&
            (!editingCell?.outgoingItemUuid || !exp.outgoingItemUuid || editingCell.outgoingItemUuid === exp.outgoingItemUuid)
          );

          const commitInlineEditAndMove = (dir = null) => {
            if (!editingCell) return;
            setEditingCell(null);
            applyCellChanges([{
              sheetRow: exp.sheetRow,
              outgoingItemUuid: exp.outgoingItemUuid || null,
              colLetter: m.colLetter,
              fyId: currentFy.id,
              value: cellInputValue,
            }]);

            if (!dir || rowIdx === undefined || !currentFy?.monthCols?.length) {
              return;
            }

            const nextCoord = findNextGridCoordinate({
              row: rowIdx,
              col: monthIdx,
              rowCount: visibleRows.length,
              colCount: currentFy.monthCols.length,
              dir,
              wrapHorizontal: true,
              isEditable: (r, c) => {
                const candidateExp = visibleRows[r];
                const candidateCol = currentFy.monthCols[c];
                const candidateMonth = candidateExp?.fyData?.[currentFy.id]?.months?.[c];
                return Boolean(
                  candidateExp &&
                  candidateCol &&
                  !candidateExp.isSystemRow &&
                  !candidateMonth?.isReconciled
                );
              },
            });

            if (!nextCoord) {
              return;
            }

            const nextExp = visibleRows[nextCoord.row];
            const nextCol = currentFy.monthCols[nextCoord.col];
            setActiveCell({
              sheetRow: nextExp.sheetRow,
              outgoingItemUuid: nextExp.outgoingItemUuid || null,
              colLetter: nextCol.colLetter,
            });
            scrollGridCellIntoView('[data-exp-active="true"]');
          };

          const cellNum = parseMoney(m.value, thousandsSeparator);
          return (
            <td
              key={m.colLetter}
              className="pma-exp-td-month"
              data-exp-row-idx={rowIdx}
              data-exp-month-idx={monthIdx}
              data-exp-active={isActive ? "true" : undefined}
              data-sum-key={`exp:${currentFy.id}:${getExpRowKey(exp)}:${m.colLetter}`}
              data-sum-value={cellNum}
              onMouseDown={() => {
                dragOriginWasMonthCellRef.current = true;
              }}
              onClick={(e) => {
                setContextMenu(null);
                setColumnMenu(null);
                if (isInlineEditing) return;
                const wasAlreadyActive = isActive;
                setActiveCell({
                  sheetRow: exp.sheetRow,
                  outgoingItemUuid: exp.outgoingItemUuid || null,
                  colLetter: m.colLetter,
                });
                if (canViewBreakdown) {
                  openCategoryBreakdownPopover(e.currentTarget.getBoundingClientRect(), {
                    categoryName: exp.category,
                    periodLabel: m.monthLabel,
                    monthIdx,
                    cellValue: m.value,
                  });
                } else if (wasAlreadyActive && canEditCell) {
                  openInlineEdit();
                }
              }}
              onDoubleClick={() => {
                setContextMenu(null);
                setColumnMenu(null);
                openInlineEdit();
              }}
              onContextMenu={(e) => {
                if (!isAdmin) return;
                e.preventDefault();
                setColumnMenu(null);
                setActivePopover(null);
                setActiveCell({ sheetRow: exp.sheetRow, outgoingItemUuid: exp.outgoingItemUuid || null, colLetter: m.colLetter });
                const menuW = 220;
                const menuH = canViewBreakdown ? 200 : 165;
                const x = typeof window !== "undefined" ? Math.min(e.clientX, window.innerWidth - menuW - 8) : e.clientX;
                const y = typeof window !== "undefined" ? Math.min(e.clientY, window.innerHeight - menuH - 8) : e.clientY;
                setContextMenu({
                  x,
                  y,
                  sheetRow: exp.sheetRow,
                  outgoingItemUuid: exp.outgoingItemUuid || null,
                  colLetter: m.colLetter,
                  monthLabel: m.monthLabel,
                  monthIdx,
                  category: exp.category,
                  value: m.value || "£0",
                  note: m.note || "",
                  canEdit: canEditCell,
                  canViewBreakdown,
                  targetRect: e.currentTarget.getBoundingClientRect(),
                });
              }}
              style={{
                position: "relative",
                fontVariantNumeric: "tabular-nums",
                whiteSpace: "nowrap",
                textAlign: "right",
                color: isLocked || isSystemRow ? "#64748b" : "#0f172a",
                fontWeight: isLocked || isSystemRow ? 400 : 500,
                background: cellBg,
                boxShadow: cellShadow,
                cursor: canViewBreakdown ? "pointer" : isAdmin ? (canEditCell ? "cell" : "default") : "default",
                textDecoration: canViewBreakdown ? "underline dashed #94a3b8 1px" : "none",
                textUnderlineOffset: "2px",
                transition: "background 0.08s",
                userSelect: "none",
              }}
              onMouseEnter={(e) => {
                if (!isActive && !isDragTarget) {
                  if (canViewBreakdown) {
                    e.currentTarget.style.background = "#eef2ff";
                  } else if (canEditCell) {
                    e.currentTarget.style.background = "#f1f7ff";
                  }
                }
              }}
              onMouseLeave={(e) => {
                if (!isActive && !isDragTarget) {
                  e.currentTarget.style.background = isLocked ? "#f8fafc" : "transparent";
                }
              }}
              title={
                canViewBreakdown
                  ? isSystemRow
                    ? `${m.monthLabel} is reconciled — click to view transaction breakdown · Ctrl+C to copy`
                    : isAdmin
                      ? `${m.monthLabel} is reconciled (locked) — click to view transaction breakdown · Ctrl+C or drag corner handle to copy`
                      : `${m.monthLabel} — click to view transaction breakdown`
                  : isSystemRow
                    ? "Calculated automatically (read-only · Ctrl+C to copy)"
                    : isAdmin
                      ? isLocked
                        ? `${m.monthLabel} is reconciled (locked · Ctrl+C or drag corner handle to copy)`
                        : `${m.monthLabel}: Click to select · Double-click to edit · Right-click or Ctrl+C/V to copy & paste · Drag corner handle to fill`
                      : undefined
              }
            >
              <CellNoteIndicator note={m.note} />
              {isInlineEditing ? (
                <input
                  key={`exp-edit-${getExpRowKey(exp)}-${m.colLetter}`}
                  data-pma-sum-ignore="true"
                  type="text"
                  autoFocus
                  value={cellInputValue}
                  onChange={(e) => setCellInputValue(e.target.value)}
                  onMouseDown={() => {
                    setEditingCell((prev) =>
                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                    );
                  }}
                  onFocus={(e) => {
                    if (editingCell?.selectAllOnOpen) {
                      e.target.select();
                    } else if (editingCell?.caretAtEnd) {
                      const len = e.target.value.length;
                      try {
                        e.target.setSelectionRange(len, len);
                      } catch { }
                    }
                  }}
                  onBlur={() => {
                    if (committedByKeyRef.current) {
                      committedByKeyRef.current = false;
                      return;
                    }
                    commitInlineEditAndMove(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "F2") {
                      e.preventDefault();
                      setEditingCell((prev) =>
                        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                      );
                      return;
                    }
                    const navAction = resolveSpreadsheetKeyAction(e, {
                      quickEntryMode: Boolean(editingCell?.quickEntry),
                      allowVertical: true,
                      allowTab: true,
                    });
                    if (!navAction) return;
                    e.preventDefault();
                    e.stopPropagation();
                    committedByKeyRef.current = true;
                    setTimeout(() => {
                      committedByKeyRef.current = false;
                    }, 0);
                    if (navAction.action === "cancel") {
                      setEditingCell(null);
                      return;
                    }
                    commitInlineEditAndMove(navAction.dir);
                  }}
                  style={{
                    width: "100%",
                    height: "100%",
                    padding: "4px 6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    textAlign: "right",
                    border: "2px solid #0066cc",
                    borderRadius: "2px",
                    outline: "none",
                    boxSizing: "border-box",
                    background: "#ffffff",
                    fontFamily: "inherit",
                  }}
                />
              ) : (
                m.value || "£0"
              )}

              {/* Bottom-right Drag Fill Handle on Active Cell */}
              {isActive && isAdmin && !isSystemRow && rowIdx !== undefined && (
                <div
                  data-pma-sum-ignore="true"
                  onClick={(e) => e.stopPropagation()}
                  onMouseDown={(e) => handleDragFillMouseDown(e, exp, m, rowIdx, monthIdx)}
                  style={{
                    position: "absolute",
                    bottom: "-5px",
                    right: "-5px",
                    width: "14px",
                    height: "14px",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    cursor: "crosshair",
                    zIndex: 25,
                  }}
                  title="Drag along row or column to copy value and note"
                >
                  <div
                    style={{
                      width: "8px",
                      height: "8px",
                      background: "#0066cc",
                      border: "1.5px solid #ffffff",
                      borderRadius: "1px",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                    }}
                  />
                </div>
              )}
            </td>
          );
        })}

        {/* FY Total */}
        <td
          className="pma-exp-td-total"
          data-sum-key={`exp_tot:${currentFy.id}:${getExpRowKey(exp)}`}
          data-sum-value={parseMoney(fyTotal, thousandsSeparator)}
          style={{ textAlign: "right", fontWeight: 800, color: "#0047AB", background: "#f8fafc", fontVariantNumeric: "tabular-nums" }}
        >
          {fyTotal}
        </td>
      </tr>
    );
  };

  return (
    <div className="pma-page-container pma-expenses-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
      {/* ── TOP TOOLBAR / HEADER ── */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "16px",
          marginBottom: "20px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
            <button
              type="button"
              onClick={handleBackToClients}
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                cursor: "pointer",
                padding: "6px 12px",
                fontSize: "16px",
                color: "#475569",
                lineHeight: 1,
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                transition: "all 0.15s ease",
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.backgroundColor = "#f1f5f9";
                e.currentTarget.style.borderColor = "#94a3b8";
                e.currentTarget.style.color = "#0f172a";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.backgroundColor = "#ffffff";
                e.currentTarget.style.borderColor = "#cbd5e1";
                e.currentTarget.style.color = "#475569";
              }}
              title="Back to client list"
            >
              ←
            </button>
          )}
          <div>
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Expenses</span>
              {selectedClient && expensesData && (
                <span style={{ fontSize: "12px", background: "#f1f5f9", color: "#475569", padding: "2px 8px", borderRadius: "12px", fontWeight: 600 }}>
                  {deliveryExpenses.length} Delivery · {nonDeliveryExpenses.length} Non-delivery
                </span>
              )}
            </h1>
            {selectedClient && (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {selectedClient.clientName}
              </div>
            )}
          </div>
        </div>

        {selectedClient && (
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            {/* Undo / Redo & Save Status (for editable sessions) */}
            {isAdmin && (
              <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                <div style={{ display: "inline-flex", border: "1px solid #cbd5e1", borderRadius: "6px", overflow: "hidden" }}>
                  <button
                    type="button"
                    onClick={handleUndo}
                    disabled={undoStack.length === 0}
                    style={{
                      background: undoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                      border: "none",
                      padding: "6px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      color: undoStack.length > 0 ? "#1e293b" : "#94a3b8",
                      cursor: undoStack.length > 0 ? "pointer" : "not-allowed",
                      borderRight: "1px solid #cbd5e1",
                    }}
                    title="Undo (Ctrl+Z)"
                  >
                    ↶ Undo
                  </button>
                  <button
                    type="button"
                    onClick={handleRedo}
                    disabled={redoStack.length === 0}
                    style={{
                      background: redoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                      border: "none",
                      padding: "6px 10px",
                      fontSize: "12px",
                      fontWeight: 600,
                      color: redoStack.length > 0 ? "#1e293b" : "#94a3b8",
                      cursor: redoStack.length > 0 ? "pointer" : "not-allowed",
                    }}
                    title="Redo (Ctrl+Y)"
                  >
                    ↷ Redo
                  </button>
                </div>

                {saveStatus === "saving" && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#64748b" }}>
                    <Spinner size={12} color="#0047AB" />
                    <span>Saving changes...</span>
                  </div>
                )}
                {saveStatus === "saved" && (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "#16a34a", fontWeight: 600 }}>
                    <span>✓ All changes saved</span>
                  </div>
                )}
                {saveStatus === "error" && (
                  <button
                    type="button"
                    onClick={triggerBatchSave}
                    style={{
                      background: "#fee2e2",
                      border: "1px solid #fca5a5",
                      color: "#dc2626",
                      borderRadius: "6px",
                      padding: "4px 8px",
                      fontSize: "11px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Retry save
                  </button>
                )}
              </div>
            )}

            {/* FY Navigator */}
            {expensesData?.fyConfigs && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <button
                  type="button"
                  onClick={() => {
                    setActiveCell(null);
                    setDragRange(null);
                    setContextMenu(null);
                    setColumnMenu(null);
                    setSelectedFyIdx((prev) => Math.max(0, prev - 1));
                  }}
                  disabled={selectedFyIdx <= 0}
                  style={{
                    background: "#fff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "5px 8px",
                    cursor: selectedFyIdx <= 0 ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    color: selectedFyIdx <= 0 ? "#cbd5e1" : "#1e293b",
                    fontWeight: 700,
                  }}
                  title="Previous financial year"
                >
                  ◀
                </button>

                <select
                  value={selectedFyIdx}
                  onChange={(e) => {
                    setActiveCell(null);
                    setDragRange(null);
                    setContextMenu(null);
                    setColumnMenu(null);
                    setSelectedFyIdx(parseInt(e.target.value, 10));
                  }}
                  style={{
                    padding: "6px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#fff",
                    fontSize: "13px",
                    fontWeight: 700,
                    color: "#0047AB",
                    cursor: "pointer",
                    outline: "none",
                  }}
                >
                  {expensesData.fyConfigs.map((fy, idx) => (
                    <option key={fy.id} value={idx}>
                      {fy.label}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => {
                    setActiveCell(null);
                    setDragRange(null);
                    setContextMenu(null);
                    setColumnMenu(null);
                    setSelectedFyIdx((prev) => Math.min(expensesData.fyConfigs.length - 1, prev + 1));
                  }}
                  disabled={selectedFyIdx >= expensesData.fyConfigs.length - 1}
                  style={{
                    background: "#fff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "5px 8px",
                    cursor:
                      selectedFyIdx >= expensesData.fyConfigs.length - 1 ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    color: selectedFyIdx >= expensesData.fyConfigs.length - 1 ? "#cbd5e1" : "#1e293b",
                    fontWeight: 700,
                  }}
                  title="Next financial year"
                >
                  ▶
                </button>
              </div>
            )}

            {isAdmin && expensesData && currentFy && (
              <>
                <button
                  type="button"
                  onClick={() => openCopyModal()}
                  disabled={loading || saving}
                  style={{
                    padding: "7px 12px",
                    background: "#ffffff",
                    border: "1px solid #93c5fd",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#0047AB",
                    cursor: loading || saving ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                  title="Copy a month column, full financial year, or budget figures into this financial year"
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                    <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                  </svg>
                  <span>Copy expenses</span>
                </button>

                <button
                  type="button"
                  onClick={() => setImportSpreadsheetOpen(true)}
                  disabled={loading || saving}
                  style={{
                    padding: "7px 12px",
                    background: "#ffffff",
                    border: "1px solid #93c5fd",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#0047AB",
                    cursor: loading || saving ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                  title={`Import expenses for ${currentFy.label} from an Excel or CSV file`}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="17 8 12 3 7 8" />
                    <line x1="12" y1="3" x2="12" y2="15" />
                  </svg>
                  <span>Import spreadsheet</span>
                </button>
              </>
            )}

            <button
              type="button"
              onClick={() => selectedClient && fetchExpenses(selectedClient, true)}
              disabled={loading || saving || saveStatus === "saving"}
              style={{
                padding: "7px 14px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                color: "#334155",
                cursor: loading || saveStatus === "saving" ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {loading ? <Spinner size={14} color="#0066cc" /> : "↻"} Refresh
            </button>
          </div>
        )}
      </div>

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED) ── */}
      {!selectedClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setExpensesData(null);
            setError(null);
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and edit expenses:"
        />
      )}

      {/* Notifications */}
      {selectedClient && error && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "13px",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
          }}
        >
          <span>⚠️ {error}</span>
          <button
            onClick={() => setError(null)}
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "14px" }}
          >
            ✕
          </button>
        </div>
      )}

      {selectedClient && saveSuccessMsg && (
        <div
          style={{
            background: "#f0fdf4",
            border: "1px solid #bbf7d0",
            color: "#15803d",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "13px",
            marginBottom: "16px",
          }}
        >
          ✓ {saveSuccessMsg}
        </div>
      )}

      {(selectedClient || managedClient) && (loading || !expensesData) && !expensesData && !error && (
        <PmaExpensesTableSkeleton />
      )}

      {selectedClient && expensesData && currentFy && (
        <>
          {/* Filter Bar & Search */}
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
            <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", gap: "2px" }}>
              <button
                type="button"
                onClick={() => setActiveTab("all")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: activeTab === "all" ? 700 : 500,
                  border: "none",
                  cursor: "pointer",
                  background: activeTab === "all" ? "#ffffff" : "transparent",
                  color: activeTab === "all" ? "#0047AB" : "#475569",
                  boxShadow: activeTab === "all" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                All ({deliveryExpenses.length + nonDeliveryExpenses.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("delivery")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: activeTab === "delivery" ? 700 : 500,
                  border: "none",
                  cursor: "pointer",
                  background: activeTab === "delivery" ? "#ffffff" : "transparent",
                  color: activeTab === "delivery" ? "#166534" : "#475569",
                  boxShadow: activeTab === "delivery" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                Delivery ({deliveryExpenses.length})
              </button>
              <button
                type="button"
                onClick={() => setActiveTab("non-delivery")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: activeTab === "non-delivery" ? 700 : 500,
                  border: "none",
                  cursor: "pointer",
                  background: activeTab === "non-delivery" ? "#ffffff" : "transparent",
                  color: activeTab === "non-delivery" ? "#475569" : "#475569",
                  boxShadow: activeTab === "non-delivery" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                }}
              >
                Non-delivery ({nonDeliveryExpenses.length})
              </button>
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {unusedExpensesCount > 0 && (
                <button
                  type="button"
                  onClick={() => setShowUnusedExpenses((prev) => !prev)}
                  style={{
                    padding: "5px 10px",
                    fontSize: "12px",
                    fontWeight: 600,
                    borderRadius: "999px",
                    border: `1px solid ${showUnusedExpenses ? "#93c5fd" : "#cbd5e1"}`,
                    background: showUnusedExpenses ? "#eff6ff" : "#ffffff",
                    color: showUnusedExpenses ? "#1d4ed8" : "#475569",
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                >
                  {showUnusedExpenses ? `Hide unused (${unusedExpensesCount})` : `Show unused (${unusedExpensesCount})`}
                </button>
              )}
              <DeferredSearchInput
                resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                type="text"
                placeholder="Search category..."
                value={searchTerm}
                onChange={(e) => setSearchTerm(e.target.value)}
                spinnerSize={12}
                spinnerRight="8px"
                style={{
                  padding: "5px 10px",
                  fontSize: "13px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  width: "180px",
                }}
              />
              {searchTerm && (
                <button
                  onClick={() => setSearchTerm("")}
                  style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", fontSize: "12px" }}
                >
                  Clear
                </button>
              )}
            </div>
          </div>

          {/* Empty-FY Quick-Start Banner */}
          {currentFyIsEmpty && !dismissedEmptyBannerKeys[`${selectedClient?.clientId || selectedClient?.clientName}_${currentFy.id}`] && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "12px",
                marginBottom: "12px",
                padding: "12px 16px",
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "8px",
                color: "#1e3a8a",
              }}
            >
              <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                <span style={{ fontSize: "13px", fontWeight: 700 }}>
                  {currentFy.label} has no expenses entered yet.
                </span>
                <span style={{ fontSize: "12px", color: "#3b82f6" }}>
                  Populate a starting point (amounts only, notes are not copied):
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                {prevFyBringOverCandidates.length > 0 && expensesData?.fyConfigs?.[selectedFyIdx - 1] && (
                  <button
                    type="button"
                    disabled={Boolean(togglingVisKey)}
                    onClick={() => handleSetExpenseFyVisibility(prevFyBringOverCandidates, "pinned")}
                    style={{
                      padding: "6px 12px",
                      background: "#ffffff",
                      color: "#1e40af",
                      border: "1px solid #93c5fd",
                      borderRadius: "6px",
                      fontSize: "12px",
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
                    onClick={() => {
                      const rec = extractSourceRechargedRecovery({
                        expensesData,
                        sourceMode: "month",
                        sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                        sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                        targetMonthIndices: currentFyUnlockedMonthIndices,
                        categoryScope: "all",
                      });
                      if (rec.hasRecovery) {
                        openCopyModal({
                          sourceMode: "month",
                          sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                          sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                          targetFyIdx: selectedFyIdx,
                          targetMonthIndices: currentFyUnlockedMonthIndices,
                        });
                        return;
                      }
                      const plan = computeBulkCopyPlan({
                        expensesData,
                        sourceMode: "month",
                        sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                        sourceMonthIdx: prevFyQuickMonthSource.monthIdx,
                        targetFyIdx: selectedFyIdx,
                        targetMonthIndices: currentFyUnlockedMonthIndices,
                        categoryScope: "all",
                        overwriteMode: "overwrite",
                        currencySymbol,
                      });
                      executeBulkCopy(
                        plan,
                        `Copied ${prevFyQuickMonthSource.monthLabel} into ${plan.targetMonthCount} month${plan.targetMonthCount === 1 ? "" : "s"} of ${currentFy.label}`
                      );
                    }}
                    style={{
                      padding: "6px 12px",
                      background: "#0047AB",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Copy {prevFyQuickMonthSource.monthLabel} into all {currentFyUnlockedMonthIndices.length} months
                  </button>
                )}

                {prevFyQuickMonthSource?.hasAnyNonZeroInFy && (
                  <button
                    type="button"
                    onClick={() => {
                      const rec = extractSourceRechargedRecovery({
                        expensesData,
                        sourceMode: "fy",
                        sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                        targetMonthIndices: currentFyUnlockedMonthIndices,
                        categoryScope: "all",
                      });
                      if (rec.hasRecovery) {
                        openCopyModal({
                          sourceMode: "fy",
                          sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                          targetFyIdx: selectedFyIdx,
                          targetMonthIndices: currentFyUnlockedMonthIndices,
                        });
                        return;
                      }
                      const plan = computeBulkCopyPlan({
                        expensesData,
                        sourceMode: "fy",
                        sourceFyIdx: prevFyQuickMonthSource.fyIdx,
                        targetFyIdx: selectedFyIdx,
                        targetMonthIndices: currentFyUnlockedMonthIndices,
                        categoryScope: "all",
                        overwriteMode: "overwrite",
                        currencySymbol,
                      });
                      executeBulkCopy(
                        plan,
                        `Copied ${prevFyQuickMonthSource.fyLabel} month-for-month into ${currentFy.label}`
                      );
                    }}
                    style={{
                      padding: "6px 12px",
                      background: "#ffffff",
                      color: "#1e40af",
                      border: "1px solid #93c5fd",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Copy {prevFyQuickMonthSource.fyLabel} month-for-month
                  </button>
                )}

                {budgetQuickPlan && (budgetQuickPlan.changedCount > 0 || (budgetQuickPlan.budgetOnlyItems?.length || 0) > 0) && (
                  <button
                    type="button"
                    onClick={() => {
                      if ((budgetQuickPlan.budgetOnlyItems?.length || 0) > 0 || (budgetQuickPlan.unnamedBudgetRowCount || 0) > 0) {
                        openCopyModal({
                          sourceMode: "budget",
                          targetFyIdx: selectedFyIdx,
                          targetMonthIndices: currentFyUnlockedMonthIndices,
                          createMissingCategories: true,
                        });
                        return;
                      }
                      executeBulkCopy(
                        budgetQuickPlan,
                        `Copied ${budgetQuickPlan.matchedCategoryCount} budget ${budgetQuickPlan.matchedCategoryCount === 1 ? "category" : "categories"} into ${currentFy.label}`
                      );
                    }}
                    style={{
                      padding: "6px 12px",
                      background: "#ffffff",
                      color: "#1e40af",
                      border: "1px solid #93c5fd",
                      borderRadius: "6px",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Copy from budget ({currentFy.label})
                  </button>
                )}

                <button
                  type="button"
                  onClick={() => setImportSpreadsheetOpen(true)}
                  style={{
                    padding: "6px 10px",
                    background: "#ffffff",
                    color: "#1e40af",
                    border: "1px solid #93c5fd",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Import spreadsheet
                </button>

                <button
                  type="button"
                  onClick={() => openCopyModal({ targetFyIdx: selectedFyIdx })}
                  style={{
                    padding: "6px 10px",
                    background: "#ffffff",
                    color: "#334155",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Customise...
                </button>

                <button
                  type="button"
                  onClick={() =>
                    setDismissedEmptyBannerKeys((prev) => ({
                      ...prev,
                      [`${selectedClient?.clientId || selectedClient?.clientName}_${currentFy.id}`]: true,
                    }))
                  }
                  style={{
                    background: "none",
                    border: "none",
                    color: "#64748b",
                    cursor: "pointer",
                    padding: "4px 6px",
                    fontSize: "14px",
                    lineHeight: 1,
                  }}
                  title="Dismiss"
                >
                  ×
                </button>
              </div>
            </div>
          )}

          {/* Controls & Copied Indicator Bar */}
          {isAdmin && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "8px",
                marginBottom: "10px",
                padding: "7px 12px",
                background: "#f8fafc",
                border: "1px solid #e2e8f0",
                borderRadius: "6px",
                fontSize: "11.5px",
                color: "#475569",
              }}
            >
              <span>
                Click an amount in a reconciled month to view its transaction breakdown, double-click or press Enter to edit an unlocked amount, Ctrl+C / Ctrl+V (or right-click) to copy and paste, drag the corner handle to fill, or click a month header to copy a full month.
              </span>
              <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
                {copiedColumn && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "8px",
                      background: "#f0fdf4",
                      border: "1px solid #bbf7d0",
                      color: "#166534",
                      padding: "3px 8px",
                      borderRadius: "4px",
                      fontWeight: 600,
                    }}
                  >
                    <span>
                      Copied month: {copiedColumn.monthLabel} ({copiedColumn.categoryCount} categories)
                    </span>
                    {currentFyUnlockedMonthIndices.length > 0 && (
                      <button
                        type="button"
                        onClick={() => {
                          const plan = computeBulkCopyPlan({
                            expensesData,
                            sourceMode: "month",
                            sourceFyIdx: copiedColumn.fyIdx,
                            sourceMonthIdx: copiedColumn.monthIdx,
                            targetFyIdx: selectedFyIdx,
                            targetMonthIndices: currentFyUnlockedMonthIndices,
                            categoryScope: "all",
                            overwriteMode: "overwrite",
                            currencySymbol,
                            overrideValuesByRow: copiedColumn.valuesByRow,
                          });
                          if (plan.overwrittenNonZeroCount > 0) {
                            openCopyModal({
                              sourceMode: "month",
                              sourceFyIdx: copiedColumn.fyIdx,
                              sourceMonthIdx: copiedColumn.monthIdx,
                              targetFyIdx: selectedFyIdx,
                              targetMonthIndices: currentFyUnlockedMonthIndices,
                            });
                          } else {
                            executeBulkCopy(
                              plan,
                              `Pasted ${copiedColumn.monthLabel} into ${plan.targetMonthCount} unlocked month${plan.targetMonthCount === 1 ? "" : "s"} of ${currentFy.label}`
                            );
                          }
                        }}
                        style={{
                          background: "#16a34a",
                          color: "#ffffff",
                          border: "none",
                          borderRadius: "4px",
                          padding: "2px 8px",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Paste into all unlocked months of {currentFy.label}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setCopiedColumn(null)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#166534",
                        cursor: "pointer",
                        padding: 0,
                        fontSize: "12px",
                        lineHeight: 1,
                      }}
                      title="Clear copied month"
                    >
                      ×
                    </button>
                  </span>
                )}
                {copiedCell && (
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      background: "#f0fdf4",
                      border: "1px solid #bbf7d0",
                      color: "#166534",
                      padding: "2px 8px",
                      borderRadius: "4px",
                      fontWeight: 600,
                    }}
                  >
                    <span>
                      Copied: {copiedCell.value}{copiedCell.note ? " (with note)" : ""}
                    </span>
                    <button
                      type="button"
                      onClick={() => setCopiedCell(null)}
                      style={{
                        background: "none",
                        border: "none",
                        color: "#166534",
                        cursor: "pointer",
                        padding: 0,
                        fontSize: "12px",
                        lineHeight: 1,
                      }}
                      title="Clear copied indicator"
                    >
                      ×
                    </button>
                  </span>
                )}
              </div>
            </div>
          )}

          {/* ── EXPENSES MAIN CONTAINER ── */}
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
              overflow: "hidden",
              marginBottom: "24px",
            }}
          >
            <div ref={tableScrollRef} className="pma-expenses-scroll-wrap">
              <table
                className="pma-expenses-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{ width: "100%", borderCollapse: "collapse", textAlign: "right", userSelect: dragRange ? "none" : undefined }}
              >
                <colgroup>
                  <col className="pma-exp-col-move" />
                  <col className="pma-exp-col-cat" />
                  <col className="pma-exp-col-vat" />
                  {currentFy.monthCols.map((m) => (
                    <col key={`col_${m.colLetter}`} className="pma-exp-col-month" />
                  ))}
                  <col className="pma-exp-col-total" />
                </colgroup>
                <thead>
                  <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1" }}>
                    <th className="pma-exp-th-move" title="Move between delivery and non-delivery" style={{ textAlign: "center", color: "#475569" }}>
                      <span className="pma-exp-move-full">Move</span>
                      <span className="pma-exp-move-short">↕</span>
                    </th>
                    <th className="pma-exp-th-cat" style={{ textAlign: "left", fontWeight: 700, color: "#475569" }}>Category</th>
                    <th className="pma-exp-th-vat" style={{ textAlign: "center", fontWeight: 700, color: "#475569" }}>VAT?</th>
                    {currentFy.monthCols.map((m, mIdx) => {
                      const isCopiedCol = copiedColumn?.fyId === currentFy.id && copiedColumn?.monthIdx === mIdx;
                      const isMenuOpenForCol = columnMenu?.fyId === currentFy.id && columnMenu?.monthIdx === mIdx;
                      const openHeaderMenu = (e) => {
                        if (!isAdmin) return;
                        e.preventDefault();
                        e.stopPropagation();
                        setContextMenu(null);
                        setActivePopover(null);
                        const rect = e.currentTarget.getBoundingClientRect();
                        const menuW = 240;
                        const menuH = 210;
                        const x = typeof window !== "undefined"
                          ? Math.min(e.type === "contextmenu" ? e.clientX : rect.left, window.innerWidth - menuW - 8)
                          : rect.left;
                        const y = typeof window !== "undefined"
                          ? Math.min(e.type === "contextmenu" ? e.clientY : rect.bottom + 2, window.innerHeight - menuH - 8)
                          : rect.bottom + 2;
                        setColumnMenu({
                          x,
                          y,
                          fyIdx: selectedFyIdx,
                          fyId: currentFy.id,
                          monthIdx: mIdx,
                          colLetter: m.colLetter,
                          monthLabel: m.label,
                          isoMonth: m.isoMonth || null,
                          isReconciled: Boolean(m.isReconciled),
                        });
                      };

                      return (
                        <th
                          key={m.colLetter}
                          className="pma-exp-th-month"
                          onClick={openHeaderMenu}
                          onContextMenu={openHeaderMenu}
                          style={{
                            fontWeight: 700,
                            color: isCopiedCol ? "#166534" : m.isReconciled ? "#64748b" : "#475569",
                            background: isCopiedCol
                              ? "#dcfce7"
                              : isMenuOpenForCol
                                ? "#dbeafe"
                                : m.isReconciled
                                  ? "#f8fafc"
                                  : "transparent",
                            whiteSpace: "nowrap",
                            cursor: isAdmin ? "pointer" : "default",
                            transition: "background 0.12s",
                          }}
                          onMouseEnter={(e) => {
                            if (isAdmin && !isCopiedCol && !isMenuOpenForCol) {
                              e.currentTarget.style.background = "#e2e8f0";
                            }
                          }}
                          onMouseLeave={(e) => {
                            if (isAdmin && !isCopiedCol && !isMenuOpenForCol) {
                              e.currentTarget.style.background = m.isReconciled ? "#f8fafc" : "transparent";
                            }
                          }}
                          title={
                            isAdmin
                              ? m.isReconciled
                                ? `${m.label} is reconciled (locked) — click to copy month`
                                : `${m.label} — click for month copy and paste actions`
                              : m.isReconciled
                                ? "Reconciled (locked)"
                                : undefined
                          }
                        >
                          <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "2px", whiteSpace: "nowrap" }}>
                            {m.isReconciled && (
                              <svg
                                width="9"
                                height="9"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="#64748b"
                                strokeWidth="2.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                style={{ opacity: 0.8, flexShrink: 0 }}
                              >
                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                              </svg>
                            )}
                            <span>{formatCompactMonthHeader(m.label)}</span>
                            {isAdmin && (
                              <svg
                                width="8"
                                height="8"
                                viewBox="0 0 24 24"
                                fill="none"
                                stroke="currentColor"
                                strokeWidth="2.5"
                                strokeLinecap="round"
                                strokeLinejoin="round"
                                style={{ opacity: 0.55, flexShrink: 0 }}
                              >
                                <polyline points="6 9 12 15 18 9" />
                              </svg>
                            )}
                          </div>
                        </th>
                      );
                    })}
                    <th className="pma-exp-th-total" style={{ fontWeight: 800, color: "#0047AB", background: "#f0f7ff" }}>
                      {currentFy.label} Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {/* ── SECTION 1: DELIVERY EXPENSES ── */}
                  {(activeTab === "all" || activeTab === "delivery") && (
                    <>
                      <tr
                        onDragOver={(e) => handleDragOver(e, "delivery")}
                        onDrop={(e) => handleDrop(e, "delivery")}
                        style={{
                          background: dragOverSection === "delivery" ? "#dcfce7" : "#f0fdf4",
                          borderBottom: "2px solid #bbf7d0",
                        }}
                      >
                        <td
                          colSpan={currentFy.monthCols.length + 4}
                          style={{
                            padding: "8px 12px",
                            fontSize: "12px",
                            fontWeight: 700,
                            color: "#166534",
                            letterSpacing: "0.3px",
                            textAlign: "left",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#16a34a" }} />
                              <span>Delivery expenses ({deliveryExpenses.length})</span>
                            </div>
                            <span style={{ fontSize: "11px", fontWeight: 500, color: "#15803d" }}>
                              {isSysAdmin ? "(Column E = 100% · Drag rows or use arrow button to move)" : "(Drag items or use arrow button to move)"}
                            </span>
                          </div>
                        </td>
                      </tr>
                      {deliveryExpenses.length === 0 ? (
                        <tr>
                          <td colSpan={currentFy.monthCols.length + 4} style={{ padding: "16px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                            No delivery expenses
                          </td>
                        </tr>
                      ) : (
                        deliveryExpenses.map((exp) => renderExpenseRow(exp))
                      )}

                      {/* Spacer between sections */}
                      <tr style={{ height: "18px", background: "#ffffff" }}>
                        <td colSpan={currentFy.monthCols.length + 4} style={{ height: "18px", border: "none", background: "#ffffff", padding: 0 }} />
                      </tr>
                    </>
                  )}

                  {/* ── SECTION 2: NON-DELIVERY EXPENSES ── */}
                  {(activeTab === "all" || activeTab === "non-delivery") && (
                    <>
                      <tr
                        onDragOver={(e) => handleDragOver(e, "nonDelivery")}
                        onDrop={(e) => handleDrop(e, "nonDelivery")}
                        style={{
                          background: dragOverSection === "nonDelivery" ? "#f1f5f9" : "#f8fafc",
                          borderTop: "1px solid #cbd5e1",
                          borderBottom: "2px solid #cbd5e1",
                        }}
                      >
                        <td
                          colSpan={currentFy.monthCols.length + 4}
                          style={{
                            padding: "8px 12px",
                            fontSize: "12px",
                            fontWeight: 700,
                            color: "#475569",
                            letterSpacing: "0.3px",
                            textAlign: "left",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#94a3b8" }} />
                              <span>Non-delivery expenses ({nonDeliveryExpenses.length})</span>
                            </div>
                            <span style={{ fontSize: "11px", fontWeight: 500, color: "#64748b" }}>
                              {isSysAdmin ? "(Column E = 0% · Drag rows or use arrow button to move)" : "(Drag items or use arrow button to move)"}
                            </span>
                          </div>
                        </td>
                      </tr>
                      {nonDeliveryExpenses.length === 0 ? (
                        <tr>
                          <td colSpan={currentFy.monthCols.length + 4} style={{ padding: "16px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                            No non-delivery expenses
                          </td>
                        </tr>
                      ) : (
                        nonDeliveryExpenses.map((exp) => renderExpenseRow(exp))
                      )}

                      {/* Spacer between expenses and totals */}
                      <tr style={{ height: "24px", background: "#ffffff" }}>
                        <td colSpan={currentFy.monthCols.length + 4} style={{ height: "24px", border: "none", background: "#ffffff", padding: 0 }} />
                      </tr>
                    </>
                  )}

                  {/* ── TOTALS ROWS (ROW 227 & ROW 228) ── */}
                  {currentTotals && (
                    <>
                      {/* Row 227: Total Delivery Expenses */}
                      <tr
                        style={{
                          background: "#f8fafc",
                          borderTop: "1px solid #e2e8f0",
                          borderBottom: "1px solid #e2e8f0",
                          color: "#166534",
                          fontSize: "11px",
                          fontWeight: 600,
                        }}
                      >
                        <td className="pma-exp-td-move" style={{ background: "#f8fafc" }}></td>
                        <td className="pma-exp-td-cat" style={{ textAlign: "left", background: "#f8fafc", fontWeight: 700 }}>
                          {currentTotals.delivery.label}
                        </td>
                        <td className="pma-exp-td-vat" style={{ background: "#f8fafc" }}></td>
                        {currentTotals.delivery.months.map((val, idx) => {
                          const monthCol = currentFy.monthCols[idx];
                          const isLocked = Boolean(monthCol?.isReconciled);
                          const yearIndex = selectedFyIdx + 1;
                          const parsedTot = parseMoney(val, thousandsSeparator);
                          const monthCatSet = txnCategoriesByFyMonth?.[yearIndex]?.[idx];
                          const hasSectionTxns = Boolean(
                            monthCatSet &&
                            allPopulatedDelivery.some((e) => monthCatSet.has(normalizeTxnCategoryName(e.category)))
                          );
                          const canViewTotalBreakdown = Boolean(
                            isLocked &&
                            outgoingsAdapter &&
                            ((val && val !== "—" && val !== "" && Math.abs(parsedTot) >= 0.001) || hasSectionTxns)
                          );
                          return (
                            <td
                              key={"tot_del_" + idx}
                              data-sum-key={`exp_del:${currentFy.id}:${idx}`}
                              data-sum-value={parsedTot}
                              onClick={(e) => {
                                if (!canViewTotalBreakdown) return;
                                setContextMenu(null);
                                setColumnMenu(null);
                                openTotalBreakdownPopover(e.currentTarget.getBoundingClientRect(), {
                                  isDelivery: true,
                                  periodLabel: monthCol?.label || "",
                                  monthIdx: idx,
                                  cellValue: val,
                                });
                              }}
                              onMouseEnter={(e) => {
                                if (canViewTotalBreakdown) e.currentTarget.style.background = "#eef2ff";
                              }}
                              onMouseLeave={(e) => {
                                if (canViewTotalBreakdown) e.currentTarget.style.background = "#f8fafc";
                              }}
                              className="pma-exp-td-month"
                              style={{
                                background: "#f8fafc",
                                cursor: canViewTotalBreakdown ? "pointer" : "default",
                                textDecoration: canViewTotalBreakdown ? "underline dashed #94a3b8 1px" : "none",
                                textUnderlineOffset: "2px",
                                transition: "background 0.08s",
                                fontVariantNumeric: "tabular-nums",
                              }}
                              title={canViewTotalBreakdown ? `${monthCol.label} is reconciled — click to view transaction breakdown` : undefined}
                            >
                              {val}
                            </td>
                          );
                        })}
                        <td
                          className="pma-exp-td-total"
                          data-sum-key={`exp_del_tot:${currentFy.id}`}
                          data-sum-value={parseMoney(currentTotals.delivery.total, thousandsSeparator)}
                          style={{ fontWeight: 700, background: "#f8fafc", color: "#166534", fontVariantNumeric: "tabular-nums" }}
                        >
                          {currentTotals.delivery.total}
                        </td>
                      </tr>

                      {/* Row 228: Total Non-Delivery Expenses */}
                      <tr
                        style={{
                          background: "#f8fafc",
                          borderBottom: "1px solid #e2e8f0",
                          color: "#475569",
                          fontSize: "11px",
                          fontWeight: 600,
                        }}
                      >
                        <td className="pma-exp-td-move" style={{ background: "#f8fafc" }}></td>
                        <td className="pma-exp-td-cat" style={{ textAlign: "left", background: "#f8fafc", fontWeight: 700 }}>
                          {currentTotals.nonDelivery.label}
                        </td>
                        <td className="pma-exp-td-vat" style={{ background: "#f8fafc" }}></td>
                        {currentTotals.nonDelivery.months.map((val, idx) => {
                          const monthCol = currentFy.monthCols[idx];
                          const isLocked = Boolean(monthCol?.isReconciled);
                          const yearIndex = selectedFyIdx + 1;
                          const parsedTot = parseMoney(val, thousandsSeparator);
                          const monthCatSet = txnCategoriesByFyMonth?.[yearIndex]?.[idx];
                          const hasSectionTxns = Boolean(
                            monthCatSet &&
                            allPopulatedNonDelivery.some((e) => monthCatSet.has(normalizeTxnCategoryName(e.category)))
                          );
                          const canViewTotalBreakdown = Boolean(
                            isLocked &&
                            outgoingsAdapter &&
                            ((val && val !== "—" && val !== "" && Math.abs(parsedTot) >= 0.001) || hasSectionTxns)
                          );
                          return (
                            <td
                              key={"tot_nondel_" + idx}
                              data-sum-key={`exp_nondel:${currentFy.id}:${idx}`}
                              data-sum-value={parsedTot}
                              onClick={(e) => {
                                if (!canViewTotalBreakdown) return;
                                setContextMenu(null);
                                setColumnMenu(null);
                                openTotalBreakdownPopover(e.currentTarget.getBoundingClientRect(), {
                                  isDelivery: false,
                                  periodLabel: monthCol?.label || "",
                                  monthIdx: idx,
                                  cellValue: val,
                                });
                              }}
                              onMouseEnter={(e) => {
                                if (canViewTotalBreakdown) e.currentTarget.style.background = "#eef2ff";
                              }}
                              onMouseLeave={(e) => {
                                if (canViewTotalBreakdown) e.currentTarget.style.background = "#f8fafc";
                              }}
                              className="pma-exp-td-month"
                              style={{
                                background: "#f8fafc",
                                cursor: canViewTotalBreakdown ? "pointer" : "default",
                                textDecoration: canViewTotalBreakdown ? "underline dashed #94a3b8 1px" : "none",
                                textUnderlineOffset: "2px",
                                transition: "background 0.08s",
                                fontVariantNumeric: "tabular-nums",
                              }}
                              title={canViewTotalBreakdown ? `${monthCol.label} is reconciled — click to view transaction breakdown` : undefined}
                            >
                              {val}
                            </td>
                          );
                        })}
                        <td
                          className="pma-exp-td-total"
                          data-sum-key={`exp_nondel_tot:${currentFy.id}`}
                          data-sum-value={parseMoney(currentTotals.nonDelivery.total, thousandsSeparator)}
                          style={{ fontWeight: 700, background: "#f8fafc", color: "#334155", fontVariantNumeric: "tabular-nums" }}
                        >
                          {currentTotals.nonDelivery.total}
                        </td>
                      </tr>
                    </>
                  )}
                </tbody>
              </table>
            </div>

            {/* ── ALWAYS-VISIBLE BLANK ROW TO ADD EXPENSES ── */}
            {isAdmin && (
              <div style={{ background: "#f8fafc", borderTop: "2px solid #e2e8f0" }}>
                <form
                  onSubmit={handleAddNewExpense}
                  style={{
                    padding: "14px 18px",
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "12px",
                  }}
                >
                  <span style={{ fontSize: "13px", fontWeight: 700, color: "#1e293b" }}>+ Add new expense:</span>
                  <input
                    type="text"
                    placeholder="Enter expense category name..."
                    value={newExpName}
                    onChange={(e) => setNewExpName(e.target.value)}
                    style={{
                      padding: "6px 10px",
                      fontSize: "13px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      minWidth: "240px",
                      outline: "none",
                    }}
                    required
                  />

                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span style={{ fontSize: "12px", fontWeight: 600, color: "#475569" }}>VAT?:</span>
                    <select
                      value={newExpVat}
                      onChange={(e) => setNewExpVat(e.target.value)}
                      style={{
                        padding: "5px 8px",
                        fontSize: "12px",
                        borderRadius: "4px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        cursor: "pointer",
                        outline: "none",
                      }}
                    >
                      <option value="No">No</option>
                      <option value="Yes">Yes</option>
                    </select>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span style={{ fontSize: "12px", fontWeight: 600, color: "#475569" }}>Classification:</span>
                    <select
                      value={newExpDelivery}
                      onChange={(e) => setNewExpDelivery(e.target.value)}
                      style={{
                        padding: "5px 8px",
                        fontSize: "12px",
                        borderRadius: "4px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        cursor: "pointer",
                        outline: "none",
                      }}
                    >
                      <option value="0%">Non-delivery (0%)</option>
                      <option value="100%">Delivery (100%)</option>
                    </select>
                  </div>

                  <button
                    type="submit"
                    disabled={saving || !newExpName.trim()}
                    style={{
                      padding: "6px 14px",
                      background: "#0047AB",
                      color: "#ffffff",
                      border: "none",
                      borderRadius: "4px",
                      fontSize: "12px",
                      fontWeight: 700,
                      cursor: saving || !newExpName.trim() ? "not-allowed" : "pointer",
                      boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                    }}
                  >
                    {saving ? "Saving..." : "Add expense"}
                  </button>
                </form>
                {unusedNonSystemExpenses.length > 0 && activeFyStartYm && (() => {
                  const qReuse = normalizeOutgoingMatchName(newExpName);
                  const quickPickList = (qReuse
                    ? unusedNonSystemExpenses.filter((exp) => normalizeOutgoingMatchName(exp.category).includes(qReuse))
                    : unusedNonSystemExpenses
                  ).slice(0, 8);
                  if (quickPickList.length === 0) return null;
                  return (
                    <div
                      style={{
                        padding: "0 18px 12px",
                        display: "flex",
                        alignItems: "center",
                        flexWrap: "wrap",
                        gap: "6px",
                      }}
                    >
                      <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b" }}>
                        Reuse unused category:
                      </span>
                      {quickPickList.map((exp) => (
                        <button
                          key={getExpRowKey(exp)}
                          type="button"
                          disabled={Boolean(togglingVisKey)}
                          onClick={async () => {
                            const ok = await handleSetExpenseFyVisibility([exp], "pinned");
                            if (ok) setNewExpName("");
                          }}
                          style={{
                            padding: "2px 8px",
                            fontSize: "11.5px",
                            fontWeight: 600,
                            borderRadius: "999px",
                            border: "1px solid #bfdbfe",
                            background: "#eff6ff",
                            color: "#1d4ed8",
                            cursor: togglingVisKey ? "wait" : "pointer",
                          }}
                          title={`Re-use and pin "${exp.category}" to ${currentFy?.label || "this financial year"}`}
                        >
                          + {exp.category}
                        </button>
                      ))}
                    </div>
                  );
                })()}
              </div>
            )}
          </div>
        </>
      )}

      {/* ── MODAL: EDIT MONTHLY AMOUNT (for notes / mobile / explicit modal edits) ── */}
      {editingCell && !editingCell.inline && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
          }}
        >
          <div
            style={{
              background: "#ffffff",
              padding: "20px 24px",
              borderRadius: "8px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.2)",
              width: "100%",
              maxWidth: "360px",
            }}
          >
            <h3 style={{ margin: "0 0 12px", fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
              Edit Amount: {editingCell.category}
            </h3>
            <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
              Month: <strong>{editingCell.label}</strong>{isSysAdmin ? ` (Row ${editingCell.sheetRow}, Col ${editingCell.colLetter})` : ""}
            </p>
            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Amount (£)
              </label>
              <input
                type="text"
                value={cellInputValue}
                onChange={(e) => setCellInputValue(e.target.value)}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) handleSaveAmount();
                }}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                {isSysAdmin ? "Cell note" : "Note"}
              </label>
              <textarea
                value={cellNoteValue}
                onChange={(e) => setCellNoteValue(e.target.value)}
                placeholder="Add note..."
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "13px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  resize: "vertical",
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                onClick={() => setEditingCell(null)}
                style={{
                  padding: "6px 12px",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveAmount}
                disabled={saving}
                style={{
                  padding: "6px 14px",
                  background: "#0047AB",
                  color: "#fff",
                  border: "none",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: saving ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── MODAL: EDIT CATEGORY NAME ── */}
      {editingCategory && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
          }}
        >
          <div
            style={{
              background: "#ffffff",
              padding: "20px 24px",
              borderRadius: "8px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.2)",
              width: "100%",
              maxWidth: "400px",
            }}
          >
            <h3 style={{ margin: "0 0 12px", fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
              Rename expense category
            </h3>
            {isSysAdmin && (
              <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
                Row {editingCategory.sheetRow} in Outgoings tab
              </p>
            )}
            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                Category Name
              </label>
              <input
                type="text"
                value={categoryNameInput}
                onChange={(e) => setCategoryNameInput(e.target.value)}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter") handleSaveCategoryName();
                }}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                onClick={() => setEditingCategory(null)}
                style={{
                  padding: "6px 12px",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveCategoryName}
                disabled={saving || !categoryNameInput.trim()}
                style={{
                  padding: "6px 14px",
                  background: "#0047AB",
                  color: "#fff",
                  border: "none",
                  borderRadius: "4px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: saving ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── CELL RIGHT-CLICK CONTEXT MENU ── */}
      {contextMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            top: `${contextMenu.y}px`,
            left: `${contextMenu.x}px`,
            zIndex: 10000,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "6px",
            boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 4px 10px -2px rgba(0, 0, 0, 0.08)",
            minWidth: "200px",
            padding: "4px 0",
            fontSize: "12.5px",
            color: "#1e293b",
          }}
        >
          {contextMenu.canViewBreakdown && (
            <>
              <button
                type="button"
                onClick={() => {
                  const target = contextMenu;
                  setContextMenu(null);
                  openCategoryBreakdownPopover(target.targetRect, {
                    categoryName: target.category,
                    periodLabel: target.monthLabel,
                    monthIdx: target.monthIdx,
                    cellValue: target.value,
                  });
                }}
                style={{
                  width: "100%",
                  padding: "7px 12px",
                  background: "transparent",
                  border: "none",
                  textAlign: "left",
                  cursor: "pointer",
                  color: "#0047AB",
                  fontWeight: 600,
                }}
                onMouseEnter={(e) => { e.currentTarget.style.background = "#eff6ff"; }}
                onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
              >
                View transaction breakdown
              </button>
              <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
            </>
          )}

          <button
            type="button"
            onClick={() => {
              handleCopyCell(
                {
                  sheetRow: contextMenu.sheetRow,
                  outgoingItemUuid: contextMenu.outgoingItemUuid || null,
                  colLetter: contextMenu.colLetter,
                },
                true
              );
              setContextMenu(null);
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: "pointer",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: "#1e293b",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Copy value</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Ctrl+C</span>
          </button>

          <button
            type="button"
            disabled={!contextMenu.canEdit}
            onClick={() => {
              if (!contextMenu.canEdit) return;
              setContextMenu(null);
              handlePasteFromMenuOrButton();
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: contextMenu.canEdit ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: contextMenu.canEdit ? "#1e293b" : "#94a3b8",
            }}
            onMouseEnter={(e) => { if (contextMenu.canEdit) e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Paste value</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Ctrl+V</span>
          </button>

          <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />

          <button
            type="button"
            disabled={!contextMenu.canEdit}
            onClick={() => {
              if (!contextMenu.canEdit) return;
              const target = contextMenu;
              setContextMenu(null);
              setEditingCell({
                sheetRow: target.sheetRow,
                outgoingItemUuid: target.outgoingItemUuid || null,
                colLetter: target.colLetter,
                label: target.monthLabel,
                value: target.value,
                category: target.category,
                note: target.note || "",
                isReconciled: false,
              });
              setCellInputValue(target.value);
              setCellNoteValue(target.note || "");
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: contextMenu.canEdit ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: contextMenu.canEdit ? "#1e293b" : "#94a3b8",
            }}
            onMouseEnter={(e) => { if (contextMenu.canEdit) e.currentTarget.style.background = "#f1f5f9"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Edit amount and note</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}>Enter</span>
          </button>

          <button
            type="button"
            disabled={!contextMenu.canEdit}
            onClick={() => {
              if (!contextMenu.canEdit || !currentFy) return;
              const target = contextMenu;
              setContextMenu(null);
              applyCellChanges([{
                sheetRow: target.sheetRow,
                outgoingItemUuid: target.outgoingItemUuid || null,
                colLetter: target.colLetter,
                fyId: currentFy.id,
                value: formatMoneyRounded(0, currencySymbol),
                note: "",
              }]);
            }}
            style={{
              width: "100%",
              padding: "7px 12px",
              background: "transparent",
              border: "none",
              textAlign: "left",
              cursor: contextMenu.canEdit ? "pointer" : "not-allowed",
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              color: contextMenu.canEdit ? "#dc2626" : "#94a3b8",
            }}
            onMouseEnter={(e) => { if (contextMenu.canEdit) e.currentTarget.style.background = "#fef2f2"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          >
            <span>Clear value and note</span>
            <span style={{ fontSize: "11px", color: "#94a3b8" }}></span>
          </button>
        </div>
      )}

      {/* ── MONTH COLUMN HEADER MENU ── */}
      {columnMenu && isAdmin && currentFy && (() => {
        const targetFyObj = expensesData?.fyConfigs?.[columnMenu.fyIdx];
        const rightUnlockedIndices = (targetFyObj?.monthCols || [])
          .map((mc, idx) => (idx > columnMenu.monthIdx && !mc.isReconciled ? idx : -1))
          .filter((idx) => idx !== -1);
        const canPasteIntoCol = Boolean(copiedColumn && !columnMenu.isReconciled);

        return (
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              position: "fixed",
              top: `${columnMenu.y}px`,
              left: `${columnMenu.x}px`,
              zIndex: 10000,
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              boxShadow: "0 10px 25px -5px rgba(0, 0, 0, 0.15), 0 4px 10px -2px rgba(0, 0, 0, 0.08)",
              minWidth: "235px",
              padding: "4px 0",
              fontSize: "12.5px",
              color: "#1e293b",
            }}
          >
            <div style={{ padding: "5px 12px", fontSize: "11px", fontWeight: 700, color: "#64748b", borderBottom: "1px solid #f1f5f9" }}>
              {columnMenu.monthLabel} {columnMenu.isReconciled ? "(reconciled)" : ""}
            </div>

            <button
              type="button"
              onClick={() => {
                handleCopyMonthColumn(columnMenu.fyIdx, columnMenu.monthIdx);
                setColumnMenu(null);
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: "pointer",
                color: "#1e293b",
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "#f1f5f9"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              Copy month
            </button>

            <button
              type="button"
              disabled={!canPasteIntoCol}
              onClick={() => {
                if (!canPasteIntoCol) return;
                const menuSnap = columnMenu;
                setColumnMenu(null);
                const plan = computeBulkCopyPlan({
                  expensesData,
                  sourceMode: "month",
                  sourceFyIdx: copiedColumn.fyIdx,
                  sourceMonthIdx: copiedColumn.monthIdx,
                  targetFyIdx: menuSnap.fyIdx,
                  targetMonthIndices: [menuSnap.monthIdx],
                  categoryScope: "all",
                  overwriteMode: "overwrite",
                  currencySymbol,
                  overrideValuesByRow: copiedColumn.valuesByRow,
                });
                executeBulkCopy(
                  plan,
                  `Pasted ${copiedColumn.monthLabel} into ${menuSnap.monthLabel}`
                );
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: canPasteIntoCol ? "pointer" : "not-allowed",
                color: canPasteIntoCol ? "#1e293b" : "#94a3b8",
              }}
              onMouseEnter={(e) => { if (canPasteIntoCol) e.currentTarget.style.background = "#f1f5f9"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              {copiedColumn ? `Paste ${copiedColumn.monthLabel} into ${columnMenu.monthLabel}` : "Paste copied month"}
            </button>

            <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />

            <button
              type="button"
              disabled={rightUnlockedIndices.length === 0}
              onClick={() => {
                if (rightUnlockedIndices.length === 0) return;
                const menuSnap = columnMenu;
                setColumnMenu(null);
                const plan = computeBulkCopyPlan({
                  expensesData,
                  sourceMode: "month",
                  sourceFyIdx: menuSnap.fyIdx,
                  sourceMonthIdx: menuSnap.monthIdx,
                  targetFyIdx: menuSnap.fyIdx,
                  targetMonthIndices: rightUnlockedIndices,
                  categoryScope: "all",
                  overwriteMode: "overwrite",
                  currencySymbol,
                });
                if (plan.overwrittenNonZeroCount > 0) {
                  openCopyModal({
                    sourceMode: "month",
                    sourceFyIdx: menuSnap.fyIdx,
                    sourceMonthIdx: menuSnap.monthIdx,
                    targetFyIdx: menuSnap.fyIdx,
                    targetMonthIndices: rightUnlockedIndices,
                  });
                } else {
                  executeBulkCopy(
                    plan,
                    `Filled ${menuSnap.monthLabel} across ${plan.targetMonthCount} remaining month${plan.targetMonthCount === 1 ? "" : "s"} of ${targetFyObj?.label || "FY"}`
                  );
                }
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: rightUnlockedIndices.length > 0 ? "pointer" : "not-allowed",
                color: rightUnlockedIndices.length > 0 ? "#1e293b" : "#94a3b8",
              }}
              onMouseEnter={(e) => { if (rightUnlockedIndices.length > 0) e.currentTarget.style.background = "#f1f5f9"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              Fill right to end of {targetFyObj?.label || "FY"}
            </button>

            <button
              type="button"
              disabled={columnMenu.isReconciled}
              onClick={() => {
                if (columnMenu.isReconciled) return;
                const menuSnap = columnMenu;
                setColumnMenu(null);
                openCopyModal({
                  sourceMode: "budget",
                  targetFyIdx: menuSnap.fyIdx,
                  targetMonthIndices: [menuSnap.monthIdx],
                });
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: columnMenu.isReconciled ? "not-allowed" : "pointer",
                color: columnMenu.isReconciled ? "#94a3b8" : "#1e293b",
              }}
              onMouseEnter={(e) => { if (!columnMenu.isReconciled) e.currentTarget.style.background = "#f1f5f9"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              Copy from budget ({columnMenu.monthLabel})
            </button>

            <button
              type="button"
              onClick={() => {
                const menuSnap = columnMenu;
                setColumnMenu(null);
                openCopyModal({
                  sourceMode: "month",
                  sourceFyIdx: menuSnap.fyIdx,
                  sourceMonthIdx: menuSnap.monthIdx,
                  targetFyIdx: menuSnap.fyIdx,
                });
              }}
              style={{
                width: "100%",
                padding: "7px 12px",
                background: "transparent",
                border: "none",
                textAlign: "left",
                cursor: "pointer",
                color: "#0047AB",
                fontWeight: 600,
              }}
              onMouseEnter={(e) => { e.currentTarget.style.background = "#eff6ff"; }}
              onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
            >
              Copy to other months...
            </button>
          </div>
        );
      })()}

      {/* ── MODAL: COPY EXPENSES ── */}
      {copyModal.isOpen && isAdmin && expensesData && (() => {
        const fys = expensesData.fyConfigs || [];
        const targetFyObj = fys[copyModal.targetFyIdx] || fys[0];
        const targetMonthCols = targetFyObj?.monthCols || [];
        const unlockedIndices = targetMonthCols
          .map((m, idx) => (!m.isReconciled ? idx : -1))
          .filter((idx) => idx !== -1);
        const zeroMonthIndices = targetMonthCols
          .map((m, idx) => {
            if (m.isReconciled) return -1;
            const totalForM = allEditableExpenses.reduce(
              (sum, exp) => sum + Math.abs(parseNum(exp.fyData?.[targetFyObj.id]?.months?.[idx]?.value)),
              0
            );
            return totalForM === 0 ? idx : -1;
          })
          .filter((idx) => idx !== -1);

        const targetSelectedSet = new Set(copyModal.targetMonthIndices);
        const categoriesToCreateCount = copyModalPlan?.categoriesToCreate?.length || 0;
        const canApply = Boolean(
          copyModalPlan &&
          (copyModalPlan.changedCount > 0 || categoriesToCreateCount > 0) &&
          !budgetLoading &&
          !saving
        );

        const handleApplyCopyModal = async () => {
          if (!canApply) return;
          if (copyModal.sourceMode === "budget" && categoriesToCreateCount > 0) {
            await executeBudgetCopyWithNewCategories(copyModalPlan, {
              targetFyIdx: copyModal.targetFyIdx,
              targetFyLabel: targetFyObj?.label,
            });
            return;
          }
          let label = `Updated ${copyModalPlan.changedCount} expense values in ${targetFyObj.label}`;
          const rechSuffix =
            copyModalPlan?.rechargedInfo?.hasRecovery &&
            copyModal.deductRecharged &&
            copyModalPlan.rechargedInfo.appliedTotal > 0.5
              ? " (net of recharged recovery)"
              : "";
          if (copyModal.sourceMode === "month") {
            const sFy = fys[copyModal.sourceFyIdx];
            const sMonth = sFy?.monthCols?.[copyModal.sourceMonthIdx];
            label = `Copied ${sMonth?.label || "month"} into ${copyModalPlan.targetMonthCount} month${copyModalPlan.targetMonthCount === 1 ? "" : "s"} of ${targetFyObj.label}${rechSuffix}`;
          } else if (copyModal.sourceMode === "fy") {
            const sFy = fys[copyModal.sourceFyIdx];
            label = `Copied ${sFy?.label || "FY"} month-for-month into ${targetFyObj.label}${rechSuffix}`;
          } else if (copyModal.sourceMode === "budget") {
            label = `Copied ${copyModalPlan.matchedCategoryCount} budget ${copyModalPlan.matchedCategoryCount === 1 ? "category" : "categories"} into ${copyModalPlan.targetMonthCount} month${copyModalPlan.targetMonthCount === 1 ? "" : "s"} of ${targetFyObj.label}`;
          }
          const ok = executeBulkCopy(copyModalPlan, label, copyModal.targetFyIdx);
          if (ok) {
            setCopyModal((prev) => ({ ...prev, isOpen: false }));
          }
        };

        return (
          <div
            onClick={() => setCopyModal((prev) => ({ ...prev, isOpen: false }))}
            style={{
              position: "fixed",
              top: 0,
              left: 0,
              right: 0,
              bottom: 0,
              background: "rgba(0, 0, 0, 0.5)",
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
                  onClick={() => setCopyModal((prev) => ({ ...prev, isOpen: false }))}
                  style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", fontSize: "18px", lineHeight: 1 }}
                >
                  ×
                </button>
              </div>

              {/* 1. Source selection */}
              <div style={{ marginBottom: "16px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 700, color: "#334155", marginBottom: "6px" }}>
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
                        setCopyModal((prev) => ({
                          ...prev,
                          sourceMode: opt.id,
                          showUnmatchedDetails: false,
                        }));
                        if (opt.id === "budget") {
                          loadBudgetExpenses(true);
                        }
                      }}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "12px",
                        fontWeight: copyModal.sourceMode === opt.id ? 700 : 500,
                        background: copyModal.sourceMode === opt.id ? "#ffffff" : "transparent",
                        color: copyModal.sourceMode === opt.id ? "#0047AB" : "#475569",
                        boxShadow: copyModal.sourceMode === opt.id ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>

                {copyModal.sourceMode === "month" && (
                  <select
                    value={`${copyModal.sourceFyIdx}:${copyModal.sourceMonthIdx}`}
                    onChange={(e) => {
                      const [fStr, mStr] = e.target.value.split(":");
                      setCopyModal((prev) => ({
                        ...prev,
                        sourceFyIdx: parseInt(fStr, 10),
                        sourceMonthIdx: parseInt(mStr, 10),
                      }));
                    }}
                    style={{
                      width: "100%",
                      padding: "8px 10px",
                      fontSize: "13px",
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

                {copyModal.sourceMode === "fy" && (
                  <div>
                    <select
                      value={copyModal.sourceFyIdx}
                      onChange={(e) => {
                        setCopyModal((prev) => ({
                          ...prev,
                          sourceFyIdx: parseInt(e.target.value, 10),
                        }));
                      }}
                      style={{
                        width: "100%",
                        padding: "8px 10px",
                        fontSize: "13px",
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
                    <p style={{ margin: "6px 0 0", fontSize: "11.5px", color: "#64748b" }}>
                      Copies month 1 to month 1, month 2 to month 2, and so on across the selected target months.
                    </p>
                  </div>
                )}

                {copyModal.sourceMode === "budget" && (
                  <div style={{ padding: "10px 12px", borderRadius: "6px", background: "#f8fafc", border: "1px solid #e2e8f0" }}>
                    {budgetLoading ? (
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: "#475569" }}>
                        <Spinner size={14} color="#0047AB" />
                        <span>Loading budget expense figures...</span>
                      </div>
                    ) : budgetError ? (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", fontSize: "12.5px", color: "#b91c1c" }}>
                        <span>{budgetError}</span>
                        <button
                          type="button"
                          onClick={() => loadBudgetExpenses(true)}
                          style={{
                            padding: "4px 8px",
                            background: "#ffffff",
                            border: "1px solid #fca5a5",
                            borderRadius: "4px",
                            fontSize: "11.5px",
                            cursor: "pointer",
                            color: "#b91c1c",
                          }}
                        >
                          Retry
                        </button>
                      </div>
                    ) : !budgetExpensesData?.hasBudget ? (
                      <div style={{ fontSize: "12.5px", color: "#64748b" }}>
                        No budget expense figures found for this client.
                      </div>
                    ) : (
                      <div style={{ fontSize: "12.5px", color: "#334155" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }}>
                          <span>
                            <strong>{copyModalPlan?.matchedCategoryCount || 0}</strong> of{" "}
                            <strong>{copyModalPlan?.totalScopedCategories || 0}</strong> categories matched in budget (matched by month and category name).
                          </span>
                          {(copyModalPlan?.unmatchedExpenseNames?.length > 0 || copyModalPlan?.budgetOnlyNames?.length > 0) && (
                            <button
                              type="button"
                              onClick={() => setCopyModal((prev) => ({ ...prev, showUnmatchedDetails: !prev.showUnmatchedDetails }))}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#0047AB",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: "pointer",
                                padding: 0,
                              }}
                            >
                              {copyModal.showUnmatchedDetails ? "Hide details" : "View unmatched"}
                            </button>
                          )}
                        </div>
                        {copyModalPlan && copyModal.targetMonthIndices.length > 0 && (() => {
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
                          if (copyModal.overwriteMode === "zero-only" && diffReasons.length === 0) {
                            diffReasons.push("existing non-zero amounts kept");
                          }
                          return (
                            <div style={{ marginTop: "6px", fontSize: "12px", color: "#475569", display: "flex", flexDirection: "column", gap: "2px" }}>
                              <div>
                                Selected {copyModal.targetMonthIndices.length === 1 ? "month" : "months"} total:{" "}
                                <strong>{formatMoneyRounded(copyModalPlan.selectedCurrentTotal, currencySymbol)}</strong> current →{" "}
                                <strong>{formatMoneyRounded(copyModalPlan.selectedSourceTotal, currencySymbol)}</strong> after copy
                              </div>
                              <div style={{ color: Math.abs(totalDiff) >= 1 ? "#b45309" : "#15803d", fontSize: "11.5px" }}>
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
                              background: copyModal.createMissingCategories ? "#eff6ff" : "#fffbeb",
                              border: copyModal.createMissingCategories ? "1px solid #bfdbfe" : "1px solid #fde68a",
                              color: copyModal.createMissingCategories ? "#1e3a8a" : "#92400e",
                              fontSize: "12px",
                            }}
                          >
                            <label style={{ display: "flex", alignItems: "flex-start", gap: "7px", cursor: "pointer", fontWeight: 600 }}>
                              <input
                                type="checkbox"
                                checked={Boolean(copyModal.createMissingCategories)}
                                onChange={(e) =>
                                  setCopyModal((prev) => ({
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

                            {copyModal.createMissingCategories ? (
                              <div style={{ marginTop: "6px", paddingLeft: "21px" }}>
                                <div style={{ fontSize: "11.5px", color: "#3b82f6", marginBottom: "6px" }}>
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
                                        fontSize: "11.5px",
                                        color: "#1e293b",
                                      }}
                                    >
                                      <div style={{ display: "flex", alignItems: "center", gap: "6px", minWidth: 0, flex: 1 }}>
                                        <span style={{ fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                                          {item.category}
                                        </span>
                                        <span
                                          style={{
                                            fontSize: "10px",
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
                                        <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "11px", color: "#475569" }}>
                                          <span>VAT</span>
                                          <select
                                            value={item.vat}
                                            onChange={(e) => {
                                              const nextVat = e.target.value === "Yes" ? "Yes" : "No";
                                              setCopyModal((prev) => ({
                                                ...prev,
                                                newCategoryVatMap: {
                                                  ...(prev.newCategoryVatMap || {}),
                                                  [item.key]: nextVat,
                                                },
                                              }));
                                            }}
                                            style={{
                                              padding: "1px 4px",
                                              fontSize: "11px",
                                              borderRadius: "4px",
                                              border: "1px solid #cbd5e1",
                                              background: "#ffffff",
                                              color: "#0f172a",
                                            }}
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
                                  <div style={{ marginTop: "6px", fontSize: "11.5px", color: "#b45309", fontWeight: 600 }}>
                                    Only {copyModalPlan.availableEmptySlots} empty expense{" "}
                                    {copyModalPlan.availableEmptySlots === 1 ? "slot" : "slots"} available. The remaining{" "}
                                    {copyModalPlan.missingSlotsShortfall}{" "}
                                    {copyModalPlan.missingSlotsShortfall === 1 ? "category" : "categories"} (
                                    {formatMoneyRounded(copyModalPlan.skippedBudgetOnlyTotal, currencySymbol)}) will be skipped.
                                  </div>
                                )}
                              </div>
                            ) : (
                              <div style={{ marginTop: "4px", paddingLeft: "21px", fontSize: "11.5px" }}>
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
                              fontSize: "12px",
                            }}
                          >
                            <strong>{copyModalPlan.unnamedBudgetRowCount}</strong> unnamed budget expense{" "}
                            {copyModalPlan.unnamedBudgetRowCount === 1 ? "line" : "lines"} totalling{" "}
                            <strong>{formatMoneyRounded(copyModalPlan.unnamedBudgetTotal, currencySymbol)}</strong> in the selected{" "}
                            {copyModal.targetMonthIndices.length === 1 ? "month" : "months"} cannot be copied because{" "}
                            {copyModalPlan.unnamedBudgetRowCount === 1 ? "it has" : "they have"} no category name. Budget totals will differ by this amount until those lines are named or cleared in Budget
                            {isSysAdmin && copyModalPlan.unnamedBudgetRows?.some((r) => Number.isInteger(r.sheetRow))
                              ? ` (Rows: ${copyModalPlan.unnamedBudgetRows.map((r) => r.sheetRow).filter(Number.isInteger).join(", ")})`
                              : ""}
                            .
                          </div>
                        )}

                        {copyModal.showUnmatchedDetails && (
                          <div style={{ marginTop: "8px", paddingTop: "8px", borderTop: "1px solid #e2e8f0", fontSize: "11.5px", color: "#475569" }}>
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
                  <label style={{ fontSize: "12px", fontWeight: 700, color: "#334155" }}>
                    Copy to
                  </label>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <button
                      type="button"
                      onClick={() => setCopyModal((prev) => ({ ...prev, targetMonthIndices: unlockedIndices }))}
                      style={{ background: "none", border: "none", color: "#0047AB", fontSize: "11.5px", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
                    >
                      All unlocked
                    </button>
                    <span style={{ color: "#cbd5e1" }}>|</span>
                    <button
                      type="button"
                      onClick={() => setCopyModal((prev) => ({ ...prev, targetMonthIndices: zeroMonthIndices }))}
                      style={{ background: "none", border: "none", color: "#0047AB", fontSize: "11.5px", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
                    >
                      Empty ({currencySymbol}0) months
                    </button>
                    <span style={{ color: "#cbd5e1" }}>|</span>
                    <button
                      type="button"
                      onClick={() => setCopyModal((prev) => ({ ...prev, targetMonthIndices: [] }))}
                      style={{ background: "none", border: "none", color: "#64748b", fontSize: "11.5px", fontWeight: 600, cursor: "pointer", padding: "2px 4px" }}
                    >
                      Clear
                    </button>
                  </div>
                </div>

                <select
                  value={copyModal.targetFyIdx}
                  onChange={(e) => {
                    const nextFyIdx = parseInt(e.target.value, 10);
                    const nextFy = fys[nextFyIdx];
                    const nextUnlocked = (nextFy?.monthCols || [])
                      .map((m, idx) => (!m.isReconciled ? idx : -1))
                      .filter((idx) => idx !== -1);
                    setCopyModal((prev) => ({
                      ...prev,
                      targetFyIdx: nextFyIdx,
                      targetMonthIndices: nextUnlocked,
                    }));
                  }}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    fontSize: "13px",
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
                        key={m.colLetter}
                        type="button"
                        disabled={isLocked}
                        onClick={() => {
                          if (isLocked) return;
                          setCopyModal((prev) => {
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
                          fontSize: "12px",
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
                        <input
                          type="radio"
                          name="expCopyScope"
                          checked={copyModal.categoryScope === opt.id}
                          onChange={() => setCopyModal((prev) => ({ ...prev, categoryScope: opt.id }))}
                        />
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
                      { id: "zero-only", label: `Only fill ${currencySymbol}0 amounts` },
                    ].map((opt) => (
                      <label key={opt.id} style={{ display: "flex", alignItems: "center", gap: "6px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
                        <input
                          type="radio"
                          name="expCopyOverwrite"
                          checked={copyModal.overwriteMode === opt.id}
                          onChange={() => setCopyModal((prev) => ({ ...prev, overwriteMode: opt.id }))}
                        />
                        <span>{opt.label}</span>
                      </label>
                    ))}
                  </div>
                </div>
              </div>

              <p style={{ margin: "0 0 14px", fontSize: "11.5px", color: "#64748b" }}>
                Amounts only — notes are not copied. Reconciled months and auto-calculated items are skipped.
              </p>

              {/* Recharged recovery netting helper */}
              {copyModalPlan?.rechargedInfo?.hasRecovery && (() => {
                const ri = copyModalPlan.rechargedInfo;
                const sLbl = ri.sectionLabel;
                const eligCats = ri.eligibleCategories || [];
                const activeTarget = copyModal.rechargedTargetKey || ri.effectiveTargetKey || eligCats[0]?.key || "";
                const targetCatObj = eligCats.find((c) => c.key === activeTarget) || eligCats[0] || null;
                return (
                  <div
                    style={{
                      padding: "10px 12px",
                      borderRadius: "6px",
                      background: copyModal.deductRecharged ? "#f0fdfa" : "#fffbeb",
                      border: copyModal.deductRecharged ? "1px solid #99f6e4" : "1px solid #fde68a",
                      color: copyModal.deductRecharged ? "#115e59" : "#92400e",
                      fontSize: "12px",
                      marginBottom: "14px",
                      display: "flex",
                      flexDirection: "column",
                      gap: "6px",
                    }}
                  >
                    <div style={{ fontWeight: 700, fontSize: "12.5px" }}>
                      Recharged expenses recovery in {ri.sourceLabel}
                    </div>
                    <div>
                      <strong>{formatMoneyRounded(ri.recoveryAmount, currencySymbol)}</strong> of {sLbl} expenses were recharged
                      {eligCats.length > 0 ? (
                        <>
                          {" "}({formatMoneyRounded(ri.grossEligibleTotal, currencySymbol)} gross →{" "}
                          <strong>
                            {formatMoneyRounded(
                              copyModal.deductRecharged ? ri.netEligibleTotal : ri.grossEligibleTotal,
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
                        checked={Boolean(copyModal.deductRecharged)}
                        onChange={(e) =>
                          setCopyModal((prev) => ({ ...prev, deductRecharged: e.target.checked }))
                        }
                      />
                      <span>
                        Net off {formatMoneyRounded(ri.recoveryAmount, currencySymbol)} recharged recovery from {sLbl} categories
                      </span>
                    </label>
                    {copyModal.deductRecharged ? (
                      eligCats.length === 0 ? (
                        <div style={{ fontSize: "11.5px", color: "#92400e", paddingLeft: "20px" }}>
                          No {sLbl} categories have positive spend to offset.
                        </div>
                      ) : eligCats.length === 1 && targetCatObj ? (
                        <div style={{ fontSize: "11.5px", color: "#0f766e", paddingLeft: "20px" }}>
                          Deducting from <strong>{targetCatObj.category}</strong> (
                          {formatMoneyRounded(targetCatObj.grossTotal, currencySymbol)} →{" "}
                          <strong>
                            {formatMoneyRounded(Math.max(0, targetCatObj.grossTotal - ri.appliedTotal), currencySymbol)}
                          </strong>
                          ).
                        </div>
                      ) : (
                        <div style={{ display: "flex", flexDirection: "column", gap: "6px", paddingLeft: "20px", fontSize: "11.5px" }}>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: "12px" }}>
                            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                              <input
                                type="radio"
                                name="expCopyRechMode"
                                checked={copyModal.rechargedMode !== "single"}
                                onChange={() =>
                                  setCopyModal((prev) => ({ ...prev, rechargedMode: "proportional" }))
                                }
                              />
                              <span>Proportional across {sLbl} categories</span>
                            </label>
                            <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", cursor: "pointer" }}>
                              <input
                                type="radio"
                                name="expCopyRechMode"
                                checked={copyModal.rechargedMode === "single"}
                                onChange={() =>
                                  setCopyModal((prev) => ({
                                    ...prev,
                                    rechargedMode: "single",
                                    rechargedTargetKey: prev.rechargedTargetKey || eligCats[0]?.key || "",
                                  }))
                                }
                              />
                              <span>Deduct from one category</span>
                            </label>
                          </div>
                          {copyModal.rechargedMode === "single" && (
                            <select
                              value={activeTarget}
                              onChange={(e) =>
                                setCopyModal((prev) => ({ ...prev, rechargedTargetKey: e.target.value }))
                              }
                              style={{
                                padding: "5px 8px",
                                borderRadius: "5px",
                                border: "1px solid #99f6e4",
                                background: "#ffffff",
                                color: "#0f172a",
                                fontSize: "12px",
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
                      <div style={{ fontSize: "11.5px", color: "#92400e", paddingLeft: "20px" }}>
                        Gross amounts will be copied without deducting recharged recovery.
                      </div>
                    )}
                    {copyModal.deductRecharged && eligCats.length > 0 && ri.unallocatedTotal > 0.5 && (
                      <div style={{ fontSize: "11.5px", color: "#92400e", paddingLeft: "20px" }}>
                        {formatMoneyRounded(ri.unallocatedTotal, currencySymbol)} of recovery exceeds the selected{" "}
                        {ri.effectiveMode === "single" ? "category" : `${sLbl} categories`} and was capped at {currencySymbol}0.
                      </div>
                    )}
                    {copyModal.deductRecharged && ri.usedTimingLagCarryover && (
                      <div style={{ fontSize: "11.5px", color: "#0f766e", paddingLeft: "20px" }}>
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
                  fontSize: "12.5px",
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
                      <div style={{ marginTop: "4px", fontSize: "12px" }}>
                        {copyModalPlan.overwrittenNonZeroCount} existing non-zero{" "}
                        {copyModalPlan.overwrittenNonZeroCount === 1 ? "amount" : "amounts"} will be overwritten
                        {categoriesToCreateCount === 0 ? " (Ctrl+Z to undo)" : ""}.
                      </div>
                    )}
                    {copyModalPlan.skippedBudgetOnlyItems?.length > 0 && (
                      <div style={{ marginTop: "4px", fontSize: "12px", color: "#92400e" }}>
                        Note: {copyModalPlan.skippedBudgetOnlyItems.length} budget-only{" "}
                        {copyModalPlan.skippedBudgetOnlyItems.length === 1 ? "category" : "categories"} (
                        {formatMoneyRounded(copyModalPlan.skippedBudgetOnlyTotal, currencySymbol)}) will not be copied.
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ color: "#475569" }}>
                    No changes to apply with the current selection.
                  </div>
                )}
              </div>

              {/* Footer */}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => setCopyModal((prev) => ({ ...prev, isOpen: false }))}
                  style={{
                    padding: "7px 14px",
                    background: "#f1f5f9",
                    border: "1px solid #cbd5e1",
                    borderRadius: "6px",
                    fontSize: "12.5px",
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
                    fontSize: "12.5px",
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
      })()}

      {/* ── TRANSACTION BREAKDOWN POPOVER (REUSED FROM PULSE) ── */}
      <DeepDivePopover
        isOpen={Boolean(activePopover?.isOpen)}
        targetRect={activePopover?.targetRect}
        title={activePopover?.title}
        period={activePopover?.period}
        total={activePopover?.total}
        items={activePopover?.items || []}
        sections={activePopover?.sections || null}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        onClose={() => setActivePopover(null)}
        isLoading={Boolean(activePopover?.isLoading)}
        noteTarget={null}
      />

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={saveStatus === "saving"}
        onCancel={() => {
          setFormulaOverridePrompt(null);
          pendingUpdatesRef.current.clear();
          pendingNotesRef.current.clear();
          setSaveStatus("idle");
          if (selectedClientRef.current) {
            fetchExpenses(selectedClientRef.current, true, true);
          }
        }}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      <ImportExpensesSpreadsheetModal
        isOpen={importSpreadsheetOpen}
        onClose={() => setImportSpreadsheetOpen(false)}
        selectedClient={selectedClient}
        clientId={getClientId(selectedClient)}
        selectedFyIdx={selectedFyIdx}
        activeFyLabel={currentFy?.label || ""}
        fyMonthCols={currentFy?.monthCols || []}
        existingExpenses={(expensesData?.expenses || []).filter((e) => e.isPopulated && !e.isSystemRow)}
        formatMoney={(n) => formatMoneyRounded(n, currencySymbol)}
        isSysAdmin={isSysAdmin}
        onImported={(data) => {
          const client = selectedClientRef.current;
          const cid = getClientId(client);
          mutationSeqRef.current += 1;
          const nextSeq = mutationSeqRef.current;
          if (cid) invalidateCachedClientData?.(cid, "expenses");
          setUndoStack([]);
          setRedoStack([]);
          const sum = data?.importSummary || {};
          const parts = [];
          if (sum.updatedCategories > 0) {
            parts.push(`${sum.updatedCategories} updated`);
          }
          if (sum.createdCategories > 0) {
            parts.push(`${sum.createdCategories} new ${sum.createdCategories === 1 ? "category" : "categories"}`);
          }
          if (sum.metadataUpdated > 0) {
            parts.push(`${sum.metadataUpdated} VAT/delivery updated`);
          }
          if (sum.clearedUnlisted > 0) {
            parts.push(`${sum.clearedUnlisted} unlisted zeroed`);
          }
          const detailText = parts.length > 0 ? parts.join(", ") : "expenses saved";
          const lockedNote =
            sum.skippedReconciledMonths > 0
              ? ` (${sum.skippedReconciledMonths} reconciled ${sum.skippedReconciledMonths === 1 ? "month" : "months"} skipped)`
              : "";
          showSuccess(`Imported into ${currentFy?.label || "selected financial year"}: ${detailText}${lockedNote}.`);
          if (client) {
            fetchExpenses(client, true, true, nextSeq);
          }
        }}
      />
      <style jsx>{`
        .pma-expenses-scroll-wrap {
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
        }
        .pma-expenses-table {
          width: 100%;
          font-size: 12px;
        }
        .pma-exp-move-full {
          display: none;
        }
        .pma-exp-move-short {
          display: inline;
        }
        .pma-exp-th-move,
        .pma-exp-td-move {
          padding: 7px 4px;
          width: 34px;
        }
        .pma-exp-th-cat,
        .pma-exp-td-cat {
          padding: 7px 8px;
        }
        .pma-exp-th-vat,
        .pma-exp-td-vat {
          padding: 7px 3px;
          width: 50px;
        }
        .pma-exp-vat-select {
          width: 44px;
          padding: 2px 2px;
        }
        .pma-exp-th-month,
        .pma-exp-td-month {
          padding: 7px 4px;
        }
        .pma-exp-th-total,
        .pma-exp-td-total {
          padding: 7px 8px;
        }
        @media (min-width: 1024px) {
          .pma-expenses-scroll-wrap {
            overflow-x: hidden;
          }
          .pma-expenses-table {
            table-layout: fixed;
            width: 100%;
            font-size: 11.5px;
          }
          .pma-exp-col-move {
            width: 34px;
          }
          .pma-exp-col-cat {
            width: 170px;
          }
          .pma-exp-col-vat {
            width: 50px;
          }
          .pma-exp-col-month {
            width: auto;
          }
          .pma-exp-col-total {
            width: 82px;
          }
          .pma-exp-th-month {
            font-size: 11px;
            padding: 7px 3px;
          }
          .pma-exp-td-month {
            padding: 7px 4px;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .pma-exp-th-total,
          .pma-exp-td-total {
            padding: 7px 6px;
            overflow: hidden;
            text-overflow: ellipsis;
          }
          .pma-exp-cat-name {
            display: -webkit-box;
            -webkit-line-clamp: 2;
            -webkit-box-orient: vertical;
            overflow: hidden;
            word-break: break-word;
            line-height: 1.25;
          }
        }
        @media (min-width: 1024px) and (max-width: 1360px) {
          .pma-expenses-page-container {
            padding: 20px 18px 60px !important;
          }
        }
        @media (max-width: 1023px) {
          .pma-expenses-table {
            min-width: 960px;
          }
          .pma-exp-move-full {
            display: inline;
          }
          .pma-exp-move-short {
            display: none;
          }
          .pma-exp-col-move {
            width: 44px;
          }
          .pma-exp-col-cat {
            width: 200px;
          }
          .pma-exp-col-vat {
            width: 64px;
          }
          .pma-exp-col-total {
            width: 92px;
          }
          .pma-exp-th-cat,
          .pma-exp-td-cat {
            position: sticky;
            left: 0;
            z-index: 2;
            background: inherit;
          }
          .pma-exp-th-cat {
            background: #f1f5f9;
          }
        }
      `}</style>
    </div>
  );
}
