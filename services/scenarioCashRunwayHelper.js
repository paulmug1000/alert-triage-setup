/**
 * ============================================================================
 * PULSE PHASE 2 (HORIZON EXTENSION): SCENARIO CASH RUNWAY & COMPILER HELPER
 * ============================================================================
 * Isomorphic helper (browser + server safe) for multi-year scenario modeling:
 *   - Role & Hire planner compiler (Annual salary + Employer NIC% + Pension%)
 *   - Recurring monthly adjustments compiler across YYYY-MM horizons
 *   - Multi-year monthly Cash Runway engine with:
 *       * +1 month default cash collection lag on Revenue & NB deltas (+ VAT)
 *       * Opt-in `includeNbInCash` (default false) so NB to find is excluded unless opted in
 *       * `includePipeline` alignment for baseline cash (excl. vs incl. pipeline)
 *       * Same-month payroll (0% VAT) & overhead (+ VAT) cash outflows
 *       * Quarterly HMRC VAT settlement delta (quarter-end + 1 month)
 *       * Month-9 Corporation Tax delta on incremental FY Operating Profit
 *       * Reconciled Actual month lock (actual bank history never altered)
 *
 * Strictly zero server-only imports (`supabaseClient`, `sheetsClient`, `fs`).
 * ============================================================================
 */

import { parseMoney } from "./deepDiveHelper.js";
import { evaluateScenarioCommissionsDeltas } from "./scenarioCommissionsHelper.js";
import { recomputeScenarioBelowOperatingProfit } from "../utils/corpTaxCalcHelper.js";

const MONTHS_SHORT_MAP = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

const ADJUSTMENT_CATEGORIES = new Set(["rev", "delStaff", "passthrough", "delExp", "nonDelStaff", "nonDelExp"]);

export function isHistoricalYearObj(yearObj, fallbackIdx = -1) {
  if (!yearObj) return false;
  if (
    yearObj.id === "hist" ||
    yearObj.id === "year0" ||
    yearObj.yearIndex === 0 ||
    String(yearObj.name || "").toLowerCase().includes("historical") ||
    String(yearObj.name || "").toLowerCase().includes("year 0") ||
    String(yearObj.fyLabel || "").toLowerCase().includes("year 0")
  ) {
    return true;
  }
  return fallbackIdx === 0 && yearObj.id !== "year1" && !yearObj.yearIndex;
}

/**
 * Normalizes a header month label (`"Apr 25"`, `"Apr-2026"`, `"2026-04"`) to `"YYYY-MM"`.
 */
