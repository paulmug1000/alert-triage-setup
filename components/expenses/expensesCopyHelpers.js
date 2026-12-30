export const getExpRowKey = (e) => (e?.outgoingItemUuid ? `uuid:${e.outgoingItemUuid}` : `row:${e?.sheetRow}`);

export const normalizeExpensesPayload = (payload) => {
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

export const parseNum = (val, thousandsSeparator = ",") => {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const stripped = s.replace(/[£$€\s()]/g, "");
  const cleaned =
    thousandsSeparator === "."
      ? stripped.replace(/\./g, "").replace(/,/g, ".")
      : stripped.replace(/,/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
};

export const detectCurrencySymbol = (data) => {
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

export const detectThousandsSeparator = (data, currencySymbol = "£") => {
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

export const normalizeTxnCategoryName = (s) =>
  String(s || "")
    .replace(/^\d+\s*[-–]\s*/, "")
    .trim()
    .toLowerCase();

export const formatCurrency = (val, currencySymbol = "£", thousandsSeparator = ",") => {
  const sym = currencySymbol || "£";
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  if (val === null || val === undefined || val === "") return `${sym}0`;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-" || s === "—") return `${sym}0`;
  if (/^-?[£$€]/.test(s) || /^\([£$€]/.test(s)) return s;
  const stripped = s.replace(/[£$€\s]/g, "");
  const cleaned =
    thousandsSeparator === "."
      ? stripped.replace(/\./g, "").replace(/,/g, ".")
      : stripped.replace(/,/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return s;
  const rounded = Math.round(num);
  if (rounded < 0) return `-${sym}` + Math.abs(rounded).toLocaleString(locale);
  return sym + rounded.toLocaleString(locale);
};

export const formatMoneyRounded = (num, currencySymbol = "£", thousandsSeparator = ",") => {
  const sym = currencySymbol || "£";
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  const rounded = Math.round(Number(num) || 0);
  if (rounded < 0) return `-${sym}` + Math.abs(rounded).toLocaleString(locale);
  return sym + rounded.toLocaleString(locale);
};

export const formatCompactMonthHeader = (label) => {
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

export function allocateRechargedDeductionLocal_({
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

export function allocateMonthlyRechargedDeductionsLocal_({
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
  expensesData = undefined,
  sourceMode = "month",
  sourceFyIdx = 0,
  sourceMonthIdx = 0,
  targetMonthIndices = null,
  categoryScope = "all",
  thousandsSeparator = ",",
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
      const r225 = parseNum(row225?.fyData?.[srcFy.id]?.months?.[sourceMonthIdx]?.value, thousandsSeparator);
      const r226 = parseNum(row226?.fyData?.[srcFy.id]?.months?.[sourceMonthIdx]?.value, thousandsSeparator);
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
        const r225 = parseNum(row225?.fyData?.[srcFy.id]?.months?.[mIdx]?.value, thousandsSeparator);
        const r226 = parseNum(row226?.fyData?.[srcFy.id]?.months?.[mIdx]?.value, thousandsSeparator);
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
  thousandsSeparator = ",",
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
  const availableEmptySlots =
    expensesData?.hasPairedGoogleSheet === false
      ? 500
      : Math.max(0, 99 - occupiedRowNums.size);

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
          byIso.set(m.isoMonth, typeof m.amount === "number" ? m.amount : parseNum(m.value, thousandsSeparator));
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
    return typeof fallbackMonth.amount === "number" ? fallbackMonth.amount : parseNum(fallbackMonth.value, thousandsSeparator);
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
          const formatted = formatMoneyRounded(roundedAmt, currencySymbol, thousandsSeparator);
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
            byIso.set(m.isoMonth, typeof m.amount === "number" ? m.amount : parseNum(m.value, thousandsSeparator));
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
          amt = fb ? (typeof fb.amount === "number" ? fb.amount : parseNum(fb.value, thousandsSeparator)) : 0;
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
            const grossTotal = Math.max(0, round2ExpHelper_(parseNum(srcCell?.value, thousandsSeparator)));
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
              grossAmount: parseNum(srcCell?.value, thousandsSeparator),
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
                return sum + Math.max(0, parseNum(srcCell?.value, thousandsSeparator));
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
              return parseNum(srcCell?.value, thousandsSeparator);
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
      const oldFormatted = currentCell?.value || formatMoneyRounded(0, currencySymbol, thousandsSeparator);
      const oldNum = parseNum(oldFormatted, thousandsSeparator);

      let srcNum = 0;
      if (sourceMode === "month") {
        if (overrideValuesByRow && Object.prototype.hasOwnProperty.call(overrideValuesByRow, expRowKey)) {
          srcNum = parseNum(overrideValuesByRow[expRowKey], thousandsSeparator);
        } else if (
          overrideValuesByRow &&
          exp.sheetRow != null &&
          Object.prototype.hasOwnProperty.call(overrideValuesByRow, exp.sheetRow)
        ) {
          srcNum = parseNum(overrideValuesByRow[exp.sheetRow], thousandsSeparator);
        } else {
          const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[sourceMonthIdx] : null;
          srcNum = parseNum(srcCell?.value, thousandsSeparator);
          const ded = singleMonthDeductionByKey[expRowKey] || 0;
          if (deductRecharged && ded > 0) {
            srcNum = Math.max(0, round2ExpHelper_(srcNum - ded));
          }
        }
      } else if (sourceMode === "fy") {
        const srcCell = srcFy ? exp.fyData?.[srcFy.id]?.months?.[mIdx] : null;
        srcNum = parseNum(srcCell?.value, thousandsSeparator);
        const ded = fyDeductionsByKeyMonth[expRowKey]?.[mIdx] || 0;
        if (deductRecharged && ded > 0) {
          srcNum = Math.max(0, round2ExpHelper_(srcNum - ded));
        }
      } else if (sourceMode === "budget") {
        const matches = rowBudgetMatches.get(expRowKey) || [];
        srcNum = matches.reduce((sum, entry) => sum + getBudgetMonthAmount(entry, targetMonth, mIdx), 0);
      }

      const nextFormatted = formatMoneyRounded(srcNum, currencySymbol, thousandsSeparator);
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

  let projectedFyTotal = 0;
  allEditableRows.forEach((exp) => {
    const expRowKey = rowKeyForExp(exp);
    const months = exp.fyData?.[targetFy.id]?.months || [];
    months.forEach((m, mIdx) => {
      const key = `${expRowKey}_${mIdx}`;
      if (changedCellValueMap.has(key)) {
        projectedFyTotal += changedCellValueMap.get(key);
      } else {
        projectedFyTotal += parseNum(m?.value, thousandsSeparator);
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

/**
 * Fallback adapter converting Portal `key-data` outgoings payload into the
 * `expensesData` shape expected by `computeBulkCopyPlan` while `/api/pma/expenses` loads.
 */
export function adaptPortalOutgoingsToExpensesData(outgoingsData, { currencySymbol = "£" } = {}) {
  if (!outgoingsData || typeof outgoingsData !== "object") return null;
  const yearKeys = Object.keys(outgoingsData.headers || {})
    .map((k) => Number(k))
    .filter((n) => Number.isInteger(n) && n >= 1)
    .sort((a, b) => a - b);
  const fyConfigs = yearKeys.map((yrIdx) => {
    const hdrs = outgoingsData.headers?.[yrIdx] || [];
    const yms = outgoingsData.monthYms?.[yrIdx] || [];
    const rec = outgoingsData.reconciledMonths?.[yrIdx] || [];
    const label = outgoingsData.fyLabels?.[yrIdx] || `FY${yrIdx}`;
    const fyStartYm = outgoingsData.fyStartYms?.[yrIdx] || yms[0] || "";
    return {
      id: `fy${yrIdx}`,
      label,
      fyStartYm,
      monthCols: hdrs.map((mLbl, mIdx) => ({
        colLetter: yms[mIdx] || `m_${yrIdx}_${mIdx}`,
        label: mLbl,
        isoMonth: yms[mIdx] || "",
        isReconciled: Boolean(rec[mIdx]),
      })),
    };
  });

  const rawExpenses = Array.isArray(outgoingsData.expenses) ? outgoingsData.expenses : [];
  const expenses = rawExpenses.map((item) => {
    const fyData = {};
    for (const fy of fyConfigs) {
      const yrNum = Number(String(fy.id).replace(/^fy/, ""));
      const allocs = item.allocations?.[yrNum] || item.monthlyAllocations || [];
      fyData[fy.id] = {
        months: fy.monthCols.map((m, mIdx) => ({
          colLetter: m.colLetter,
          isoMonth: m.isoMonth,
          value: allocs[mIdx] ?? `${currencySymbol}0`,
          note: "",
        })),
      };
    }
    return {
      sheetRow: item.sheetRow ?? null,
      outgoingItemUuid: item.outgoingItemUuid || null,
      category: item.name || "",
      vat: item.vat || "No",
      deliveryPct: item.deliveryPct || (item.isDelivery ? "100%" : "0%"),
      isDelivery: Boolean(item.isDelivery),
      isPopulated: Boolean(String(item.name || "").trim()),
      isSystemRow: Boolean(item.isSystemRow),
      fyVisibility: item.fyVisibility || null,
      fyData,
    };
  });

  return {
    success: true,
    defaultFyIndex: Math.max(0, (Number(outgoingsData.currentYear) || 1) - 1),
    useGpMethod: outgoingsData.useGpMethod !== false,
    rechargedDeliveryPct: outgoingsData.rechargedDeliveryPct ?? 100,
    fyConfigs,
    expenses,
  };
}

/**
 * Formats bulk expense copy changes and new categories into the API batch payload.
 */
export function buildExpenseCopyBatchPayload(targetFy, plan) {
  const fyStartYm = String(targetFy?.fyStartYm || targetFy?.monthCols?.[0]?.isoMonth || "").trim();
  const colToYm = new Map();
  (targetFy?.monthCols || []).forEach((m) => {
    if (m?.colLetter && m?.isoMonth) colToYm.set(m.colLetter, m.isoMonth);
  });
  const updates = (plan?.changes || []).map((ch) => ({
    ...(ch.sheetRow != null ? { sheetRow: ch.sheetRow } : {}),
    ...(ch.outgoingItemUuid ? { outgoingItemUuid: ch.outgoingItemUuid } : {}),
    colLetter: ch.colLetter,
    ...(colToYm.get(ch.colLetter) ? { monthKey: colToYm.get(ch.colLetter) } : {}),
    value: ch.value,
  }));
  const newCategories = (plan?.categoriesToCreate || []).map((nc) => ({
    category: nc.category,
    vat: nc.vat || "No",
    deliveryPct: nc.deliveryPct || "0%",
    monthlyEntries: (nc.monthlyEntries || []).map((me) => ({
      colLetter: me.colLetter,
      ...(me.monthKey ? { monthKey: me.monthKey } : {}),
      value: me.value,
    })),
  }));
  return { fyStartYm, updates, newCategories };
}
