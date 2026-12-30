/**
 * ============================================================================
 * PURE CORPORATION TAX & BELOW-OPERATING-PROFIT ENGINE (utils/corpTaxCalcHelper.js)
 * ============================================================================
 * Client- & server-safe pure helpers shared across:
 *   - Live Performance (`metricSeriesService.js`, `portalDataService.js`, `MonthView`, `PerformanceYTDView`, `PerformanceFYView`)
 *   - Scenario Planner (`deepDiveHelper.js`, `ScenariosView`)
 *   - Budget (`outgoingsCalc.js`, `BudgetView.jsx` PMA, `portal/BudgetView.jsx`, `portal/BudgetVarianceView.jsx`)
 *   - PMA Taxes (`taxBillsService.js`, `vatService.js`, `VATView.jsx`)
 *
 * Strictly zero server-only imports.
 * ============================================================================
 */

const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const ISO_YM_RE = /^\d{4}-\d{2}$/;

function round2_(val) {
  const n = Number(val);
  if (!Number.isFinite(n)) return 0;
  const r = Math.round(n * 100) / 100;
  return Object.is(r, -0) || Math.abs(r) < 0.005 ? 0 : r;
}

function toNum_(val) {
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  if (val === null || val === undefined || val === "") return 0;
  const raw = String(val).trim();
  if (!raw) return 0;
  const isParenNeg = raw.startsWith("(") && raw.endsWith(")");
  let cleaned = raw.replace(/[£$€,\s()]/g, "");
  if (!cleaned || cleaned === "-") return 0;
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

function normalizeArr12_(arr) {
  const out = new Array(12).fill(0);
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < Math.min(12, arr.length); i++) {
    out[i] = round2_(toNum_(arr[i]));
  }
  return out;
}

function normalizeStatuses12_(arr, isBudget = false) {
  const out = new Array(12).fill(isBudget ? "Budget" : "Forecast");
  if (!Array.isArray(arr)) return out;
  for (let i = 0; i < Math.min(12, arr.length); i++) {
    const raw = String(arr[i] ?? "").trim();
    if (raw) out[i] = raw;
  }
  return out;
}

function sum12_(arr) {
  let acc = 0;
  for (let i = 0; i < 12; i++) acc += Number(arr?.[i]) || 0;
  return round2_(acc);
}

export function calcSignedMarginValue(profit, revenue) {
  const p = Number(profit) || 0;
  const r = Number(revenue) || 0;
  if (Math.abs(r) < 0.005) return 0;
  const raw = (p / r) * (p < 0 && r < 0 ? -1 : 1);
  return Number.isFinite(raw) ? raw : 0;
}

/**
 * Computes annual UK Corporation Tax (19% small profits rate, 26.5% marginal relief band,
 * 25% main rate), dividing £50k / £250k thresholds by `1 + associatedCompaniesCount`.
 */
export function computeUkCorporationTaxAnnual(taxableProfit, { associatedCompaniesCount = 0 } = {}) {
  const assoc = Math.max(0, Math.min(50, Math.floor(Number(associatedCompaniesCount) || 0)));
  const divisor = 1 + assoc;
  const lowerLimit = 50000 / divisor;
  const upperLimit = 250000 / divisor;
  const p = Number(taxableProfit) || 0;

  if (!Number.isFinite(p) || p <= 0) {
    return {
      tax: 0,
      effectiveRate: 0,
      band: "loss_or_zero",
      lowerLimit,
      upperLimit,
      associatedCompaniesCount: assoc,
    };
  }

  let tax = 0;
  let band = "small_profits";
  if (p <= lowerLimit) {
    tax = p * 0.19;
    band = "small_profits";
  } else if (p >= upperLimit) {
    tax = p * 0.25;
    band = "main_rate";
  } else {
    tax = p * 0.25 - ((upperLimit - p) * 3) / 200;
    band = "marginal_relief";
  }

  const roundedTax = round2_(tax);
  return {
    tax: roundedTax,
    effectiveRate: tax / p,
    band,
    lowerLimit,
    upperLimit,
    associatedCompaniesCount: assoc,
  };
}

/**
 * Normalizes `tenant_key_info.key_info_extra.corpTaxConfig` safely.
 */
export function normalizeCorpTaxConfig(raw) {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {};
  const rawAssoc = Number(src.associatedCompaniesCount ?? src.associatedCompanies ?? 0);
  const associatedCompaniesCount = Number.isFinite(rawAssoc)
    ? Math.max(0, Math.min(50, Math.floor(rawAssoc)))
    : 0;

  const byFy = Object.create(null);
  const rawByFy = src.byFy && typeof src.byFy === "object" && !Array.isArray(src.byFy) ? src.byFy : {};
  for (const [key, val] of Object.entries(rawByFy)) {
    const cleanKey = String(key || "").trim();
    if (!cleanKey || PROTOTYPE_KEYS.has(cleanKey) || cleanKey.length > 32) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const rawMode = String(val.rateMode || "auto_uk").trim().toLowerCase();
    const rateMode = rawMode === "manual" ? "manual" : "auto_uk";
    const parsedPct =
      val.manualRatePct === null || val.manualRatePct === undefined || val.manualRatePct === ""
        ? null
        : Number(val.manualRatePct);
    const manualRatePct =
      rateMode === "manual" && Number.isFinite(parsedPct)
        ? round2_(Math.max(0, Math.min(100, parsedPct)))
        : null;
    byFy[cleanKey] = {
      rateMode: manualRatePct !== null ? "manual" : "auto_uk",
      manualRatePct,
    };
  }

  return {
    associatedCompaniesCount,
    byFy,
  };
}

/**
 * Resolves the active Corporation Tax configuration entry for a given FY.
 */
