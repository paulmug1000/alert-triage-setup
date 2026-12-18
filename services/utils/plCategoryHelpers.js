/**
 * ============================================================================
 * PULSE: SHARED P&L EXPENSE CATEGORY HELPERS
 * ============================================================================
 * Server-only utilities for normalizing Chart of Accounts entries, filtering
 * non-expense / excluded / quarantined categories, and assembling complete
 * P&L category option lists across Cashflow Recon, PLComp, and Outgoings Sync.
 * ============================================================================
 */

import { isSystemManagedCommissionExpenseLabel } from "../../utils/outgoingFyVisibilityHelpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/utils/plCategoryHelpers.js must never run in browser code."
  );
}

export const CASHFLOW_ONLY_RECON_CATEGORIES = new Set([
  "revenue",
  "outgoings",
  "contractors",
  "direct costs",
  "dividends",
  "salaries",
  "paye",
  "pension",
  "transfer",
  "corp tax",
  "vat",
  "non-operating income",
  "non-operating expenses",
  "other",
  "not an expense",
]);

const STRUCTURAL_PL_HEADERS = new Set([
  "description",
  "income",
  "cost of sales",
  "gross profit",
  "operating expenses",
  "operating profit",
  "net profit",
  "expenses",
  "other income",
  "other expenses",
  "profit before taxation",
  "profit after taxation",
  "taxation",
  "pull p&l:",
  "extra ignore",
  "[total for month]",
]);

function looksLikeAccountCode_(left) {
  const s = String(left ?? "").trim();
  if (!s) return false;
  return /\d/.test(s) || /^[A-Z0-9./_-]{2,15}$/.test(s);
}

/**
 * Extracts the human-readable category name from a Chart of Accounts entry.
 * Handles:
 *   - Xero numeric/alphanumeric codes: "494 - Travel - International" -> "Travel - International"
 *   - Spaced/alpha codes: "065 / 1 - Amort of goodwill", "SH-30000 - Shopify Fees", "REVFEES - Revolut Merchant Fees"
 *   - QuickBooks numeric codes: "60000 - Advertising and Promotion" -> "Advertising and Promotion"
 *   - QuickBooks duplicate format: "Bank charges - Bank charges" -> "Bank charges"
 *   - Plain names with dashes: "Travel - International" -> "Travel - International"
 */
export function extractChartOfAccountDisplayName(rawEntry) {
  const s = String(rawEntry ?? "").trim();
  if (!s) return "";

  const dupMatch = s.match(/^(.+?)\s+-\s+\1$/i);
  if (dupMatch) {
    return dupMatch[1].trim();
  }

  const idx = s.indexOf(" - ");
  if (idx > 0) {
    const left = s.slice(0, idx).trim();
    if (looksLikeAccountCode_(left)) {
      return s.slice(idx + 3).trim();
    }
  }

  return s;
}

/**
 * Normalizes a P&L category name for case-insensitive matching.
 */
export function normalizePlCategoryKey(rawName, { fromCoa = false } = {}) {
  const base = fromCoa
    ? extractChartOfAccountDisplayName(rawName)
    : String(rawName ?? "").trim();
  return base.replace(/^\d+\s*[-–]\s*/, "").toLowerCase().trim();
}

/**
 * Returns true if a label is a sheet error, structural header, total/summary row,
 * depreciation row, or system recharged row rather than an assignable expense category.
 */
export function isInvalidPlExpenseLabel(rawName) {
  const raw = String(rawName ?? "").trim();
  if (!raw) return true;
  const lower = raw.toLowerCase();
  if (
    raw.startsWith("#") ||
    lower.includes("#n/a") ||
    lower.includes("#ref!") ||
    lower.includes("#value!") ||
    lower.includes("#name?") ||
    lower.includes("#error!") ||
    lower.includes("#div/0!") ||
    lower.includes("#null!") ||
    lower.includes("#num!")
  ) {
    return true;
  }
  if (
    lower.startsWith("total") ||
    lower.endsWith(" total") ||
    lower.startsWith("less ") ||
    lower.startsWith("---") ||
    lower.startsWith("===") ||
    lower.startsWith("recharged expenses") ||
    isSystemManagedCommissionExpenseLabel(lower) ||
    lower.startsWith("other expenses -") ||
    lower.includes("depreciation") ||
    STRUCTURAL_PL_HEADERS.has(lower)
  ) {
    return true;
  }
  return false;
}

