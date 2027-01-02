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
import { isDraftExpense, isPlaceholderExpense } from "../utils/helpers.js";
import { isWave10DirectCostsV2Active, resolveDirectCostsSettings } from "./calcEngine/wave10DirectCostsVersion.js";
import { buildWave10JobRowFormulas } from "./sheetBridge/wave10SheetFormulas.js";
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

  const isPh =
    Boolean(existingExp?.is_placeholder) ||
    isPlaceholderExpense(existingExp?.external_app_id || existingExp?.appId, existingExp?.description || existingExp?.desc, existingExp?.status);
  const isExplicitLock = existingExp?.field_notes?._costCategoryExplicit === true;
  const hasCoaInfo = Boolean(
    String(appData?.accountName || appData?.account_name || appData?.category || "").trim() ||
    String(appData?.accountCode || appData?.account_code || "").trim()
  );
  const explicitExisting =
    existingExp?.cost_category ||
    existingExp?.costCategory ||
    existingExp?.field_notes?._costCategory ||
    existingExp?.cell_notes?._costCategory;

  const category =
    explicitExisting && (isExplicitLock || (!isPh && !hasCoaInfo))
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
    if (isDraftExpense(ex) || String(ex.status || "").trim().toLowerCase() === "placeholder") continue;
    if (ex.is_placeholder || isPlaceholderExpense(ex.external_app_id ?? ex.transactionId ?? ex.appId, ex.description || ex.desc, ex.status)) {
      continue;
    }
    const cat = readExpenseCostCategory(ex, defaultCategory);
    if (cat === "contractor") {
      contractorBills += toFiniteOrNull_(ex.amount) ?? 0;
    }
  }
  const passthroughNum = toFiniteOrNull_(job?.jc_external_costs) ?? 0;
  const nextContractor = ROUND2(contractorBills);
  return {
    nextContractor,
    nextDirectCosts: ROUND2(nextContractor + passthroughNum),
  };
}

function stripFormulaCell_(v) {
  if (v === null || v === undefined) return "";
  const s = String(v).trim();
  return s.startsWith("=") ? "" : s;
}

/**
 * Extracts Wave 10 dual direct cost UI fields for `relationalJobReadService.js`.
 */
