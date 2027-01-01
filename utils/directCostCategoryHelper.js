/**
 * ============================================================================
 * UNIFIED DUAL DIRECT COSTS — CATEGORY & BUCKET HELPERS
 * (`utils/directCostCategoryHelper.js`)
 * ============================================================================
 * Pure isomorphic module (zero Node-only or `services/*` imports).
 * Shared by:
 *   - Expense automator & bill-line allocation (`services/*`)
 *   - Job detail / modal / bill assignment UI (`components/*`)
 * ============================================================================
 */

import { parseMoney } from "./formatMoney.js";

function cleanCatToken_(val) {
  return String(val ?? "")
    .trim()
    .toLowerCase()
    .replace(/^\d{2,6}\s*[-–—:]\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function catMatchesList_(accountName, accountCode, list = []) {
  if (!Array.isArray(list) || list.length === 0) return false;
  const rawName = String(accountName ?? "").trim().toLowerCase();
  const cleanName = cleanCatToken_(accountName);
  const rawCode = String(accountCode ?? "").trim().toLowerCase();
  for (const entry of list) {
    const rawEntry = String(entry ?? "").trim().toLowerCase();
    if (!rawEntry) continue;
    const cleanEntry = cleanCatToken_(entry);
    if (rawName && (rawName === rawEntry || (cleanName && cleanName === cleanEntry))) return true;
    if (rawCode && (rawEntry === rawCode || rawEntry.startsWith(`${rawCode} `) || rawEntry.startsWith(`${rawCode}-`))) return true;
  }
  return false;
}

/**
 * Auto-classifies a bill / job expense into `'contractor'` or `'passthrough'`
 * based on tenant CoA mappings (`passthrough_categories` vs `contractor_categories`).
 */
export function classifyExpenseCostCategoryFromCoa({
  accountName = "",
  accountCode = "",
  contractorCategories = [],
  passthroughCategories = [],
  defaultCategory = "contractor",
} = {}) {
  if (catMatchesList_(accountName, accountCode, passthroughCategories)) {
    return "passthrough";
  }
  if (catMatchesList_(accountName, accountCode, contractorCategories)) {
    return "contractor";
  }
  return defaultCategory === "passthrough" ? "passthrough" : "contractor";
}

export function normalizeExpenseCostCategory(raw, fallback = "contractor") {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "passthrough" || s === "pass-through" || s === "pass_through" || s === "external") return "passthrough";
  if (s === "contractor" || s === "contractors") return "contractor";
  return fallback === "passthrough" ? "passthrough" : "contractor";
}

export function getExpenseCostCategoryFromItem(item, fallback = "contractor") {
  if (!item || typeof item !== "object") return fallback === "passthrough" ? "passthrough" : "contractor";
  if (item.cost_category) return normalizeExpenseCostCategory(item.cost_category, fallback);
  if (item.costCategory) return normalizeExpenseCostCategory(item.costCategory, fallback);
  const noteCat = item.field_notes?._costCategory ?? item.cell_notes?._costCategory;
  if (noteCat) return normalizeExpenseCostCategory(noteCat, fallback);
  return fallback === "passthrough" ? "passthrough" : "contractor";
}

/**
 * Computes independent billed, remaining, and "Match billed" figures for
 * Direct contractor costs and Direct pass-through costs.
 */
export function computeDualBucketExpenseSummary({
  expenses = [],
  contractorBudget = 0,
  passthroughBudget = 0,
  defaultCategory = "contractor",
} = {}) {
  let billedContractor = 0;
  let billedPassthrough = 0;
  let placeholderContractor = 0;
  let placeholderPassthrough = 0;

  for (const ex of Array.isArray(expenses) ? expenses : []) {
    if (!ex) continue;
    const amt = Number(parseMoney(ex.amount ?? ex.net_amount ?? 0)) || 0;
    if (amt === 0) continue;
    const cat = getExpenseCostCategoryFromItem(ex, defaultCategory);
    const appIdUpper = String(ex.external_app_id ?? ex.appId ?? ex.transactionId ?? "").trim().toUpperCase();
    const stLow = String(ex.status || "").trim().toLowerCase();
    const isPh =
      Boolean(ex.is_placeholder || ex.isPlaceholder) ||
      stLow === "placeholder" ||
      stLow === "none" ||
      stLow === "draft" ||
      appIdUpper.startsWith("PLACE-") ||
      appIdUpper.startsWith("MANUAL-") ||
      appIdUpper.startsWith("UNRECON-");
    if (cat === "passthrough") {
      if (isPh) placeholderPassthrough += amt;
      else billedPassthrough += amt;
    } else {
      if (isPh) placeholderContractor += amt;
      else billedContractor += amt;
    }
  }

  const r2 = (v) => Math.round((Number(v) || 0) * 100) / 100;
  const bContr = r2(Math.max(0, Number(contractorBudget) || 0));
  const bPt = r2(Math.max(0, Number(passthroughBudget) || 0));

  return {
    billedContractor: r2(billedContractor),
    billedPassthrough: r2(billedPassthrough),
    billedTotal: r2(billedContractor + billedPassthrough),
    placeholderContractor: r2(placeholderContractor),
    placeholderPassthrough: r2(placeholderPassthrough),
    leftToReceiveContractor: r2(Math.max(0, bContr - billedContractor)),
    leftToReceivePassthrough: r2(Math.max(0, bPt - billedPassthrough)),
    leftToReceiveTotal: r2(Math.max(0, bContr - billedContractor) + Math.max(0, bPt - billedPassthrough)),
  };
}