export function normalizeHeaderMonthToYm(label) {
  const s = String(label || "").trim();
  if (!s) return "";
  const iso = s.match(/^(\d{4})-(\d{2})$/);
  if (iso) return `${iso[1]}-${iso[2]}`;
  const m = s.match(/^([a-zA-Z]{3})[a-zA-Z]*[\s\-']+?(\d{2,4})$/);
  if (m) {
    const mon = MONTHS_SHORT_MAP[m[1].toLowerCase()];
    let yr = parseInt(m[2], 10);
    if (yr < 100) yr += 2000;
    if (mon && Number.isInteger(yr)) {
      return `${yr}-${String(mon).padStart(2, "0")}`;
    }
  }
  return "";
}

function isYmInRange_(ym, startYm, endYm) {
  if (!ym) return false;
  const s = String(startYm || "").trim();
  const e = String(endYm || "").trim();
  if (s && ym < s) return false;
  if (e && ym > e) return false;
  return true;
}

/**
 * Computes loaded monthly employer cost for a Role / Hire entry.
 */
export function computeRoleHireMonthlyCost(hire) {
  if (!hire || typeof hire !== "object") return 0;
  if (typeof hire.monthlyLoadedCost === "number" && Number.isFinite(hire.monthlyLoadedCost)) {
    return hire.monthlyLoadedCost;
  }
  const annual = Number(hire.annualSalary) || 0;
  const headcount = Number(hire.headcount ?? 1);
  const hc = Number.isFinite(headcount) ? headcount : 1;
  const nicPct = Number(hire.employerNicPct ?? 13.8);
  const penPct = Number(hire.employerPensionPct ?? 3);
  const onCost = 1 + ((Number.isFinite(nicPct) ? nicPct : 13.8) + (Number.isFinite(penPct) ? penPct : 3)) / 100;
  return Math.round(((annual * hc) / 12) * onCost * 100) / 100;
}

/**
 * Pre-compiles `roleHires` into `{ [ym]: { delStaff, nonDelStaff } }` so server routes
 * can strip individual `annualSalary` values for `Senior (Restricted)` sessions without
 * breaking scenario P&L / Cash Runway math.
 */
export function precompileRoleHiresByYm(roleHires = [], allYms = []) {
  const out = {};
  if (!Array.isArray(roleHires) || roleHires.length === 0 || !Array.isArray(allYms)) return out;
  for (const ym of allYms) {
    if (!ym) continue;
    let del = 0;
    let nonDel = 0;
    for (const hire of roleHires) {
      if (!hire || hire.enabled === false) continue;
      if (!isYmInRange_(ym, hire.startYm, hire.endYm)) continue;
      const mc = computeRoleHireMonthlyCost(hire);
      if (hire.category === "overhead") nonDel += mc;
      else del += mc;
    }
    if (Math.abs(del) > 0.001 || Math.abs(nonDel) > 0.001) {
      out[ym] = {
        delStaff: Math.round(del * 100) / 100,
        nonDelStaff: Math.round(nonDel * 100) / 100,
      };
    }
  }
  return out;
}

/**
 * Combines manual per-FY adjustments (`baseAdjsByYear`) with multi-year `roleHires` and
 * `recurringAdjustments` into effective `{ [yIdx]: adjs }` objects ready for
 * `mutateFYDataForScenarios`.
 */
export function compileScenarioEffectiveAdjsByYear({
  years = [],
  baseAdjsByYear = {},
  roleHires = [],
  recurringAdjustments = [],
  isSenior = false,
  precompiledStaffDeltaByYm = null,
} = {}) {
  const out = {};

  years.forEach((yr, yIdx) => {
    if (isHistoricalYearObj(yr, yIdx)) return;

    const base = baseAdjsByYear?.[yIdx] || {};
    const nbChecked = Array.isArray(base.nbChecked) && base.nbChecked.length === 12
      ? [...base.nbChecked]
      : new Array(12).fill(true);

    const makeVec = (key) => {
      if (isSenior && (key === "delStaff" || key === "nonDelStaff")) {
        return new Array(12).fill(0);
      }
      const src = Array.isArray(base[key]) ? base[key] : [];
      return Array.from({ length: 12 }, (_, m) => {
        const n = Number(src[m]);
        return Number.isFinite(n) ? n : 0;
      });
    };

    const eff = {
      nbChecked,
      rev: makeVec("rev"),
      delStaff: makeVec("delStaff"),
      passthrough: makeVec("passthrough"),
      delExp: makeVec("delExp"),
      nonDelStaff: makeVec("nonDelStaff"),
      nonDelExp: makeVec("nonDelExp"),
    };

    const yms = Array.from({ length: 12 }, (_, m) => normalizeHeaderMonthToYm(yr?.headerMonths?.[m]));

    const byYearPre = isSenior ? precompiledStaffDeltaByYm?.__byYear?.[yIdx] : null;
    for (let m = 0; m < 12; m++) {
      if (byYearPre) {
        eff.delStaff[m] += Number(byYearPre.delStaff?.[m]) || 0;
        eff.nonDelStaff[m] += Number(byYearPre.nonDelStaff?.[m]) || 0;
      }
      const ym = yms[m];
      if (!ym) continue;

      if (isSenior && precompiledStaffDeltaByYm && typeof precompiledStaffDeltaByYm === "object") {
        const pre = precompiledStaffDeltaByYm[ym];
        if (pre) {
          eff.delStaff[m] += Number(pre.delStaff) || 0;
          eff.nonDelStaff[m] += Number(pre.nonDelStaff) || 0;
        }
      } else if (!isSenior && Array.isArray(roleHires)) {
        for (const hire of roleHires) {
          if (!hire || hire.enabled === false) continue;
          if (!isYmInRange_(ym, hire.startYm, hire.endYm)) continue;
          const mc = computeRoleHireMonthlyCost(hire);
          if (hire.category === "overhead") eff.nonDelStaff[m] += mc;
          else eff.delStaff[m] += mc;
        }
      }

      if (Array.isArray(recurringAdjustments)) {
        for (const rec of recurringAdjustments) {
          if (!rec || rec.enabled === false) continue;
          const cat = String(rec.category || "rev");
          if (!ADJUSTMENT_CATEGORIES.has(cat)) continue;
          if (isSenior && (cat === "delStaff" || cat === "nonDelStaff")) continue;
          if (!isYmInRange_(ym, rec.startYm, rec.endYm)) continue;
          const amt = Number(rec.monthlyAmount) || 0;
          if (amt !== 0) eff[cat][m] += amt;
        }
      }
    }

    out[yIdx] = eff;
  });

  return out;
}

function getRowMonthNum_(yearObj, rowIdx, mIdx, thousandsSep = ",") {
  const row = yearObj?.rows?.[rowIdx];
  if (!row) return 0;
  const rawM = row.monthlyMath?.[mIdx];
  if (typeof rawM === "number" && Number.isFinite(rawM)) return rawM;
  return parseMoney(row.monthlyValues?.[mIdx], thousandsSep);
}

function parseVatQuarterEndMonths_(vatQuartersStr = "") {
  const s = String(vatQuartersStr || "").toLowerCase();
  if (s.includes("feb-apr") || s.includes("may-jul")) return new Set([4, 7, 10, 1]);
  if (s.includes("mar-may") || s.includes("jun-aug")) return new Set([5, 8, 11, 2]);
  return new Set([3, 6, 9, 12]);
}

function isRowRedactedAtMonth_(yearObj, rowIdx, mIdx) {
  const row = yearObj?.rows?.[rowIdx];
  if (!row || row.label === "Hide") return false;
  const mv = row.monthlyValues?.[mIdx];
  const mm = row.monthlyMath?.[mIdx];
  return mv === "—" || (mm === null && (mv === undefined || mv === "" || mv === "—"));
}

function readCashRowVal_(row, mIdx, thousandsSep = ",") {
  if (!row) return 0;
  const raw = row.allRawValues?.[mIdx];
  if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  return parseMoney(row.allValues?.[mIdx], thousandsSep);
}

function findCashRowByPrefix_(rows = [], labels = []) {
  const prefixes = labels.map((s) => s.toLowerCase());
  return (rows || []).find((r) => {
    const lbl = String(r?.label || "").trim().toLowerCase();
    return prefixes.some((p) => lbl.startsWith(p));
  });
}

function solveIncrementalMAndPS_(solveBase, { dRev = 0, dDc = 0, dDelStaff = 0, dNonDelStaff = 0, dDelExp = 0, dNonDelExp = 0 } = {}) {
  if (!solveBase || !solveBase.canSolve) {
    return { deltaM: 0, deltaPS: 0 };
  }
  if (
    Math.abs(dRev) < 1e-6 &&
    Math.abs(dDc) < 1e-6 &&
    Math.abs(dDelStaff) < 1e-6 &&
    Math.abs(dNonDelStaff) < 1e-6 &&
    Math.abs(dDelExp) < 1e-6 &&
    Math.abs(dNonDelExp) < 1e-6
  ) {
    return { deltaM: 0, deltaPS: 0 };
  }

  const pBase = solveBase.basePBase + dRev - dDc - dDelExp - dNonDelExp - dDelStaff - dNonDelStaff;
  if (solveBase.isNoGp) {
    const B = solveBase.p * pBase;
    return { deltaM: 0, deltaPS: B - solveBase.basePS };
  }

  const targetCoS = solveBase.baseTargetCoS + dRev * solveBase.M_tgt;
  const trueBaseCoS = solveBase.baseTrueBaseCoS + dDc + dDelExp + dDelStaff;
  let M = 0;
  let B = 0;

  if (!solveBase.hasSalaries) {
    B = 0;
    M = solveBase.M_tgt > 0 && !solveBase.forceZeroM ? Math.max(0, targetCoS - trueBaseCoS) : 0;
  } else if (solveBase.M_tgt > 0 && !solveBase.forceZeroM) {
    let denom = 1 - solveBase.p * solveBase.d;
    if (Math.abs(denom) < 1e-9) denom = 1;
    const B_temp = (solveBase.p * (pBase - targetCoS + trueBaseCoS)) / denom;
    const M_temp = targetCoS - trueBaseCoS - B_temp * solveBase.d;
    if (M_temp < 0) {
      M = 0;
      B = solveBase.p * pBase;
    } else {
      M = M_temp;
      B = B_temp;
    }
  } else {
    M = 0;
    B = solveBase.p * pBase;
  }

  if (M < 0) M = 0;
  return {
    deltaM: M - solveBase.baseM,
    deltaPS: B - solveBase.basePS,
  };
}

/**
 * Computes the continuous multi-year monthly Cash Runway comparing Baseline Cash vs
 * Scenario Cash across all forecast financial years.
 */
export function computeScenarioCashRunway({
  years = [],
  mutatedYearsByIdx = {},
  effectiveAdjsByYear = null,
  cashData = null,
  keyData = null,
  recurringAdjustments = [],
  revCashLagMonths = 1,
  includePipeline = true,
  includeNbInCash = false,
  startYm = "",
  maxFutureFys = null,
  thousandsSeparator = ",",
  confirmedJobs = null,
  disabledJobs = null,
  jobs = null,
  scenarioCommissions = null,
} = {}) {
  const forecastYears = [];
  years.forEach((yr, yIdx) => {
    if (!isHistoricalYearObj(yr, yIdx) && Array.isArray(yr?.rows) && yr.rows.length > 0) {
      forecastYears.push({ yr, yIdx });
    }
  });

  if (forecastYears.length === 0) {
    return {
      months: [],
      summary: {
        startingCash: 0,
        endScenarioCash: 0,
        endBaselineCash: 0,
        minScenarioCash: 0,
        minCashMonth: null,
        zeroCashMonth: null,
        runwayMonths: 0,
        deltaEndCash: 0,
        horizonMonths: 0,
      },
    };
  }

  // Index baseline Cash sheet section by normalized YYYY-MM
  const cashSectionRows = includePipeline
    ? (cashData?.includingPipeline || cashData?.excludingPipeline || [])
    : (cashData?.excludingPipeline || cashData?.includingPipeline || []);
  const cashMonthLabels = Array.isArray(cashData?.allMonths) ? cashData.allMonths : [];
  const openRow = findCashRowByPrefix_(cashSectionRows, ["opening bank balance", "opening balance"]);
  const netRow = findCashRowByPrefix_(cashSectionRows, ["net cash movement"]);
  const closeRow = findCashRowByPrefix_(cashSectionRows, ["closing bank balance", "closing balance"]);

  const cashByYm = new Map();
  let lastKnownClosing = 0;
  for (let i = 0; i < cashMonthLabels.length; i++) {
    const ym = normalizeHeaderMonthToYm(cashMonthLabels[i]);
    const closing = readCashRowVal_(closeRow, i, thousandsSeparator);
    const opening = readCashRowVal_(openRow, i, thousandsSeparator);
    const net = readCashRowVal_(netRow, i, thousandsSeparator);
    if (ym) {
      cashByYm.set(ym, { opening, net, closing });
    }
    lastKnownClosing = closing;
  }

  const taxMeta = keyData?.taxMeta || {};
  const vatRate = Number.isFinite(Number(taxMeta.vatRate)) ? Number(taxMeta.vatRate) : 0.2;
  const vatLagMonths = Math.max(0, Math.min(3, Math.round(Number(taxMeta.vatLagMonths ?? 2))));
  const vatQuarterEnds = parseVatQuarterEndMonths_(taxMeta.vatQuarters);
  const isCashVat = String(taxMeta.vatPaymentScheme || "Accrual").trim().toLowerCase() === "cash";
  const isTransfersTax = String(taxMeta.taxPaymentMethod || "Standard").trim().toLowerCase() === "transfers";
  const corpTaxRate = Number.isFinite(Number(taxMeta.corpTaxRate)) ? Number(taxMeta.corpTaxRate) : 0.25;
  const taxRateCashByFy = Array.isArray(taxMeta.taxRateCashByFy) ? taxMeta.taxRateCashByFy : null;
  const corpTaxPayOffset = Math.max(1, Math.min(12, Math.round(Number(taxMeta.corpTaxPaymentMonthOffset ?? 9))));
  const defaultRevLag = Math.max(0, Math.min(6, Math.round(Number(revCashLagMonths ?? 1))));

  const rawPsPay = keyData?.outgoingsMeta?.profitSharePayment;
  const psPayMode =
    rawPsPay !== undefined && rawPsPay !== null && String(rawPsPay).trim() !== ""
      ? String(rawPsPay).trim().toLowerCase().replace(/\s+/g, "")
      : "monthly";
  const psYearlyMatch = /^yearlym(1[2-9]|2[0-4])$/.exec(psPayMode);
  const psYearlyMonthIdxInFy = psYearlyMatch ? Number(psYearlyMatch[1]) - 1 : -1;
  const mCosVatRate =
    String(keyData?.outgoingsMeta?.makingUpCosVat ?? "Yes").trim().toLowerCase() === "no"
      ? 0
      : vatRate;
  const mCosPayLag =
    String(keyData?.outgoingsMeta?.makingUpCosTiming || "Curr").trim().toLowerCase() === "next"
      ? 1
      : 0;

  const effScenarioCommissions = scenarioCommissions || keyData?.scenarioCommissions || null;
  const commEval = evaluateScenarioCommissionsDeltas({
    jobs: Array.isArray(jobs) ? jobs : (keyData?.jobs?.pipeline || []),
    confirmedJobs: confirmedJobs instanceof Set ? confirmedJobs : new Set(),
    disabledJobs: disabledJobs instanceof Set ? disabledJobs : new Set(),
    scenarioCommissions: effScenarioCommissions,
  });
  const hasPayoutTimedCommModel = Boolean(effScenarioCommissions);

  // Build continuous T-month timeline
  const entries = [];
  for (let fySeq = 0; fySeq < forecastYears.length; fySeq++) {
    const { yr, yIdx } = forecastYears[fySeq];
    const isNoGpYear = Boolean(
      yr?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")
    );
    const effYrAdj = effectiveAdjsByYear?.[yIdx] || null;
    for (let m = 0; m < 12; m++) {
      const label = String(yr?.headerMonths?.[m] || `M${m + 1}`).trim();
      const ym = normalizeHeaderMonthToYm(label);
      const status = String(yr?.monthStatuses?.[m] || yr?.statusValues?.[m] || "Forecast").trim();
      const isActual = status.toLowerCase() === "actual";
      const mutYr = mutatedYearsByIdx?.[yIdx] || yr;

      const baseRev = getRowMonthNum_(yr, 8, m, thousandsSeparator);
      const mutRev = getRowMonthNum_(mutYr, 8, m, thousandsSeparator);
      const rawBaseOp = getRowMonthNum_(yr, 29, m, thousandsSeparator);
      const sm = mutYr?.scenarioMeta?.hasCashDecomposition ? mutYr.scenarioMeta : null;

      let deltaRevTotal = 0;
      let deltaRevPnl = 0;
      let deltaRevVatBase = 0;
      let deltaStaff = 0;
      let deltaExpExStaff = 0;
      let deltaExpVatBase = 0;
      let deltaPS = 0;
      let deltaM = 0;
      let baseOp = rawBaseOp;
      let deltaOp = 0;

      if (sm) {
        const baseNbNet = (Number(sm.baseNbRev?.[m]) || 0) - (Number(sm.baseNbDC?.[m]) || 0);
        const basePipeNet = !includePipeline ? ((Number(sm.basePipeRev?.[m]) || 0) - (Number(sm.basePipeDC?.[m]) || 0)) : 0;
        baseOp = rawBaseOp - baseNbNet - basePipeNet;

        if (!isActual) {
          const revManual = Number(sm.adjRev?.[m]) || 0;
          const revPipelineTogglePnl = includePipeline
            ? (Number(sm.confirmedJobsGrossRev?.[m]) || 0) -
              (Number(sm.confirmedJobsWeightedRev?.[m]) || 0) -
              (Number(sm.disabledJobsWeightedRev?.[m]) || 0)
            : Number(sm.confirmedJobsGrossRev?.[m]) || 0;
          const revNbPnl = includeNbInCash ? Number(sm.activeNbRev?.[m]) || 0 : 0;
          deltaRevPnl = revManual + revPipelineTogglePnl + revNbPnl;

          const dcPipelineTogglePnl = includePipeline
            ? (Number(sm.confirmedJobsGrossDC?.[m]) || 0) -
              (Number(sm.confirmedJobsWeightedDC?.[m]) || 0) -
              (Number(sm.disabledJobsWeightedDC?.[m]) || 0)
            : Number(sm.confirmedJobsGrossDC?.[m]) || 0;
          const dcNbPnl = includeNbInCash ? Number(sm.activeNbDC?.[m]) || 0 : 0;
          const manualPassthrough = Number(sm.exactAdjPassthrough?.[m] ?? sm.adjPassthrough?.[m] ?? effYrAdj?.passthrough?.[m]) || 0;
          const deltaDcPnl = dcPipelineTogglePnl + dcNbPnl + manualPassthrough;

          const hasCashStreams = Array.isArray(sm.cashConfirmedJobsGrossRev);
          const revPipelineToggleCash = hasCashStreams
            ? (includePipeline
                ? (Number(sm.cashConfirmedJobsGrossRev?.[m]) || 0) -
                  (Number(sm.cashConfirmedJobsWeightedRev?.[m]) || 0) -
                  (Number(sm.cashDisabledJobsWeightedRev?.[m]) || 0)
                : Number(sm.cashConfirmedJobsGrossRev?.[m]) || 0)
            : revPipelineTogglePnl;
          const revPipelineToggleVatBase = Array.isArray(sm.cashConfirmedJobsVatRev)
            ? (includePipeline
                ? (Number(sm.cashConfirmedJobsVatRev?.[m]) || 0) -
                  (Number(sm.cashConfirmedJobsWeightedVatRev?.[m]) || 0) -
                  (Number(sm.cashDisabledJobsWeightedVatRev?.[m]) || 0)
                : Number(sm.cashConfirmedJobsVatRev?.[m]) || 0)
            : revPipelineToggleCash;
          const revNbCash = hasCashStreams
            ? (includeNbInCash ? Number(sm.cashActiveNbGrossRev?.[m]) || 0 : 0)
            : revNbPnl;
          deltaRevTotal = revManual + revPipelineToggleCash + revNbCash;
          deltaRevVatBase = revManual + revPipelineToggleVatBase + revNbCash;

          const dcPipelineToggleCash = hasCashStreams
            ? (includePipeline
                ? (Number(sm.cashConfirmedJobsGrossDC?.[m]) || 0) -
                  (Number(sm.cashConfirmedJobsWeightedDC?.[m]) || 0) -
                  (Number(sm.cashDisabledJobsWeightedDC?.[m]) || 0)
                : Number(sm.cashConfirmedJobsGrossDC?.[m]) || 0)
            : dcPipelineTogglePnl;
          const dcNbCash = hasCashStreams
            ? (includeNbInCash ? Number(sm.cashActiveNbDC?.[m]) || 0 : 0)
            : dcNbPnl;
          const deltaDcCash = dcPipelineToggleCash + dcNbCash + manualPassthrough;
          const dcPipelineToggleVatBase = Array.isArray(sm.cashConfirmedJobsVatDC)
            ? (includePipeline
                ? (Number(sm.cashConfirmedJobsVatDC?.[m]) || 0) -
                  (Number(sm.cashConfirmedJobsWeightedVatDC?.[m]) || 0) -
                  (Number(sm.cashDisabledJobsWeightedVatDC?.[m]) || 0)
                : Number(sm.cashConfirmedJobsVatDC?.[m]) || 0)
            : dcPipelineToggleCash;
          const deltaDcVatBase = dcPipelineToggleVatBase + dcNbCash + manualPassthrough;

          const manualDelStaff = Number(sm.adjDelStaff?.[m]) || 0;
          const manualNonDelStaff = Number(sm.adjNonDelStaff?.[m]) || 0;
          const manualDelExp = Number(sm.exactAdjDelExp?.[m] ?? sm.adjDelExp?.[m]) || 0;
          const manualNonDelExp = Number(sm.exactAdjNonDelExp?.[m] ?? sm.adjNonDelExp?.[m]) || 0;

          const commDelStaffPnl = Number(sm.commDelStaff?.[m]) || 0;
          const commNonDelStaffPnl = Number(sm.commNonDelStaff?.[m]) || 0;
          const commDelExpPnl = Number(sm.commDelExp?.[m]) || 0;
          const commNonDelExpPnl = Number(sm.commNonDelExp?.[m]) || 0;

          // Always pass P&L deltas (Net Income with 0 DC in Income mode, Gross Rev & DC in Revenue mode)
          // to solveIncrementalMAndPS_ because Outgoings!R111/R234 solve against P&L values.
          const psSolveRes = solveIncrementalMAndPS_(sm.outgoingsSolveBase?.[m], {
            dRev: revManual + revPipelineTogglePnl + revNbPnl,
            dDc: dcPipelineTogglePnl + dcNbPnl + manualPassthrough,
            dDelStaff: manualDelStaff + commDelStaffPnl,
            dNonDelStaff: manualNonDelStaff + commNonDelStaffPnl,
            dDelExp: manualDelExp + commDelExpPnl,
            dNonDelExp: manualNonDelExp + commNonDelExpPnl,
          });
          deltaPS = psSolveRes.deltaPS;
          if (!includePipeline && sm.outgoingsSolveBaseConf?.[m]?.canSolve) {
            const confRevForM = revManual + (Number(sm.confirmedJobsGrossRev?.[m]) || 0) + (includeNbInCash ? Number(sm.activeNbRev?.[m]) || 0 : 0);
            const confDcForM = (Number(sm.confirmedJobsGrossDC?.[m]) || 0) + (includeNbInCash ? Number(sm.activeNbDC?.[m]) || 0 : 0) + manualPassthrough;
            const mSolveRes = solveIncrementalMAndPS_(sm.outgoingsSolveBaseConf[m], {
              dRev: confRevForM,
              dDc: confDcForM,
              dDelStaff: manualDelStaff + commDelStaffPnl,
              dNonDelStaff: manualNonDelStaff + commNonDelStaffPnl,
              dDelExp: manualDelExp + commDelExpPnl,
              dNonDelExp: manualNonDelExp + commNonDelExpPnl,
            });
            deltaM = mSolveRes.deltaM;
          } else {
            deltaM = psSolveRes.deltaM;
          }

          const totalPnlStaffDelta =
            manualDelStaff + manualNonDelStaff + commDelStaffPnl + commNonDelStaffPnl + deltaPS;
          const totalPnlExpExStaffDelta =
            manualDelExp + manualNonDelExp + commDelExpPnl + commNonDelExpPnl + deltaDcPnl + deltaM;

          deltaStaff = hasPayoutTimedCommModel
            ? manualDelStaff + manualNonDelStaff
            : manualDelStaff + manualNonDelStaff + commDelStaffPnl + commNonDelStaffPnl;
          deltaExpExStaff = hasPayoutTimedCommModel
            ? manualDelExp + manualNonDelExp + deltaDcCash
            : manualDelExp + manualNonDelExp + commDelExpPnl + commNonDelExpPnl + deltaDcCash;
          deltaExpVatBase = hasPayoutTimedCommModel
            ? manualDelExp + manualNonDelExp + deltaDcVatBase
            : manualDelExp + manualNonDelExp + commDelExpPnl + commNonDelExpPnl + deltaDcVatBase;
          deltaOp = deltaRevPnl - totalPnlStaffDelta - totalPnlExpExStaffDelta;
        }
      } else {
        const basePipe = getRowMonthNum_(yr, 4, m, thousandsSeparator);
        const mutPipe = getRowMonthNum_(mutYr, 4, m, thousandsSeparator);
        const deltaPipe = mutPipe - basePipe;
        const baseNb = getRowMonthNum_(yr, 5, m, thousandsSeparator);
        const mutNb = getRowMonthNum_(mutYr, 5, m, thousandsSeparator);
        const deltaNb = mutNb - baseNb;
        const rawDeltaRev = mutRev - baseRev;

        deltaRevTotal = isActual
          ? 0
          : rawDeltaRev - deltaNb - (!includePipeline ? deltaPipe : 0) + (includeNbInCash ? mutNb : 0);
        deltaRevPnl = deltaRevTotal;
        deltaRevVatBase = deltaRevTotal;

        if (!isActual) {
          if (isNoGpYear) {
            const staffMasked = isRowRedactedAtMonth_(yr, 22, m) || isRowRedactedAtMonth_(mutYr, 22, m);
            const baseOtherExp = getRowMonthNum_(yr, 23, m, thousandsSeparator);
            const mutOtherExp = getRowMonthNum_(mutYr, 23, m, thousandsSeparator);
            const dOtherExp = mutOtherExp - baseOtherExp;
            if (staffMasked) {
              const adjNonDel = Number(effYrAdj?.nonDelStaff?.[m]) || Number(mutYr?.scenarioMeta?.adjNonDelStaff?.[m]) || 0;
              const adjDel = Number(effYrAdj?.delStaff?.[m]) || Number(mutYr?.scenarioMeta?.adjDelStaff?.[m]) || 0;
              const baseOut = getRowMonthNum_(yr, 25, m, thousandsSeparator);
              const mutOut = getRowMonthNum_(mutYr, 25, m, thousandsSeparator);
              const dTotalOut = mutOut - baseOut;
              // Under Non-GP mode, Staff costs (row 22) + Other expenses (row 23) = Total outgoings (row 25).
              deltaStaff = Math.abs(dTotalOut - dOtherExp) > 0.001 ? (dTotalOut - dOtherExp) : (adjNonDel + adjDel);
              deltaExpExStaff = dOtherExp;
            } else {
              const baseStaff = getRowMonthNum_(yr, 22, m, thousandsSeparator);
              const mutStaff = getRowMonthNum_(mutYr, 22, m, thousandsSeparator);
              deltaStaff = mutStaff - baseStaff;
              deltaExpExStaff = dOtherExp;
            }
          } else {
            const delMasked = isRowRedactedAtMonth_(yr, 11, m) || isRowRedactedAtMonth_(mutYr, 11, m);
            const nonDelMasked = isRowRedactedAtMonth_(yr, 22, m) || isRowRedactedAtMonth_(mutYr, 22, m);
            const baseCosTotal = getRowMonthNum_(yr, 15, m, thousandsSeparator);
            const mutCosTotal = getRowMonthNum_(mutMutSafe_(mutYr, yr), 15, m, thousandsSeparator);
            const baseOverheadsTotal = getRowMonthNum_(yr, 25, m, thousandsSeparator);
            const mutOverheadsTotal = getRowMonthNum_(mutMutSafe_(mutYr, yr), 25, m, thousandsSeparator);
            const baseNonDelExp = getRowMonthNum_(yr, 23, m, thousandsSeparator);
            const mutNonDelExp = getRowMonthNum_(mutYr, 23, m, thousandsSeparator);

            const delStaffDelta = delMasked
              ? (Number(effYrAdj?.delStaff?.[m]) || Number(mutYr?.scenarioMeta?.adjDelStaff?.[m]) || 0)
              : (getRowMonthNum_(mutYr, 11, m, thousandsSeparator) - getRowMonthNum_(yr, 11, m, thousandsSeparator));

            const nonDelStaffDelta = nonDelMasked
              ? (Number(effYrAdj?.nonDelStaff?.[m]) || Number(mutYr?.scenarioMeta?.adjNonDelStaff?.[m]) || 0)
              : (getRowMonthNum_(mutYr, 22, m, thousandsSeparator) - getRowMonthNum_(yr, 22, m, thousandsSeparator));

            deltaStaff = delStaffDelta + nonDelStaffDelta;

            const baseDelStaff = delMasked ? 0 : getRowMonthNum_(yr, 11, m, thousandsSeparator);
            const mutDelStaff = delMasked ? 0 : getRowMonthNum_(mutYr, 11, m, thousandsSeparator);
            const dCosNonStaff = delMasked
              ? (mutCosTotal - baseCosTotal) - delStaffDelta
              : (mutCosTotal - mutDelStaff) - (baseCosTotal - baseDelStaff);

            const dOverheadsNonStaff = nonDelMasked
              ? (mutOverheadsTotal - baseOverheadsTotal) - nonDelStaffDelta
              : (mutNonDelExp - baseNonDelExp);

            deltaExpExStaff = dCosNonStaff + dOverheadsNonStaff;
          }
          deltaExpVatBase = deltaExpExStaff;
        }

        baseOp = rawBaseOp - baseNb - (!includePipeline ? basePipe : 0);
        const mutOp = getRowMonthNum_(mutYr, 29, m, thousandsSeparator);
        if (
          Math.abs(deltaNb) > 0.001 ||
          (!includePipeline && Math.abs(deltaPipe) > 0.001) ||
          (includeNbInCash && Math.abs(mutNb) > 0.001)
        ) {
          deltaOp = isActual ? 0 : deltaRevTotal - deltaStaff - deltaExpExStaff;
        } else {
          deltaOp = isActual ? 0 : mutOp - rawBaseOp;
        }
        const rawDeltaM = Number(mutYr?.scenarioMeta?.deltaMCos?.[m]) || 0;
        const rawDeltaPs = Number(mutYr?.scenarioMeta?.deltaProfitShare?.[m]) || 0;
        if (Math.abs(rawDeltaM) > 0.0001) {
          deltaM = rawDeltaM;
          deltaStaff -= deltaM;
        }
        if (Math.abs(rawDeltaPs) > 0.0001) {
          deltaPS = rawDeltaPs;
          deltaStaff -= deltaPS;
        }
      }

      entries.push({
        globalIdx: entries.length,
        fySeq,
        yIdx,
        mIdx: m,
        fyLabel: yr?.fyLabel || `Year ${fySeq + 1}`,
        label,
        ym,
        isActual,
        baseRev,
        mutRev,
        baseOp,
        deltaRevTotal,
        deltaRevPnl,
        deltaRevVatBase,
        deltaStaff,
        deltaExpExStaff,
        deltaExpVatBase,
        deltaPS,
        deltaM,
        deltaOp,
      });
    }
  }

  const T = entries.length;
  const revCashInDelta = new Array(T).fill(0);
  const expCashOutDelta = new Array(T).fill(0);
  const staffCashOutDelta = new Array(T).fill(0);
  const vatCashDelta = new Array(T).fill(0);
  const corpTaxCashDelta = new Array(T).fill(0);

  const outputVatDelta = new Array(T).fill(0);
  const inputVatDelta = new Array(T).fill(0);

  // Schedule operating cash deltas with rev cash lag & optional item-level custom lag
  for (let t = 0; t < T; t++) {
    const e = entries[t];
    if (e.isActual) continue;

    // Split custom-lagged recurring revenue if any item specifies custom cashLagMonths
    let customLagRevSum = 0;
    if (e.ym && Array.isArray(recurringAdjustments)) {
      for (const rec of recurringAdjustments) {
        if (!rec || rec.enabled === false || rec.category !== "rev") continue;
        if (!isYmInRange_(e.ym, rec.startYm, rec.endYm)) continue;
        const customLag = Number(rec.cashLagMonths);
        if (Number.isInteger(customLag) && customLag >= 0 && customLag <= 6 && customLag !== defaultRevLag) {
          const amt = Number(rec.monthlyAmount) || 0;
          customLagRevSum += amt;
          const targetIdx = t + customLag;
          if (targetIdx < T && !entries[targetIdx].isActual) {
            revCashInDelta[targetIdx] += amt * (1 + vatRate);
          }
          const vatIdx = isCashVat ? targetIdx : t;
          if (vatIdx < T && (!isCashVat || !entries[vatIdx].isActual)) {
            outputVatDelta[vatIdx] += amt * vatRate;
          }
        }
      }
    }

    const stdRevDelta = e.deltaRevTotal - customLagRevSum;
    const stdVatBaseDelta = e.deltaRevVatBase - customLagRevSum;
    if (Math.abs(stdRevDelta) > 0.0001 || Math.abs(stdVatBaseDelta) > 0.0001) {
      const targetIdx = t + defaultRevLag;
      if (targetIdx < T && !entries[targetIdx].isActual) {
        revCashInDelta[targetIdx] += stdRevDelta + stdVatBaseDelta * vatRate;
      }
      const vatIdx = isCashVat ? targetIdx : t;
      if (vatIdx < T && (!isCashVat || !entries[vatIdx].isActual)) {
        outputVatDelta[vatIdx] += stdVatBaseDelta * vatRate;
      }
    }

    // Staff & Expenses hit cash in accrual month t (Staff 0% VAT, Expenses +VAT),
    // Profit Share pays according to profit_share_payment (Monthly vs None vs YearlyM12..M18),
    // Making up CoS pays at t + mCosPayLag with optional mCosVatRate,
    // and pipeline commissions use payout-timed cash schedules and item VAT applicability.
    const commCashStaff = hasPayoutTimedCommModel && e.ym ? (Number(commEval.cashStaffByYm[e.ym]) || 0) : 0;
    const commCashExpGross = hasPayoutTimedCommModel && e.ym
      ? (Number(commEval.cashExpNetByYm[e.ym]) || 0) + (Number(commEval.cashExpVatByYm[e.ym]) || 0)
      : 0;
    const commInputVat = hasPayoutTimedCommModel && e.ym
      ? Number(isCashVat ? commEval.cashExpVatByYm[e.ym] : commEval.inputVatByYm[e.ym]) || 0
      : 0;

    const effExpVatBase = e.deltaExpVatBase !== undefined ? e.deltaExpVatBase : e.deltaExpExStaff;
    staffCashOutDelta[t] += e.deltaStaff + (psPayMode === "monthly" ? e.deltaPS : 0) + commCashStaff;
    expCashOutDelta[t] += e.deltaExpExStaff + effExpVatBase * vatRate + commCashExpGross;
    inputVatDelta[t] += effExpVatBase * vatRate + commInputVat;

    if (Math.abs(e.deltaM) > 0.0001) {
      const mCashTarget = t + mCosPayLag;
      if (mCashTarget < T && !entries[mCashTarget].isActual) {
        expCashOutDelta[mCashTarget] += e.deltaM * (1 + mCosVatRate);
      }
      const mVatTarget = isCashVat ? mCashTarget : t;
      if (mVatTarget < T && mCosVatRate > 0 && (!isCashVat || !entries[mVatTarget].isActual)) {
        inputVatDelta[mVatTarget] += e.deltaM * mCosVatRate;
      }
    }
  }

  // Annual Profit Share cash payout schedule (YearlyM12..YearlyM18)
  if (psYearlyMonthIdxInFy >= 11) {
    for (let fy = 0; fy < forecastYears.length; fy++) {
      const fyStart = fy * 12;
      const fyEnd = Math.min(T - 1, fyStart + 11);
      let fyDeltaPsSum = 0;
      for (let t = fyStart; t <= fyEnd; t++) {
        fyDeltaPsSum += entries[t].deltaPS || 0;
      }
      const payIdx = fyStart + psYearlyMonthIdxInFy;
      if (Math.abs(fyDeltaPsSum) > 0.0001 && payIdx < T && !entries[payIdx].isActual) {
        staffCashOutDelta[payIdx] += fyDeltaPsSum;
      }
    }
  }

  if (isTransfersTax) {
    // Transfers mode: transfer net monthly VAT & monthly CT reserve to tax reserve on t + 1 (+1 month lag)
    for (let t = 0; t < T; t++) {
      const e = entries[t];
      if (e.isActual) continue;
      const targetIdx = t + 1;
      if (targetIdx >= T || entries[targetIdx].isActual) continue;

      const netVatMonth = outputVatDelta[t] - inputVatDelta[t];
      if (Math.abs(netVatMonth) > 0.001) {
        vatCashDelta[targetIdx] -= netVatMonth;
      }

      const fyRate =
        taxRateCashByFy && Number.isFinite(Number(taxRateCashByFy[e.fySeq]))
          ? Number(taxRateCashByFy[e.fySeq])
          : corpTaxRate;
      const ctMonthDelta = (e.deltaOp || 0) * fyRate;
      if (Math.abs(ctMonthDelta) > 0.001) {
        corpTaxCashDelta[targetIdx] -= ctMonthDelta;
      }
    }
  } else {
    // Quarterly VAT settlement delta (remit accrued output VAT minus input VAT on quarterEnd + vatLagMonths)
    let qNetVatAccrued = 0;
    for (let t = 0; t < T; t++) {
      qNetVatAccrued += outputVatDelta[t] - inputVatDelta[t];
      const ymMonth = Number(String(entries[t].ym || "").slice(5, 7)) || ((entries[t].mIdx % 12) + 1);
      if (vatQuarterEnds.has(ymMonth)) {
        const settleIdx = t + vatLagMonths;
        if (settleIdx < T && !entries[settleIdx].isActual && Math.abs(qNetVatAccrued) > 0.001) {
          vatCashDelta[settleIdx] -= qNetVatAccrued;
        }
        qNetVatAccrued = 0;
      }
    }

    // Month-9 Corporation Tax delta per forecast FY (if within horizon)
    let basePriorRate = 0;
    let scenPriorRate = 0;
    for (let fy = 0; fy < forecastYears.length; fy++) {
      const fyStart = fy * 12;
      const fyEnd = Math.min(T - 1, fyStart + 11);
      const yrObj = forecastYears[fy]?.yr;
      const yrBop = yrObj?.belowOperatingProfit || null;
      let ctDelta = 0;

      if (yrBop && typeof yrBop === "object") {
        let hasAnyOpDelta = false;
        for (let t = fyStart; t <= fyEnd; t++) {
          if (!entries[t].isActual && Math.abs(entries[t].deltaOp || 0) > 1e-4) {
            hasAnyOpDelta = true;
            break;
          }
        }
        if (yrBop.hasActualBill) {
          ctDelta = 0;
          const eff = Number(yrBop.effectiveRate) || 0;
          if (eff > 0) {
            basePriorRate = eff;
            scenPriorRate = eff;
          }
        } else if (!hasAnyOpDelta && Math.abs(scenPriorRate - basePriorRate) < 1e-6) {
          ctDelta = 0;
          const eff = Number(yrBop.effectiveRate) || 0;
          if (eff > 0) {
            basePriorRate = eff;
            scenPriorRate = eff;
          }
        } else {
          const baseRev12 = new Array(12).fill(0);
          const baseOp12 = new Array(12).fill(0);
          const scenRev12 = new Array(12).fill(0);
          const scenOp12 = new Array(12).fill(0);
          for (let t = fyStart; t <= fyEnd; t++) {
            const e = entries[t];
            const mLocal = t - fyStart;
            baseRev12[mLocal] = e.baseRev || 0;
            baseOp12[mLocal] = e.baseOp || 0;
            scenRev12[mLocal] = (e.baseRev || 0) + (e.isActual ? 0 : (e.deltaRevPnl || 0));
            scenOp12[mLocal] = (e.baseOp || 0) + (e.isActual ? 0 : (e.deltaOp || 0));
          }
          const baseRunwayBop = recomputeScenarioBelowOperatingProfit(yrBop, {
            revenueMonths: baseRev12,
            operatingProfitMonths: baseOp12,
            priorFyEffectiveRate: basePriorRate,
          });
          const scenRunwayBop = recomputeScenarioBelowOperatingProfit(yrBop, {
            revenueMonths: scenRev12,
            operatingProfitMonths: scenOp12,
            priorFyEffectiveRate: scenPriorRate,
          });
          ctDelta =
            (Number(scenRunwayBop?.modelledTaxTotal) || 0) -
            (Number(baseRunwayBop?.modelledTaxTotal) || 0);
          if ((Number(baseRunwayBop?.effectiveRate) || 0) > 0) {
            basePriorRate = Number(baseRunwayBop.effectiveRate);
          }
          if ((Number(scenRunwayBop?.effectiveRate) || 0) > 0) {
            scenPriorRate = Number(scenRunwayBop.effectiveRate);
          }
        }
      } else {
        let fyBaseOp = 0;
        let fyOpDelta = 0;
        for (let t = fyStart; t <= fyEnd; t++) {
          fyBaseOp += entries[t].baseOp || 0;
          fyOpDelta += entries[t].deltaOp;
        }
        const fyRate =
          taxRateCashByFy && Number.isFinite(Number(taxRateCashByFy[fy]))
            ? Number(taxRateCashByFy[fy])
            : corpTaxRate;
        const baseCt = Math.max(0, fyBaseOp * fyRate);
        const scenCt = Math.max(0, (fyBaseOp + fyOpDelta) * fyRate);
        ctDelta = scenCt - baseCt;
      }

      const ctPayIdx = fyEnd + corpTaxPayOffset;
      if (ctPayIdx < T && !entries[ctPayIdx].isActual && Math.abs(ctDelta) > 0.001) {
        corpTaxCashDelta[ctPayIdx] -= ctDelta;
      }
    }
  }

  // Walk baseline & scenario balances forward cleanly by tracking cumulative scenario delta
  // so .5 rounding differences between stored baseClosing and baseOpening + baseNet never
  // accumulate a ±1 phantom delta when no scenario edits are active.
  let rollingBaseClose = lastKnownClosing;
  let rollingCumDelta = 0;
  let hasInitializedBalance = false;

  const months = entries.map((e, t) => {
    const baseHit = e.ym ? cashByYm.get(e.ym) : null;
    const baseOpening = baseHit
      ? baseHit.opening
      : !hasInitializedBalance
        ? lastKnownClosing
        : rollingBaseClose;
    const baseNet = baseHit ? baseHit.net : 0;
    const baseClosing = baseHit ? baseHit.closing : baseOpening + baseNet;
    rollingBaseClose = baseClosing;

    const prevCumDelta = !hasInitializedBalance || e.isActual ? 0 : rollingCumDelta;
    const scenOpening = baseOpening + prevCumDelta;
    hasInitializedBalance = true;

    const netCashDelta = e.isActual
      ? 0
      : revCashInDelta[t] - staffCashOutDelta[t] - expCashOutDelta[t] + vatCashDelta[t] + corpTaxCashDelta[t];

    rollingCumDelta = e.isActual ? 0 : prevCumDelta + netCashDelta;
    const scenNet = e.isActual ? baseNet : baseNet + netCashDelta;
    const scenClosing = e.isActual ? baseClosing : baseClosing + rollingCumDelta;

    return {
      ...e,
      baselineOpening: Math.round(baseOpening),
      baselineNet: Math.round(baseNet),
      baselineClosing: Math.round(baseClosing),
      scenarioOpening: Math.round(scenOpening),
      scenarioNet: Math.round(scenNet),
      scenarioClosing: Math.round(scenClosing),
      cashDelta: Math.round(netCashDelta),
      cumCashDelta: Math.round(rollingCumDelta),
      revCashInDelta: Math.round(revCashInDelta[t]),
      staffCashOutDelta: Math.round(staffCashOutDelta[t]),
      expCashOutDelta: Math.round(expCashOutDelta[t]),
      vatCashDelta: Math.round(vatCashDelta[t]),
      corpTaxCashDelta: Math.round(corpTaxCashDelta[t]),
    };
  });

  const cleanStartYm = normalizeHeaderMonthToYm(startYm);
  let visibleMonths = months;
  if (cleanStartYm) {
    const startIdx = months.findIndex((m) => m.ym && m.ym >= cleanStartYm);
    if (startIdx > 0) {
      visibleMonths = months.slice(startIdx);
    } else if (startIdx === -1 && months.length > 0 && months.some((m) => m.ym)) {
      visibleMonths = [];
    }
  }

  if (
    visibleMonths.length > 0 &&
    maxFutureFys !== null &&
    maxFutureFys !== undefined &&
    Number.isFinite(Number(maxFutureFys)) &&
    Number(maxFutureFys) >= 0
  ) {
    const maxFySeq = visibleMonths[0].fySeq + Math.floor(Number(maxFutureFys));
    visibleMonths = visibleMonths.filter((m) => m.fySeq <= maxFySeq);
  }

  let minScenarioCash = Infinity;
  let minCashMonth = null;
  let zeroCashMonth = null;
  let firstNegativeIdx = -1;

  for (let t = 0; t < visibleMonths.length; t++) {
    const m = visibleMonths[t];
    if (!m.isActual) {
      if (m.scenarioClosing < minScenarioCash) {
        minScenarioCash = m.scenarioClosing;
        minCashMonth = m.label;
      }
      if (m.scenarioClosing < 0 && firstNegativeIdx === -1) {
        firstNegativeIdx = t;
        zeroCashMonth = m.label;
      }
    }
  }

  if (!Number.isFinite(minScenarioCash)) {
    if (visibleMonths.length > 0) {
      for (const m of visibleMonths) {
        if (m.scenarioClosing < minScenarioCash) {
          minScenarioCash = m.scenarioClosing;
          minCashMonth = m.label;
        }
      }
    } else {
      minScenarioCash = 0;
      minCashMonth = null;
    }
  }

  const firstForecastIdx = visibleMonths.findIndex((m) => !m.isActual);
  const runwayMonths =
    firstNegativeIdx !== -1
      ? Math.max(0, firstNegativeIdx - (firstForecastIdx >= 0 ? firstForecastIdx : 0))
      : visibleMonths.filter((m) => !m.isActual).length;

  const first = visibleMonths[0];
  const last = visibleMonths[visibleMonths.length - 1];

  return {
    months: visibleMonths,
    summary: {
      startingCash: first?.scenarioOpening ?? 0,
      endBaselineCash: last?.baselineClosing ?? 0,
      endScenarioCash: last?.scenarioClosing ?? 0,
      deltaEndCash: (last?.scenarioClosing ?? 0) - (last?.baselineClosing ?? 0),
      minScenarioCash: Math.round(minScenarioCash),
      minCashMonth,
      zeroCashMonth,
      runwayMonths,
      horizonMonths: visibleMonths.length,
    },
  };
}

function mutMutSafe_(mutYr, yr) {
  return mutYr && Array.isArray(mutYr.rows) ? mutYr : yr;
}
