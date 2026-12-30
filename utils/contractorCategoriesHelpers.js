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
          const isParenNeg = s.startsWith("(") && s.endsWith(")");
          let cleaned = s.replace(/[£$€\s()]/g, "");
          if (!cleaned || cleaned === "-") return 0;
          if (thousandsSeparator === ".") {
            if (cleaned.includes(".") && cleaned.includes(",")) {
              cleaned = cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")
                ? cleaned.replace(/\./g, "").replace(",", ".")
                : cleaned.replace(/,/g, "");
            } else if (cleaned.includes(",")) {
              const commaCount = (cleaned.match(/,/g) || []).length;
              cleaned = commaCount === 1
                ? cleaned.replace(",", ".")
                : cleaned.replace(/,/g, "");
            } else if (/^-?\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
              cleaned = cleaned.replace(/\./g, "");
            }
          } else {
            cleaned = cleaned.replace(/,/g, "");
          }
          if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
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

/**
 * Optimistically reorders contractor categories in-place (preserving any
 * Uncategorised bucket position and keeping all members grouped under their category).
 */
export function applyOptimisticCategoryReorder(
  contractors = [],
  categories = [],
  { draggedCategoryUuid = "", targetCategoryUuid = "", position = "before" } = {}
) {
  const srcList = Array.isArray(contractors) ? contractors : [];
  const srcCats = Array.isArray(categories) ? categories : [];
  if (!draggedCategoryUuid || !targetCategoryUuid || draggedCategoryUuid === targetCategoryUuid) {
    return { changed: false, contractors: srcList, categories: srcCats, orderedCategoryUuids: [] };
  }

  const grouping = groupContractorsWithCategories(srcList, srcCats);
  const cats = grouping.categories || [];
  const fromIdx = cats.findIndex((c) => c.outgoingItemUuid === draggedCategoryUuid);
  const toIdxRaw = cats.findIndex((c) => c.outgoingItemUuid === targetCategoryUuid);
  if (fromIdx < 0 || toIdxRaw < 0 || fromIdx === toIdxRaw) {
    return { changed: false, contractors: srcList, categories: srcCats, orderedCategoryUuids: [] };
  }

  const reorderedCats = [...cats];
  const [movedCat] = reorderedCats.splice(fromIdx, 1);
  const targetAfterRemoval = reorderedCats.findIndex((c) => c.outgoingItemUuid === targetCategoryUuid);
  if (targetAfterRemoval < 0) {
    return { changed: false, contractors: srcList, categories: srcCats, orderedCategoryUuids: [] };
  }
  const insertAt = position === "after" ? targetAfterRemoval + 1 : targetAfterRemoval;
  reorderedCats.splice(insertAt, 0, movedCat);

  const orderedCategoryUuids = reorderedCats.map((c) => c.outgoingItemUuid).filter(Boolean);
  if (
    orderedCategoryUuids.length !== cats.length ||
    orderedCategoryUuids.every((id, idx) => id === cats[idx]?.outgoingItemUuid)
  ) {
    return { changed: false, contractors: srcList, categories: srcCats, orderedCategoryUuids: [] };
  }

  const origHeaderByUuid = new Map();
  const origHeaderByLower = new Map();
  for (const row of srcList) {
    if (!row || !isContractorCategoryHeader(row)) continue;
    const uuid = String(row.outgoingItemUuid || row.id || "");
    const lower = String(row.name || "").trim().toLowerCase();
    if (uuid) origHeaderByUuid.set(uuid, row);
    if (lower && !origHeaderByLower.has(lower)) origHeaderByLower.set(lower, row);
  }

  const groupByLower = new Map();
  /** @type {any} */
  let uncategorisedGroup = null;
  let uncategorisedFirst = false;
  grouping.groups.forEach((grp, idx) => {
    if (grp.isUncategorised) {
      uncategorisedGroup = grp;
      if (idx === 0) uncategorisedFirst = true;
    } else {
      groupByLower.set(String(grp.name || "").trim().toLowerCase(), grp);
    }
  });

  const nextContractors = [];
  if (uncategorisedFirst && uncategorisedGroup?.items?.length) {
    nextContractors.push(...uncategorisedGroup.items);
  }
  for (const cat of reorderedCats) {
    const lower = String(cat.name || "").trim().toLowerCase();
    const hdrObj =
      (cat.outgoingItemUuid && origHeaderByUuid.get(cat.outgoingItemUuid)) ||
      origHeaderByLower.get(lower) || {
        outgoingItemUuid: cat.outgoingItemUuid || cat.id || null,
        id: cat.id || cat.outgoingItemUuid || null,
        name: cat.name,
        rowType: "header",
        row_type: "header",
        isCategoryHeader: true,
        categoryName: "",
        category_name: "",
      };
    nextContractors.push(hdrObj);
    const grp = groupByLower.get(lower);
    if (grp?.items?.length) {
      nextContractors.push(...grp.items);
    }
  }
  if (!uncategorisedFirst && uncategorisedGroup?.items?.length) {
    nextContractors.push(...uncategorisedGroup.items);
  }

  const nextCategories = reorderedCats.map((c) => ({
    outgoingItemUuid: c.outgoingItemUuid || c.id || null,
    id: c.id || c.outgoingItemUuid || null,
    name: c.name,
    sheetRow: c.sheetRow ?? null,
  }));

  return {
    changed: true,
    contractors: nextContractors,
    categories: nextCategories,
    orderedCategoryUuids,
  };
}

/**
 * Optimistically reorders a contractor within its category (or flat list) or moves it
 * across categories / into an empty or Uncategorised section.
 */
