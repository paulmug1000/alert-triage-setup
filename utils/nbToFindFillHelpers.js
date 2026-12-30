/**
 * Pure helpers for "Set for year" and drag-to-fill on the PMA New business to find screen.
 * Safe for both browser bundles and Node unit tests (no server or DOM dependencies).
 */

/**
 * Canonical semantic field keys for New business to find editable lines.
 * Preserves legacy spreadsheet row mappings strictly at compatibility boundaries.
 */
export const NB_FIELD_KEY_TO_LEGACY_ROW = Object.freeze({
  manual_revenue_targets: 3,
  manual_direct_costs: 5,
  total_income_targets: 10,
  use_nb_flags: 25,
});

export const NB_LEGACY_ROW_TO_FIELD_KEY = Object.freeze({
  3: "manual_revenue_targets",
  5: "manual_direct_costs",
  10: "total_income_targets",
  25: "use_nb_flags",
});

export function resolveNbSemanticFieldKey(fieldKeyOrRowNum) {
  if (typeof fieldKeyOrRowNum === "string") {
    const clean = fieldKeyOrRowNum.trim();
    if (Object.prototype.hasOwnProperty.call(NB_FIELD_KEY_TO_LEGACY_ROW, clean)) return clean;
    const asNum = Number(clean);
    if (Number.isInteger(asNum) && Object.prototype.hasOwnProperty.call(NB_LEGACY_ROW_TO_FIELD_KEY, asNum)) {
      return NB_LEGACY_ROW_TO_FIELD_KEY[asNum];
    }
    return "";
  }
  const n = Number(fieldKeyOrRowNum);
  return Number.isInteger(n) && Object.prototype.hasOwnProperty.call(NB_LEGACY_ROW_TO_FIELD_KEY, n)
    ? NB_LEGACY_ROW_TO_FIELD_KEY[n]
    : "";
}

export function nbFieldKeyToLegacyRowNum(fieldKeyOrRowNum) {
  if (typeof fieldKeyOrRowNum === "number" && Number.isInteger(fieldKeyOrRowNum)) {
    return Object.prototype.hasOwnProperty.call(NB_LEGACY_ROW_TO_FIELD_KEY, fieldKeyOrRowNum)
      ? fieldKeyOrRowNum
      : null;
  }
  const fk = resolveNbSemanticFieldKey(fieldKeyOrRowNum);
  return fk ? NB_FIELD_KEY_TO_LEGACY_ROW[fk] : null;
}

/**
 * Resolve a stable per-month key even when colLetter is redacted for non-sysAdmin users.
 */
export function getNbMonthKey(monthObj, idx = 0) {
  return monthObj?.isoMonth || monthObj?.colLetter || String(idx);
}

/**
 * Parse a user-entered or formatted currency amount into a finite number (or NaN).
 */
export function parseNbAmount(raw, thousandsSeparator = ",") {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : NaN;
  if (raw === null || raw === undefined) return NaN;

  let str = String(raw).trim();
  if (!str || str === "-" || str === "—" || str === "–") return NaN;

  let isNeg = false;
  if (str.startsWith("(") && str.endsWith(")")) {
    isNeg = true;
    str = str.slice(1, -1).trim();
  }

  // Remove currency symbols and whitespace, then check for leading/post-currency minus
  str = str.replace(/[£$€\s]/g, "");
  if (str.startsWith("-")) {
    isNeg = true;
    str = str.slice(1);
  } else if (str.startsWith("+")) {
    str = str.slice(1);
  }

  if (!str || !/^[0-9.,]+$/.test(str) || !/\d/.test(str)) {
    return NaN;
  }

  const lastComma = str.lastIndexOf(",");
  const lastDot = str.lastIndexOf(".");
  let normalized = str;

  if (lastComma !== -1 && lastDot !== -1) {
    if (lastDot > lastComma) {
      normalized = str.replace(/,/g, "");
    } else {
      normalized = str.replace(/\./g, "").replace(/,/g, ".");
    }
  } else if (lastDot !== -1) {
    if (thousandsSeparator === "." && /^\d{1,3}(\.\d{3})+$/.test(str)) {
      normalized = str.replace(/\./g, "");
    } else if (/^\d{1,3}(\.\d{3}){2,}$/.test(str)) {
      normalized = str.replace(/\./g, "");
    }
  } else if (lastComma !== -1) {
    const commaCount = (str.match(/,/g) || []).length;
    if ((thousandsSeparator === "." && commaCount === 1) || (commaCount === 1 && /^\d+,\d{1,2}$/.test(str))) {
      normalized = str.replace(",", ".");
    } else {
      normalized = str.replace(/,/g, "");
    }
  }

  const parsed = Number(normalized);
  if (!Number.isFinite(parsed)) return NaN;
  const signed = isNeg ? -parsed : parsed;
  return Object.is(signed, -0) ? 0 : signed;
}