export function resolveFyCorpTaxSetting(config, { fyStartYm = "", fyId = "" } = {}) {
  const norm = normalizeCorpTaxConfig(config);
  const cleanYm = String(fyStartYm || "").trim();
  const cleanId = String(fyId || "").trim().toLowerCase();
  const hit =
    (cleanYm && !PROTOTYPE_KEYS.has(cleanYm) && norm.byFy[cleanYm]) ||
    (cleanId && !PROTOTYPE_KEYS.has(cleanId) && norm.byFy[cleanId]) ||
    null;
  return {
    associatedCompaniesCount: norm.associatedCompaniesCount,
    rateMode: hit?.rateMode || "auto_uk",
    manualRatePct: hit?.rateMode === "manual" && Number.isFinite(hit.manualRatePct) ? hit.manualRatePct : null,
  };
}

/**
 * Normalizes `pulse_nb_to_find.budget_rollups.nonOperatingByFy` safely.
 */
export function normalizeBudgetNonOperatingByFy(raw) {
  const out = Object.create(null);
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [key, val] of Object.entries(raw)) {
    const cleanKey = String(key || "").trim();
    if (!ISO_YM_RE.test(cleanKey) || PROTOTYPE_KEYS.has(cleanKey)) continue;
    if (!val || typeof val !== "object" || Array.isArray(val)) continue;
    const nonOpIncomeMonths = normalizeArr12_(val.nonOpIncomeMonths);
    const nonOpExpenseMonths = normalizeArr12_(val.nonOpExpenseMonths);
    const hasValues =
      nonOpIncomeMonths.some((v) => Math.abs(v) >= 0.005) ||
      nonOpExpenseMonths.some((v) => Math.abs(v) >= 0.005);
    const enabled = Boolean(val.enabled || hasValues);
    out[cleanKey] = {
      enabled,
      nonOpIncomeMonths,
      nonOpExpenseMonths,
      incomeLabel: String(val.incomeLabel || "Non-operating income").trim().slice(0, 80) || "Non-operating income",
      expenseLabel: String(val.expenseLabel || "Non-operating expenses").trim().slice(0, 80) || "Non-operating expenses",
    };
  }
  return out;
}

export function formatRateBasisLabel(rateBasis) {
  switch (String(rateBasis || "")) {
    case "manual":
      return "Manual rate override";
    case "actual_full_year":
      return "Auto UK marginal relief (full year actuals)";
    case "annualised_ytd":
      return "Auto UK marginal relief (annualised YTD)";
    case "full_year_forecast":
      return "Auto UK marginal relief (full year forecast)";
    case "prior_fy_rate":
      return "Auto UK marginal relief (prior FY rate)";
    case "budget_full_year":
      return "Auto UK marginal relief (budget full year)";
    default:
      return "Loss or zero taxable profit";
  }
}

/**
 * Computes the complete "Below operating profit" model for one 12-month FY block.
 */
