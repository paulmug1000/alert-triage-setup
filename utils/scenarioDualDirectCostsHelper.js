/**
 * ============================================================================
 * SCENARIO PLANNER DUAL DIRECT COSTS HELPER (utils/scenarioDualDirectCostsHelper.js)
 * ============================================================================
 * Pure, isomorphic (browser- and server-safe) helpers supporting Wave 10 dual
 * direct cost buckets inside Scenario Planning:
 *   - Direct contractor costs -> Outgoings!R9 -> Staff costs - delivery
 *     (under BOTH Revenue and Income focus)
 *   - Direct pass-through costs -> Performance!R30 (Revenue focus) or deducted
 *     above Income (Income focus)
 *
 * Strictly zero server-only imports and zero circular dependency on
 * `services/deepDiveHelper.js`.
 * ============================================================================
 */

import { parseLocaleNumberInput } from "./helpers.js";

function toYesBool_(val) {
  if (val === true) return true;
  if (val === false || val === null || val === undefined) return false;
  return /^(yes|true|1)$/i.test(String(val).trim());
}

function parseNum_(raw, thousandsSeparator = ",") {
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : 0;
  if (raw === null || raw === undefined || raw === "") return 0;
  const parsed = parseLocaleNumberInput(raw, thousandsSeparator);
  return Number.isFinite(parsed) ? parsed : 0;
}

function parsePctRatio_(raw) {
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw < 0) return 0;
    return raw > 10 ? raw / 100 : raw;
  }
  const s = String(raw || "").trim();
  if (!s) return 0;
  const hasPct = s.includes("%");
  const n = parseFloat(s.replace(/[^0-9.\-]/g, ""));
  if (!Number.isFinite(n) || n <= 0) return 0;
  return hasPct || n > 10 ? n / 100 : n;
}

/**
 * Normalizes a single financial year's manual scenario adjustment object so
 * pre-Wave-10 saved scenarios lacking `passthrough` (or any vector) hydrate safely.
 */
export function normalizeScenarioYearAdjs(val = null) {
  const src = val && typeof val === "object" ? val : {};
  const cleanVec = (arr) =>
    Array.from({ length: 12 }, (_, i) => {
      const n = Number(arr?.[i]);
      return Number.isFinite(n) ? n : 0;
    });
  return {
    nbChecked: Array.from({ length: 12 }, (_, i) => src.nbChecked?.[i] !== false),
    rev: cleanVec(src.rev),
    delStaff: cleanVec(src.delStaff),
    passthrough: cleanVec(src.passthrough),
    delExp: cleanVec(src.delExp),
    nonDelStaff: cleanVec(src.nonDelStaff),
    nonDelExp: cleanVec(src.nonDelExp),
  };
}

/**
 * Normalizes a saved `adjsByYear` map over default 12-month arrays.
 */
export function normalizeScenarioAdjsByYear(rawAdjsByYear = null) {
  const out = {};
  if (!rawAdjsByYear || typeof rawAdjsByYear !== "object" || Array.isArray(rawAdjsByYear)) {
    return out;
  }
  for (const [yk, val] of Object.entries(rawAdjsByYear)) {
    if (yk === "__proto__" || yk === "constructor" || yk === "prototype") continue;
    if (val && typeof val === "object") out[yk] = normalizeScenarioYearAdjs(val);
  }
  return out;
}

function hasNonZeroInArr_(arr) {
  if (!Array.isArray(arr)) return false;
  return arr.some((v) => Math.abs(Number(v) || 0) >= 0.001);
}

/**
 * Resolves the active Wave 10 dual direct cost flags and adjustment-row visibility
 * for Scenario Planning across `mutateFYDataForScenarios`, `computeScenarioCashRunway`,
 * `buildPerformanceExpansionNodes`, `buildDeepDiveData`, and `ScenariosView.jsx`.
 */