/**
 * Collects normalized names and account code prefixes that must be excluded
 * from Outgoings P&L dropdown options and unreconciled Outgoings P&L adds
 * (mapped staff/tax/revenue/non-op/ignore buckets, contractors/passthroughs,
 * and quarantined categories). Explicitly mapped `otherCostOfSale` categories
 * are preserved unless quarantined.
 */
export function buildExcludedPlCategoryKeys({
  tenantKeyInfo = null,
  plCompGrid = null,
  plCompB180To229 = null,
  extraQuarantinedNames = [],
  keyInfoGrid = null,
} = {}) {
  const normSet = new Set();
  const codeSet = new Set();
  const quarantinedNormSet = new Set();
  const otherCosNormSet = new Set();

  const addOtherCos = (val) => {
    const raw = String(val ?? "").trim();
    if (!raw) return;
    otherCosNormSet.add(raw.toLowerCase());
    const norm = normalizePlCategoryKey(raw);
    if (norm) otherCosNormSet.add(norm);
  };

  const accMap =
    tenantKeyInfo?.accounting_category_mappings &&
    typeof tenantKeyInfo.accounting_category_mappings === "object"
      ? tenantKeyInfo.accounting_category_mappings
      : null;

  if (Array.isArray(accMap?.otherCostOfSale)) {
    for (const c of accMap.otherCostOfSale) addOtherCos(c);
  }
  if (Array.isArray(plCompGrid)) {
    for (let r0 = 29; r0 <= 48 && r0 < plCompGrid.length; r0++) {
      addOtherCos(plCompGrid[r0]?.[1]);
    }
  }

  const addQuarantined = (val) => {
    const raw = String(val ?? "").trim();
    if (!raw || raw.startsWith("#")) return;
    const low = raw.toLowerCase();
    if (low === "extra ignore") return;
    const norm = normalizePlCategoryKey(raw);
    quarantinedNormSet.add(low);
    normSet.add(low);
    if (norm) {
      quarantinedNormSet.add(norm);
      normSet.add(norm);
    }
  };

  if (Array.isArray(plCompGrid)) {
    for (let r0 = 179; r0 <= 228 && r0 < plCompGrid.length; r0++) {
      addQuarantined(plCompGrid[r0]?.[1]);
    }
  }
  if (Array.isArray(plCompB180To229)) {
    for (let i = 0; i < 50 && i < plCompB180To229.length; i++) {
      const row = plCompB180To229[i];
      addQuarantined(Array.isArray(row) ? row[0] : row);
    }
  }
  if (Array.isArray(extraQuarantinedNames)) {
    for (const q of extraQuarantinedNames) addQuarantined(q);
  }

  const addExcluded = (val, { fromCoa = false } = {}) => {
    const raw = String(val ?? "").trim();
    if (!raw) return;
    const rawLow = raw.toLowerCase();
    const norm = normalizePlCategoryKey(raw, { fromCoa });
    if (otherCosNormSet.has(rawLow) || (norm && otherCosNormSet.has(norm))) {
      return;
    }
    normSet.add(rawLow);
    if (norm) normSet.add(norm);
    if (fromCoa) {
      const idx = raw.indexOf(" - ");
      if (idx > 0) {
        const left = raw.slice(0, idx).trim();
        if (looksLikeAccountCode_(left)) {
          codeSet.add(left.toLowerCase());
        }
      }
    }
  };

  if (accMap) {
    for (const [bucketKey, arr] of Object.entries(accMap)) {
      if (bucketKey === "otherCostOfSale" || !Array.isArray(arr)) continue;
      for (const item of arr) addExcluded(item);
    }
  }

  if (Array.isArray(plCompGrid)) {
    for (let r0 = 1; r0 <= 28 && r0 < plCompGrid.length; r0++) {
      addExcluded(plCompGrid[r0]?.[1]);
    }
    for (let r0 = 51; r0 <= 178 && r0 < plCompGrid.length; r0++) {
      addExcluded(plCompGrid[r0]?.[1]);
    }
  }

  const hasTkiContractors =
    tenantKeyInfo &&
    (Array.isArray(tenantKeyInfo.contractor_categories) ||
      Array.isArray(tenantKeyInfo.passthrough_categories));

  if (hasTkiContractors) {
    for (const c of tenantKeyInfo.contractor_categories || []) {
      addExcluded(c, { fromCoa: true });
    }
    for (const p of tenantKeyInfo.passthrough_categories || []) {
      addExcluded(p, { fromCoa: true });
    }
  } else if (Array.isArray(keyInfoGrid)) {
    for (let r0 = 3; r0 <= 39 && r0 < keyInfoGrid.length; r0++) {
      addExcluded(keyInfoGrid[r0]?.[45], { fromCoa: true });
    }
  }

  return { normSet, codeSet, quarantinedNormSet };
}