export function computeFyBelowOperatingProfit({
  fyStartYm = "",
  fyEndYm = "",
  fyId = "",
  isBudget = false,
  revenueMonths = [],
  operatingProfitMonths = [],
  dividendsAsSalaryMonths = [],
  nonOpIncomeMonths = [],
  nonOpExpenseMonths = [],
  monthStatuses = [],
  corpTaxConfig = null,
  priorFyEffectiveRate = 0,
  confirmedActualBill = null,
} = {}) {
  const rev = normalizeArr12_(revenueMonths);
  const op = normalizeArr12_(operatingProfitMonths);
  const div = normalizeArr12_(dividendsAsSalaryMonths);
  const nonOpInc = normalizeArr12_(nonOpIncomeMonths);
  const nonOpExp = normalizeArr12_(nonOpExpenseMonths);
  const statuses = normalizeStatuses12_(monthStatuses, isBudget);

  const normCfg = normalizeCorpTaxConfig(corpTaxConfig);
  const fySetting = resolveFyCorpTaxSetting(normCfg, { fyStartYm, fyId });

  const taxableProfitMonths = new Array(12).fill(0);
  const actualIndices = [];
  for (let m = 0; m < 12; m++) {
    taxableProfitMonths[m] = round2_(op[m] + div[m] + nonOpInc[m] - nonOpExp[m]);
    if (!isBudget && String(statuses[m] || "").trim().toLowerCase() === "actual") {
      actualIndices.push(m);
    }
  }

  const fullTaxableTotal = sum12_(taxableProfitMonths);
  let ytdTaxable = 0;
  for (const idx of actualIndices) ytdTaxable += taxableProfitMonths[idx];
  ytdTaxable = round2_(ytdTaxable);

  let effectiveRate = 0;
  let rateBasis = "loss_or_zero";
  let anchorTaxableProfit = fullTaxableTotal;
  let ukBand = "loss_or_zero";
  let exactAnnualUkTax = null;

  if (fySetting.rateMode === "manual" && Number.isFinite(fySetting.manualRatePct)) {
    effectiveRate = Math.max(0, Math.min(100, fySetting.manualRatePct)) / 100;
    rateBasis = "manual";
    if (fullTaxableTotal > 0) {
      ukBand = "manual";
    }
  } else if (isBudget || actualIndices.length === 12) {
    anchorTaxableProfit = fullTaxableTotal;
    const uk = computeUkCorporationTaxAnnual(fullTaxableTotal, {
      associatedCompaniesCount: fySetting.associatedCompaniesCount,
    });
    effectiveRate = uk.effectiveRate;
    ukBand = uk.band;
    exactAnnualUkTax = uk.tax;
    rateBasis = isBudget
      ? uk.tax > 0
        ? "budget_full_year"
        : "loss_or_zero"
      : uk.tax > 0
        ? "actual_full_year"
        : "loss_or_zero";
  } else if (actualIndices.length >= 1) {
    const annYtdTaxable = ytdTaxable * (12 / actualIndices.length);
    anchorTaxableProfit = round2_(Math.max(annYtdTaxable, fullTaxableTotal));
    const uk = computeUkCorporationTaxAnnual(anchorTaxableProfit, {
      associatedCompaniesCount: fySetting.associatedCompaniesCount,
    });
    effectiveRate = uk.effectiveRate;
    ukBand = uk.band;
    rateBasis =
      uk.effectiveRate <= 0
        ? "loss_or_zero"
        : fullTaxableTotal > annYtdTaxable
          ? "full_year_forecast"
          : "annualised_ytd";
  } else {
    anchorTaxableProfit = fullTaxableTotal;
    const uk = computeUkCorporationTaxAnnual(fullTaxableTotal, {
      associatedCompaniesCount: fySetting.associatedCompaniesCount,
    });
    const priorRate = Math.max(0, Number(priorFyEffectiveRate) || 0);
    if (uk.effectiveRate >= priorRate && uk.effectiveRate > 0) {
      effectiveRate = uk.effectiveRate;
      ukBand = uk.band;
      exactAnnualUkTax = uk.tax;
      rateBasis = "full_year_forecast";
    } else if (priorRate > 0) {
      effectiveRate = priorRate;
      ukBand = "prior_fy_rate";
      rateBasis = "prior_fy_rate";
    } else {
      effectiveRate = 0;
      ukBand = "loss_or_zero";
      rateBasis = "loss_or_zero";
    }
  }

  const modelledTaxMonths = new Array(12).fill(0);
  const applyPennyReconcile = (monthsArr, weightsArr, targetSum) => {
    let cur = 0;
    let bestIdx = 0;
    let bestMag = -1;
    for (let m = 0; m < 12; m++) {
      cur += monthsArr[m];
      const mag = Math.abs(weightsArr[m]);
      if (mag > bestMag) {
        bestMag = mag;
        bestIdx = m;
      }
    }
    const diff = round2_(targetSum - cur);
    if (Math.abs(diff) >= 0.005) {
      monthsArr[bestIdx] = round2_(monthsArr[bestIdx] + diff);
    }
  };

  if (effectiveRate > 0) {
    if (isBudget || actualIndices.length === 12) {
      if (fullTaxableTotal > 0 || fySetting.rateMode === "manual") {
        for (let m = 0; m < 12; m++) {
          modelledTaxMonths[m] = round2_(taxableProfitMonths[m] * effectiveRate);
        }
        if (exactAnnualUkTax !== null && fullTaxableTotal > 0) {
          applyPennyReconcile(modelledTaxMonths, taxableProfitMonths, exactAnnualUkTax);
        }
      }
    } else {
      for (let m = 0; m < 12; m++) {
        const isAct = String(statuses[m] || "").trim().toLowerCase() === "actual";
        if (isAct) {
          modelledTaxMonths[m] =
            ytdTaxable <= 0 ? 0 : round2_(taxableProfitMonths[m] * effectiveRate);
        } else {
          // £0 floor on loss-making open forecast months so unbooked months never create fake tax credits
          modelledTaxMonths[m] = round2_(Math.max(0, taxableProfitMonths[m]) * effectiveRate);
        }
      }
    }
  }

  const modelledTaxTotal = sum12_(modelledTaxMonths);

  const hasActualBill = Boolean(
    !isBudget &&
      confirmedActualBill &&
      confirmedActualBill.actualAmount !== null &&
      confirmedActualBill.actualAmount !== undefined &&
      Number.isFinite(Number(confirmedActualBill.actualAmount))
  );
  const actualTaxTotal = hasActualBill ? round2_(Number(confirmedActualBill.actualAmount)) : null;
  const actualTaxMonths = hasActualBill ? new Array(12).fill(0) : null;

  if (hasActualBill && actualTaxMonths) {
    const posWeights = taxableProfitMonths.map((p) => (p > 0 ? p : 0));
    const posSum = posWeights.reduce((acc, v) => acc + v, 0);
    let allocated = 0;
    let bestIdx = 11;
    let bestW = -1;
    for (let m = 0; m < 12; m++) {
      const w = posSum > 0.005 ? posWeights[m] / posSum : 1 / 12;
      if (w >= bestW) {
        bestW = w;
        bestIdx = m;
      }
      const amt = round2_(actualTaxTotal * w);
      actualTaxMonths[m] = amt;
      allocated += amt;
    }
    const residual = round2_(actualTaxTotal - allocated);
    if (Math.abs(residual) >= 0.005) {
      actualTaxMonths[bestIdx] = round2_(actualTaxMonths[bestIdx] + residual);
    }
  }

  const effectiveTaxMonths = hasActualBill && actualTaxMonths ? actualTaxMonths : modelledTaxMonths;
  const effectiveTaxTotal = hasActualBill && actualTaxTotal !== null ? actualTaxTotal : modelledTaxTotal;

  const postTaxProfitMonths = new Array(12).fill(0);
  const postTaxProfitPctMonths = new Array(12).fill(0);
  for (let m = 0; m < 12; m++) {
    const net = round2_(op[m] + nonOpInc[m] - nonOpExp[m] - effectiveTaxMonths[m]);
    postTaxProfitMonths[m] = net;
    postTaxProfitPctMonths[m] = calcSignedMarginValue(net, rev[m]);
  }

  const revenueTotal = sum12_(rev);
  const operatingProfitTotal = sum12_(op);
  const dividendsAsSalaryTotal = sum12_(div);
  const nonOpIncomeTotal = sum12_(nonOpInc);
  const nonOpExpenseTotal = sum12_(nonOpExp);
  const taxableProfitTotal = sum12_(taxableProfitMonths);
  const postTaxProfitTotal = sum12_(postTaxProfitMonths);
  const postTaxProfitPctTotal = calcSignedMarginValue(postTaxProfitTotal, revenueTotal);

  const hasNonOpIncome =
    Math.abs(nonOpIncomeTotal) >= 0.005 || nonOpInc.some((v) => Math.abs(v) >= 0.005);
  const hasNonOpExpense =
    Math.abs(nonOpExpenseTotal) >= 0.005 || nonOpExp.some((v) => Math.abs(v) >= 0.005);
  const hasDividendAdjustment =
    Math.abs(dividendsAsSalaryTotal) >= 0.005 || div.some((v) => Math.abs(v) >= 0.005);

  return {
    fyStartYm: String(fyStartYm || ""),
    fyEndYm: String(fyEndYm || ""),
    fyId: String(fyId || ""),
    isBudget: Boolean(isBudget),
    revenueMonths: rev,
    operatingProfitMonths: op,
    operatingProfitTotal,
    nonOpIncomeMonths: nonOpInc,
    nonOpIncomeTotal,
    nonOpExpenseMonths: nonOpExp,
    nonOpExpenseTotal,
    hasNonOpIncome,
    hasNonOpExpense,
    dividendsAsSalaryMonths: div,
    dividendsAsSalaryTotal,
    hasDividendAdjustment,
    dividendsRedacted: false,
    taxableProfitMonths,
    taxableProfitTotal,
    anchorTaxableProfit,
    effectiveRate,
    effectiveRatePct: round2_(effectiveRate * 100),
    rateBasis,
    rateMode: fySetting.rateMode,
    manualRatePct: fySetting.manualRatePct,
    associatedCompaniesCount: fySetting.associatedCompaniesCount,
    ukBand,
    priorFyEffectiveRate: Math.max(0, Number(priorFyEffectiveRate) || 0),
    actualMonthsCount: actualIndices.length,
    monthStatuses: statuses,
    modelledTaxMonths,
    modelledTaxTotal,
    hasActualBill,
    actualBill: hasActualBill
      ? {
          actualAmount: actualTaxTotal,
          status: String(confirmedActualBill.status || "confirmed"),
          reference: String(confirmedActualBill.reference || ""),
          periodKey: String(confirmedActualBill.periodKey || ""),
        }
      : null,
    actualTaxMonths,
    actualTaxTotal,
    effectiveTaxMonths,
    effectiveTaxTotal,
    postTaxProfitMonths,
    postTaxProfitTotal,
    postTaxProfitPctMonths,
    postTaxProfitPctTotal,
    corpTaxConfig: normCfg,
  };
}

