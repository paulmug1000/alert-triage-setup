/**
 * ============================================================================
 * WAVE 10 UNIFIED DUAL DIRECT COSTS — UI VISIBILITY & LABEL HELPERS
 * ============================================================================
 * Pure isomorphic module (ZERO server imports, safe for client bundles).
 * Centralizes combination-driven visibility, sentence-case labels, search
 * scopes, commission basis options, and net-of-pass-through `jobCostingPct`
 * preview math across Pulse Portal and PMA (`AGENTS.md` Rules 11, 13, 21).
 * ============================================================================
 */

import { parseMoney } from "./formatMoney.js";

function toBoolFlag_(val) {
  if (val === true) return true;
  if (val === false || val === undefined || val === null) return false;
  const s = String(val).trim().toLowerCase();
  return s === "yes" || s === "true" || s === "1";
}

function parseCostPct_(val) {
  if (typeof val === "number") return Number.isFinite(val) && val >= 0 ? Math.min(10, val > 10 ? val / 100 : val) : 0;
  if (val === undefined || val === null) return 0;
  const s = String(val).trim();
  if (!s) return 0;
  if (s.endsWith("%")) return Math.min(10, Math.max(0, (parseMoney(s.slice(0, -1)) || 0) / 100));
  const n = parseMoney(s) || 0;
  return Math.min(10, n > 10 ? n / 100 : Math.max(0, n));
}

/**
 * Resolves Wave 10 UI visibility flags and labels for a client's active
 * direct cost settings.
 *
 * Valid combinations:
 *   - Revenue focus: No/No, Yes/No, No/Yes, Yes/Yes
 *   - Income focus:  No/Yes, Yes/Yes (pass-through locked to Yes)
 *
 * @param {{
 *   isDualDirectCostsV2?: boolean,
 *   wave10DirectCostsActive?: boolean,
 *   useDirectContractorCosts?: boolean | string,
 *   useDirectPassthroughCosts?: boolean | string,
 *   jobCostingPct?: number | string,
 *   directCostsMode?: string,
 *   revenueOrIncomeMode?: string,
 *   revenueFocus?: string,
 *   hasLegacyNonZeroJobDc?: boolean,
 * }} [cfg]
 */
export function resolveDirectCostsUiState(cfg = {}) {
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const isWave10 = Boolean(c.isDualDirectCostsV2 || c.wave10DirectCostsActive);
  const revModeRaw = String(c.revenueOrIncomeMode ?? c.revenueFocus ?? "Revenue").trim().toLowerCase();
  const isIncome = revModeRaw === "income";
  const pctNum = parseCostPct_(c.jobCostingPct);

  let useContr = false;
  let usePt = false;
  if (isWave10) {
    useContr = toBoolFlag_(c.useDirectContractorCosts) || pctNum > 0;
    usePt = isIncome ? true : toBoolFlag_(c.useDirectPassthroughCosts);
  } else {
    const legacyPt =
      isIncome || String(c.directCostsMode || "Contractors").trim().toLowerCase().includes("pass");
    useContr = !legacyPt;
    usePt = legacyPt;
  }

  const hasBoth = Boolean(useContr && usePt);
  const hasAny = Boolean(useContr || usePt);
  const isNoNo = Boolean(isWave10 && !hasAny);
  const showJobDirectCosts = Boolean(!isWave10 || hasAny || c.hasLegacyNonZeroJobDc);

  const jobDirectCostsLabel = hasBoth
    ? "Direct costs"
    : useContr
      ? "Contractor costs"
      : usePt
        ? "Pass-through costs"
        : "Direct costs";
  const jobDirectCostsLower = jobDirectCostsLabel.toLowerCase();

  return {
    isWave10,
    isIncome,
    useContr,
    usePt,
    hasBoth,
    hasAny,
    isNoNo,
    jobCostingPct: pctNum,
    showJobDirectCosts,
    jobDirectCostsLabel,
    jobDirectCostsLower,
    showContractorInput: Boolean(!isWave10 ? !usePt : useContr),
    showPassthroughInput: Boolean(!isWave10 ? usePt : usePt),
  };
}

/**
 * Computes default auto-calculated contractor costs as
 * `MAX(0, Revenue - Pass-through costs) * jobCostingPct`.
 */
export function computeAutoContractorCost(revNum, passthroughNum, pctRatio, optOut = false, useContr = true) {
  const pct = parseCostPct_(pctRatio);
  if (!toBoolFlag_(useContr) || pct <= 0 || toBoolFlag_(optOut)) return 0;
  const netBase = Math.max(0, (parseMoney(revNum) || 0) - Math.max(0, parseMoney(passthroughNum) || 0));
  return Math.round(netBase * pct * 100) / 100;
}