export function applyOptimisticContractorReorder(
  contractors = [],
  categories = [],
  {
    contractorUuid = "",
    targetCategoryName = "",
    beforeContractorUuid = "",
    afterContractorUuid = "",
    insertPosition = "end",
  } = {}
) {
  const srcList = Array.isArray(contractors) ? contractors : [];
  const srcCats = Array.isArray(categories) ? categories : [];
  const cleanUuid = String(contractorUuid || "").trim();
  if (!cleanUuid) {
    return { changed: false, contractors: srcList, categories: srcCats };
  }

  const getId = (it) => String(it?.outgoingItemUuid || it?.id || "").trim();
  const origIdx = srcList.findIndex((it) => it && !isContractorCategoryHeader(it) && getId(it) === cleanUuid);
  if (origIdx < 0) {
    return { changed: false, contractors: srcList, categories: srcCats };
  }

  const cleanTargetCat = String(targetCategoryName || "").trim();
  const normPos = String(insertPosition || "end").trim().toLowerCase() === "start" ? "start" : "end";
  const remaining = srcList.filter((_, idx) => idx !== origIdx);
  const movedItem = {
    ...srcList[origIdx],
    categoryName: cleanTargetCat,
    category_name: cleanTargetCat,
  };

  let inserted = false;
  const cleanBefore = String(beforeContractorUuid || "").trim();
  const cleanAfter = String(afterContractorUuid || "").trim();
  if (cleanBefore && cleanBefore !== cleanUuid) {
    const tIdx = remaining.findIndex((it) => !isContractorCategoryHeader(it) && getId(it) === cleanBefore);
    if (tIdx >= 0) {
      remaining.splice(tIdx, 0, movedItem);
      inserted = true;
    }
  } else if (cleanAfter && cleanAfter !== cleanUuid) {
    const tIdx = remaining.findIndex((it) => !isContractorCategoryHeader(it) && getId(it) === cleanAfter);
    if (tIdx >= 0) {
      remaining.splice(tIdx + 1, 0, movedItem);
      inserted = true;
    }
  }

  if (!inserted) {
    if (cleanTargetCat) {
      const targetLow = cleanTargetCat.toLowerCase();
      const hdrIdx = remaining.findIndex(
        (it) => isContractorCategoryHeader(it) && String(it.name || "").trim().toLowerCase() === targetLow
      );
      if (normPos === "start") {
        if (hdrIdx >= 0) {
          remaining.splice(hdrIdx + 1, 0, movedItem);
        } else {
          remaining.unshift(movedItem);
        }
      } else {
        let lastMemberIdx = -1;
        for (let i = 0; i < remaining.length; i++) {
          const r = remaining[i];
          if (!isContractorCategoryHeader(r) && resolveContractorCategoryName(r).toLowerCase() === targetLow) {
            lastMemberIdx = i;
          }
        }
        if (lastMemberIdx >= 0) {
          remaining.splice(lastMemberIdx + 1, 0, movedItem);
        } else if (hdrIdx >= 0) {
          remaining.splice(hdrIdx + 1, 0, movedItem);
        } else {
          remaining.push(movedItem);
        }
      }
    } else if (normPos === "start") {
      remaining.unshift(movedItem);
    } else {
      const firstHdrIdx = remaining.findIndex((it) => isContractorCategoryHeader(it));
      if (firstHdrIdx >= 0) {
        remaining.splice(firstHdrIdx, 0, movedItem);
      } else {
        remaining.push(movedItem);
      }
    }
  }

  const orderSignature = (arr) => {
    const g = groupContractorsWithCategories(arr, srcCats);
    if (!g.hasCategories) {
      return g.realContractors.map((it) => getId(it)).join(",");
    }
    return g.groups
      .map((grp) => `${grp.isUncategorised ? "__uncat__" : grp.name.toLowerCase()}:[${grp.items.map((it) => getId(it)).join(",")}]`)
      .join("|");
  };

  if (orderSignature(remaining) === orderSignature(srcList)) {
    return { changed: false, contractors: srcList, categories: srcCats };
  }

  return {
    changed: true,
    contractors: remaining,
    categories: srcCats,
  };
}

/**
 * Returns true if the given PMA `outgoingsData` payload has at least one real
 * "By month" contractor row (ignoring category headers, blank names, and "Hide" rows).
 */
export function hasMonthlyContractorsInOutgoings(outgoingsData) {
  if (!outgoingsData || !Array.isArray(outgoingsData.contractors)) return false;
  const grouping = groupContractorsWithCategories(
    outgoingsData.contractors,
    Array.isArray(outgoingsData.contractorCategories) ? outgoingsData.contractorCategories : []
  );
  return (grouping.realContractors || []).some((c) => {
    const name = String(c?.name ?? "").trim();
    return Boolean(name) && name.toLowerCase() !== "hide";
  });
}

/**
 * Resolves the default PMA OutgoingsView sub-tab ("contractors" for By month,
 * "directCosts" for By job) for a client's `outgoingsData`.
 */
export function resolveDefaultOutgoingsSubTab(outgoingsData, explicitUrlSubTab = null) {
  if (outgoingsData?.directCostsMode === "Pass-through") return "contractors";
  if (explicitUrlSubTab === "directCosts" || explicitUrlSubTab === "contractors") {
    return explicitUrlSubTab;
  }
  if (outgoingsData && Array.isArray(outgoingsData.contractors)) {
    return hasMonthlyContractorsInOutgoings(outgoingsData) ? "contractors" : "directCosts";
  }
  return "contractors";
}