/**
 * Evaluates multiple sequential FYs in order, propagating positive Live FY effective
 * tax rates forward as a prior-FY floor for unbooked future FYs without actual months.
 */
export function computeMultiYearBelowOperatingProfit({
  yearsInput = [],
  corpTaxConfig = null,
  isBudget = false,
} = {}) {
  const normCfg = normalizeCorpTaxConfig(corpTaxConfig);
  const results = [];
  let lastPositiveActiveRate = 0;

  for (const yr of yearsInput || []) {
    if (!yr) {
      results.push(null);
      continue;
    }
    const res = computeFyBelowOperatingProfit({
      ...yr,
      isBudget,
      corpTaxConfig: normCfg,
      priorFyEffectiveRate: isBudget || yr.isYear0 ? 0 : lastPositiveActiveRate,
    });
    results.push(res);
    if (!isBudget && !yr.isYear0 && res.effectiveRate > 0) {
      lastPositiveActiveRate = res.effectiveRate;
    }
  }
  return results;
}

/**
 * Cache-safe clone & redaction for Senior (Restricted) users: keeps Corporation tax and
 * Post-tax profit visible while removing `dividendsAsSalary*` and `taxableProfit*` so
 * director dividend amounts cannot be deduced by subtraction.
 */
export function redactBelowOperatingProfitForRestrictedUser(bop) {
  if (!bop || typeof bop !== "object") return bop;
  const hideTaxable = Boolean(bop.hasDividendAdjustment || bop.dividendsRedacted);
  return {
    ...bop,
    dividendsRedacted: hideTaxable,
    dividendsAsSalaryMonths: Array.isArray(bop.dividendsAsSalaryMonths) ? null : bop.dividendsAsSalaryMonths,
    dividendsAsSalaryTotal: bop.dividendsAsSalaryTotal !== undefined ? null : undefined,
    ...(Object.prototype.hasOwnProperty.call(bop, "dividendsAsSalary") ? { dividendsAsSalary: null } : {}),
    ...(hideTaxable
      ? {
          taxableProfitMonths: Array.isArray(bop.taxableProfitMonths) ? null : bop.taxableProfitMonths,
          taxableProfitTotal: null,
          anchorTaxableProfit: null,
          ...(Object.prototype.hasOwnProperty.call(bop, "taxableProfit") ? { taxableProfit: null } : {}),
        }
      : {}),
  };
}

/**
 * Extracts a single-month snapshot from a 12-month FY `belowOperatingProfit` object
 * for the Month Summary card (`MonthView.jsx`).
 */