/**
 * Format a numeric amount using the client's currency symbol and thousands separator.
 */
export function formatNbCurrency(num, currencySymbol = "£", thousandsSeparator = ",") {
  if (typeof num !== "number" || !Number.isFinite(num)) return "";
  const rounded = Math.round(num);
  const locale = thousandsSeparator === "." ? "de-DE" : "en-GB";
  if (rounded < 0) {
    return `-${currencySymbol}${Math.abs(rounded).toLocaleString(locale)}`;
  }
  return `${currencySymbol}${rounded.toLocaleString(locale)}`;
}

/**
 * Build a validated batch plan for the "Set for year" modal.
 */
export function buildSetForYearPlan({
  months = [],
  activeFlags = [],
  mode = "monthly",
  amountRaw = "",
  scope = "all",
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  const safeMonths = Array.isArray(months) ? months : [];
  const safeFlags = Array.isArray(activeFlags) ? activeFlags : [];

  let activeCount = 0;
  const targetIndices = [];

  for (let i = 0; i < safeMonths.length; i += 1) {
    const flagVal = String(safeFlags[i]?.value ?? "Yes").trim();
    const isActive = flagVal.toLowerCase() !== "no";
    if (isActive) activeCount += 1;
    if (scope === "all" || (scope === "active_only" && isActive)) {
      targetIndices.push(i);
    }
  }

  if (targetIndices.length === 0) {
    return {
      valid: false,
      reason: "no_active_months",
      error: "No active months in this year. Switch to all 12 months or enable months first.",
      activeCount,
      targetCount: 0,
      totalMonthsCount: safeMonths.length,
      updates: [],
    };
  }

  if (String(amountRaw ?? "").trim() === "") {
    return {
      valid: false,
      reason: "empty",
      error: "",
      activeCount,
      targetCount: targetIndices.length,
      totalMonthsCount: safeMonths.length,
      updates: [],
    };
  }

  const parsed = parseNbAmount(amountRaw, thousandsSeparator);
  if (!Number.isFinite(parsed)) {
    return {
      valid: false,
      reason: "invalid_number",
      error: "Enter a valid numeric amount.",
      activeCount,
      targetCount: targetIndices.length,
      totalMonthsCount: safeMonths.length,
      updates: [],
    };
  }

  if (parsed < 0) {
    return {
      valid: false,
      reason: "negative",
      error: "Enter an amount of 0 or greater.",
      activeCount,
      targetCount: targetIndices.length,
      totalMonthsCount: safeMonths.length,
      updates: [],
    };
  }

  const perMonthNum =
    mode === "annual" ? Math.round(parsed / targetIndices.length) : Math.round(parsed);
  const appliedTotal = perMonthNum * targetIndices.length;
  const isRoundedDiff = mode === "annual" && appliedTotal !== Math.round(parsed);
  const sendValue = String(perMonthNum);
  const displayValue = formatNbCurrency(perMonthNum, currencySymbol, thousandsSeparator);

  const updates = targetIndices.map((idx) => {
    const m = safeMonths[idx];
    return {
      idx,
      monthKey: getNbMonthKey(m, idx),
      colLetter: m?.colLetter || null,
      isoMonth: m?.isoMonth || null,
      monthLabel: m?.monthLabel || m?.label || "",
      sendValue,
      displayValue,
    };
  });

  return {
    valid: true,
    reason: null,
    error: "",
    parsedInput: parsed,
    perMonthNum,
    appliedTotal,
    isRoundedDiff,
    activeCount,
    targetCount: targetIndices.length,
    totalMonthsCount: safeMonths.length,
    displayValue,
    appliedTotalFormatted: formatNbCurrency(appliedTotal, currencySymbol, thousandsSeparator),
    updates,
  };
}

/**
 * Normalize a source cell value for drag-to-fill preview and backend submission.
 */
export function normalizeNbDragSourceValue(sourceValue, currencySymbol = "£", thousandsSeparator = ",") {
  const rawStr = String(sourceValue ?? "").trim();
  if (!rawStr || rawStr === "-" || rawStr === "—" || rawStr === "–") {
    return { sendValue: "", displayValue: "" };
  }
  const parsed = parseNbAmount(rawStr, thousandsSeparator);
  if (Number.isFinite(parsed)) {
    const rounded = Math.round(parsed);
    return {
      sendValue: String(rounded),
      displayValue: formatNbCurrency(rounded, currencySymbol, thousandsSeparator),
    };
  }
  return { sendValue: rawStr, displayValue: rawStr };
}

/**
 * Build a batch update plan when dragging a cell corner handle horizontally across months.
 */
export function buildDragFillPlan({
  months = [],
  startIdx,
  endIdx,
  sourceValue,
  currencySymbol = "£",
  thousandsSeparator = ",",
}) {
  if (
    !Array.isArray(months) ||
    months.length === 0 ||
    typeof startIdx !== "number" ||
    typeof endIdx !== "number" ||
    startIdx === endIdx ||
    startIdx < 0 ||
    endIdx < 0 ||
    startIdx >= months.length ||
    endIdx >= months.length
  ) {
    return { updates: [], spanCount: 0, sendValue: "", displayValue: "" };
  }

  const { sendValue, displayValue } = normalizeNbDragSourceValue(
    sourceValue,
    currencySymbol,
    thousandsSeparator
  );

  const minIdx = Math.min(startIdx, endIdx);
  const maxIdx = Math.max(startIdx, endIdx);
  const updates = [];

  for (let idx = minIdx; idx <= maxIdx; idx += 1) {
    if (idx === startIdx) continue;
    const m = months[idx];
    updates.push({
      idx,
      monthKey: getNbMonthKey(m, idx),
      colLetter: m?.colLetter || null,
      isoMonth: m?.isoMonth || null,
      monthLabel: m?.monthLabel || m?.label || "",
      sendValue,
      displayValue,
    });
  }

  return {
    updates,
    spanCount: Math.abs(endIdx - startIdx) + 1,
    sendValue,
    displayValue,
  };
}

/**
 * Immutably apply optimistic monthly updates to a specific NBtoFind row and FY,
 * recalculating that FY's row total.
 */
export function applyOptimisticNbRowUpdate(
  prevNbData,
  { rowNum, fyId, updates = [], currencySymbol = "£", thousandsSeparator = "," }
) {
  const rowKey = `row${rowNum}`;
  const existingRow = prevNbData?.sections?.[rowKey];
  const existingFy = existingRow?.fyData?.[fyId];
  if (!existingFy || !Array.isArray(updates) || updates.length === 0) {
    return prevNbData;
  }

  const byIso = new Map();
  const byCol = new Map();
  const byIdx = new Map();
  for (const u of updates) {
    if (u.isoMonth) byIso.set(u.isoMonth, u);
    if (u.colLetter) byCol.set(u.colLetter, u);
    if (typeof u.idx === "number") byIdx.set(u.idx, u);
  }

  const nextMonths = (existingFy.months || []).map((m, idx) => {
    const match =
      (m.isoMonth && byIso.get(m.isoMonth)) ||
      (m.colLetter && byCol.get(m.colLetter)) ||
      byIdx.get(idx);
    return match ? { ...m, value: match.displayValue } : m;
  });

  let sum = 0;
  for (const m of nextMonths) {
    const num = parseNbAmount(m?.value, thousandsSeparator);
    if (Number.isFinite(num)) sum += num;
  }

  return {
    ...prevNbData,
    sections: {
      ...prevNbData.sections,
      [rowKey]: {
        ...existingRow,
        fyData: {
          ...existingRow.fyData,
          [fyId]: {
            ...existingFy,
            months: nextMonths,
            total: formatNbCurrency(sum, currencySymbol, thousandsSeparator),
          },
        },
      },
    },
  };
}

/**
 * Resolves whether the Pulse Portal "New business to find" menu item should be shown.
 * - Target-driven modes ("Gap to budget" / "Gap to custom targets", i.e. use_targets === "Yes")
 *   always show the menu even if current monthly gaps happen to be £0.
 * - Manual monthly amounts mode hides the menu when every monthly NB figure across the FY
 *   horizon is zero (excluding historical Year 0).
 */
export function resolveHasNBToFindMenu({
  nbToFindRow = null,
  nbScopeRows = null,
  dashNbMonths = null,
  dashNbFyTotals = null,
  totalMonths = 0,
  thousandsSeparator = ",",
} = {}) {
  const isYesVal = (v) => {
    if (v === true) return true;
    const s = String(v ?? "").trim().toLowerCase();
    return s === "yes" || s === "true";
  };
  const isBlankVal = (v) => v === "" || v === null || v === undefined;
  const isNonZeroVal = (v) => {
    if (typeof v === "number") return Number.isFinite(v) && Math.abs(v) >= 0.005;
    if (isBlankVal(v)) return false;
    const parsed = parseNbAmount(v, thousandsSeparator);
    return Number.isFinite(parsed) && Math.abs(parsed) >= 0.005;
  };

  const rows = nbScopeRows && typeof nbScopeRows === "object" ? nbScopeRows : {};
  const hasExplicitSetting =
    nbToFindRow &&
    typeof nbToFindRow === "object" &&
    nbToFindRow.use_targets !== undefined &&
    nbToFindRow.use_targets !== null &&
    String(nbToFindRow.use_targets).trim() !== "";

  // 1. Target-based modes ("Gap to budget" / "Gap to custom targets") always show the menu
  if (hasExplicitSetting) {
    if (isYesVal(nbToFindRow.use_targets)) return true;
  } else if (Array.isArray(rows.R14) && rows.R14.some((v) => !isBlankVal(v))) {
    return true;
  }

  // 2. Manual monthly amounts mode: show if any monthly NB figure across the FY horizon is non-zero
  const scanArrNonZero = (arr) => {
    if (!Array.isArray(arr) || arr.length === 0) return false;
    const limit = totalMonths > 0 ? Math.min(arr.length, totalMonths) : arr.length;
    for (let i = 0; i < limit; i++) {
      if (isNonZeroVal(arr[i])) return true;
    }
    return false;
  };

  if (scanArrNonZero(rows.R18) || scanArrNonZero(rows.R23)) return true;

  // Fallback for sparse fixtures lacking computed R18/R23: check open-month R3/R5
  const hasR18 = Array.isArray(rows.R18) && rows.R18.length > 0;
  const hasR23 = Array.isArray(rows.R23) && rows.R23.length > 0;
  const r25 = Array.isArray(rows.R25) ? rows.R25 : null;
  const isMonthOpen = (idx) => !r25 || String(r25[idx] ?? "Yes").trim().toLowerCase() !== "no";

  if (!hasR18 && Array.isArray(rows.R3)) {
    const limit = totalMonths > 0 ? Math.min(rows.R3.length, totalMonths) : rows.R3.length;
    for (let i = 0; i < limit; i++) {
      if (isMonthOpen(i) && isNonZeroVal(rows.R3[i])) return true;
    }
  }
  if (!hasR23 && Array.isArray(rows.R5)) {
    const limit = totalMonths > 0 ? Math.min(rows.R5.length, totalMonths) : rows.R5.length;
    for (let i = 0; i < limit; i++) {
      if (isMonthOpen(i) && isNonZeroVal(rows.R5[i])) return true;
    }
  }

  // Also check Dashboard FY1..fyCount NB row & totals (excludes Year0)
  if (scanArrNonZero(dashNbMonths)) return true;
  if (Array.isArray(dashNbFyTotals) && dashNbFyTotals.some(isNonZeroVal)) return true;

  return false;
}