/**
 * Returns true if a category name or raw Chart of Accounts entry is excluded.
 */
export function isExcludedPlCategory(rawEntry, excludedKeys, { fromCoa = false } = {}) {
  if (!excludedKeys) return false;
  const raw = String(rawEntry ?? "").trim();
  if (!raw) return true;
  const rawLow = raw.toLowerCase();
  const norm = normalizePlCategoryKey(raw, { fromCoa });

  if (excludedKeys.normSet?.has(rawLow) || (norm && excludedKeys.normSet?.has(norm))) {
    return true;
  }

  if (fromCoa && excludedKeys.codeSet?.size > 0) {
    const idx = raw.indexOf(" - ");
    if (idx > 0) {
      const left = raw.slice(0, idx).trim();
      if (looksLikeAccountCode_(left) && excludedKeys.codeSet.has(left.toLowerCase())) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Builds the complete, deduplicated, alphabetically sorted P&L expense category list
 * for Cashflow Recon unreconciled items from:
 *   1. Active PLComp categories (PLComp!E89:E596 + PLComp!E30:E49)
 *   2. Overflow `otherCostOfSale` mappings (>20 slots)
 *   3. Active Outgoings expense categories
 *   4. Chart of Accounts expense codes (`tenant_key_info.chart_of_accounts` / `KeyInfo!AW`)
 */
export function buildCompletePlAccountOptions({
  activePlCompCategories = [],
  otherCostOfSale = [],
  outgoingsCategoryNames = [],
  chartOfAccounts = [],
  excludedKeys = null,
  fallbackRawPlRows = [],
} = {}) {
  const byNorm = new Map();

  const tryAdd = (displayName, rawForCheck = displayName, { fromCoa = false, skipExcludedCheck = false } = {}) => {
    const cleanDisplay = String(displayName ?? "").trim();
    if (!cleanDisplay || isInvalidPlExpenseLabel(cleanDisplay)) return;

    const norm = normalizePlCategoryKey(cleanDisplay);
    if (!norm || CASHFLOW_ONLY_RECON_CATEGORIES.has(norm) || CASHFLOW_ONLY_RECON_CATEGORIES.has(cleanDisplay.toLowerCase())) {
      return;
    }

    if (excludedKeys?.quarantinedNormSet?.has(norm) || excludedKeys?.quarantinedNormSet?.has(cleanDisplay.toLowerCase())) {
      return;
    }
    if (!skipExcludedCheck && isExcludedPlCategory(rawForCheck, excludedKeys, { fromCoa })) {
      return;
    }

    if (!byNorm.has(norm)) {
      byNorm.set(norm, cleanDisplay);
    }
  };

  for (const cat of activePlCompCategories || []) {
    tryAdd(cat, cat, { fromCoa: false, skipExcludedCheck: true });
  }

  for (const cosCat of otherCostOfSale || []) {
    tryAdd(cosCat, cosCat, { fromCoa: false, skipExcludedCheck: true });
  }

  for (const outCat of outgoingsCategoryNames || []) {
    tryAdd(outCat, outCat, { fromCoa: false, skipExcludedCheck: false });
  }

  for (const rawCoa of chartOfAccounts || []) {
    const cleaned = extractChartOfAccountDisplayName(rawCoa);
    if (!cleaned) continue;
    tryAdd(cleaned, rawCoa, { fromCoa: true, skipExcludedCheck: false });
  }

  if (byNorm.size === 0 && Array.isArray(fallbackRawPlRows) && fallbackRawPlRows.length > 0) {
    for (const row of fallbackRawPlRows) {
      const rawName = Array.isArray(row) ? row[0] : row;
      tryAdd(rawName, rawName, { fromCoa: false, skipExcludedCheck: false });
    }
  }

  return [...byNorm.values()].sort((a, b) =>
    a.localeCompare(b, "en-GB", { sensitivity: "base" })
  );
}