export function buildMonthBelowOperatingProfitSnapshot(fyBop, monthIdx) {
  if (!fyBop || typeof fyBop !== "object" || !Number.isInteger(monthIdx) || monthIdx < 0 || monthIdx > 11) {
    return null;
  }
  const hasDiv = Boolean(fyBop.hasDividendAdjustment || fyBop.dividendsRedacted);
  const dividendsRedacted = Boolean(fyBop.dividendsRedacted || !Array.isArray(fyBop.dividendsAsSalaryMonths));
  return {
    fyStartYm: fyBop.fyStartYm || "",
    fyEndYm: fyBop.fyEndYm || "",
    fyId: fyBop.fyId || "",
    monthIdx,
    monthStatus: fyBop.monthStatuses?.[monthIdx] || "Forecast",
    revenue: Number(fyBop.revenueMonths?.[monthIdx]) || 0,
    operatingProfit: Number(fyBop.operatingProfitMonths?.[monthIdx]) || 0,
    nonOpIncome: Number(fyBop.nonOpIncomeMonths?.[monthIdx]) || 0,
    nonOpExpense: Number(fyBop.nonOpExpenseMonths?.[monthIdx]) || 0,
    hasNonOpIncome: Boolean(fyBop.hasNonOpIncome || Math.abs(Number(fyBop.nonOpIncomeMonths?.[monthIdx]) || 0) >= 0.005),
    hasNonOpExpense: Boolean(fyBop.hasNonOpExpense || Math.abs(Number(fyBop.nonOpExpenseMonths?.[monthIdx]) || 0) >= 0.005),
    hasDividendAdjustment: hasDiv,
    dividendsRedacted,
    dividendsAsSalary: !dividendsRedacted && Array.isArray(fyBop.dividendsAsSalaryMonths)
      ? Number(fyBop.dividendsAsSalaryMonths[monthIdx]) || 0
      : null,
    taxableProfit: !dividendsRedacted && Array.isArray(fyBop.taxableProfitMonths)
      ? Number(fyBop.taxableProfitMonths[monthIdx]) || 0
      : null,
    effectiveRate: Number(fyBop.effectiveRate) || 0,
    effectiveRatePct: Number(fyBop.effectiveRatePct) || 0,
    rateBasis: fyBop.rateBasis || "loss_or_zero",
    rateMode: fyBop.rateMode || "auto_uk",
    associatedCompaniesCount: Number(fyBop.associatedCompaniesCount) || 0,
    modelledTax: Number(fyBop.modelledTaxMonths?.[monthIdx]) || 0,
    hasActualBill: Boolean(fyBop.hasActualBill),
    actualBill: fyBop.actualBill || null,
    actualTax: fyBop.hasActualBill && Array.isArray(fyBop.actualTaxMonths)
      ? Number(fyBop.actualTaxMonths[monthIdx]) || 0
      : null,
    effectiveTax: Number(fyBop.effectiveTaxMonths?.[monthIdx]) || 0,
    postTaxProfit: Number(fyBop.postTaxProfitMonths?.[monthIdx]) || 0,
    postTaxProfitPct: Number(fyBop.postTaxProfitPctMonths?.[monthIdx]) || 0,
  };
}

/**
 * Recomputes Scenario `belowOperatingProfit` live whenever pipeline/slider mutations
 * alter monthly revenue or operating profit, safely respecting Senior (Restricted) redaction.
 */
export function recomputeScenarioBelowOperatingProfit(
  baseBop,
  { revenueMonths = [], operatingProfitMonths = [], monthStatuses = null, priorFyEffectiveRate = undefined } = {}
) {
  if (!baseBop || typeof baseBop !== "object") return null;
  const rev = normalizeArr12_(revenueMonths);
  const op = normalizeArr12_(operatingProfitMonths);
  const statuses = Array.isArray(monthStatuses) && monthStatuses.length >= 12
    ? normalizeStatuses12_(monthStatuses, Boolean(baseBop.isBudget))
    : normalizeStatuses12_(baseBop.monthStatuses, Boolean(baseBop.isBudget));
  const resolvedPriorRate =
    priorFyEffectiveRate !== undefined && priorFyEffectiveRate !== null
      ? Math.max(0, Number(priorFyEffectiveRate) || 0)
      : Math.max(0, Number(baseBop.priorFyEffectiveRate) || 0);

  if (!baseBop.dividendsRedacted && Array.isArray(baseBop.dividendsAsSalaryMonths)) {
    return computeFyBelowOperatingProfit({
      fyStartYm: baseBop.fyStartYm,
      fyEndYm: baseBop.fyEndYm,
      fyId: baseBop.fyId,
      isBudget: Boolean(baseBop.isBudget),
      revenueMonths: rev,
      operatingProfitMonths: op,
      dividendsAsSalaryMonths: baseBop.dividendsAsSalaryMonths,
      nonOpIncomeMonths: baseBop.nonOpIncomeMonths || [],
      nonOpExpenseMonths: baseBop.nonOpExpenseMonths || [],
      monthStatuses: statuses,
      corpTaxConfig: baseBop.corpTaxConfig || null,
      priorFyEffectiveRate: resolvedPriorRate,
      confirmedActualBill: baseBop.hasActualBill && baseBop.actualBill ? baseBop.actualBill : null,
    });
  }

  // Restricted session path: adjust tax & post-tax profit using base operating delta & effective rate without dividend vector
  let rate = Math.max(0, Number(baseBop.effectiveRate) || 0);
  if (
    !baseBop.isBudget &&
    Number(baseBop.actualMonthsCount) === 0 &&
    baseBop.rateMode !== "manual" &&
    resolvedPriorRate > rate
  ) {
    rate = resolvedPriorRate;
  }
  const baseOp = normalizeArr12_(baseBop.operatingProfitMonths);
  const baseModTax = normalizeArr12_(baseBop.modelledTaxMonths);
  const nonOpInc = normalizeArr12_(baseBop.nonOpIncomeMonths);
  const nonOpExp = normalizeArr12_(baseBop.nonOpExpenseMonths);
  const modelledTaxMonths = new Array(12).fill(0);
  for (let m = 0; m < 12; m++) {
    const deltaOp = op[m] - baseOp[m];
    const nextTax = round2_(baseModTax[m] + deltaOp * rate);
    const isAct = String(statuses[m] || "").trim().toLowerCase() === "actual";
    // On still-loss-making forecast months, keep tax floored at £0 (B02c-06)
    const nextTaxableM = op[m] + nonOpInc[m] - nonOpExp[m];
    modelledTaxMonths[m] = isAct ? nextTax : (nextTaxableM <= 0 ? 0 : Math.max(0, nextTax));
  }
  const modelledTaxTotal = sum12_(modelledTaxMonths);
  const hasActualBill = Boolean(baseBop.hasActualBill && Array.isArray(baseBop.actualTaxMonths));
  const effectiveTaxMonths = hasActualBill ? normalizeArr12_(baseBop.actualTaxMonths) : modelledTaxMonths;
  const effectiveTaxTotal = hasActualBill ? round2_(Number(baseBop.actualTaxTotal) || 0) : modelledTaxTotal;
  const postTaxProfitMonths = new Array(12).fill(0);
  const postTaxProfitPctMonths = new Array(12).fill(0);
  for (let m = 0; m < 12; m++) {
    const net = round2_(op[m] + nonOpInc[m] - nonOpExp[m] - effectiveTaxMonths[m]);
    postTaxProfitMonths[m] = net;
    postTaxProfitPctMonths[m] = calcSignedMarginValue(net, rev[m]);
  }
  const postTaxProfitTotal = sum12_(postTaxProfitMonths);
  const revTotal = sum12_(rev);
  return {
    ...baseBop,
    revenueMonths: rev,
    operatingProfitMonths: op,
    operatingProfitTotal: sum12_(op),
    monthStatuses: statuses,
    modelledTaxMonths,
    modelledTaxTotal,
    effectiveTaxMonths,
    effectiveTaxTotal,
    postTaxProfitMonths,
    postTaxProfitTotal,
    postTaxProfitPctMonths,
    postTaxProfitPctTotal: calcSignedMarginValue(postTaxProfitTotal, revTotal),
    dividendsRedacted: true,
    dividendsAsSalaryMonths: null,
    dividendsAsSalaryTotal: null,
    taxableProfitMonths: null,
    taxableProfitTotal: null,
  };
}

