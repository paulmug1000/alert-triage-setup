/**
 * ============================================================================
 * CONTRACTOR CATEGORIES SHARED HELPERS (`utils/contractorCategoriesHelpers.js`)
 * ============================================================================
 * Pure JS, zero server imports — safe for both browser components and Node
 * services. Supports explicit `row_type` / `category_name` columns as well as
 * pre-migration legacy signal derivation.
 * ============================================================================
 */

export const RESERVED_CATEGORY_NAMES = new Set([
  "hide",
  "contractors",
  "contractor",
  "total",
  "subtotal",
  "uncategorised",
  "uncategorized",
]);

function hasNonEmptyNoteMap_(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const val of Object.values(obj)) {
    if (String(val ?? "").trim() !== "") return true;
  }
  return false;
}

function hasNonZeroAmountMap_(obj) {
  if (!obj || typeof obj !== "object") return false;
  for (const val of Object.values(obj)) {
    if (typeof val === "number") {
      if (Math.abs(val) >= 0.005) return true;
      continue;
    }
    const s = String(val ?? "").trim();
    if (!s) continue;
    if (s.startsWith("=")) return true;
    const cleaned = s.replace(/[£$€,\s]/g, "");
    const num = Number(cleaned);
    if (Number.isFinite(num) && Math.abs(num) >= 0.005) return true;
  }
  return false;
}

function hasNonZeroArrayAmounts_(arr) {
  if (!Array.isArray(arr)) return false;
  for (const val of arr) {
    if (typeof val === "number") {
      if (Math.abs(val) >= 0.005) return true;
      continue;
    }
    const s = String(val ?? "").trim();
    if (!s) continue;
    if (s.startsWith("=")) return true;
    const cleaned = s.replace(/[£$€,\s]/g, "");
    const num = Number(cleaned);
    if (Number.isFinite(num) && Math.abs(num) >= 0.005) return true;
  }
  return false;
}

/**
 * Checks whether a contractor item matches the legacy category header pattern:
 * - non-empty name (not "hide")
 * - VAT, invoice timing, and payment timing are ALL blank
 * - zero monthly & FY amounts
 * - zero notes / contractor blocks / cells
 */
export function isContractorHeaderByLegacySignals(item) {
  if (!item || typeof item !== "object") return false;
  const raw = item.raw_scalars && typeof item.raw_scalars === "object" ? item.raw_scalars : null;
  const name = String(item.name ?? raw?.["0"] ?? "").trim();
  if (!name || name.toLowerCase() === "hide") return false;

  // Check metadata (raw_scalars cols 1/2/3 take priority for DB rows because typed cols default to 'No'/'Curr'/'Curr')
  const vat = raw
    ? String(raw["1"] ?? "").trim()
    : String(item.vat ?? item.vatFlag ?? "").trim();
  const inv = raw
    ? String(raw["2"] ?? "").trim()
    : String(item.invoiceTiming ?? item.invTiming ?? "").trim();
  const pay = raw
    ? String(raw["3"] ?? "").trim()
    : String(item.paymentTiming ?? item.payTiming ?? "").trim();

  if (vat !== "" || inv !== "" || pay !== "") return false;

  if (hasNonZeroAmountMap_(item.monthly_amounts)) return false;
  if (hasNonZeroAmountMap_(item.monthly_ym_amounts)) return false;
  if (hasNonZeroAmountMap_(item.fy_totals)) return false;
  if (hasNonZeroAmountMap_(item.totals)) return false;
  if (hasNonZeroArrayAmounts_(item.rawMonthlyAllocations)) return false;
  if (hasNonZeroArrayAmounts_(item.monthlyAllocations)) return false;

  if (item.rawAllocations && typeof item.rawAllocations === "object") {
    for (const yrArr of Object.values(item.rawAllocations)) {
      if (hasNonZeroArrayAmounts_(yrArr)) return false;
    }
  }
  if (item.allocations && typeof item.allocations === "object") {
    for (const yrArr of Object.values(item.allocations)) {
      if (hasNonZeroArrayAmounts_(yrArr)) return false;
    }
  }

  if (hasNonEmptyNoteMap_(item.cell_notes)) return false;
  if (hasNonEmptyNoteMap_(item.field_notes)) return false;
  if (hasNonEmptyNoteMap_(item.custom_formulas)) return false;
  if (hasNonEmptyNoteMap_(item.field_formulas)) return false;

  if (item.monthlyBlocks && typeof item.monthlyBlocks === "object") {
    for (const yrMap of Object.values(item.monthlyBlocks)) {
      if (!yrMap || typeof yrMap !== "object") continue;
      for (const blks of Object.values(yrMap)) {
        if (Array.isArray(blks) && blks.length > 0) return false;
      }
    }
  }
  if (item.blocksByYm && typeof item.blocksByYm === "object") {
    for (const blks of Object.values(item.blocksByYm)) {
      if (Array.isArray(blks) && blks.length > 0) return false;
    }
  }

  if (item.cells && typeof item.cells === "object") {
    for (const cell of Object.values(item.cells)) {
      if (!cell || typeof cell !== "object") continue;
      if (String(cell.note ?? "").trim() !== "") return false;
      if (Array.isArray(cell.blocks) && cell.blocks.length > 0) return false;
      if (typeof cell.numericValue === "number" && Math.abs(cell.numericValue) >= 0.005) return false;
      const vStr = String(cell.value ?? "").trim();
      if (vStr !== "") {
        const cleaned = vStr.replace(/[£$€,\s]/g, "");
        const num = Number(cleaned);
        if (!Number.isFinite(num) || Math.abs(num) >= 0.005) return false;
      }
    }
  }

  return true;
}

