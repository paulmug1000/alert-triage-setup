/**
 * ============================================================================
 * NB-TO-FIND MULTI-YEAR CASHFLOW SERIES ENGINE
 * (`services/calcEngine/nbCashSeriesCalc.js`)
 * ============================================================================
 * Phase 3.2 of the Cashflow Forecasting overhaul:
 *   Computes continuous N-FY cashflow deltas for New Business to Find
 *   (`NBtoFind`) targets across all financial years (solving the FY2/FY3
 *   cash cliff when uncontracted targets aren't yet in Confirmed/Pipeline).
 *
 *   Strictly leaves canonical `Cash` Table 1 (Excluding pipeline) and
 *   Table 2 (Including pipeline) 100% untouched (`AGENTS.md` Rule 14).
 *
 *   `computeNbToFind` row alignment (`outgoingsCalc.js:1730`, `statementsCalc.js:133`):
 *     - `nbToFindResult.R18[m]` is the effective monthly `NBtoFind` gross revenue
 *       (in both Revenue and Income modes — never add `R23` onto `R18`).
 *     - `nbToFindResult.R23[m]` is the effective monthly `NBtoFind` direct costs.
 *     - `performanceResult.rows.R7[m]` / `R15[m]` provide exact fallbacks when
 *       raw `nbToFindResult` is absent.
 *
 *   Zero double-counting with `Cash` Table 2 (`Including pipeline`):
 *     - `Cash` Table 2 ALREADY embeds `NBtoFind` impacts inside `Outgoings!R111`
 *       (Making up CoS -> Cash R54), `Outgoings!R234` (Profit Share -> Cash R8/R50),
 *       and `Performance!R58/R63` (Corporation Tax -> Cash R61), while omitting
 *       `NBtoFind` cash incoming, uncontracted pass-through direct costs, and
 *       `NBtoFind` VAT.
 *     - Therefore `nb_net_cash_delta[m]` = `nb_cash_in[m] + nb_direct_costs_out[m] + nb_vat_delta[m]`
 *       is the exact non-double-counted additive delta onto `Cash` Table 2, and
 *       standalone attribution deltas are exposed on both `series` and
 *       `embeddedInTable2`.
 *
 *   Pure deterministic math — zero DB/API calls, zero 2D grid reads.
 * ============================================================================
 */

import { isWave9FormulaV2Active } from "./wave9FormulaVersion.js";
import { isWave10DirectCostsV2Active } from "./wave10DirectCostsVersion.js";
import { toNumOrZero } from "./outgoingsCalc.js";
import { computeVatQuarterIndex } from "./statementsCalc.js";

export const NB_CASH_METRIC_KEYS = Object.freeze([
  "nb_cash_in",
  "nb_direct_costs_out",
  "nb_making_up_cos_delta",
  "nb_vat_delta",
  "nb_profit_share_delta",
  "nb_corp_tax_delta",
  "nb_net_cash_delta",
  "nb_cumulative_cash_delta",
]);

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function resolveProfitShareSchedule(profitSharePaymentStr) {
  const s = String(profitSharePaymentStr || "None").trim().toLowerCase();
  if (!s || s === "none") return { mode: "none", yearlyMonthIdxInFy: -1 };
  if (s === "monthly") return { mode: "monthly", yearlyMonthIdxInFy: -1 };
  const m = /^yearly\s*m\s*(\d{1,2})$/i.exec(s);
  if (m) {
    const num = parseInt(m[1], 10);
    if (num >= 12 && num <= 24) return { mode: "yearly", yearlyMonthIdxInFy: num - 1 };
  }
  // Mirror outgoingsCalc.js exact parser: unknown strings yield no payout (B03-15)
  return { mode: "none", yearlyMonthIdxInFy: -1 };
}

function resolveNbLagMonths(tenantKeyInfo) {
  const extra = tenantKeyInfo?.key_info_extra;
  const explicit = extra && typeof extra === "object" ? extra.nbCashLagMonths : undefined;
  if (explicit !== undefined && explicit !== null && explicit !== "") {
    const n = parseInt(String(explicit), 10);
    if (Number.isInteger(n) && n >= 0 && n <= 6) return n;
  }
  const defaultDays = Number(tenantKeyInfo?.default_days_to_pay);
  if (Number.isFinite(defaultDays) && defaultDays >= 0) {
    return Math.max(0, Math.min(6, Math.round(defaultDays / 30)));
  }
  return 1;
}

/**
 * Computes continuous N-FY NBtoFind cashflow vectors aligned verbatim to
 * `computeNbToFind` (`R18` gross revenue, `R23` direct costs) and `Cash` Table 2.
 */
