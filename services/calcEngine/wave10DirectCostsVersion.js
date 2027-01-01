/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS VERSION GATE (`v10.0` vs `v9.1`)
 * ============================================================================
 * Pure isomorphic module with ZERO server imports (safe for client bundles).
 *
 * Tenants still on pre-`v10.0` bridged Client Sheets (`KeyInfo!A1 = "v9.1"` or
 * `"v9.0"`, golden legacy fixtures, etc.) evaluate verbatim legacy single-mode
 * `direct_costs_mode` / `job_costing_style` formulas so live Google Sheets
 * parity stays at £0.00 drift until upgraded to `"v10.0"` via
 * `scripts/backfill-unified-direct-costs.mjs --apply` and
 * `scripts/migrate-wave10-direct-costs-sheets.mjs --apply`.
 * ============================================================================
 */

import { parseAccountingFloat } from "../../utils/helpers.js";

const WAVE10_OR_NEWER_TEMPLATE_RE = /^v(?:1[0-9]|[2-9][0-9])\./i;

export const WAVE10_TEMPLATE_VERSION = "v10.0";

export function normalizeYesNoFlag(val, fallback = "No") {
  if (val === true) return "Yes";
  if (val === false) return "No";
  if (val === undefined || val === null) return fallback;
  const s = String(val).trim().toLowerCase();
  if (!s) return fallback;
  if (s === "yes" || s === "true" || s === "1") return "Yes";
  if (s === "no" || s === "false" || s === "0") return "No";
  return fallback;
}

/**
 * Normalizes a job costing percentage into a high-precision decimal ratio (0..10).
 * Accepts `0.72727273`, `"0.72727273"`, `"72.72727273%"`, or `"72.73"` (when `treatOverOneAsPercent`).
 */
export function normalizeJobCostingPct(rawVal, fallback = 0) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return fallback;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || rawVal < 0) return fallback;
    const ratio = rawVal > 1 ? rawVal / 100 : rawVal;
    return Math.max(0, Math.min(10, Math.round(ratio * 1e8) / 1e8));
  }
  const str = String(rawVal).trim();
  if (!str) return fallback;
  const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
  if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return fallback;
  const ratio = !str.endsWith("%") && parsed > 1 ? parsed / 100 : parsed;
  return Math.max(0, Math.min(10, Math.round(ratio * 1e8) / 1e8));
}

/**
 * Parses a UI job costing percentage input (e.g. `"125%"`, `"125"`, `125`, `"1"`, `"0.5%"`)
 * into a stored decimal ratio (`0..10`, rounded to `1e-8`).
 */
export function parseJobCostingPctInput(rawVal, fallback = 0) {
  if (rawVal === undefined || rawVal === null || rawVal === "") return fallback;
  if (typeof rawVal === "number") {
    if (!Number.isFinite(rawVal) || rawVal < 0) return fallback;
    return Math.max(0, Math.min(10, Math.round((rawVal / 100) * 1e8) / 1e8));
  }
  const str = String(rawVal).trim();
  if (!str) return fallback;
  const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
  if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return fallback;
  const ratio = str.endsWith("%") ? parsed : parsed / 100;
  return Math.max(0, Math.min(10, Math.round(ratio * 1e8) / 1e8));
}

export function formatJobCostingPctDisplay(rawRatio) {
  if (rawRatio === undefined || rawRatio === null || rawRatio === "") return "0%";
  let ratio;
  if (typeof rawRatio === "number") {
    if (!Number.isFinite(rawRatio) || rawRatio < 0) return "0%";
    ratio = rawRatio;
  } else {
    const str = String(rawRatio).trim();
    if (!str) return "0%";
    const parsed = parseAccountingFloat(str, { stripPercent: true, strict: true });
    if (parsed === null || !Number.isFinite(parsed) || parsed < 0) return "0%";
    ratio = parsed;
  }
  const clamped = Math.max(0, Math.min(10, Math.round(ratio * 1e8) / 1e8));
  const pct = Math.round(clamped * 1e8) / 1e6;
  return `${pct}%`;
}