/**
 * Builds a structured DeepDivePopover payload for any Corporation tax cell
 * (Month, YTD, Full Year, Scenarios, PMA Budget, Portal Budget).
 */
export function buildCorpTaxDeepDiveData({
  bop = undefined,
  monthIndex = -1,
  ytdLimit = null,
  periodLabel = "",
  taxKind = "modelled",
  isRestricted = false,
} = {}) {
  const cleanKind = taxKind === "actual" ? "actual" : "modelled";
  const baseTitle =
    cleanKind === "actual" ? "Corporation tax (actual)" : "Corporation tax (modelled)";

  if (!bop || typeof bop !== "object") {
    return {
      title: baseTitle,
      period: periodLabel,
      total: 0,
      items: [],
      sections: null,
    };
  }

  const isSingleMonthSnap = Object.prototype.hasOwnProperty.call(bop, "operatingProfit") &&
    !Array.isArray(bop.operatingProfitMonths);

  let opProfit = 0;
  let nonOpInc = 0;
  let nonOpExp = 0;
  let divAsSal = null;
  let taxableProfit = null;
  let modelledTax = 0;
  let actualTax = null;
  let postTaxProfit = 0;
  let isLossFlooredMonth = false;

  const hideDividends = Boolean(isRestricted || bop.dividendsRedacted);

  if (isSingleMonthSnap) {
    opProfit = Number(bop.operatingProfit) || 0;
    nonOpInc = Number(bop.nonOpIncome) || 0;
    nonOpExp = Number(bop.nonOpExpense) || 0;
    divAsSal = !hideDividends && bop.dividendsAsSalary !== null && bop.dividendsAsSalary !== undefined
      ? Number(bop.dividendsAsSalary) || 0
      : null;
    taxableProfit = !hideDividends && bop.taxableProfit !== null && bop.taxableProfit !== undefined
      ? Number(bop.taxableProfit) || 0
      : null;
    modelledTax = Number(bop.modelledTax) || 0;
    actualTax = bop.hasActualBill && bop.actualTax !== null ? Number(bop.actualTax) || 0 : null;
    postTaxProfit = Number(bop.postTaxProfit) || 0;
    isLossFlooredMonth =
      String(bop.monthStatus || "").trim().toLowerCase() !== "actual" &&
      modelledTax === 0 &&
      opProfit + nonOpInc - nonOpExp + (divAsSal || 0) < 0;
  } else if (Number.isInteger(monthIndex) && monthIndex >= 0 && monthIndex < 12) {
    opProfit = Number(bop.operatingProfitMonths?.[monthIndex]) || 0;
    nonOpInc = Number(bop.nonOpIncomeMonths?.[monthIndex]) || 0;
    nonOpExp = Number(bop.nonOpExpenseMonths?.[monthIndex]) || 0;
    divAsSal = !hideDividends && Array.isArray(bop.dividendsAsSalaryMonths)
      ? Number(bop.dividendsAsSalaryMonths[monthIndex]) || 0
      : null;
    taxableProfit = !hideDividends && Array.isArray(bop.taxableProfitMonths)
      ? Number(bop.taxableProfitMonths[monthIndex]) || 0
      : null;
    modelledTax = Number(bop.modelledTaxMonths?.[monthIndex]) || 0;
    actualTax = bop.hasActualBill && Array.isArray(bop.actualTaxMonths)
      ? Number(bop.actualTaxMonths[monthIndex]) || 0
      : null;
    postTaxProfit = Number(bop.postTaxProfitMonths?.[monthIndex]) || 0;
    const mStatus = String(bop.monthStatuses?.[monthIndex] || "").trim().toLowerCase();
    isLossFlooredMonth =
      !bop.isBudget &&
      mStatus !== "actual" &&
      modelledTax === 0 &&
      (taxableProfit !== null ? taxableProfit < 0 : opProfit + nonOpInc - nonOpExp < 0);
  } else {
    const limit = Number.isInteger(ytdLimit) && ytdLimit > 0 && ytdLimit <= 12 ? ytdLimit : 12;
    const sumSlice = (arr) =>
      Array.isArray(arr) ? round2_(arr.slice(0, limit).reduce((acc, v) => acc + (Number(v) || 0), 0)) : 0;
    opProfit = sumSlice(bop.operatingProfitMonths);
    nonOpInc = sumSlice(bop.nonOpIncomeMonths);
    nonOpExp = sumSlice(bop.nonOpExpenseMonths);
    divAsSal = !hideDividends && Array.isArray(bop.dividendsAsSalaryMonths)
      ? sumSlice(bop.dividendsAsSalaryMonths)
      : null;
    taxableProfit = !hideDividends && Array.isArray(bop.taxableProfitMonths)
      ? sumSlice(bop.taxableProfitMonths)
      : null;
    modelledTax = sumSlice(bop.modelledTaxMonths);
    actualTax = bop.hasActualBill && Array.isArray(bop.actualTaxMonths)
      ? sumSlice(bop.actualTaxMonths)
      : null;
    postTaxProfit = sumSlice(bop.postTaxProfitMonths);
  }

  const effectiveRatePct = Number(bop.effectiveRatePct) || 0;
  const basisDesc = formatRateBasisLabel(bop.rateBasis);
  /** @type {Array<{ name: string, detail: string, amount: number | string }>} */
  const items = [
    {
      name: "Operating profit",
      detail: "Base P&L operating result for period",
      amount: round2_(opProfit),
    },
  ];

  if (Math.abs(nonOpInc) >= 0.005) {
    items.push({
      name: "Non-operating income",
      detail: "Added to taxable profit",
      amount: round2_(nonOpInc),
    });
  }
  if (Math.abs(nonOpExp) >= 0.005) {
    items.push({
      name: "Non-operating expenses",
      detail: "Deducted from taxable profit",
      amount: round2_(-Math.abs(nonOpExp)),
    });
  }

  if (bop.hasDividendAdjustment) {
    if (hideDividends) {
      items.push({
        name: "Director adjustments",
        detail: "Non-deductible remuneration adjustment restricted",
        amount: "—",
      });
      items.push({
        name: "Taxable profit",
        detail: "Redacted because director adjustments are restricted",
        amount: "—",
      });
    } else {
      items.push({
        name: "Dividends as salary (non-deductible)",
        detail: "Added back for corporation tax",
        amount: round2_(divAsSal || 0),
      });
      items.push({
        name: "Taxable profit",
        detail: "Operating profit + net non-operating + dividends as salary",
        amount: round2_(taxableProfit || 0),
      });
    }
  } else {
    items.push({
      name: "Taxable profit",
      detail: "Operating profit + net non-operating items",
      amount: round2_(taxableProfit ?? (opProfit + nonOpInc - nonOpExp)),
    });
  }

  const assocNote =
    Number(bop.associatedCompaniesCount) > 0
      ? ` (${bop.associatedCompaniesCount} associated co.)`
      : "";
  const rateDetail = isLossFlooredMonth
    ? `${basisDesc}${assocNote} • £0 floor applied on loss-making forecast month`
    : `${basisDesc}${assocNote} • ${effectiveRatePct.toFixed(2)}% effective rate`;

  items.push({
    name: "Corporation tax (modelled)",
    detail: rateDetail,
    amount: round2_(modelledTax),
  });

  if (actualTax !== null) {
    const variance = round2_(actualTax - modelledTax);
    items.push({
      name: "Corporation tax (actual)",
      detail: bop.actualBill?.reference
        ? `Confirmed tax bill (Ref: ${bop.actualBill.reference})`
        : "Confirmed actual tax bill from PMA Taxes",
      amount: round2_(actualTax),
    });
    if (Math.abs(variance) >= 0.005) {
      items.push({
        name: "Variance vs modelled",
        detail: variance > 0 ? "Higher than modelled accrual" : "Lower than modelled accrual",
        amount: variance,
      });
    }
  }

  items.push({
    name: "Post-tax profit",
    detail: "Operating profit + net non-operating − corporation tax",
    amount: round2_(postTaxProfit),
  });

  const displayTotal = cleanKind === "actual" && actualTax !== null ? round2_(actualTax) : round2_(modelledTax);

  return {
    title: baseTitle,
    period: periodLabel,
    total: displayTotal,
    items,
    sections: null,
  };
}

