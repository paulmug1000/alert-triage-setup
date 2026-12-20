/**
 * ============================================================================
 * PROFIT SHARE CONTEXT HELPER
 * ============================================================================
 * Centralizes per-month and per-FY profit share accrual totals, delivery vs
 * non-delivery splits, Row 238 accrual release balances, and Cash!R8 profit
 * share cashflow projections across Cashflow Recon, PMA Salaries, and Payroll
 * Import.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 14, 15, 17).
 * ============================================================================
 */

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { computeDualFyCalendars, computeFyCalendar, loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { toNumOrZero } from "./calcEngine/outgoingsCalc.js";
import { MONTHLY_48_COLS } from "./phase8BridgeLayoutService.js";
import { unpackDomainVectorsFromStorage_ } from "./calcEngine/pureRelationalCalcEngine.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/profitShareContextHelper.js must never run in browser code."
  );
}

function round2_(val) {
  return Math.round((Number(val) || 0) * 100) / 100;
}

function parseYmNum_(val) {
  if (val === "" || val === null || val === undefined) return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const n = Number(String(val).replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

function formatShortFyLabel_(fyMonths = [], fallbackIdx = 0) {
  if (Array.isArray(fyMonths) && fyMonths.length > 0) {
    const lastYm = String(fyMonths[fyMonths.length - 1]?.ym || fyMonths[0]?.ym || "");
    const m = /^(\d{4})-(\d{2})$/.exec(lastYm);
    if (m) return `FY${m[1].slice(-2)}`;
  }
  return `FY${fallbackIdx + 1}`;
}

function matchesScheduledPayoutMonth_(m, psMode, psModeOffset) {
  if (!psMode || psMode === "none") return { matched: false, sourceFyIdx: -1 };
  if (m < 36) {
    if (
      (m === 11 && psMode === "yearlym12") ||
      (m === 12 && psMode === "yearlym13") ||
      (m === 13 && psMode === "yearlym14") ||
      (m === 14 && psMode === "yearlym15") ||
      (m === 15 && psMode === "yearlym16") ||
      (m === 16 && psMode === "yearlym17") ||
      (m === 17 && psMode === "yearlym18")
    ) {
      return { matched: true, sourceFyIdx: 0 };
    }
    if (
      (m === 23 && psMode === "yearlym12") ||
      (m === 24 && psMode === "yearlym13") ||
      (m === 25 && psMode === "yearlym14") ||
      (m === 26 && psMode === "yearlym15") ||
      (m === 27 && psMode === "yearlym17") ||
      (m === 28 && psMode === "yearlym18")
    ) {
      return { matched: true, sourceFyIdx: 1 };
    }
    if (m === 35 && psMode === "yearlym12") {
      return { matched: true, sourceFyIdx: 2 };
    }
    return { matched: false, sourceFyIdx: -1 };
  }
  if (psModeOffset >= 0) {
    for (let fy = 2; fy < 15; fy++) {
      if (m === fy * 12 + 11 + psModeOffset) {
        return { matched: true, sourceFyIdx: fy };
      }
    }
  }
  return { matched: false, sourceFyIdx: -1 };
}

function extractReleaseByYmMap_(outgoingItems = [], bridgeCal = null) {
  const map = new Map();
  const row238 = (outgoingItems || []).find((it) => it && Number(it.sheet_row_num) === 238);
  if (!row238) return map;

  const ymAmts = row238.monthly_ym_amounts && typeof row238.monthly_ym_amounts === "object" ? row238.monthly_ym_amounts : {};
  for (const [ym, raw] of Object.entries(ymAmts)) {
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    const v = round2_(parseYmNum_(raw));
    if (Math.abs(v) > 1e-9) map.set(ym, v);
  }

  if (bridgeCal?.months?.length >= 36 && row238.monthly_amounts && typeof row238.monthly_amounts === "object") {
    for (let bm = 0; bm < 36; bm++) {
      const ym = bridgeCal.months[bm]?.ym;
      const col = MONTHLY_48_COLS[bm];
      if (!ym || !Number.isInteger(col)) continue;
      if (map.has(ym)) continue;
      const raw = row238.monthly_amounts[String(col)];
      if (raw !== undefined && raw !== null && raw !== "") {
        const v = round2_(parseYmNum_(raw));
        if (Math.abs(v) > 1e-9) map.set(ym, v);
      }
    }
  }

  return map;
}

/**
 * Builds per-month profit share context from preloaded calc vectors or rollups.
 */
export function buildClientProfitShareContext({
  tenantKeyInfo = null,
  fyCalendar = null,
  bridgeFyCalendar = null,
  outgoingsResult = null,
  outgoingsRollups = null,
  bridgeOffsetYears = 0,
  outgoingItems = [],
} = {}) {
  const psPct = toNumOrZero(tenantKeyInfo?.profit_share_pct);
  const psAccrualRule = String(tenantKeyInfo?.profit_share_accrual || "None").trim();
  const psPaymentRule = String(tenantKeyInfo?.profit_share_payment || "None").trim();
  const psMode = psPaymentRule.toLowerCase();
  const enabled = psPct > 0 && psAccrualRule.toLowerCase() !== "none" && psMode !== "none";

  const dual = !fyCalendar && tenantKeyInfo?.fy_start_date ? computeDualFyCalendars(tenantKeyInfo) : null;
  const effFyCal =
    fyCalendar ||
    dual?.pulseFyCalendar ||
    (tenantKeyInfo?.fy_start_date ? computeFyCalendar(tenantKeyInfo.fy_start_date, { fyCount: 3 }) : null);
  const effBridgeCal = bridgeFyCalendar || dual?.bridgeFyCalendar || effFyCal;
  const effBridgeOffset = Number(bridgeOffsetYears || dual?.bridgeOffsetYears || 0);

  const months = Array.isArray(effFyCal?.months) ? effFyCal.months : [];
  const totalMonths = months.length;
  const fyCount = totalMonths > 0 ? Math.ceil(totalMonths / 12) : 0;

  const releaseByYm = extractReleaseByYmMap_(outgoingItems, effBridgeCal);

  // Extract R234, R235, R236 vectors across full horizon
  const r234Vec = new Array(totalMonths).fill(0);
  const r235Vec = new Array(totalMonths).fill(0);
  const r236Vec = new Array(totalMonths).fill(0);

  if (outgoingsResult && Array.isArray(outgoingsResult.R234)) {
    for (let m = 0; m < totalMonths; m++) {
      r234Vec[m] = toNumOrZero(outgoingsResult.R234[m]);
      r235Vec[m] = toNumOrZero(outgoingsResult.R235?.[m]);
      r236Vec[m] = toNumOrZero(outgoingsResult.R236?.[m]);
    }
  } else if (outgoingsRollups?.rows && totalMonths > 0) {
    const r234Row = outgoingsRollups.rows["233"] || {};
    const r235Row = outgoingsRollups.rows["234"] || {};
    const r236Row = outgoingsRollups.rows["235"] || {};
    const wStart = effBridgeOffset * 12;
    for (let bm = 0; bm < 36; bm++) {
      const m = wStart + bm;
      const col = MONTHLY_48_COLS[bm];
      if (m < totalMonths && Number.isInteger(col)) {
        r234Vec[m] = toNumOrZero(r234Row[String(col)]);
        r235Vec[m] = toNumOrZero(r235Row[String(col)]);
        r236Vec[m] = toNumOrZero(r236Row[String(col)]);
      }
    }
  }

  const fyShortLabels = Array.from({ length: fyCount }, (_, fy) =>
    formatShortFyLabel_(months.slice(fy * 12, (fy + 1) * 12), fy)
  );

  const fyAccruedTot = Array.from({ length: fyCount }, (_, fy) => {
    let s = 0;
    for (let m = fy * 12; m < Math.min(totalMonths, (fy + 1) * 12); m++) s += r234Vec[m];
    return round2_(s);
  });
  const fyAccruedDel = Array.from({ length: fyCount }, (_, fy) => {
    let s = 0;
    for (let m = fy * 12; m < Math.min(totalMonths, (fy + 1) * 12); m++) s += r235Vec[m];
    return round2_(s);
  });

  const releasedBySourceFy = Array.from({ length: fyCount }, (_, fy) => {
    const winStart = psMode === "yearlym12" ? fy * 12 : (fy + 1) * 12;
    const winEnd = Math.min(totalMonths, winStart + 12);
    let s = 0;
    for (let m = winStart; m < winEnd; m++) {
      const ym = months[m]?.ym;
      if (ym) s += releaseByYm.get(ym) || 0;
    }
    return round2_(s);
  });

  const psModeMonthMatch = /^yearlym(1[2-8])$/.exec(psMode);
  const psModeOffset = psModeMonthMatch ? Number(psModeMonthMatch[1]) - 12 : -1;

  const byMonth = {};
  for (let m = 0; m < totalMonths; m++) {
    const ym = months[m]?.ym;
    if (!ym) continue;
    const fyIdx = Math.floor(m / 12);
    const sched = matchesScheduledPayoutMonth_(m, psMode, psModeOffset);

    // Default source FY: scheduled source FY if payout month, otherwise prior FY (or current FY if FY1)
    const defaultSrcFy = sched.matched
      ? sched.sourceFyIdx
      : (psMode === "yearlym12" ? fyIdx : Math.max(0, fyIdx - 1));

    const accruedTot = fyAccruedTot[defaultSrcFy] || 0;
    const accruedDel = fyAccruedDel[defaultSrcFy] || 0;
    const delRatio =
      Math.abs(accruedTot) > 1e-9 && Number.isFinite(accruedDel / accruedTot)
        ? Math.max(0, Math.min(1, accruedDel / accruedTot))
        : null;

    const releasedInMonth = round2_(releaseByYm.get(ym) || 0);
    const totalReleasedForFy = round2_(releasedBySourceFy[defaultSrcFy] || 0);
    const remainingToRelease = accruedTot > 0 ? round2_(Math.max(0, accruedTot - totalReleasedForFy)) : 0;
    const suggestedReleaseAmount = releasedInMonth > 0 ? releasedInMonth : remainingToRelease;

    let forecastCashAddition = 0;
    if (outgoingsResult && Array.isArray(outgoingsResult.profitShareCashByMonth)) {
      forecastCashAddition = round2_(toNumOrZero(outgoingsResult.profitShareCashByMonth[m]));
    } else if (sched.matched) {
      if (Math.abs(totalReleasedForFy) <= 1e-9) {
        forecastCashAddition = accruedTot;
      } else if (accruedTot > 0) {
        forecastCashAddition = round2_(Math.max(0, accruedTot - totalReleasedForFy));
      } else {
        forecastCashAddition = totalReleasedForFy > 0 ? 0 : accruedTot;
      }
    }

    byMonth[ym] = {
      monthKey: ym,
      monthIndex: m,
      fyIndex: fyIdx,
      fyLabel: fyShortLabels[fyIdx] || `FY${fyIdx + 1}`,
      isScheduledPayoutMonth: sched.matched,
      sourceFyIndex: defaultSrcFy,
      sourceFyLabel: fyShortLabels[defaultSrcFy] || `FY${defaultSrcFy + 1}`,
      priorFyAccruedTotal: accruedTot,
      priorFyDeliveryRatio: delRatio,
      releasedInMonth,
      totalReleasedForSourceFy: totalReleasedForFy,
      remainingToRelease,
      suggestedReleaseAmount,
      forecastCashAddition,
      isSettledViaPayroll: Boolean(releasedInMonth > 0 && Math.abs(forecastCashAddition) < 0.01),
    };
  }

  return {
    config: {
      enabled,
      pct: psPct,
      accrualRule: psAccrualRule,
      paymentRule: psPaymentRule,
    },
    byMonth,
  };
}

/**
 * Loads targeted profit share context for a client (and specific month YYYY-MM)
 * directly from Supabase with zero `.select("*")` calls.
 */
export async function loadClientProfitShareContextForMonth(sbCtx, monthKey = null) {
  if (!sbCtx?.clientId || !isSupabaseConfigured()) return null;
  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const [tki, dagRes, row238Res, nbRes] = await Promise.all([
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    Promise.resolve(
      supabase
        .from("pulse_calc_dag_states")
        .select("domain_vectors, fy_start_date, fy_count, scenario_id")
        .eq("client_id", sbCtx.clientId)
        .in("scenario_id", ["base", "baseline"])
        .order("scenario_id", { ascending: true })
        .limit(1)
        .maybeSingle()
    ).catch(() => ({ data: null })),
    Promise.resolve(
      supabase
        .from("pulse_outgoing_items")
        .select("id, sheet_row_num, section, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", sbCtx.clientId)
        .eq("sheet_row_num", 238)
        .limit(1)
    ).catch(() => ({ data: [] })),
    Promise.resolve(
      supabase
        .from("pulse_nb_to_find")
        .select("outgoings_rollups")
        .eq("client_id", sbCtx.clientId)
        .maybeSingle()
    ).catch(() => ({ data: null })),
  ]);

  if (!tki?.fy_start_date) return null;

  const dual = computeDualFyCalendars(tki);
  const unpackedDv = unpackDomainVectorsFromStorage_(dagRes?.data?.domain_vectors);
  const outgoingsResult = unpackedDv?.outgoingsResult || null;
  const outgoingsRollups = nbRes?.data?.outgoings_rollups || null;
  const outgoingItems = Array.isArray(row238Res?.data) ? row238Res.data : [];

  const ctx = buildClientProfitShareContext({
    tenantKeyInfo: tki,
    fyCalendar: dual?.pulseFyCalendar || null,
    bridgeFyCalendar: dual?.bridgeFyCalendar || null,
    outgoingsResult,
    outgoingsRollups,
    bridgeOffsetYears: dual?.bridgeOffsetYears || 0,
    outgoingItems,
  });

  const cleanYm = String(monthKey || "").trim();
  return {
    ...ctx,
    month: cleanYm ? ctx.byMonth?.[cleanYm] || null : null,
  };
}
