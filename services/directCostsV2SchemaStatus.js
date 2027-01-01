/**
 * ============================================================================
 * UNIFIED DUAL DIRECT COSTS (MIGRATION 0096) SCHEMA STATUS & FALLBACK HELPERS
 * ============================================================================
 * Probes Migration 0096 columns lazily with a 60s cache TTL:
 *   - `tenant_key_info.use_direct_contractor_costs`
 *   - `pulse_jobs.job_costing_opt_out`
 *   - `pulse_job_expenses.cost_category`
 *   - `pulse_retainer_series.base_contractor_costs`
 *   - `pulse_retainer_rate_tiers.monthly_contractor_costs`
 *   - `pulse_nb_to_find.direct_contractor_costs_pct`
 *
 * Pre-migration safe: falls back cleanly to `tenant_key_info.key_info_extra`,
 * `pulse_jobs.extra_fields`, `pulse_job_expenses.field_notes`,
 * `pulse_retainer_series.metadata`, and `pulse_nb_to_find.field_notes`.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { normalizeJobCostingPct, normalizeYesNoFlag } from "./calcEngine/wave10DirectCostsVersion.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/directCostsV2SchemaStatus.js must never be imported in browser code."
  );
}

const SCHEMA_STATUS_TTL_MS = 60_000;

export const DIRECT_COSTS_V2_TKI_COLUMNS = Object.freeze([
  "use_direct_contractor_costs",
  "use_direct_passthrough_costs",
  "job_costing_pct",
]);

let _schemaCache = { value: null, expiresAt: 0 };

export function resetDirectCostsV2SchemaStatusCache() {
  _schemaCache = { value: null, expiresAt: 0 };
}

export function isMissingDirectCostsV2ColumnError(err) {
  if (!err) return false;
  const code = String(err.code || "").toUpperCase();
  const msg = String(err.message || "").toLowerCase();
  return (
    code === "42703" ||
    code === "PGRST204" ||
    (msg.includes("column") && (msg.includes("does not exist") || msg.includes("schema cache")))
  );
}

export async function checkDirectCostsV2SchemaStatus({ forceRefresh = false, supabase = null } = {}) {
  const now = Date.now();
  const useSharedCache = !supabase || (isSupabaseConfigured() && supabase === getSupabaseAdmin());
  if (!forceRefresh && useSharedCache && _schemaCache.value && _schemaCache.expiresAt > now) {
    return _schemaCache.value;
  }

  const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) {
    return {
      configured: false,
      schemaReady: false,
      tenantKeyInfoReady: false,
      jobsReady: false,
      jobExpensesReady: false,
      retainerSeriesReady: false,
      retainerTiersReady: false,
      nbToFindReady: false,
    };
  }

  const probeCol = async (table, col) => {
    try {
      const { error } = await sb.from(table).select(col).limit(1);
      if (!error) return true;
      if (isMissingDirectCostsV2ColumnError(error)) return false;
      return false;
    } catch {
      return false;
    }
  };

  const [
    tenantKeyInfoReady,
    jobsReady,
    jobExpensesReady,
    retainerSeriesReady,
    retainerTiersReady,
    nbToFindReady,
  ] = await Promise.all([
    probeCol("tenant_key_info", "use_direct_contractor_costs"),
    probeCol("pulse_jobs", "job_costing_opt_out"),
    probeCol("pulse_job_expenses", "cost_category"),
    probeCol("pulse_retainer_series", "base_contractor_costs"),
    probeCol("pulse_retainer_rate_tiers", "monthly_contractor_costs"),
    probeCol("pulse_nb_to_find", "direct_contractor_costs_pct"),
  ]);

  const status = {
    configured: true,
    schemaReady:
      tenantKeyInfoReady &&
      jobsReady &&
      jobExpensesReady &&
      retainerSeriesReady &&
      retainerTiersReady &&
      nbToFindReady,
    tenantKeyInfoReady,
    jobsReady,
    jobExpensesReady,
    retainerSeriesReady,
    retainerTiersReady,
    nbToFindReady,
  };

  if (useSharedCache) {
    _schemaCache = { value: status, expiresAt: now + SCHEMA_STATUS_TTL_MS };
  }
  return status;
}

export function normalizeCostCategory(val, fallback = "contractor") {
  const s = String(val ?? "").trim().toLowerCase();
  if (s === "passthrough" || s === "pass-through" || s === "pass_through" || s === "external") {
    return "passthrough";
  }
  if (s === "contractor" || s === "contractors") return "contractor";
  return fallback === "passthrough" ? "passthrough" : "contractor";
}

export function readExpenseCostCategory(expense, fallback = "contractor") {
  if (!expense || typeof expense !== "object") return fallback === "passthrough" ? "passthrough" : "contractor";
  if (expense.cost_category) return normalizeCostCategory(expense.cost_category, fallback);
  if (expense.costCategory) return normalizeCostCategory(expense.costCategory, fallback);
  const noteCat = expense.field_notes?._costCategory ?? expense.cell_notes?._costCategory;
  if (noteCat) return normalizeCostCategory(noteCat, fallback);
  return fallback === "passthrough" ? "passthrough" : "contractor";
}

export function attachExpenseCostCategoryPayload(payload, costCategory, { jobExpensesReady = false } = {}) {
  const norm = normalizeCostCategory(costCategory, "contractor");
  const next = { ...(payload || {}) };
  if (jobExpensesReady) {
    next.cost_category = norm;
  } else {
    const existingNotes =
      next.field_notes && typeof next.field_notes === "object" && !Array.isArray(next.field_notes)
        ? { ...next.field_notes }
        : {};
    existingNotes._costCategory = norm;
    next.field_notes = existingNotes;
  }
  return next;
}

export function readJobCostingOptOut(job) {
  if (!job || typeof job !== "object") return false;
  if (typeof job.job_costing_opt_out === "boolean") return job.job_costing_opt_out;
  if (typeof job.jobCostingOptOut === "boolean") return job.jobCostingOptOut;
  if (typeof job.extra_fields?.job_costing_opt_out === "boolean") return job.extra_fields.job_costing_opt_out;
  if (typeof job.extra_fields?._jobCostingOptOut === "boolean") return job.extra_fields._jobCostingOptOut;
  return false;
}

export function attachJobCostingOptOutPayload(payload, optOut, { jobsReady = false } = {}) {
  const flag = Boolean(optOut);
  const next = { ...(payload || {}) };
  if (jobsReady) {
    next.job_costing_opt_out = flag;
  } else {
    const extra =
      next.extra_fields && typeof next.extra_fields === "object" && !Array.isArray(next.extra_fields)
        ? { ...next.extra_fields }
        : {};
    extra.job_costing_opt_out = flag;
    next.extra_fields = extra;
  }
  return next;
}

export function projectTenantKeyInfoDirectCostsV2(row) {
  if (!row || typeof row !== "object") return row;
  const extra = row.key_info_extra && typeof row.key_info_extra === "object" ? row.key_info_extra : {};
  const tplVer = String(extra.templateVersion ?? row.templateVersion ?? "").trim();
  const isLegacyUnmigrated = /^v[1-9]\./i.test(tplVer) && extra.wave10DirectCostsMigrated !== true;
  const extraContr = extra.use_direct_contractor_costs ?? extra.useDirectContractorCosts;
  const extraPt = extra.use_direct_passthrough_costs ?? extra.useDirectPassthroughCosts;
  const extraPct = extra.job_costing_pct ?? extra.jobCostingPct;
  const isDefaultNo_ = (v) => v === undefined || v === null || normalizeYesNoFlag(v, "No") === "No";
  const isDefaultZero_ = (v) => v === undefined || v === null || normalizeJobCostingPct(v, 0) === 0;
  const useContr =
    row.use_direct_contractor_costs !== undefined && row.use_direct_contractor_costs !== null &&
    !(isLegacyUnmigrated && isDefaultNo_(row.use_direct_contractor_costs))
      ? normalizeYesNoFlag(row.use_direct_contractor_costs, "No")
      : extraContr !== undefined
        ? normalizeYesNoFlag(extraContr, "No")
        : undefined;
  const usePt =
    row.use_direct_passthrough_costs !== undefined && row.use_direct_passthrough_costs !== null &&
    !(isLegacyUnmigrated && isDefaultNo_(row.use_direct_passthrough_costs))
      ? normalizeYesNoFlag(row.use_direct_passthrough_costs, "No")
      : extraPt !== undefined
        ? normalizeYesNoFlag(extraPt, "No")
        : undefined;
  const jcPct =
    row.job_costing_pct !== undefined && row.job_costing_pct !== null &&
    !(isLegacyUnmigrated && isDefaultZero_(row.job_costing_pct))
      ? normalizeJobCostingPct(row.job_costing_pct, 0)
      : extraPct !== undefined
        ? normalizeJobCostingPct(extraPct, 0)
        : undefined;

  const next = { ...row };
  if (useContr !== undefined) next.use_direct_contractor_costs = useContr;
  else if (isLegacyUnmigrated) delete next.use_direct_contractor_costs;
  if (usePt !== undefined) next.use_direct_passthrough_costs = usePt;
  else if (isLegacyUnmigrated) delete next.use_direct_passthrough_costs;
  if (jcPct !== undefined) next.job_costing_pct = jcPct;
  else if (isLegacyUnmigrated) delete next.job_costing_pct;
  return next;
}

export function attachTenantKeyInfoDirectCostsV2Payload(
  payload,
  { useDirectContractorCosts, useDirectPassthroughCosts, jobCostingPct, wave10DirectCostsMigrated },
  { tenantKeyInfoReady = false } = {}
) {
  const next = { ...(payload || {}) };
  const extra =
    next.key_info_extra && typeof next.key_info_extra === "object" && !Array.isArray(next.key_info_extra)
      ? { ...next.key_info_extra }
      : {};

  if (useDirectContractorCosts !== undefined) {
    const val = normalizeYesNoFlag(useDirectContractorCosts, "No");
    if (tenantKeyInfoReady) next.use_direct_contractor_costs = val;
    extra.use_direct_contractor_costs = val;
  }
  if (useDirectPassthroughCosts !== undefined) {
    const val = normalizeYesNoFlag(useDirectPassthroughCosts, "No");
    if (tenantKeyInfoReady) next.use_direct_passthrough_costs = val;
    extra.use_direct_passthrough_costs = val;
  }
  if (jobCostingPct !== undefined) {
    const val = normalizeJobCostingPct(jobCostingPct, 0);
    if (tenantKeyInfoReady) next.job_costing_pct = val;
    extra.job_costing_pct = val;
  }
  if (typeof wave10DirectCostsMigrated === "boolean") {
    extra.wave10DirectCostsMigrated = wave10DirectCostsMigrated;
  }
  next.key_info_extra = extra;
  return next;
}

export function readNbToFindDirectCostPcts(nbRow) {
  if (!nbRow || typeof nbRow !== "object") {
    return {
      directContractorCostsPct: "0%",
      directPassthroughCostsPct: "0%",
    };
  }
  const notes = nbRow.field_notes && typeof nbRow.field_notes === "object" ? nbRow.field_notes : {};
  const contr = nbRow.direct_contractor_costs_pct ?? notes._directContractorCostsPct ?? "0%";
  const pt = nbRow.direct_passthrough_costs_pct ?? notes._directPassthroughCostsPct ?? "0%";
  return {
    directContractorCostsPct: String(contr || "0%").trim() || "0%",
    directPassthroughCostsPct: String(pt || "0%").trim() || "0%",
  };
}

export function applyDirectCostsV2ToKeyInfoGrid(grid, tki, derived, setGridCell1Fn) {
  const jcPct = normalizeJobCostingPct(tki.job_costing_pct ?? tki.key_info_extra?.job_costing_pct ?? 0, 0);
  const useContr = jcPct > 0 ? "Yes" : normalizeYesNoFlag(tki.use_direct_contractor_costs ?? tki.key_info_extra?.use_direct_contractor_costs, "No");
  const usePt = normalizeYesNoFlag(tki.use_direct_passthrough_costs ?? tki.key_info_extra?.use_direct_passthrough_costs, "No");
  setGridCell1Fn(grid, 1, "A", "v10.0");
  setGridCell1Fn(grid, 8, "C", "Use direct contractor costs?");
  setGridCell1Fn(grid, 8, "D", useContr);
  setGridCell1Fn(grid, 9, "D", "OK");
  setGridCell1Fn(grid, 11, "C", "Use direct pass-through costs?");
  setGridCell1Fn(grid, 11, "D", usePt);
  setGridCell1Fn(grid, 12, "C", "Job costing %");
  setGridCell1Fn(grid, 12, "D", jcPct);
  setGridCell1Fn(grid, 13, "C", "");
  setGridCell1Fn(grid, 13, "D", "");
}

export function extractDirectCostsV2FromKeyInfoGrid(primary, fallback, existing, getGridCellStrFn, getGridCellRawFn, parsePercentOrDecimalFn) {
  const hasAnyGrid = Array.isArray(primary) && primary.length > 0;
  const tplVer = hasAnyGrid ? String(getGridCellStrFn(primary, 1, "A", fallback) || "").trim() : "";
  const isV10Grid = /^v10(?:\.|$)/i.test(tplVer);
  const existingExtra = existing?.key_info_extra && typeof existing.key_info_extra === "object" ? existing.key_info_extra : {};
  if (!isV10Grid) {
    const revFocus = (hasAnyGrid ? getGridCellStrFn(primary, 15, "B", fallback) : "") || existing?.revenue_or_income_mode || "Revenue";
    const rawDcMode = (hasAnyGrid ? getGridCellStrFn(primary, 8, "D", fallback) : "") || existing?.direct_costs_mode || "Contractors";
    return {
      isV10Grid: false,
      direct_costs_mode: revFocus === "Income" ? "Pass-through" : rawDcMode === "Pass-through" ? "Pass-through" : "Contractors",
      ...(existing?.use_direct_contractor_costs !== undefined ? { use_direct_contractor_costs: normalizeYesNoFlag(existing.use_direct_contractor_costs, "No") } : {}),
      ...(existing?.use_direct_passthrough_costs !== undefined ? { use_direct_passthrough_costs: normalizeYesNoFlag(existing.use_direct_passthrough_costs, "No") } : {}),
      ...(existing?.job_costing_pct !== undefined ? { job_costing_pct: normalizeJobCostingPct(existing.job_costing_pct, 0) } : {}),
    };
  }
  const rawD8 = getGridCellStrFn(primary, 8, "D", fallback);
  const rawD11 = getGridCellStrFn(primary, 11, "D", fallback);
  const rawD12 = getGridCellRawFn(primary, 12, "D") ?? (fallback ? getGridCellRawFn(fallback, 12, "D") : undefined);
  const parsedPct = rawD12 !== undefined && rawD12 !== null && String(rawD12).trim() !== ""
    ? normalizeJobCostingPct(parsePercentOrDecimalFn(rawD12, existing?.job_costing_pct ?? existingExtra.job_costing_pct ?? 0), 0)
    : normalizeJobCostingPct(existing?.job_costing_pct ?? existingExtra.job_costing_pct ?? 0, 0);
  const useContr = parsedPct > 0
    ? "Yes"
    : (rawD8 ? normalizeYesNoFlag(rawD8, "No") : normalizeYesNoFlag(existing?.use_direct_contractor_costs ?? existingExtra.use_direct_contractor_costs, "No"));
  const usePt = rawD11
    ? normalizeYesNoFlag(rawD11, "No")
    : normalizeYesNoFlag(existing?.use_direct_passthrough_costs ?? existingExtra.use_direct_passthrough_costs, "No");
  return {
    isV10Grid: true,
    direct_costs_mode: existing?.direct_costs_mode || "Contractors",
    use_direct_contractor_costs: useContr,
    use_direct_passthrough_costs: usePt,
    job_costing_pct: parsedPct,
  };
}

export async function mirrorDirectCostsV2ToKeyInfoExtra(sb, clientId, effectivePayload, cleanPayload, expandedReady) {
  const hasFields =
    Object.prototype.hasOwnProperty.call(effectivePayload, "use_direct_contractor_costs") ||
    Object.prototype.hasOwnProperty.call(effectivePayload, "use_direct_passthrough_costs") ||
    Object.prototype.hasOwnProperty.call(effectivePayload, "job_costing_pct");
  if (!hasFields || !expandedReady) return;
  let baseExtra = cleanPayload.key_info_extra && typeof cleanPayload.key_info_extra === "object"
    ? { ...cleanPayload.key_info_extra } : null;
  if (!baseExtra) {
    const { data: rows } = await sb.from("tenant_key_info").select("key_info_extra").eq("client_id", clientId).limit(1);
    baseExtra = rows?.[0]?.key_info_extra && typeof rows[0].key_info_extra === "object" ? { ...rows[0].key_info_extra } : {};
  }
  if (effectivePayload.use_direct_contractor_costs !== undefined) baseExtra.use_direct_contractor_costs = normalizeYesNoFlag(effectivePayload.use_direct_contractor_costs, "No");
  if (effectivePayload.use_direct_passthrough_costs !== undefined) baseExtra.use_direct_passthrough_costs = normalizeYesNoFlag(effectivePayload.use_direct_passthrough_costs, "No");
  if (effectivePayload.job_costing_pct !== undefined) baseExtra.job_costing_pct = normalizeJobCostingPct(effectivePayload.job_costing_pct, 0);
  cleanPayload.key_info_extra = baseExtra;
}

export function resolveClientSettingsDirectCostsV2Save(tki, settings, resolveFn) {
  const prev = resolveFn(tki);
  const active =
    prev.wave10Active ||
    settings?.customisation?.useDirectContractorCosts !== undefined ||
    settings?.customisation?.useDirectPassthroughCosts !== undefined ||
    settings?.jobs?.jobCostingPct !== undefined;
  const pct = settings?.jobs?.jobCostingPct !== undefined
    ? normalizeJobCostingPct(settings.jobs.jobCostingPct, 0)
    : settings?.customisation?.jobCostingPct !== undefined
      ? normalizeJobCostingPct(settings.customisation.jobCostingPct, 0)
      : prev.jobCostingPct;
  const revFocus =
    settings?.customisation?.revenueFocus ??
    settings?.main?.revenueOrIncomeMode ??
    tki?.revenue_or_income_mode ??
    "Revenue";
  const isIncomeFocus = String(revFocus).trim().toLowerCase() === "income";
  const useContr = pct > 0
    ? "Yes"
    : (settings?.customisation?.useDirectContractorCosts !== undefined
      ? normalizeYesNoFlag(settings.customisation.useDirectContractorCosts, "No")
      : (prev.useDirectContractorCosts ? "Yes" : "No"));
  const usePt = isIncomeFocus
    ? "Yes"
    : (settings?.customisation?.useDirectPassthroughCosts !== undefined
      ? normalizeYesNoFlag(settings.customisation.useDirectPassthroughCosts, "No")
      : (prev.useDirectPassthroughCosts ? "Yes" : "No"));
  const prevExtra =
    tki?.key_info_extra && typeof tki.key_info_extra === "object" && !Array.isArray(tki.key_info_extra)
      ? tki.key_info_extra
      : {};
  return {
    active,
    tkiPatch: active
      ? {
          use_direct_contractor_costs: useContr,
          use_direct_passthrough_costs: usePt,
          job_costing_pct: pct,
          key_info_extra: { ...prevExtra, wave10DirectCostsMigrated: true },
        }
      : {},
  };
}