export function isWave10DirectCostsV2Active(tenantKeyInfoOrMeta) {
  if (!tenantKeyInfoOrMeta || typeof tenantKeyInfoOrMeta !== "object") return false;
  const extra =
    tenantKeyInfoOrMeta.key_info_extra && typeof tenantKeyInfoOrMeta.key_info_extra === "object"
      ? tenantKeyInfoOrMeta.key_info_extra
      : {};

  if (typeof tenantKeyInfoOrMeta.wave10DirectCostsMigrated === "boolean") {
    return tenantKeyInfoOrMeta.wave10DirectCostsMigrated;
  }
  if (typeof extra.wave10DirectCostsMigrated === "boolean") {
    return extra.wave10DirectCostsMigrated;
  }

  const tplVer = String(
    extra.templateVersion ?? tenantKeyInfoOrMeta.templateVersion ?? ""
  ).trim();
  if (tplVer && WAVE10_OR_NEWER_TEMPLATE_RE.test(tplVer)) {
    return true;
  }
  if (tplVer && /^v[1-9]\./i.test(tplVer)) {
    return false;
  }

  const hasExplicitCamelFlags =
    tenantKeyInfoOrMeta.useDirectContractorCosts !== undefined ||
    tenantKeyInfoOrMeta.useDirectPassthroughCosts !== undefined ||
    tenantKeyInfoOrMeta.jobCostingPct !== undefined ||
    extra.useDirectContractorCosts !== undefined ||
    extra.useDirectPassthroughCosts !== undefined ||
    extra.jobCostingPct !== undefined;

  if (hasExplicitCamelFlags) {
    return true;
  }

  const rawContr = tenantKeyInfoOrMeta.use_direct_contractor_costs ?? extra.use_direct_contractor_costs;
  const rawPt = tenantKeyInfoOrMeta.use_direct_passthrough_costs ?? extra.use_direct_passthrough_costs;
  const rawPct = tenantKeyInfoOrMeta.job_costing_pct ?? extra.job_costing_pct;
  if (
    normalizeYesNoFlag(rawContr, "No") === "Yes" ||
    normalizeYesNoFlag(rawPt, "No") === "Yes" ||
    normalizeJobCostingPct(rawPct, 0) > 0
  ) {
    return true;
  }

  return false;
}

/**
 * Resolves unified direct cost settings across Wave 10 and legacy pre-Wave-10 tenants.
 * Never mutates the input object.
 */
export function resolveDirectCostsSettings(tenantKeyInfo) {
  const tki = tenantKeyInfo && typeof tenantKeyInfo === "object" ? tenantKeyInfo : {};
  const extra = tki.key_info_extra && typeof tki.key_info_extra === "object" ? tki.key_info_extra : {};
  const wave10Active = isWave10DirectCostsV2Active(tki);

  if (!wave10Active) {
    const isIncome = String(tki.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
    const isPassThrough =
      isIncome || String(tki.direct_costs_mode || "Contractors").trim().toLowerCase() === "pass-through";
    const isLegacyJc =
      String(tki.job_costing_style || "").trim().toLowerCase() === "jobcosting";
    const stdRate = Number(tki.standard_charge_out_rate ?? 0);
    const conRate = Number(tki.contractor_day_rate ?? 0);
    const legacyRatio =
      isLegacyJc && Number.isFinite(stdRate) && stdRate > 0 && Number.isFinite(conRate) && conRate > 0
        ? Math.round((conRate / stdRate) * 1e8) / 1e8
        : 0;
    return {
      wave10Active: false,
      useDirectContractorCosts: isLegacyJc || !isPassThrough,
      useDirectPassthroughCosts: isLegacyJc || isPassThrough,
      jobCostingPct: legacyRatio,
    };
  }

  const rawContr =
    tki.use_direct_contractor_costs ??
    tki.useDirectContractorCosts ??
    extra.use_direct_contractor_costs ??
    extra.useDirectContractorCosts ??
    "No";
  const rawPt =
    tki.use_direct_passthrough_costs ??
    tki.useDirectPassthroughCosts ??
    extra.use_direct_passthrough_costs ??
    extra.useDirectPassthroughCosts ??
    "No";
  const rawPct =
    tki.job_costing_pct ??
    tki.jobCostingPct ??
    extra.job_costing_pct ??
    extra.jobCostingPct ??
    0;

  let jobCostingPct = normalizeJobCostingPct(rawPct, 0);
  let useDirectContractorCosts = normalizeYesNoFlag(rawContr, "No") === "Yes";
  const isIncome = String(tki.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const useDirectPassthroughCosts = isIncome ? true : normalizeYesNoFlag(rawPt, "No") === "Yes";
  if (jobCostingPct > 0) {
    useDirectContractorCosts = true;
  }

  return {
    wave10Active: true,
    useDirectContractorCosts,
    useDirectPassthroughCosts,
    jobCostingPct,
  };
}