/**
 * Matches a `pulse_tax_bills` record (or already-normalized bill) to an FY period.
 */
function matchCorpTaxBillForFy_(bills = [], fyStartYm = "", fyEndYm = "") {
  if (!Array.isArray(bills) || !bills.length || !fyStartYm || !fyEndYm) return null;
  const targetKey = `${fyStartYm}..${fyEndYm}`;
  for (const b of bills) {
    if (!b || String(b.tax_type ?? b.taxType ?? "").trim().toLowerCase() !== "corp_tax") continue;
    const pk = String(b.period_key ?? b.periodKey ?? "").trim();
    const ps = String(b.period_start_ym ?? b.periodStartYm ?? "").trim();
    const pe = String(b.period_end_ym ?? b.periodEndYm ?? "").trim();
    if (pk === targetKey || (ps === fyStartYm && pe === fyEndYm)) {
      const amt = b.actual_amount ?? b.actualAmount;
      if (amt !== null && amt !== undefined && Number.isFinite(Number(amt))) {
        return {
          actualAmount: Number(amt),
          status: String(b.status || "confirmed"),
          reference: String(b.reference || ""),
          periodKey: pk || targetKey,
        };
      }
    }
  }
  return null;
}

/**
 * Builds normalized Live-data `yearsInput` + unified `belowOperatingProfit` map keyed by
 * `fyId` (`year0`, `fy1`, `fy2`, ...) and `fyStartYm` from a loaded continuous metric series.
 */