export function resolveScenarioDualFlags(cfg = {}, keyData = null, isRevModeOverride = undefined) {
  const isRevMode =
    typeof isRevModeOverride === "boolean"
      ? isRevModeOverride
      : String(
          cfg?.mode ||
            keyData?.mode ||
            keyData?.outgoingsMeta?.mode ||
            keyData?.nbtofind?.mode ||
            "Revenue"
        )
          .trim()
          .toLowerCase() !== "income";

  const rawW10 =
    cfg?.isDualDirectCostsV2 ??
    cfg?.wave10DirectCostsActive ??
    keyData?.isDualDirectCostsV2 ??
    keyData?.wave10DirectCostsActive ??
    keyData?.formOptions?.isDualDirectCostsV2 ??
    keyData?.customisation?.wave10DirectCostsActive;

  const explicitContr =
    cfg?.useDirectContractorCosts ??
    keyData?.useDirectContractorCosts ??
    keyData?.formOptions?.useDirectContractorCosts ??
    keyData?.customisation?.useDirectContractorCosts;

  const explicitPt =
    cfg?.useDirectPassthroughCosts ??
    keyData?.useDirectPassthroughCosts ??
    keyData?.formOptions?.useDirectPassthroughCosts ??
    keyData?.customisation?.useDirectPassthroughCosts;

  const isWave10 =
    rawW10 !== undefined
      ? Boolean(rawW10)
      : explicitContr !== undefined || explicitPt !== undefined;

  const rawJobCostingPct =
    cfg?.jobCostingPct ??
    keyData?.jobCostingPct ??
    keyData?.formOptions?.jobCostingPct ??
    keyData?.customisation?.jobCostingPct ??
    0;
  const jobCostingPct = Math.max(0, parsePctRatio_(rawJobCostingPct));

  let useContr = false;
  let usePt = false;
  if (isWave10) {
    useContr = toYesBool_(explicitContr) || jobCostingPct > 0;
    usePt = !isRevMode ? true : toYesBool_(explicitPt);
  } else {
    const rawDcMode = String(
      cfg?.directCostsMode ||
        keyData?.outgoingsMeta?.directCostsMode ||
        keyData?.directCostsMode ||
        keyData?.nbtofind?.directCostsMode ||
        "Contractors"
    ).trim();
    const isPtLegacy = !isRevMode || rawDcMode === "Pass-through";
    useContr = !isPtLegacy;
    usePt = isPtLegacy;
  }

  const hasSavedPassthroughAdj =
    hasNonZeroInArr_(cfg?.adjs?.passthrough) ||
    (Array.isArray(cfg?.recurringAdjustments) &&
      cfg.recurringAdjustments.some((r) => r && r.category === "passthrough"));

  const showAddlPassthroughRow = Boolean((isRevMode && usePt) || hasSavedPassthroughAdj);

  return {
    isWave10,
    isRevMode,
    useContr,
    usePt,
    hasBoth: Boolean(useContr && usePt),
    jobCostingPct,
    showAddlPassthroughRow,
  };
}

/**
 * Resolves `{ totalDc, contrDc, ptDc }` for a job matching
 * `services/calcEngine/directCostsV2Helpers.js#resolveJobDualDirectCostsV2` 100% verbatim.
 */