export function computeNbToFindCashflowSeries({
  fyCalendar = undefined,
  fyCount = 3,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  nbToFindResult = null,
  outgoingsResult = null,
  calcsRollups = null,
  performanceResult = null,
} = {}) {
  const months = fyCalendar?.months || [];
  const totalMonths = months.length || Math.max(3, Number(fyCount) || 3) * 12;
  const effFyCount = Math.max(1, Math.ceil(totalMonths / 12));

  const lagMonths = resolveNbLagMonths(tenantKeyInfo);
  const vatRate = Math.max(0, toNumOrZero(tenantKeyInfo?.vat_rate ?? 0.2));
  const isCashVat = String(tenantKeyInfo?.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash");
  const isTransfersTax = String(tenantKeyInfo?.tax_payment_method || "Standard").trim().toLowerCase().includes("transfer");
  const isIncome = String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const isContrDC = String(tenantKeyInfo?.direct_costs_mode || "Contractors").trim().toLowerCase() === "contractors";
  const v10 = isWave10DirectCostsV2Active(tenantKeyInfo);
  const useGpNo = String(tenantKeyInfo?.use_gross_profit_method || "Yes").trim().toLowerCase() === "no";
  const profitSharePct = Math.max(0, toNumOrZero(tenantKeyInfo?.profit_share_pct ?? 0));
  const profitShareNone = String(tenantKeyInfo?.profit_share_accrual || "None").trim().toLowerCase() === "none";
  const psSchedule = resolveProfitShareSchedule(tenantKeyInfo?.profit_share_payment);

  const vatQIdx = computeVatQuarterIndex(tenantKeyInfo, fyCalendar);
  const defaultCorpTaxRate = Math.max(
    0,
    Math.min(1, toNumOrZero(tenantKeyInfo?.key_info_extra?.corpTaxRate ?? 0.25))
  );

  // Per-FY corporation tax rates from Performance R55 when available
  const taxRateByFy = Array.from({ length: effFyCount }, (_, fy) => {
    const perfRate = performanceResult?.rows?.R55?.[fy * 12];
    if (perfRate !== undefined && perfRate !== null && perfRate !== "") {
      const n = Number(perfRate);
      if (Number.isFinite(n) && n >= 0 && n <= 1) return n;
    }
    return defaultCorpTaxRate;
  });

  // Extract monthly NBtoFind gross revenue (R18 / Performance R7) and direct costs (R23 / Performance R15)
  const nb18Vec = new Array(totalMonths).fill(0);
  const nb23Vec = new Array(totalMonths).fill(0);
  const nbContrVec = new Array(totalMonths).fill(0);
  const nbPtVec = new Array(totalMonths).fill(0);
  let hasAnyNb = false;
  for (let m = 0; m < totalMonths; m++) {
    const rawR15 = nbToFindResult?.R23?.[m] ?? performanceResult?.rows?.R15?.[m];
    const d = Math.abs(toNumOrZero(rawR15));
    const cD = v10 ? Math.abs(toNumOrZero(nbToFindResult?.R23_contractor?.[m])) : (isContrDC ? d : 0);
    const pD = v10 ? Math.abs(toNumOrZero(nbToFindResult?.R23_passthrough?.[m])) : (isContrDC ? 0 : d);
    const hasPerfR7 = performanceResult?.rows?.R7?.[m] !== undefined && performanceResult?.rows?.R7?.[m] !== null && performanceResult?.rows?.R7?.[m] !== "";
    const rawR18 =
      nbToFindResult?.R18?.[m] ??
      (hasPerfR7
        ? performanceResult.rows.R7[m]
        : isIncome && performanceResult?.rows?.R23?.[m] !== undefined
          ? toNumOrZero(performanceResult.rows.R23[m]) + d
          : undefined);
    const r = toNumOrZero(rawR18);
    nb18Vec[m] = r;
    nb23Vec[m] = d;
    nbContrVec[m] = cD;
    nbPtVec[m] = pD;
    if (Math.abs(r) > 0.005 || Math.abs(d) > 0.005) hasAnyNb = true;
  }

  const nb_cash_in = new Array(totalMonths).fill(0);
  const nb_direct_costs_out = new Array(totalMonths).fill(0);
  const nb_making_up_cos_delta = new Array(totalMonths).fill(0);
  const nb_vat_delta = new Array(totalMonths).fill(0);
  const nb_profit_share_delta = new Array(totalMonths).fill(0);
  const nb_corp_tax_delta = new Array(totalMonths).fill(0);
  const nb_net_cash_delta = new Array(totalMonths).fill(0);
  const nb_cumulative_cash_delta = new Array(totalMonths).fill(0);

  if (!hasAnyNb) {
    return {
      lagMonths,
      hasAnyNb: false,
      months: months.map((m) => m?.ym || ""),
      series: {
        nb_cash_in,
        nb_direct_costs_out,
        nb_making_up_cos_delta,
        nb_vat_delta,
        nb_profit_share_delta,
        nb_corp_tax_delta,
        nb_net_cash_delta,
        nb_cumulative_cash_delta,
      },
      embeddedInTable2: {
        nb_making_up_cos_delta,
        nb_profit_share_delta,
        nb_corp_tax_delta,
      },
    };
  }

  const outputVatDelta = new Array(totalMonths).fill(0);
  const inputVatDelta = new Array(totalMonths).fill(0);
  const deltaPsByMonth = new Array(totalMonths).fill(0);
  const deltaOpByMonth = new Array(totalMonths).fill(0);

  const a112Pct = Math.max(0, toNumOrZero(tenantKeyInfo?.making_up_cos_pct ?? 0));
  const r112HardZero = outgoingsResult?.R112HardZero || null;
  const r111Vec = outgoingsResult?.R111 || null;
  const psRatio = !profitShareNone && profitSharePct > 0 ? profitSharePct : 0;

  for (let m = 0; m < totalMonths; m++) {
    const nb18 = nb18Vec[m];
    const nb23 = nb23Vec[m];
    if (Math.abs(nb18) <= 0.005 && Math.abs(nb23) <= 0.005) continue;

    // 1) Cash in: nb18 is already gross revenue in both Revenue and Income modes
    const cashTarget = m + lagMonths;
    if (cashTarget < totalMonths) {
      nb_cash_in[cashTarget] += nb18 * (1 + vatRate);
    }

    // 2) Direct costs: if Contractors mode AND Outgoings!R111 Making-up CoS is active
    //    for month m, Cash Table 2 Row 54 already tops up delivery CoS.
    const isHardZero = Boolean(Array.isArray(r112HardZero) && r112HardZero[m] === true);
    const hasPositiveR111 = Boolean(Array.isArray(r111Vec) && toNumOrZero(r111Vec[m]) > 0.005);
    const makingUpActiveForMonth = !useGpNo && a112Pct > 0 && !isHardZero && hasPositiveR111;

    if (v10) {
      const cCost = nbContrVec[m];
      const pCost = nbPtVec[m];
      if (cashTarget < totalMonths) {
        if (cCost > 0 && !makingUpActiveForMonth) nb_direct_costs_out[cashTarget] -= cCost * (1 + vatRate);
        if (pCost > 0) nb_direct_costs_out[cashTarget] -= pCost;
      }
      const vatIdx = isCashVat ? cashTarget : m;
      if (vatIdx < totalMonths) {
        outputVatDelta[vatIdx] += nb18 * vatRate;
        if (cCost > 0 && !makingUpActiveForMonth) inputVatDelta[vatIdx] += cCost * vatRate;
      }
    } else {
      if (nb23 > 0 && !(isContrDC && makingUpActiveForMonth) && cashTarget < totalMonths) {
        nb_direct_costs_out[cashTarget] -= nb23 * (1 + (isContrDC ? vatRate : 0));
      }

      // 3) Output & Input VAT deltas on non-double-counted NBtoFind cash lines
      const vatIdx = isCashVat ? cashTarget : m;
      if (vatIdx < totalMonths) {
        outputVatDelta[vatIdx] += nb18 * vatRate;
        if (nb23 > 0 && isContrDC && !makingUpActiveForMonth) {
          inputVatDelta[vatIdx] += nb23 * vatRate;
        }
      }
    }

    // 4) Standalone attribution deltas already embedded inside Cash Table 2
    //    (Making up CoS -> R54, Profit Share -> R8/R50, Corp Tax -> R61)
    const deltaM = !useGpNo && a112Pct > 0 && !isHardZero ? Math.max(0, nb18 * a112Pct) : 0;
    // Subtract nb23 in No-GP mode (where R111/R227 do not absorb delivery CoS); keep GP-mode Revenue+Contractors contract (cat191.4, B03-03)
    const prePsOp = v10
      ? (!useGpNo ? nb18 - nbPtVec[m] - deltaM : nb18 - nb23 - deltaM)
      : (!isIncome && isContrDC && !useGpNo ? nb18 - deltaM : nb18 - nb23 - deltaM);
    const deltaPs = psRatio > 0 && prePsOp > 0 ? prePsOp * psRatio : 0;
    const deltaOp = prePsOp - deltaPs;

    deltaPsByMonth[m] = deltaPs;
    deltaOpByMonth[m] = deltaOp;

    if (Math.abs(deltaM) > 0.005) {
      nb_making_up_cos_delta[m] -= deltaM * (1 + vatRate);
    }
    if (Math.abs(deltaPs) > 0.005 && psSchedule.mode === "monthly") {
      nb_profit_share_delta[m] -= deltaPs;
    }
  }

  // Annual Profit Share cash payout schedule (attribution series)
  if (psSchedule.mode === "yearly" && psSchedule.yearlyMonthIdxInFy >= 11) {
    for (let fy = 0; fy < effFyCount; fy++) {
      const fStart = fy * 12;
      const fEnd = Math.min(totalMonths, fStart + 12);
      let fyPsSum = 0;
      for (let m = fStart; m < fEnd; m++) fyPsSum += deltaPsByMonth[m];
      const payIdx = fStart + psSchedule.yearlyMonthIdxInFy;
      if (Math.abs(fyPsSum) > 0.005 && payIdx < totalMonths) {
        nb_profit_share_delta[payIdx] -= fyPsSum;
      }
    }
  }

  // 5) VAT settlement (delta on Table 2) & Corporation Tax (attribution embedded in Table 2)
  if (isTransfersTax) {
    for (let m = 0; m < totalMonths; m++) {
      const tIdx = m + 1;
      if (tIdx >= totalMonths) continue;
      const netVat = outputVatDelta[m] - inputVatDelta[m];
      if (Math.abs(netVat) > 0.005) nb_vat_delta[tIdx] -= netVat;
      const fy = Math.floor(m / 12);
      const ct = deltaOpByMonth[m] * (taxRateByFy[fy] ?? defaultCorpTaxRate);
      if (Math.abs(ct) > 0.005) nb_corp_tax_delta[tIdx] -= ct;
    }
  } else {
    // Exact quarterly VAT settlement parity with `computeVat` (`VAT!R32..R35` / HMRC 1m+7d schedule)
    const netVatByMonth = new Array(totalMonths).fill(0);
    for (let m = 0; m < totalMonths; m++) {
      netVatByMonth[m] = outputVatDelta[m] - inputVatDelta[m];
    }
    const v91 = isWave9FormulaV2Active(tenantKeyInfo);
    for (let m = 0; m < totalMonths; m++) {
      const slotQ = (m % 3) + 1;
      if (slotQ === vatQIdx && m >= (v91 ? 3 : 4)) {
        const qNetVat = (m >= 4 ? netVatByMonth[m - 4] : 0) + netVatByMonth[m - 3] + netVatByMonth[m - 2];
        if (Math.abs(qNetVat) > 0.005) {
          nb_vat_delta[m] -= qNetVat;
        }
      }
    }
    for (let fy = 0; fy < effFyCount; fy++) {
      const fStart = fy * 12;
      const fEnd = Math.min(totalMonths, fStart + 12);
      let fyOpDelta = 0;
      for (let m = fStart; m < fEnd; m++) fyOpDelta += deltaOpByMonth[m];
      const ctPayIdx = fStart + 20;
      if (ctPayIdx < totalMonths && fyOpDelta > 0.005) {
        nb_corp_tax_delta[ctPayIdx] -= fyOpDelta * (taxRateByFy[fy] ?? defaultCorpTaxRate);
      }
    }
  }

  // 6) Non-double-counted net & cumulative cashflow delta onto Table 2
  let running = 0;
  for (let m = 0; m < totalMonths; m++) {
    nb_cash_in[m] = round2(nb_cash_in[m]);
    nb_direct_costs_out[m] = round2(nb_direct_costs_out[m]);
    nb_making_up_cos_delta[m] = round2(nb_making_up_cos_delta[m]);
    nb_vat_delta[m] = round2(nb_vat_delta[m]);
    nb_profit_share_delta[m] = round2(nb_profit_share_delta[m]);
    nb_corp_tax_delta[m] = round2(nb_corp_tax_delta[m]);
    const net = round2(nb_cash_in[m] + nb_direct_costs_out[m] + nb_vat_delta[m]);
    nb_net_cash_delta[m] = net;
    running = round2(running + net);
    nb_cumulative_cash_delta[m] = running;
  }

  void calcsRollups;

  return {
    lagMonths,
    hasAnyNb: true,
    months: months.map((m) => m?.ym || ""),
    series: {
      nb_cash_in,
      nb_direct_costs_out,
      nb_making_up_cos_delta,
      nb_vat_delta,
      nb_profit_share_delta,
      nb_corp_tax_delta,
      nb_net_cash_delta,
      nb_cumulative_cash_delta,
    },
    embeddedInTable2: {
      nb_making_up_cos_delta,
      nb_profit_share_delta,
      nb_corp_tax_delta,
    },
  };
}