export function buildUnifiedCorpTaxByFyFromSeries({
  series = null,
  tenantKeyInfo = null,
  corpTaxBills = [],
} = {}) {
  if (!series?.scopes?.dashboard || !Array.isArray(series?.fyCalendar?.months)) {
    return { yearsInput: [], list: [], byKey: Object.create(null) };
  }

  const calMonths = series.fyCalendar.months;
  const fyCount = Math.max(3, Number(series.fyCount) || Math.floor(calMonths.length / 12) || 3);
  const dashRows = series.scopes.dashboard.rowsByKey || {};
  const perfRows = series.scopes.performance?.rowsByKey || {};
  const year0Rows = series.scopes.year0?.rowsByKey || {};
  const year0Yms = Array.isArray(series.year0Yms) ? series.year0Yms : [];
  const outgR118 = Array.isArray(series.outgoingsResult?.R118) ? series.outgoingsResult.R118 : null;
  const tki = tenantKeyInfo || series.tenantKeyInfo || {};
  const corpTaxConfig = normalizeCorpTaxConfig(tki?.key_info_extra?.corpTaxConfig);

  const yearsInput = [];

  // Index 0: Year 0 (Historical Year — all 12 months Actual)
  const y0StartYm = String(year0Yms[0] || "");
  const y0EndYm = String(year0Yms[11] || "");
  const y0Rev = new Array(12).fill(0);
  const y0Op = new Array(12).fill(0);
  const y0NonOpInc = new Array(12).fill(0);
  const y0NonOpExp = new Array(12).fill(0);
  for (let m = 0; m < 12; m++) {
    y0Rev[m] = toNum_(year0Rows.R9?.[m]);
    y0Op[m] = toNum_(year0Rows.R30?.[m]);
    y0NonOpInc[m] = toNum_(year0Rows.R37?.[m]);
    y0NonOpExp[m] = toNum_(year0Rows.R38?.[m]);
  }
  yearsInput.push({
    fyStartYm: y0StartYm,
    fyEndYm: y0EndYm,
    fyId: "year0",
    isYear0: true,
    revenueMonths: y0Rev,
    operatingProfitMonths: y0Op,
    dividendsAsSalaryMonths: new Array(12).fill(0),
    nonOpIncomeMonths: y0NonOpInc,
    nonOpExpenseMonths: y0NonOpExp,
    monthStatuses: new Array(12).fill("Actual"),
    confirmedActualBill: matchCorpTaxBillForFy_(corpTaxBills, y0StartYm, y0EndYm),
  });

  // Active & forward FY1..FYN
  for (let fy = 0; fy < fyCount; fy++) {
    const startIdx = fy * 12;
    const fyStartYm = String(calMonths[startIdx]?.ym || "");
    const fyEndYm = String(calMonths[startIdx + 11]?.ym || "");
    const rev = new Array(12).fill(0);
    const op = new Array(12).fill(0);
    const div = new Array(12).fill(0);
    const nonOpInc = new Array(12).fill(0);
    const nonOpExp = new Array(12).fill(0);
    const statuses = new Array(12).fill("Forecast");

    for (let m = 0; m < 12; m++) {
      const gIdx = startIdx + m;
      rev[m] = toNum_(dashRows.R9?.[gIdx]);
      op[m] = toNum_(dashRows.R30?.[gIdx]);
      nonOpInc[m] = toNum_(dashRows.R37?.[gIdx]);
      nonOpExp[m] = toNum_(dashRows.R38?.[gIdx]);
      statuses[m] = String(dashRows.R2?.[gIdx] || "").trim() || "Forecast";
      if (outgR118 && gIdx < outgR118.length) {
        div[m] = toNum_(outgR118[gIdx]);
      } else if (perfRows.R74 && perfRows.R47) {
        div[m] = round2_(toNum_(perfRows.R74[gIdx]) - toNum_(perfRows.R47[gIdx]));
      }
    }

    yearsInput.push({
      fyStartYm,
      fyEndYm,
      fyId: `fy${fy + 1}`,
      isYear0: false,
      revenueMonths: rev,
      operatingProfitMonths: op,
      dividendsAsSalaryMonths: div,
      nonOpIncomeMonths: nonOpInc,
      nonOpExpenseMonths: nonOpExp,
      monthStatuses: statuses,
      confirmedActualBill: matchCorpTaxBillForFy_(corpTaxBills, fyStartYm, fyEndYm),
    });
  }

  const list = computeMultiYearBelowOperatingProfit({
    yearsInput,
    corpTaxConfig,
    isBudget: false,
  });

  const byKey = Object.create(null);
  for (const entry of list) {
    if (!entry) continue;
    if (entry.fyId && !PROTOTYPE_KEYS.has(entry.fyId)) byKey[entry.fyId] = entry;
    if (entry.fyStartYm && !PROTOTYPE_KEYS.has(entry.fyStartYm)) byKey[entry.fyStartYm] = entry;
  }

  return { yearsInput, list, byKey };
}