export function resolveJobDualCostTotals(job, { thousandsSeparator = ",", flags = null } = {}) {
  if (!job || typeof job !== "object") {
    return { totalDc: 0, contrDc: 0, ptDc: 0 };
  }
  const pm = (v) => parseNum_(v, thousandsSeparator);
  const rev = pm(job.totalAmount ?? job.totalRev ?? job.revenue ?? job.revNum);
  const rawTotalDc = pm(job.totalDC ?? job.directCosts ?? job.dcNum);
  const isJobV10 = Boolean(job.isDualDirectCostsV2 || flags?.isWave10);

  if (!isJobV10 && !job.isJobCosting) {
    if (flags && !flags.useContr && flags.usePt) {
      return { totalDc: rawTotalDc, contrDc: 0, ptDc: rawTotalDc };
    }
    return { totalDc: rawTotalDc, contrDc: rawTotalDc, ptDc: 0 };
  }

  const useContr =
    job.useDirectContractorCosts !== undefined
      ? toYesBool_(job.useDirectContractorCosts)
      : flags
        ? flags.useContr
        : true;
  const usePt =
    job.useDirectPassthroughCosts !== undefined
      ? toYesBool_(job.useDirectPassthroughCosts)
      : flags
        ? flags.usePt
        : true;
  const pct = Math.max(0, Number(job.jobCostingPct ?? flags?.jobCostingPct ?? 0) || 0);
  const optOut = Boolean(job.jobCostingOptOut || job.job_costing_opt_out);

  const hasExtRaw =
    (job.externalCosts !== undefined && job.externalCosts !== null && String(job.externalCosts).trim() !== "") ||
    (job.jc_external_costs !== undefined && job.jc_external_costs !== null && String(job.jc_external_costs).trim() !== "");
  const hasContrRaw =
    (job.contractorCosts !== undefined && job.contractorCosts !== null && String(job.contractorCosts).trim() !== "") ||
    (job.jc_contractor_costs !== undefined && job.jc_contractor_costs !== null && String(job.jc_contractor_costs).trim() !== "");

  let ptDc = hasExtRaw
    ? pm(
        job.externalCosts !== undefined && job.externalCosts !== null && String(job.externalCosts).trim() !== ""
          ? job.externalCosts
          : job.jc_external_costs
      )
    : 0;
  let contrDc = 0;
  if (hasContrRaw) {
    contrDc = pm(
      job.contractorCosts !== undefined && job.contractorCosts !== null && String(job.contractorCosts).trim() !== ""
        ? job.contractorCosts
        : job.jc_contractor_costs
    );
  } else if (isJobV10 && useContr && pct > 0 && !optOut) {
    contrDc = Math.round(Math.max(0, rev - Math.max(0, ptDc)) * pct * 100) / 100;
  }

  if (!hasContrRaw && !hasExtRaw && contrDc === 0 && ptDc === 0 && rawTotalDc !== 0 && !optOut) {
    if (useContr || !usePt) contrDc = rawTotalDc;
    else ptDc = rawTotalDc;
  }

  return { totalDc: contrDc + ptDc, contrDc, ptDc };
}

/**
 * Filters a job's `directExpenses` list down to the requested cost bucket.
 * Preserves legacy untagged expenses for single-bucket jobs.
 */
export function filterJobExpensesForBucket(directExpenses, bucket = "all", defaultUntaggedBucket = "contractor") {
  if (!Array.isArray(directExpenses) || directExpenses.length === 0 || bucket === "all") {
    return Array.isArray(directExpenses) ? directExpenses : [];
  }
  const hasAnyTag = directExpenses.some((e) =>
    Boolean(String(e?.costCategory || e?.cost_category || "").trim())
  );
  if (!hasAnyTag) {
    return bucket === defaultUntaggedBucket ? directExpenses : [];
  }
  if (bucket === "passthrough") {
    return directExpenses.filter(
      (e) => String(e?.costCategory || e?.cost_category || "").trim().toLowerCase() === "passthrough"
    );
  }
  return directExpenses.filter(
    (e) => String(e?.costCategory || e?.cost_category || "").trim().toLowerCase() !== "passthrough"
  );
}

/**
 * Resolves monthly `NB to find` direct costs split between contractor and
 * pass-through buckets using explicit split arrays when present, or proportional
 * percentage fallback otherwise.
 */