export function extractWave10JobModalFieldsFromRelJob(relJob, cells = [], tenantKeyInfo = null) {
  if (!isWave10DirectCostsV2Active(tenantKeyInfo)) return {};
  const dcCfg = resolveDirectCostsSettings(tenantKeyInfo);
  const optOut = readJobCostingOptOut(relJob);
  const contractorRaw =
    relJob?.jc_contractor_costs !== null && relJob?.jc_contractor_costs !== undefined
      ? String(relJob.jc_contractor_costs)
      : cells[10] !== undefined
        ? stripFormulaCell_(cells[10])
        : "";
  const externalRaw =
    relJob?.jc_external_costs !== null && relJob?.jc_external_costs !== undefined
      ? String(relJob.jc_external_costs)
      : cells[16] !== undefined
        ? stripFormulaCell_(cells[16])
        : "";
  const dcFallback = {};
  if (
    !optOut &&
    dcCfg.useDirectContractorCosts &&
    dcCfg.jobCostingPct > 0 &&
    (relJob?.jc_contractor_costs === null || relJob?.jc_contractor_costs === undefined)
  ) {
    const revParsed = Number(String(relJob?.revenue ?? stripFormulaCell_(cells[32])).replace(/[^0-9.-]+/g, ""));
    const revNum = Number.isFinite(revParsed) ? revParsed : 0;
    const extNum = dcCfg.useDirectPassthroughCosts
      ? (Number(relJob?.jc_external_costs ?? (externalRaw || 0)) || 0)
      : 0;
    const netBase = Math.max(0, revNum - Math.max(0, extNum));
    const autoDirectCosts = ROUND2(netBase * dcCfg.jobCostingPct + Math.max(0, extNum));
    const c33 = cells[33] !== undefined ? String(cells[33]).trim() : "";
    const relDc = Number(relJob?.direct_costs) || 0;
    if (autoDirectCosts > 0 && (c33 === "" || c33.startsWith("=") || Math.abs(relDc) < 0.005)) {
      dcFallback.directCosts = String(autoDirectCosts);
      dcFallback.dcNum = autoDirectCosts;
    }
  }
  return {
    isDualDirectCostsV2: true,
    useDirectContractorCosts: dcCfg.useDirectContractorCosts,
    useDirectPassthroughCosts: dcCfg.useDirectPassthroughCosts,
    jobCostingPct: dcCfg.jobCostingPct,
    jobCostingOptOut: optOut,
    contractorCosts: contractorRaw,
    externalCosts: externalRaw,
    equivContractorCosts: cells[13] !== undefined ? stripFormulaCell_(cells[13]) : "",
    contractorCostsCheck: cells[14] !== undefined ? stripFormulaCell_(cells[14]) : "",
    ...dcFallback,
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

  const ptNum = toFiniteOrNull_(nextJob?.jc_external_costs) ?? 0;
  const hasExplicitContr =
    (nextJob?.jc_contractor_costs !== null &&
      nextJob?.jc_contractor_costs !== undefined &&
      String(nextJob.jc_contractor_costs).trim() !== "") ||
    (typeof jobPayload?.field_formulas?.jc_contractor_costs === "string" &&
      jobPayload.field_formulas.jc_contractor_costs.trim().startsWith("=")) ||
    (typeof nextJob?.semantic_formulas?.jc_contractor_costs === "string" &&
      nextJob.semantic_formulas.jc_contractor_costs.trim().startsWith("="));
  const contrNum = hasExplicitContr
    ? (toFiniteOrNull_(nextJob?.jc_contractor_costs) ?? 0)
    : dcCfg.useDirectContractorCosts && dcCfg.jobCostingPct > 0 && !optOut
      ? ROUND2(Math.max(0, revNum - Math.max(0, ptNum)) * dcCfg.jobCostingPct)
      : 0;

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
  existingContractorPct = undefined,
  existingPassthroughPct = undefined,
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
    const cPct100 = parsePctLocal_(directContractorCostsPct !== undefined ? directContractorCostsPct : (existingContractorPct ?? 0));
    const pPct100 = parsePctLocal_(directPassthroughCostsPct !== undefined ? directPassthroughCostsPct : (existingPassthroughPct ?? 0));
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

/**
 * Applies Wave 10 parent-row values & formulas onto a 2D portal job row array
 * (Col K contractor, Col M retired blank, Col N/O/AH formulas, Col Q pass-through).
 * @param {any[]} rowArray
 * @param {Record<string, any>} job
 * @param {Record<string, number>} cols
 * @param {number} rowNum
 * @param {{ dcCfg?: any, canEnterFormulas?: boolean, parseMoneyOrBlankFn?: any, sanitizeFormulaFn?: any, toSheetDateFn?: any, resolvedEndDate?: any }} [opts]
 */
export function applyWave10PortalParentRowValues_(rowArray, job, cols, rowNum, { dcCfg = null, canEnterFormulas = false, parseMoneyOrBlankFn, sanitizeFormulaFn, toSheetDateFn, resolvedEndDate } = {}) {
  const revVal = job.revenue !== undefined ? job.revenue : job.jobRevenue;
  if (cols.revenue !== -1 && revVal !== undefined) rowArray[cols.revenue] = parseMoneyOrBlankFn(revVal, canEnterFormulas);
  if (cols.startDate !== -1 && job.startDate !== undefined) rowArray[cols.startDate] = toSheetDateFn(job.startDate);
  if (cols.endDate !== -1 && resolvedEndDate !== undefined) rowArray[cols.endDate] = resolvedEndDate;
  const f10 = buildWave10JobRowFormulas(rowNum);
  const contrCol = cols.contractorCosts !== -1 ? cols.contractorCosts : 10;
  const extCol = cols.externalCosts !== -1 ? cols.externalCosts : 16;
  if (job.contractorCosts !== undefined) {
    const rawCc = String(job.contractorCosts ?? "").trim();
    if (rawCc === "") {
      rowArray[contrCol] =
        dcCfg?.useDirectContractorCosts && Number(dcCfg?.jobCostingPct) > 0 && !Boolean(job.jobCostingOptOut)
          ? f10.autoContractorFormula
          : "";
    } else if (rawCc.startsWith("=")) {
      rowArray[contrCol] = canEnterFormulas ? rawCc : sanitizeFormulaFn(rawCc);
    } else {
      rowArray[contrCol] = parseMoneyOrBlankFn(rawCc, canEnterFormulas);
    }
  }
  if (job.externalCosts !== undefined) {
    rowArray[extCol] = parseMoneyOrBlankFn(job.externalCosts, canEnterFormulas);
  }
  rowArray[12] = "";
  rowArray[13] = f10.equivContractorFormula;
  rowArray[14] = f10.contractorCheckFormula;
  rowArray[33] = f10.totalDirectCostsFormula;
}

/**
 * Computes Wave 10 dual-column `jc_contractor_costs` / `jc_external_costs` / `direct_costs`
 * working totals across multi-leg supplier bill allocations for a single job.
 */
export function stepWave10BillJobBudgetPatch_({
  job,
  costCat,
  netAmount,
  priorBucket = null,
  subtractPrior = false,
  workingDc,
  workingContr,
  workingPt,
  isWave10 = false,
  dcCfg = null,
}) {
  const priorTot = subtractPrior ? (Number(priorBucket?.total) || 0) : 0;
  const priorC = subtractPrior ? (Number(priorBucket?.contractor) || 0) : 0;
  const priorP = subtractPrior ? (Number(priorBucket?.passthrough) || 0) : 0;
  const deltaNet = Number(netAmount) || 0;
  if (!isWave10) {
    const nextDc = ROUND2((toFiniteOrNull_(workingDc) ?? 0) - priorTot + deltaNet);
    return {
      nextDc,
      nextContr: workingContr,
      nextPt: workingPt,
      clearFormulaKeys: ["direct_costs"],
      patch: { id: job.id, direct_costs: nextDc },
    };
  }
  const isPt = costCat === "passthrough";
  const prevContrNull = workingContr === null || workingContr === undefined;
  const prevPtNull = workingPt === null || workingPt === undefined;
  const nextContr = isPt
    ? (prevContrNull && priorC === 0 ? null : ROUND2((toFiniteOrNull_(workingContr) ?? 0) - priorC))
    : ROUND2((toFiniteOrNull_(workingContr) ?? 0) - priorC + deltaNet);
  const nextPt = isPt
    ? ROUND2((toFiniteOrNull_(workingPt) ?? 0) - priorP + deltaNet)
    : (prevPtNull && priorP === 0 ? null : ROUND2((toFiniteOrNull_(workingPt) ?? 0) - priorP));
  const useAutoContr = Boolean(
    isWave10 &&
    nextContr === null &&
    dcCfg?.useDirectContractorCosts &&
    Number(dcCfg.jobCostingPct) > 0 &&
    !readJobCostingOptOut(job)
  );
  const autoContr = useAutoContr
    ? ROUND2(Math.max(0, (Number(job?.revenue) || 0) - Math.max(0, nextPt ?? 0)) * Number(dcCfg.jobCostingPct))
    : 0;
  const nextDc = ROUND2((useAutoContr ? autoContr : (nextContr ?? 0)) + (nextPt ?? 0));
  const clearFormulaKeySet = new Set();
  if (isPt) clearFormulaKeySet.add("jc_external_costs");
  else clearFormulaKeySet.add("jc_contractor_costs");
  if (subtractPrior && priorC !== 0) clearFormulaKeySet.add("jc_contractor_costs");
  if (subtractPrior && priorP !== 0) clearFormulaKeySet.add("jc_external_costs");
  clearFormulaKeySet.add("direct_costs");
  if (useAutoContr) clearFormulaKeySet.add("jc_contractor_costs");
  return {
    nextDc,
    nextContr,
    nextPt,
    clearFormulaKeys: [...clearFormulaKeySet],
    patch: { id: job.id, direct_costs: nextDc, jc_contractor_costs: nextContr, jc_external_costs: nextPt },
  };
}

/**
 * Strips cleared formula keys from `field_formulas`, `semantic_formulas` (incl. `_computed`/`_exact`),
 * `custom_formulas`, and `raw_scalars` when a supplier bill updates a job budget.
 */
export function applyClearedBillBudgetFormulas(job, prevPatch = {}, step = {}) {
  const cloneObj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? { ...v } : {});
  const nextFf = cloneObj(prevPatch.field_formulas || job?.field_formulas);
  const nextSf = cloneObj(prevPatch.semantic_formulas || job?.semantic_formulas);
  if (nextSf._computed && typeof nextSf._computed === "object" && !Array.isArray(nextSf._computed)) {
    nextSf._computed = { ...nextSf._computed };
  }
  if (nextSf._exact && typeof nextSf._exact === "object" && !Array.isArray(nextSf._exact)) {
    nextSf._exact = { ...nextSf._exact };
  }
  const nextCf = cloneObj(prevPatch.custom_formulas || job?.custom_formulas);
  const hasRawScalars = Boolean(
    (prevPatch.raw_scalars && typeof prevPatch.raw_scalars === "object" && !Array.isArray(prevPatch.raw_scalars)) ||
    (job?.raw_scalars && typeof job.raw_scalars === "object" && !Array.isArray(job.raw_scalars))
  );
  const nextRs = hasRawScalars ? cloneObj(prevPatch.raw_scalars || job?.raw_scalars) : null;
  for (const fk of step.clearFormulaKeys || []) {
    delete nextFf[fk];
    delete nextSf[fk];
    if (nextSf._computed) delete nextSf._computed[fk];
    if (nextSf._exact) delete nextSf._exact[fk];
    if (fk === "jc_contractor_costs") {
      delete nextCf["0:10"];
      delete nextCf["fg:0:10"];
      if (nextRs) {
        if (step.nextContr === null || step.nextContr === undefined) delete nextRs["10"];
        else nextRs["10"] = step.nextContr;
      }
    }
    if (fk === "jc_external_costs") {
      delete nextCf["0:16"];
      delete nextCf["fg:0:16"];
      if (nextRs) {
        if (step.nextPt === null || step.nextPt === undefined) delete nextRs["16"];
        else nextRs["16"] = step.nextPt;
      }
    }
    if (fk === "direct_costs") {
      delete nextCf["0:33"];
      delete nextCf["fg:0:33"];
      if (nextRs) nextRs["33"] = step.nextDc;
    }
  }
  if (nextRs && step.nextDc !== undefined) {
    nextRs["33"] = step.nextDc;
  }
  return {
    ...prevPatch,
    ...step.patch,
    field_formulas: nextFf,
    semantic_formulas: nextSf,
    custom_formulas: nextCf,
    ...(nextRs ? { raw_scalars: nextRs } : {}),
  };
}

/**
 * Preserves Wave 10 `cost_category` & `field_notes._costCategory` (and `_costCategoryExplicit`)
 * on a mapped expense row during pure-entity job writes.
 */
export function preserveWave10MappedExpenseFields_(rec, match, baseFieldNotes) {
  const costCategory = rec?.cost_category || match?.cost_category || undefined;
  const srcNoteCat = rec?.field_notes?._costCategory ?? match?.field_notes?._costCategory;
  const srcExplicit = rec?.field_notes?._costCategoryExplicit ?? match?.field_notes?._costCategoryExplicit;
  let nextFieldNotes = baseFieldNotes;
  if (srcNoteCat !== undefined || srcExplicit !== undefined) {
    nextFieldNotes = {
      ...(nextFieldNotes && typeof nextFieldNotes === "object" ? nextFieldNotes : {}),
      ...(srcNoteCat !== undefined ? { _costCategory: srcNoteCat } : {}),
      ...(srcExplicit !== undefined ? { _costCategoryExplicit: srcExplicit } : {}),
    };
  }
  return { costCategory, fieldNotes: nextFieldNotes };
}

/**
 * Matches a parsed expense row back to its incoming/existing source metadata
 * to preserve `cost_category` & `field_notes._costCategory*` across 2D grid round-trips.
 */
export function mergePreservedExpenseCategoryMeta_(expPayload, parsedExp, expSourceList = [], existingExps = [], tenantKeyInfo = null, { jobExpensesReady = false } = {}) {
  const norm = (v) => String(v || "").trim().toLowerCase();
  const off = Number(parsedExp?.row_offset) || 0;
  const slot = Number(parsedExp?.slot_index) || 0;
  const ext = norm(parsedExp?.external_app_id);
  const srcMatch =
    expSourceList.find((e) => e && Number(e.rowOffset ?? e.row_offset ?? -1) === off && Number(e.slotIndex ?? e.slot_index ?? -1) === slot) ||
    (ext ? expSourceList.find((e) => e && norm(e.appId || e.external_app_id) === ext) : null) ||
    existingExps.find((e) => e && Number(e.row_offset) === off && Number(e.slot_index) === slot) ||
    (ext ? existingExps.find((e) => e && !e.is_placeholder && norm(e.external_app_id) === ext) : null) ||
    null;
  const explicitCat = srcMatch?.costCategory || srcMatch?.cost_category || srcMatch?.field_notes?._costCategory || parsedExp?.cost_category;
  const explicitFlag = srcMatch?.field_notes?._costCategoryExplicit ?? srcMatch?._costCategoryExplicit;
  const mergedNotes = {
    ...(expPayload.field_notes && typeof expPayload.field_notes === "object" ? expPayload.field_notes : {}),
    ...(explicitFlag !== undefined ? { _costCategoryExplicit: Boolean(explicitFlag) } : {}),
  };
  const nextPayload = { ...expPayload, field_notes: mergedNotes };
  if (!explicitCat && !srcMatch) return nextPayload;
  return applyWave10ExpenseWriteCategory(
    nextPayload,
    { ...parsedExp, ...(srcMatch || {}), cost_category: explicitCat || undefined, field_notes: mergedNotes },
    tenantKeyInfo,
    { jobExpensesReady }
  );
}

/**
 * Fires best-effort learning feedback hooks after a supplier bill allocation commit.
 */
export async function fireBillAllocationLearningFeedback_({
  supabase,
  clientId,
  clientName,
  tenantKeyInfo,
  acctRow,
  createdRecords = [],
  targetJobsById,
  targetOutgoingsById,
  userEmail = "",
}) {
  if (!Array.isArray(createdRecords) || createdRecords.length === 0) return;
  const hooks = await import("./matchingLearningFeedbackHooks.js").catch(() => null);
  if (!hooks) return;
  const bill = {
    external_id: acctRow?.external_id || "",
    supplierName: acctRow?.supplier_name || "",
    description: acctRow?.description || "",
  };
  const seenJobs = new Set();
  const seenOutgs = new Set();
  for (const cr of createdRecords) {
    if (cr.targetDomain === "job_expense" && cr.jobUuid && !seenJobs.has(cr.jobUuid)) {
      seenJobs.add(cr.jobUuid);
      const targetJob = targetJobsById?.get(cr.jobUuid) || null;
      if (targetJob && typeof hooks.recordExpenseJobPlacementFeedback === "function") {
        await hooks.recordExpenseJobPlacementFeedback({ supabase, clientId, clientName, tenantKeyInfo, bill, targetJob, pinExplicit: false, userEmail }).catch(() => {});
      }
    } else if (cr.targetDomain === "contractor_entry" && cr.outgoingItemId && !seenOutgs.has(cr.outgoingItemId)) {
      seenOutgs.add(cr.outgoingItemId);
      const outgRow = targetOutgoingsById?.get(cr.outgoingItemId) || null;
      if (outgRow && typeof hooks.recordOutgoingsContractorBillFeedback === "function") {
        await hooks.recordOutgoingsContractorBillFeedback({ supabase, clientId, clientName, tenantKeyInfo, bill, contractorName: outgRow.name || "", outgoingItemId: outgRow.id, pinExplicit: false, userEmail }).catch(() => {});
      }
    }
  }
}