/**
 * Filters and relabels `JOB_SEARCH_SCOPES` according to active direct cost flags.
 */
export function getVisibleJobSearchScopes(baseScopes = [], uiState = {}) {
  const show = uiState?.showJobDirectCosts !== false;
  const label = uiState?.jobDirectCostsLabel || "Direct costs";
  const lower = uiState?.jobDirectCostsLower || "direct costs";
  const singular = lower.endsWith("s") ? lower.slice(0, -1) : lower;

  const out = [];
  for (const s of baseScopes || []) {
    if (!s) continue;
    if (s.id === "expenses") {
      if (!show) continue;
      out.push({
        ...s,
        label,
        placeholder: `Search by ${singular} description, ID, status, amount, date, or note...`,
      });
      continue;
    }
    if (s.id === "all" && !show) {
      out.push({
        ...s,
        placeholder: String(s.placeholder || "").replace(/,\s*or direct cost\b/i, ""),
      });
      continue;
    }
    if (s.id === "all" && show && label !== "Direct costs") {
      out.push({
        ...s,
        placeholder: String(s.placeholder || "").replace(/\bdirect cost\b/i, singular),
      });
      continue;
    }
    out.push(s);
  }
  return out;
}

/**
 * Resolves the default commission calculation basis for new rules/agreements.
 */
export function resolveDefaultCommissionBasis({ useContr = false, usePt = false, isWave10 = true } = {}) {
  if (!toBoolFlag_(isWave10)) return "pct_gross_margin";
  return toBoolFlag_(usePt) ? "pct_gross_margin" : "pct_fee_revenue";
}

/**
 * Builds the tailored commission basis options for a client's active direct
 * cost settings while always preserving `currentBasis` if already saved.
 *
 *   - No / No:   pct_fee_revenue, fixed_amount
 *   - No / Yes:  pct_gross_margin, pct_fee_revenue, fixed_amount
 *   - Yes / No:  pct_fee_revenue, pct_all_direct_margin ("minus contractor costs"), fixed_amount
 *   - Yes / Yes: pct_gross_margin, pct_fee_revenue, pct_all_direct_margin, fixed_amount
 */
export function getVisibleCommissionBasisOptions({
  useContr = false,
  usePt = false,
  isWave10 = true,
  isJobCosting = false,
  currentBasis = "",
} = {}) {
  const effWave10 = toBoolFlag_(isWave10);
  const effContr = toBoolFlag_(useContr);
  const effPt = toBoolFlag_(usePt);
  const onlyContr = Boolean(effWave10 && effContr && !effPt);
  const allDefs = {
    pct_fee_revenue: {
      value: "pct_fee_revenue",
      label: "Percentage of full revenue",
      shortButtonLabel: "Full revenue",
      netRuleSuffix: "fee",
    },
    pct_gross_margin: {
      value: "pct_gross_margin",
      label: "Percentage of revenue minus pass-through costs",
      shortButtonLabel: "Revenue minus pass-through costs",
      netRuleSuffix: "pass-through costs",
    },
    pct_all_direct_margin: {
      value: "pct_all_direct_margin",
      label: onlyContr
        ? "Percentage of revenue minus contractor costs"
        : "Percentage of revenue minus all direct costs",
      shortButtonLabel: onlyContr
        ? "Revenue minus contractor costs"
        : "Revenue minus all direct costs",
      netRuleSuffix: onlyContr ? "contr. costs" : "all direct costs",
    },
    fixed_amount: {
      value: "fixed_amount",
      label: "Fixed amount",
      shortButtonLabel: "Fixed amount",
      netRuleSuffix: "",
    },
  };

  let keys;
  if (!effWave10) {
    keys = ["pct_gross_margin", "pct_fee_revenue", "pct_all_direct_margin", "fixed_amount"];
  } else if (!effContr && !effPt) {
    keys = ["pct_fee_revenue", "fixed_amount"];
  } else if (!effContr && effPt) {
    keys = ["pct_gross_margin", "pct_fee_revenue", "fixed_amount"];
  } else if (effContr && !effPt) {
    keys = ["pct_fee_revenue", "pct_all_direct_margin", "fixed_amount"];
  } else {
    keys = ["pct_gross_margin", "pct_fee_revenue", "pct_all_direct_margin", "fixed_amount"];
  }

  const cur = String(currentBasis || "").trim();
  if (cur && allDefs[cur] && !keys.includes(cur)) {
    keys.push(cur);
  }
  return keys.map((k) => allDefs[k]);
}
