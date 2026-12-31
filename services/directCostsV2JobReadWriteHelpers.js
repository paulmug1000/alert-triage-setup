/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS — JOB READ/WRITE & EXPENSE HELPERS
 * (`services/directCostsV2JobReadWriteHelpers.js`)
 * ============================================================================
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 23).
 * Centralizes Wave 10 dual direct cost logic for:
 *   - `pureExpenseAutomatorService.js` (CoA auto-classification + locked contractor)
 *   - `relationalJobReadService.js` (modal fields + expense costCategory)
 *   - `relationalJobWriteEngine.js` (job_costing_opt_out + cost_category writes)
 * ============================================================================
 */

import { classifyExpenseCostCategoryFromCoa, normalizeExpenseCostCategory } from "../utils/directCostCategoryHelper.js";
import { parseMoney } from "../utils/formatMoney.js";
import { isPlaceholderExpense } from "../utils/helpers.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import {
  attachExpenseCostCategoryPayload,
  attachJobCostingOptOutPayload,
  readExpenseCostCategory,
  readJobCostingOptOut,
} from "./directCostsV2SchemaStatus.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/directCostsV2JobReadWriteHelpers.js must never run in browser code."
  );
}

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function toFiniteOrNull_(v) {
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = typeof v === "number" ? v : parseMoney(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Resolves the default expense bucket (`"contractor"` | `"passthrough"`) for a tenant.
 */
export function resolveDefaultExpenseCategoryForTenant(tenantKeyInfo) {
  const cfg = resolveDirectCostsSettings(tenantKeyInfo || {});
  if (cfg.useDirectContractorCosts) return "contractor";
  if (cfg.useDirectPassthroughCosts) return "passthrough";
  return "contractor";
}

/**
 * Auto-classifies and attaches `cost_category` on an expense row created or
 * updated by the Expense Automator (`pureExpenseAutomatorService.js`).
 * Preserves any explicit user-chosen category already saved on `existingExp`.
 */
export function resolveExpenseAutoCostCategoryForRepo(repo, appData, existingExp = null, { jobExpensesReady = false } = {}) {
  const tki = repo?.tenantKeyInfo || null;
  const defaultCategory = resolveDefaultExpenseCategoryForTenant(tki);

  const explicitExisting =
    existingExp?.cost_category ||
    existingExp?.costCategory ||
    existingExp?.field_notes?._costCategory ||
    existingExp?.cell_notes?._costCategory;

  const category = explicitExisting
    ? normalizeExpenseCostCategory(explicitExisting, defaultCategory)
    : classifyExpenseCostCategoryFromCoa({
        accountName: appData?.accountName || appData?.account_name || appData?.category || "",
        accountCode: appData?.accountCode || appData?.account_code || "",
        contractorCategories: Array.isArray(tki?.contractor_categories) ? tki.contractor_categories : [],
        passthroughCategories: Array.isArray(tki?.passthrough_categories) ? tki.passthrough_categories : [],
        defaultCategory,
      });

  if (existingExp && typeof existingExp === "object") {
    const patched = attachExpenseCostCategoryPayload(existingExp, category, { jobExpensesReady });
    if (jobExpensesReady) existingExp.cost_category = patched.cost_category;
    if (patched.field_notes) existingExp.field_notes = patched.field_notes;
  }
  return category;
}

/**
 * Under Wave 10, locked contractor costs sum real received attached bills
 * whose `cost_category` is `"contractor"` (pass-through bills never distort
 * contractor totals and do not need to be subtracted).
 */
export function computeWave10LockedContractorFromExpenses(exps, job, tenantKeyInfo) {
  const defaultCategory = resolveDefaultExpenseCategoryForTenant(tenantKeyInfo);
  let contractorBills = 0;
  for (const ex of Array.isArray(exps) ? exps : []) {
    if (!ex) continue;
    const statusLow = String(ex.status || "").trim().toLowerCase();
    if (statusLow === "draft" || statusLow === "placeholder") continue;
    if (ex.is_placeholder || isPlaceholderExpense(ex.external_app_id || ex.appId, ex.description || ex.desc, ex.status)) {
      continue;
    }
    const cat = readExpenseCostCategory(ex, defaultCategory);
    if (cat === "contractor") {
      contractorBills += Math.max(0, Number(ex.amount) || 0);
    }
  }
  const passthroughNum = Math.max(0, Number(job?.jc_external_costs) || 0);
  const nextContractor = ROUND2(contractorBills);
  return {
    nextContractor,
    nextDirectCosts: ROUND2(nextContractor + passthroughNum),
  };
}

/**
 * Extracts Wave 10 dual direct cost UI fields for `relationalJobReadService.js`.
 */
export function extractWave10JobModalFieldsFromRelJob(relJob, cells = [], tenantKeyInfo = null) {
  if (!isWave10DirectCostsV2Active(tenantKeyInfo)) return {};
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const contractorRaw =
    relJob?.jc_contractor_costs !== null && relJob?.jc_contractor_costs !== undefined
      ? String(relJob.jc_contractor_costs)
      : cells[10] !== undefined
        ? String(cells[10]).trim()
        : "";
  const externalRaw =
    relJob?.jc_external_costs !== null && relJob?.jc_external_costs !== undefined
      ? String(relJob.jc_external_costs)
      : cells[16] !== undefined
        ? String(cells[16]).trim()
        : "";
  return {
    isDualDirectCostsV2: true,
    useDirectContractorCosts: dcCfg.useDirectContractorCosts,
    useDirectPassthroughCosts: dcCfg.useDirectPassthroughCosts,
    jobCostingPct: dcCfg.jobCostingPct,
    jobCostingOptOut: readJobCostingOptOut(relJob),
    contractorCosts: contractorRaw,
    externalCosts: externalRaw,
    equivContractorCosts: cells[13] !== undefined ? String(cells[13]).trim() : "",
    contractorCostsCheck: cells[14] !== undefined ? String(cells[14]).trim() : "",
  };
}

/**
 * Extracts `costCategory` onto a mapped `directExpenses` item returned by `relationalJobReadService.js`.
 */
export function extractExpenseCostCategoryForRead(relExp, tenantKeyInfo = null) {
  if (!relExp) return {};
  const defaultCategory = resolveDefaultExpenseCategoryForTenant(tenantKeyInfo);
  return {
    costCategory: readExpenseCostCategory(relExp, defaultCategory),
  };
}

/**
 * Applies Wave 10 dual direct cost fields (`jc_contractor_costs`, `jc_external_costs`,
 * `job_costing_opt_out`, and computed `direct_costs`) to a `pulse_jobs` write payload.
 * @param {{ jobPayload?: Record<string, any>, nextJob?: Record<string, any>, tenantKeyInfo?: any, jobsReady?: boolean }} [params]
 */
export function applyWave10JobWriteFields({
  jobPayload,
  nextJob,
  tenantKeyInfo = null,
  jobsReady = false,
} = {}) {
  if (!jobPayload || !isWave10DirectCostsV2Active(tenantKeyInfo)) return jobPayload;
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const optOut = readJobCostingOptOut(nextJob);
  const revNum = toFiniteOrNull_(nextJob?.revenue) ?? 0;

  const hasExplicitContr =
    nextJob?.jc_contractor_costs !== null &&
    nextJob?.jc_contractor_costs !== undefined &&
    String(nextJob.jc_contractor_costs).trim() !== "";
  const contrNum = hasExplicitContr
    ? (toFiniteOrNull_(nextJob.jc_contractor_costs) ?? 0)
    : dcCfg.useDirectContractorCosts && dcCfg.jobCostingPct > 0 && !optOut
      ? ROUND2(revNum * dcCfg.jobCostingPct)
      : 0;
  const ptNum = toFiniteOrNull_(nextJob?.jc_external_costs) ?? 0;

  const patched = attachJobCostingOptOutPayload(
    {
      ...jobPayload,
      jc_contractor_costs: hasExplicitContr ? contrNum : null,
      jc_external_costs:
        nextJob?.jc_external_costs !== null &&
        nextJob?.jc_external_costs !== undefined &&
        String(nextJob.jc_external_costs).trim() !== ""
          ? ptNum
          : null,
      direct_costs: ROUND2(contrNum + ptNum),
    },
    optOut,
    { jobsReady }
  );
  return patched;
}

/**
 * Shared `pulse_jobs` SQL row payload builder (reduces repetition in `relationalJobWriteEngine.js`).
 */
export function buildPureJobSqlPayload_(nextJob, jobSplit, extraCols = {}, { tenantKeyInfo = null, jobsReady = false } = {}) {
  const base = {
    ...extraCols,
    customer_name: nextJob.customer_name || "",
    job_name: nextJob.job_name || "",
    project_code: nextJob.project_code || "",
    lead_owner: nextJob.lead_owner || "",
    date_confirmed: nextJob.date_confirmed || "",
    lead_source: nextJob.lead_source || "",
    uneven_split: nextJob.uneven_split || "",
    revenue: nextJob.revenue ?? 0,
    direct_costs: nextJob.direct_costs ?? 0,
    recharged_expenses: nextJob.recharged_expenses ?? 0,
    vat_applicable: nextJob.vat_applicable || "",
    job_type: nextJob.job_type || "",
    product_line: nextJob.product_line || "",
    start_date: nextJob.start_date || "",
    end_date: nextJob.end_date || "",
    no_end_date: Boolean(nextJob.no_end_date),
    likelihood_pct: nextJob.likelihood_pct ?? null,
    copied_to_confirmed: nextJob.copied_to_confirmed || "",
    is_job_costing: Boolean(nextJob.is_job_costing),
    jc_start_date: nextJob.jc_start_date || "",
    jc_end_date: nextJob.jc_end_date || "",
    jc_fixed_variable: nextJob.jc_fixed_variable || "",
    jc_job_revenue: nextJob.jc_job_revenue ?? null,
    jc_likelihood_input: nextJob.jc_likelihood_input ?? null,
    jc_contractor_costs: nextJob.jc_contractor_costs ?? null,
    jc_external_costs: nextJob.jc_external_costs ?? null,
    jc_prop_succ_fee_pct: nextJob.jc_prop_succ_fee_pct ?? null,
    jc_prop_succ_fee_rec: nextJob.jc_prop_succ_fee_rec || "",
    jc_inv_no: nextJob.jc_inv_no || "",
    raw_scalars: nextJob.raw_scalars || {},
    custom_formulas: nextJob.custom_formulas || {},
    field_formulas: jobSplit.fieldFormulas,
    semantic_formulas: nextJob.semantic_formulas || {},
    extra_fields: nextJob.extra_fields || {},
    cell_notes: nextJob.cell_notes || {},
    field_notes: jobSplit.fieldNotes,
  };
  return applyWave10JobWriteFields({ jobPayload: base, nextJob, tenantKeyInfo, jobsReady });
}

/**
 * Attaches `cost_category` (or `field_notes._costCategory` fallback pre-`0096`)
 * onto a `pulse_job_expenses` write payload.
 */
export function applyWave10ExpenseWriteCategory(expPayload, expSource, tenantKeyInfo = null, { jobExpensesReady = false } = {}) {
  if (!expPayload) return expPayload;
  const defaultCategory = resolveDefaultExpenseCategoryForTenant(tenantKeyInfo);
  const cat = readExpenseCostCategory(expSource, defaultCategory);
  return attachExpenseCostCategoryPayload(expPayload, cat, { jobExpensesReady });
}

/**
 * Parses and attaches Wave 10 dual NBtoFind `%` settings (`direct_contractor_costs_pct`
 * / `direct_passthrough_costs_pct` when schema is ready, plus `field_notes` fallback).
 */
export function resolveNbDualDirectCostsPctUpdate({
  existingPct = "0%",
  directCostsPercentage = undefined,
  directContractorCostsPct = undefined,
  directPassthroughCostsPct = undefined,
} = {}) {
  const parsePctLocal_ = (raw) => {
    const n = parseFloat(String(raw ?? "").replace(/%/g, "").trim());
    return Number.isFinite(n) ? Math.max(0, Math.min(100, n)) : 0;
  };
  const hasDualPcts = directContractorCostsPct !== undefined || directPassthroughCostsPct !== undefined;
  if (hasDualPcts) {
    const cPct100 = parsePctLocal_(directContractorCostsPct ?? 0);
    const pPct100 = parsePctLocal_(directPassthroughCostsPct ?? 0);
    return {
      changed: true,
      hasDualPcts: true,
      nextDcPct: `${Math.round((cPct100 + pPct100) * 100) / 100}%`,
      contrRatio: Math.round((cPct100 / 100) * 1e6) / 1e6,
      ptRatio: Math.round((pPct100 / 100) * 1e6) / 1e6,
    };
  }
  if (directCostsPercentage !== undefined) {
    return {
      changed: true,
      hasDualPcts: false,
      nextDcPct: `${parsePctLocal_(directCostsPercentage)}%`,
      contrRatio: null,
      ptRatio: null,
    };
  }
  return { changed: false, hasDualPcts: false, nextDcPct: existingPct || "0%", contrRatio: null, ptRatio: null };
}