export function isContractorCategoryHeader(item) {
  if (!item || typeof item !== "object") return false;
  return (
    item.rowType === "header" ||
    item.row_type === "header" ||
    item.isCategoryHeader === true
  );
}

export function resolveContractorCategoryName(item) {
  if (!item || typeof item !== "object") return "";
  return String(item.categoryName ?? item.category_name ?? "").trim();
}

/**
 * Pre-migration read-time fallback: walks contractor rows in row/sort order,
 * detects header rows via `isContractorHeaderByLegacySignals`, and attaches
 * `rowType`, `isCategoryHeader`, and `categoryName` onto cloned items.
 */
export function deriveLegacyContractorCategories(items = []) {
  const list = Array.isArray(items) ? items : [];
  let currentCategory = "";
  return list.map((it) => {
    if (!it || typeof it !== "object") return it;
    const explicitType = it.rowType ?? it.row_type;
    const explicitHeader = explicitType === "header" || it.isCategoryHeader === true;
    const isHdr = explicitType ? explicitHeader : isContractorHeaderByLegacySignals(it);
    const name = String(it.name ?? "").trim();
    if (isHdr) {
      currentCategory = name;
      return {
        ...it,
        rowType: "header",
        isCategoryHeader: true,
        categoryName: "",
      };
    }
    const explicitCat = resolveContractorCategoryName(it);
    const resolvedCat = explicitCat || currentCategory;
    return {
      ...it,
      rowType: "item",
      isCategoryHeader: false,
      categoryName: name ? resolvedCat : "",
    };
  });
}

/**
 * Groups contractor items into ordered category buckets while separating out
 * header rows from `realContractors`.
 * Always preserves empty categories (e.g. "Pipeline Resource") so users can see
 * and add directly into them.
 */