export function resolveNbMonthlyDualDirectCosts(
  nbtofind,
  yearNum1Based,
  mIdx,
  flags,
  thousandsSeparator = ","
) {
  const pm = (v) => parseNum_(v, thousandsSeparator);
  const yKey = `y${yearNum1Based}`;
  const cArr = nbtofind?.contractorDirectCosts?.[yearNum1Based] || nbtofind?.contractorDirectCosts?.[yKey];
  const pArr = nbtofind?.passthroughDirectCosts?.[yearNum1Based] || nbtofind?.passthroughDirectCosts?.[yKey];
  if (
    (Array.isArray(cArr) && cArr.length > mIdx) ||
    (Array.isArray(pArr) && pArr.length > mIdx)
  ) {
    const contrNbDc = Array.isArray(cArr) ? pm(cArr[mIdx] || 0) : 0;
    const ptNbDc = Array.isArray(pArr) ? pm(pArr[mIdx] || 0) : 0;
    return { totalNbDc: contrNbDc + ptNbDc, contrNbDc, ptNbDc };
  }

  const dcArr = nbtofind?.directCosts?.[yearNum1Based] || nbtofind?.directCosts?.[yKey] || [];
  const totalNbDc = pm(dcArr[mIdx] || 0);
  if (Math.abs(totalNbDc) < 0.001) {
    return { totalNbDc: 0, contrNbDc: 0, ptNbDc: 0 };
  }

  const rawContrPct = parsePctRatio_(nbtofind?.directContractorCostsPct);
  const rawPtPct = parsePctRatio_(nbtofind?.directPassthroughCostsPct);
  const cPct = flags?.useContr ? rawContrPct : 0;
  const pPct = flags?.usePt ? rawPtPct : 0;
  if (cPct + pPct > 0) {
    const contrNbDc = totalNbDc * (cPct / (cPct + pPct));
    return { totalNbDc, contrNbDc, ptNbDc: totalNbDc - contrNbDc };
  }

  if (flags?.usePt && !flags?.useContr) {
    return { totalNbDc, contrNbDc: 0, ptNbDc: totalNbDc };
  }
  if (flags?.useContr && !flags?.usePt) {
    return { totalNbDc, contrNbDc: totalNbDc, ptNbDc: 0 };
  }
  if (flags && !flags.isRevMode) {
    return { totalNbDc, contrNbDc: 0, ptNbDc: totalNbDc };
  }
  return { totalNbDc, contrNbDc: totalNbDc, ptNbDc: 0 };
}

/**
 * Builds the ordered manual adjustment rows rendered beneath the Scenario P&L table.
 * @param {object} [opts]
 * @param {boolean} [opts.isIncomeMode]
 * @param {boolean} [opts.isNoGrossProfitMode]
 * @param {boolean} [opts.isSenior]
 * @param {boolean} [opts.showAddlPassthroughRow]
 * @param {Record<string, any>} [opts.manualAdjs]
 */
export function buildScenarioManualAdjRows({
  isIncomeMode = false,
  isNoGrossProfitMode = false,
  isSenior = false,
  showAddlPassthroughRow = false,
  manualAdjs = {},
} = {}) {
  const hasDelManual =
    hasNonZeroInArr_(manualAdjs?.delStaff) ||
    hasNonZeroInArr_(manualAdjs?.delExp) ||
    hasNonZeroInArr_(manualAdjs?.passthrough);
  const useCompactNoGpRows = isNoGrossProfitMode && !hasDelManual;
  const rows = useCompactNoGpRows
    ? [
        { key: "rev", label: isIncomeMode ? "Addl. income" : "Addl. revenue" },
        ...(!isSenior ? [{ key: "nonDelStaff", label: "Addl. staff costs" }] : []),
        ...(showAddlPassthroughRow ? [{ key: "passthrough", label: "Addl. pass-through costs" }] : []),
        { key: "nonDelExp", label: "Addl. other expenses" },
      ]
    : [
        { key: "rev", label: isIncomeMode ? "Addl. income" : "Addl. revenue" },
        ...(!isSenior ? [{ key: "delStaff", label: "Addl. delivery staff costs" }] : []),
        ...(showAddlPassthroughRow ? [{ key: "passthrough", label: "Addl. pass-through costs" }] : []),
        { key: "delExp", label: "Addl. delivery expenses" },
        ...(!isSenior ? [{ key: "nonDelStaff", label: "Addl. non-delivery staff costs" }] : []),
        { key: "nonDelExp", label: "Addl. non-delivery expenses" },
      ];
  return rows.map((r, idx) => ({ ...r, hasBottomBorder: idx < rows.length - 1 }));
}

/**
 * Builds the hover tooltip breakdown shown on `Yes / Yes` Scenario pipeline deals.
 */
export function formatScenarioJobDualTooltip(job, formatMoneyFn, thousandsSeparator = ",", hasBoth = false, flags = null) {
  if (!hasBoth || !job || typeof formatMoneyFn !== "function") return undefined;
  const { contrDc, ptDc } = resolveJobDualCostTotals(job, { thousandsSeparator, flags });
  return `Contractor costs: ${formatMoneyFn(contrDc, 2)} · Pass-through costs: ${formatMoneyFn(ptDc, 2)}`;
}
