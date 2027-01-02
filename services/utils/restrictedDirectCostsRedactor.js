/**
 * ============================================================================
 * SENIOR (RESTRICTED) DIRECT COSTS & OUTGOINGS ACCESS REDACTOR
 * (`services/utils/restrictedDirectCostsRedactor.js`)
 * ============================================================================
 * Server-only helper that clones & redacts cached Portal Direct Costs payloads
 * for `Senior (Restricted)` callers (`!canViewSalariesAndDividends(user)`),
 * and provides reusable restricted-row checks for direct-cost payment dates,
 * payment tranches, and contractor commitments (`AGENTS.md` Rule 15).
 * ============================================================================
 */

import {
  canViewSalariesAndDividends,
  isRestrictedPayrollOrDividendCategory,
} from "../userPermissions.js";

const RESTRICTED_EXPENSE_CAT_RE_ =
  /salar|divid|payroll|wages|remuneration|net pay|director|pension|paye|\bnic\b/i;

/**
 * Loads normalized restricted employee / director / dividend row names for a client.
 *
 * @param {any} supabase
 * @param {string} clientId
 * @returns {Promise<Set<string>>}
 */
export async function loadRestrictedDirectCostNames(supabase, clientId) {
  const names = new Set();
  if (!supabase || !clientId) return names;
  try {
    const [empRes, outgRes] = await Promise.all([
      supabase.from("pulse_employees").select("employee_name").eq("client_id", clientId).limit(500),
      supabase.from("pulse_outgoing_items").select("name, category_name, section").eq("client_id", clientId).limit(1000),
    ]);
    for (const r of empRes?.data || []) {
      const nm = String(r?.employee_name || "").trim().toLowerCase();
      if (nm.length >= 4) names.add(nm);
    }
    for (const r of outgRes?.data || []) {
      if (
        r?.section === "dividend" ||
        isRestrictedPayrollOrDividendCategory(r?.name) ||
        isRestrictedPayrollOrDividendCategory(r?.category_name)
      ) {
        const nm = String(r?.name || "").trim().toLowerCase();
        if (nm.length >= 4) names.add(nm);
      }
    }
  } catch {
    // Non-fatal fallback: regex guard still applies
  }
  return names;
}

/**
 * Returns true if a direct-cost / contractor text bundle matches restricted payroll/dividend data.
 *
 * @param {any} row
 * @param {Set<string>} [restrictedNames]
 * @returns {boolean}
 */
export function isRestrictedDirectCostRecord(row, restrictedNames = new Set()) {
  if (!row || typeof row !== "object") return false;
  if (String(row.section || "").trim().toLowerCase() === "dividend") return true;
  const fields = [
    row.name,
    row.categoryName,
    row.category_name,
    row.category,
    row.accountName,
    row.account_name,
    row.supplierName,
    row.supplier_name,
    row.supplierMatchName,
    row.supplier_match_name,
    row.contractorName,
    row.contractor_name,
    row.title,
    row.description,
    row.rawDescription,
    row.raw_block,
    row.outgoingCategory,
  ];
  for (const val of fields) {
    const s = String(val || "").trim();
    if (!s) continue;
    if (isRestrictedPayrollOrDividendCategory(s) || RESTRICTED_EXPENSE_CAT_RE_.test(s)) {
      if (
        val === row.description ||
        val === row.rawDescription ||
        val === row.raw_block ||
        val === row.title
      ) {
        if (/\b(payroll|salary|salaries|dividend|dividends|remuneration|paye|pension|nic|net pay|director)\b/i.test(s)) {
          return true;
        }
      } else {
        return true;
      }
    }
  }
  const hay = fields.filter(Boolean).join(" ").toLowerCase();
  for (const nm of restrictedNames) {
    if (nm && nm.length >= 4 && hay.includes(nm)) return true;
  }
  return false;
}

/**
 * Cache-safe clone & redactor for `/api/portal/direct-costs`.
 * Never mutates the shared cached `payload` object in place.
 *
 * @param {any} payload
 * @param {any} sessionUser
 * @param {{ supabase?: any, clientId?: string }} [options]
 * @returns {Promise<any>}
 */
export async function redactPortalDirectCostsForUser(payload, sessionUser, { supabase = null, clientId = "" } = {}) {
  if (!payload || typeof payload !== "object") return payload;
  if (canViewSalariesAndDividends(sessionUser)) return payload;

  const restrictedNames = await loadRestrictedDirectCostNames(supabase, clientId);
  const filterArr = (arr) =>
    Array.isArray(arr) ? arr.filter((entry) => !isRestrictedDirectCostRecord(entry, restrictedNames)) : arr;

  const next = {
    ...payload,
    ignoredItems: [],
    learnedMatchingBundle: { enabled: false, rows: [] },
  };
  if (Array.isArray(payload.monthlyContractors)) {
    next.monthlyContractors = filterArr(payload.monthlyContractors);
  }
  if (Array.isArray(payload.items)) {
    next.items = filterArr(payload.items);
  }
  if (Array.isArray(payload.unassignedItems)) {
    next.unassignedItems = filterArr(payload.unassignedItems);
  }
  if (Array.isArray(payload.accountingDirectCosts)) {
    next.accountingDirectCosts = filterArr(payload.accountingDirectCosts);
  }
  if (payload.summary && typeof payload.summary === "object") {
    next.summary = {
      ...payload.summary,
      ...(Array.isArray(next.items) ? { totalCount: next.items.length } : {}),
    };
  }
  return next;
}