export function groupContractorsWithCategories(items = [], explicitCategories = []) {
  const list = Array.isArray(items) ? items : [];
  const hasExplicitRowType = list.some(
    (it) => it && (it.rowType !== undefined || it.row_type !== undefined || it.isCategoryHeader !== undefined)
  );
  const normalized = hasExplicitRowType ? list : deriveLegacyContractorCategories(list);

  const categories = [];
  const catByLower = new Map();

  const registerCategory = (catObj) => {
    const cleanName = String(catObj?.name ?? "").trim();
    if (!cleanName) return null;
    const lower = cleanName.toLowerCase();
    if (catByLower.has(lower)) return catByLower.get(lower);
    const entry = {
      key: String(catObj?.outgoingItemUuid || catObj?.id || `cat:${lower}`),
      id: catObj?.id || catObj?.outgoingItemUuid || null,
      outgoingItemUuid: catObj?.outgoingItemUuid || catObj?.id || null,
      name: cleanName,
      sheetRow: catObj?.sheetRow ?? catObj?.rowNumber ?? catObj?.sheet_row_num ?? null,
    };
    categories.push(entry);
    catByLower.set(lower, entry);
    return entry;
  };

  if (Array.isArray(explicitCategories) && explicitCategories.length > 0) {
    for (const c of explicitCategories) {
      registerCategory(c);
    }
  }

  // Also register any header rows present in `normalized` (respecting order if explicitCategories was empty)
  for (const it of normalized) {
    if (isContractorCategoryHeader(it)) {
      registerCategory(it);
    }
  }

  const realContractors = [];
  const bucketMap = new Map();
  for (const cat of categories) {
    bucketMap.set(cat.name.toLowerCase(), []);
  }
  const uncategorisedItems = [];
  let sawUncategorisedBeforeFirstCategory = false;
  let sawFirstHeaderInList = false;

  for (const it of normalized) {
    if (!it || typeof it !== "object") continue;
    if (isContractorCategoryHeader(it)) {
      sawFirstHeaderInList = true;
      continue;
    }
    const itemName = String(it.name ?? "").trim();
    if (!itemName) continue;
    const catName = resolveContractorCategoryName(it);
    const catKey = catName.toLowerCase();
    const cleanItem = {
      ...it,
      rowType: "item",
      isCategoryHeader: false,
      categoryName: catName,
    };
    realContractors.push(cleanItem);

    if (catName && bucketMap.has(catKey)) {
      bucketMap.get(catKey).push(cleanItem);
    } else {
      if (!sawFirstHeaderInList) sawUncategorisedBeforeFirstCategory = true;
      uncategorisedItems.push(cleanItem);
    }
  }

  if (categories.length === 0) {
    return {
      hasCategories: false,
      categories: [],
      groups: [],
      realContractors,
    };
  }

  const categoryGroups = categories.map((cat) => ({
    key: cat.key,
    id: cat.id,
    outgoingItemUuid: cat.outgoingItemUuid,
    name: cat.name,
    sheetRow: cat.sheetRow,
    isUncategorised: false,
    items: bucketMap.get(cat.name.toLowerCase()) || [],
  }));

  const groups = [];
  if (uncategorisedItems.length > 0 && sawUncategorisedBeforeFirstCategory) {
    groups.push({
      key: "__uncategorised__",
      id: null,
      outgoingItemUuid: null,
      name: "Uncategorised",
      sheetRow: null,
      isUncategorised: true,
      items: uncategorisedItems,
    });
  }
  groups.push(...categoryGroups);
  if (uncategorisedItems.length > 0 && !sawUncategorisedBeforeFirstCategory) {
    groups.push({
      key: "__uncategorised__",
      id: null,
      outgoingItemUuid: null,
      name: "Uncategorised",
      sheetRow: null,
      isUncategorised: true,
      items: uncategorisedItems,
    });
  }

  return {
    hasCategories: true,
    categories,
    groups,
    realContractors,
  };
}

/**
 * Computes live monthly and FY subtotals for a category group of contractors,
 * respecting active `editValues` and `optimisticAllocs`.
 */
export function computeCategoryMonthlySubtotals(
  groupItems = [],
  {
    selectedYear = 1,
    monthCount = 12,
    isEditing = false,
    editValues = {},
    optimisticAllocs = {},
    thousandsSeparator = ",",
    getItemKey = null,
    parseMoneyFn = null,
  } = {}
) {
  const parseAmt =
    typeof parseMoneyFn === "function"
      ? (v) => parseMoneyFn(v, thousandsSeparator)
      : (v) => {
          if (typeof v === "number") return Number.isFinite(v) ? v : 0;
          const s = String(v ?? "").trim();
          if (!s) return 0;
          const cleaned =
            thousandsSeparator === "."
              ? s.replace(/[£$€\s]/g, "").replace(/\./g, "").replace(",", ".")
              : s.replace(/[£$€,\s]/g, "");
          const n = parseFloat(cleaned);
          return Number.isFinite(n) ? n : 0;
        };

  const monthlyTotals = new Array(monthCount).fill(0);
  let fyTotal = 0;

  const list = Array.isArray(groupItems) ? groupItems : [];
  for (let idx = 0; idx < list.length; idx++) {
    const item = list[idx];
    if (!item || isContractorCategoryHeader(item)) continue;
    const itemKey =
      typeof getItemKey === "function"
        ? getItemKey(item, idx)
        : String(item.outgoingItemUuid || item.id || item.name || idx);
    const optAllocs = optimisticAllocs?.[selectedYear]?.[itemKey];
    const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
    const currentAllocs = isEditing && editValues?.[itemKey] ? editValues[itemKey] : origAllocs;

    for (let mIdx = 0; mIdx < monthCount; mIdx++) {
      const val = parseAmt(currentAllocs?.[mIdx]);
      monthlyTotals[mIdx] += val;
      fyTotal += val;
    }
  }

  return {
    monthlyTotals: monthlyTotals.map((v) => Math.round(v * 100) / 100),
    fyTotal: Math.round(fyTotal * 100) / 100,
  };
}
