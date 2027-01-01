// @ts-check
/**
 * ============================================================================
 * PURE UNIFIED RETAINER LIFECYCLE ENGINE
 * (`utils/retainerLifecycleEngine.js`)
 * ============================================================================
 * Browser + server safe deterministic engine for:
 *   - Effective-dated rate tiers (renewals, uplifts, pauses, product line shifts)
 *   - Per-month pause & manual override states (replaces `[VarRetainer]` clones)
 *   - Decoupled billing cadences (`1, 2, 3, 6, 12` months; `upfront | in_month | arrears`)
 *     vs monthly delivery recognition via deterministic `billing_group_key`
 *
 * Strictly zero Node/DB/Sheets imports.
 * ============================================================================
 */

import { parseJobDateToYmdParts, ymToMmmYyLabel } from "./jobRecognitionScheduleEngine.js";
import {
  isDraftExpense,
  isDraftInvoice,
  isNoEndDateSentinel,
  isPlaceholderExpense,
  isPlaceholderInvoice,
} from "./helpers.js";

const MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const YM_RE = /^\d{4}-\d{2}$/;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

export const VALID_BILLING_INTERVALS = new Set([1, 2, 3, 6, 12]);
export const VALID_BILLING_TIMINGS = new Set(["upfront", "in_month", "arrears"]);
export const VALID_PERIOD_STATUSES = new Set(["active", "paused", "closed_pin"]);
export const VALID_TIER_STATUSES = new Set(["active", "paused"]);

function toNum(val, fallback = 0) {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const cleaned = String(val ?? "").replace(/[£$€,\s]/g, "");
  if (!cleaned) return fallback;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

function daysInUtcMonth(year, month1) {
  return new Date(Date.UTC(year, month1, 0)).getUTCDate();
}

/**
 * Adds `delta` whole months to a `"YYYY-MM"` string.
 * @param {string} ym
 * @param {number} delta
 * @returns {string}
 */
export function ymAddMonths(ym, delta) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const total = Number(m[1]) * 12 + (Number(m[2]) - 1) + Math.trunc(Number(delta) || 0);
  const yr = Math.floor(total / 12);
  const mo0 = ((total % 12) + 12) % 12;
  return `${String(yr).padStart(4, "0")}-${String(mo0 + 1).padStart(2, "0")}`;
}

/**
 * Compares two `"YYYY-MM"` strings lexicographically.
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
export function ymCompare(a, b) {
  return String(a || "").localeCompare(String(b || ""));
}

/**
 * Builds an inclusive ascending array of `"YYYY-MM"` values between `startYm` and `endYm`.
 * @param {string} startYm
 * @param {string} endYm
 * @param {{ maxMonths?: number }} [opts]
 * @returns {string[]}
 */
export function ymSpanList(startYm, endYm, { maxMonths = 240 } = {}) {
  if (!YM_RE.test(startYm) || !YM_RE.test(endYm) || ymCompare(startYm, endYm) > 0) return [];
  const cap = Math.max(1, Math.min(240, Number(maxMonths) || 240));
  const out = [];
  let cur = startYm;
  while (ymCompare(cur, endYm) <= 0 && out.length < cap) {
    out.push(cur);
    cur = ymAddMonths(cur, 1);
  }
  return out;
}

/**
 * Returns month start/end dates in both ISO `YYYY-MM-DD` and sheet `d-MMM-yy` format.
 * @param {string} ym
 * @returns {{ startYmd: string, endYmd: string, startSheetDate: string, endSheetDate: string }}
 */
export function ymToStartEndDates(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return { startYmd: "", endYmd: "", startSheetDate: "", endSheetDate: "" };
  const yr = Number(m[1]);
  const mo1 = Number(m[2]);
  const dim = daysInUtcMonth(yr, mo1);
  const mm = String(mo1).padStart(2, "0");
  const yy = String(yr).slice(-2);
  const mmm = MONTH_NAMES[mo1 - 1];
  return {
    startYmd: `${yr}-${mm}-01`,
    endYmd: `${yr}-${mm}-${String(dim).padStart(2, "0")}`,
    startSheetDate: `1-${mmm}-${yy}`,
    endSheetDate: `${dim}-${mmm}-${yy}`,
  };
}

/**
 * Clamps `sendDay` (`1..31`) to the calendar month length and formats `{ ymd, sheetDate }`.
 * @param {string} ym
 * @param {number} sendDay
 * @returns {{ ymd: string, sheetDate: string }}
 */
export function computeSendDateForMonth(ym, sendDay = 28) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return { ymd: "", sheetDate: "" };
  const yr = Number(m[1]);
  const mo1 = Number(m[2]);
  const dim = daysInUtcMonth(yr, mo1);
  const rawDay = Math.trunc(Number(sendDay) || 28);
  const clamped = Math.max(1, Math.min(dim, rawDay));
  const mm = String(mo1).padStart(2, "0");
  const dd = String(clamped).padStart(2, "0");
  const yy = String(yr).slice(-2);
  const mmm = MONTH_NAMES[mo1 - 1];
  return {
    ymd: `${yr}-${mm}-${dd}`,
    sheetDate: `${clamped}-${mmm}-${yy}`,
  };
}

/**
 * Formats `"2026-04"` -> `"Apr 26"` for compact UI display.
 * @param {string} ym
 * @returns {string}
 */
export function formatYmShortLabel(ym) {
  return ymToMmmYyLabel(ym).replace("-", " ");
}

/**
 * Normalizes a single rate tier record (accepting DB snake_case or domain camelCase).
 * @param {any} raw
 * @returns {import("../types/pulse-domain.js").RetainerRateTierRow | null}
 */
export function normalizeSingleRateTier(raw) {
  if (!raw || typeof raw !== "object") return null;
  const fromYm = String(raw.effectiveFromYm ?? raw.effective_from_ym ?? "").trim();
  if (!YM_RE.test(fromYm)) return null;
  const rawTo = String(raw.effectiveToYm ?? raw.effective_to_ym ?? "").trim();
  const toYm = YM_RE.test(rawTo) ? rawTo : null;
  const rawInt = Math.trunc(Number(raw.billingIntervalMonths ?? raw.billing_interval_months ?? 1) || 1);
  const interval = VALID_BILLING_INTERVALS.has(rawInt) ? rawInt : 1;
  const rawTiming = String(raw.billingTiming ?? raw.billing_timing ?? "upfront").trim().toLowerCase();
  const timing = VALID_BILLING_TIMINGS.has(rawTiming) ? /** @type {any} */ (rawTiming) : "upfront";
  const rawDay = Math.trunc(Number(raw.invoiceSendDay ?? raw.invoice_send_day ?? 28) || 28);
  const sendDay = Math.max(1, Math.min(31, rawDay));
  const rawStatus = String(raw.tierStatus ?? raw.tier_status ?? "active").trim().toLowerCase();
  const tierStatus = VALID_TIER_STATUSES.has(rawStatus) ? /** @type {any} */ (rawStatus) : "active";
  return {
    id: raw.id ? String(raw.id) : null,
    clientId: raw.clientId ?? raw.client_id ?? undefined,
    retainerSeriesId: raw.retainerSeriesId ?? raw.retainer_series_id ?? undefined,
    effectiveFromYm: fromYm,
    effectiveToYm: toYm && ymCompare(toYm, fromYm) >= 0 ? toYm : null,
    monthlyRevenue: ROUND2(toNum(raw.monthlyRevenue ?? raw.monthly_revenue, 0)),
    monthlyDirectCosts: ROUND2(toNum(raw.monthlyDirectCosts ?? raw.monthly_direct_costs, 0)),
    monthlyContractorCosts:
      raw.monthlyContractorCosts !== undefined && raw.monthlyContractorCosts !== null
        ? ROUND2(toNum(raw.monthlyContractorCosts, 0))
        : raw.monthly_contractor_costs !== undefined && raw.monthly_contractor_costs !== null
          ? ROUND2(toNum(raw.monthly_contractor_costs, 0))
          : undefined,
    monthlyPassthroughCosts:
      raw.monthlyPassthroughCosts !== undefined && raw.monthlyPassthroughCosts !== null
        ? ROUND2(toNum(raw.monthlyPassthroughCosts, 0))
        : raw.monthly_passthrough_costs !== undefined && raw.monthly_passthrough_costs !== null
          ? ROUND2(toNum(raw.monthly_passthrough_costs, 0))
          : undefined,
    billingIntervalMonths: interval,
    billingTiming: timing,
    invoiceSendDay: sendDay,
    tierStatus,
    productLine: String(raw.productLine ?? raw.product_line ?? "").trim(),
    changeReason: String(raw.changeReason ?? raw.change_reason ?? "").trim(),
    createdBy: String(raw.createdBy ?? raw.created_by ?? "").trim(),
  };
}

/**
 * Sorts tiers ascending by `effectiveFromYm`, closes open-ended tiers when a later tier begins,
 * and synthesizes a baseline tier from `fallbackSeries`/`fallbackJob` when `rawTiers` is empty.
 * @param {any[]} rawTiers
 * @param {any} [fallbackSeries]
 * @param {any} [fallbackJob]
 * @returns {import("../types/pulse-domain.js").RetainerRateTierRow[]}
 */
export function normalizeRateTiers(rawTiers = [], fallbackSeries = null, fallbackJob = null) {
  const seen = new Map();
  for (const raw of Array.isArray(rawTiers) ? rawTiers : []) {
    const n = normalizeSingleRateTier(raw);
    if (n) seen.set(n.effectiveFromYm, n);
  }

  let list = [...seen.values()].sort((a, b) => ymCompare(a.effectiveFromYm, b.effectiveFromYm));
  if (list.length === 0 && (fallbackSeries || fallbackJob)) {
    const startParsed =
      parseJobDateToYmdParts(fallbackSeries?.start_date) ||
      parseJobDateToYmdParts(fallbackJob?.start_date);
    const fromYm = startParsed?.ym || "2000-01";
    const endRaw = fallbackSeries?.end_date ?? fallbackJob?.end_date ?? "";
    const noEnd = Boolean(fallbackSeries?.no_end_date ?? fallbackJob?.no_end_date ?? isNoEndDateSentinel(endRaw));
    const endParsed = !noEnd ? parseJobDateToYmdParts(endRaw) : null;
    const rawInt = Math.trunc(Number(fallbackSeries?.billing_interval_months ?? 1) || 1);
    list = [
      {
        id: null,
        clientId: fallbackSeries?.client_id ?? fallbackJob?.client_id ?? undefined,
        retainerSeriesId: fallbackSeries?.id ?? fallbackJob?.retainer_series_id ?? undefined,
        effectiveFromYm: fromYm,
        effectiveToYm: endParsed && ymCompare(endParsed.ym, fromYm) >= 0 ? endParsed.ym : null,
        monthlyRevenue: ROUND2(toNum(fallbackSeries?.base_revenue ?? fallbackJob?.revenue, 0)),
        monthlyDirectCosts: ROUND2(toNum(fallbackSeries?.base_direct_costs ?? fallbackJob?.direct_costs, 0)),
        monthlyContractorCosts:
          fallbackSeries?.base_contractor_costs !== undefined && fallbackSeries?.base_contractor_costs !== null
            ? ROUND2(toNum(fallbackSeries.base_contractor_costs, 0))
            : fallbackJob?.jc_contractor_costs !== undefined && fallbackJob?.jc_contractor_costs !== null
              ? ROUND2(toNum(fallbackJob.jc_contractor_costs, 0))
              : undefined,
        monthlyPassthroughCosts:
          fallbackSeries?.base_passthrough_costs !== undefined && fallbackSeries?.base_passthrough_costs !== null
            ? ROUND2(toNum(fallbackSeries.base_passthrough_costs, 0))
            : fallbackJob?.jc_external_costs !== undefined && fallbackJob?.jc_external_costs !== null
              ? ROUND2(toNum(fallbackJob.jc_external_costs, 0))
              : undefined,
        billingIntervalMonths: VALID_BILLING_INTERVALS.has(rawInt) ? rawInt : 1,
        billingTiming: "upfront",
        invoiceSendDay: Math.max(1, Math.min(31, Math.trunc(Number(fallbackSeries?.invoice_send_day ?? 28) || 28))),
        tierStatus: "active",
        productLine: String(fallbackSeries?.product_line ?? fallbackJob?.product_line ?? "").trim(),
        changeReason: "Baseline contract terms",
        createdBy: "",
      },
    ];
  }

  for (let i = 0; i < list.length - 1; i++) {
    const cur = list[i];
    const next = list[i + 1];
    const prevMonthOfNext = ymAddMonths(next.effectiveFromYm, -1);
    if (!cur.effectiveToYm || ymCompare(cur.effectiveToYm, prevMonthOfNext) > 0) {
      if (ymCompare(prevMonthOfNext, cur.effectiveFromYm) >= 0) {
        cur.effectiveToYm = prevMonthOfNext;
      } else {
        cur.effectiveToYm = cur.effectiveFromYm;
      }
    }
  }

  return list;
}

/**
 * Resolves the effective rate tier covering `periodYm`.
 * @param {import("../types/pulse-domain.js").RetainerRateTierRow[]} normalizedTiers
 * @param {string} periodYm
 * @returns {import("../types/pulse-domain.js").RetainerRateTierRow | null}
 */
export function resolveEffectiveTierForYm(normalizedTiers = [], periodYm) {
  if (!Array.isArray(normalizedTiers) || normalizedTiers.length === 0) return null;
  if (!YM_RE.test(String(periodYm || "").trim())) return normalizedTiers[0] || null;
  const ym = String(periodYm).trim();
  for (const t of normalizedTiers) {
    if (ymCompare(t.effectiveFromYm, ym) <= 0 && (!t.effectiveToYm || ymCompare(ym, t.effectiveToYm) <= 0)) {
      return t;
    }
  }
  if (ymCompare(ym, normalizedTiers[0].effectiveFromYm) < 0) return normalizedTiers[0];
  return null;
}

/**
 * Extracts lifecycle flags safely from either typed `0076` columns or pre-`0076` `metadata._lifecycle`.
 * @param {any} periodRow
 */
export function readRetainerPeriodLifecycle(periodRow) {
  const metaLc = periodRow?.metadata && typeof periodRow.metadata === "object"
    ? periodRow.metadata._lifecycle
    : null;
  const hasTypedStatus = Boolean(
    periodRow && Object.prototype.hasOwnProperty.call(periodRow, "period_status") && periodRow.period_status
  );
  const rawStatus = String(
    (hasTypedStatus ? periodRow.period_status : metaLc?.periodStatus ?? metaLc?.period_status) || "active"
  ).trim().toLowerCase();
  const periodStatus = VALID_PERIOD_STATUSES.has(rawStatus) ? /** @type {import("../types/pulse-domain.js").RetainerPeriodStatus} */ (rawStatus) : "active";

  const hasTypedTier = Boolean(periodRow && Object.prototype.hasOwnProperty.call(periodRow, "rate_tier_id"));
  const rateTierId = (hasTypedTier ? periodRow.rate_tier_id : metaLc?.rateTierId ?? metaLc?.rate_tier_id) || null;

  const hasTypedOverride = Boolean(periodRow && Object.prototype.hasOwnProperty.call(periodRow, "is_manual_override"));
  const hasExplicitRevOrDcFlag =
    periodRow?.metadata?.revenueOverridden === true ||
    periodRow?.metadata?.directCostOverridden === true;
  const wholePeriodManualOverride = Boolean(
    !hasExplicitRevOrDcFlag &&
      (hasTypedOverride ? periodRow.is_manual_override : (metaLc?.isManualOverride ?? metaLc?.is_manual_override))
  );
  const isManualOverride = Boolean(wholePeriodManualOverride || hasExplicitRevOrDcFlag);

  const hasTypedGroup = Boolean(periodRow && Object.prototype.hasOwnProperty.call(periodRow, "billing_group_key"));
  const billingGroupKey = String(
    (hasTypedGroup ? periodRow.billing_group_key : (metaLc?.billingGroupKey ?? metaLc?.billing_group_key)) || ""
  ).trim();

  return { rateTierId, periodStatus, isManualOverride, wholePeriodManualOverride, billingGroupKey };
}

/**
 * Compiles a complete unified retainer contract timeline with effective-dated rate tiers,
 * pause periods, manual month overrides, closed-month pins, and decoupled multi-month
 * billing groups (`billing_group_key`).
 *
 * @param {{
 *   series?: any,
 *   job?: any,
 *   rateTiers?: any[],
 *   existingPeriods?: any[],
 *   invoices?: any[],
 *   expenses?: any[],
 *   reconciledThroughYm?: string,
 *   horizonMonths?: number,
 *   todayYm?: string,
 * }} params
 * @returns {import("../types/pulse-domain.js").CompiledRetainerTimeline}
 */
export function compileRetainerContractTimeline({
  series = null,
  job = null,
  rateTiers = [],
  existingPeriods = [],
  invoices = [],
  expenses = [],
  reconciledThroughYm = "",
  horizonMonths = 18,
  todayYm = "",
}) {
  const closedCutoff = YM_RE.test(String(reconciledThroughYm || "").trim())
    ? String(reconciledThroughYm).trim()
    : "";
  const now = new Date();
  const effTodayYm = YM_RE.test(String(todayYm || "").trim())
    ? String(todayYm).trim()
    : `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;

  const tiers = normalizeRateTiers(rateTiers, series, job);
  const existingByYm = new Map();
  const knownPeriodIds = new Set();
  let maxExistingYm = "";
  let minExistingYm = "";
  for (const ep of Array.isArray(existingPeriods) ? existingPeriods : []) {
    if (ep?.id) knownPeriodIds.add(ep.id);
    const ym = String(ep?.period_ym ?? ep?.periodYm ?? "").trim();
    if (!YM_RE.test(ym)) continue;
    existingByYm.set(ym, ep);
    if (!maxExistingYm || ymCompare(ym, maxExistingYm) > 0) maxExistingYm = ym;
    if (!minExistingYm || ymCompare(ym, minExistingYm) < 0) minExistingYm = ym;
  }

  const invByPeriodId = new Map();
  const invByRowOffset = new Map();
  for (const inv of Array.isArray(invoices) ? invoices : []) {
    if (!inv) continue;
    if (inv.retainer_period_id && knownPeriodIds.has(inv.retainer_period_id)) {
      if (!invByPeriodId.has(inv.retainer_period_id)) invByPeriodId.set(inv.retainer_period_id, []);
      invByPeriodId.get(inv.retainer_period_id).push(inv);
      continue;
    }
    const ro = Number(inv.row_offset);
    if (Number.isInteger(ro) && ro >= 1) {
      if (!invByRowOffset.has(ro)) invByRowOffset.set(ro, []);
      invByRowOffset.get(ro).push(inv);
    }
  }

  const expByPeriodId = new Map();
  const expByRowOffset = new Map();
  for (const exp of Array.isArray(expenses) ? expenses : []) {
    if (!exp) continue;
    if (exp.retainer_period_id && knownPeriodIds.has(exp.retainer_period_id)) {
      if (!expByPeriodId.has(exp.retainer_period_id)) expByPeriodId.set(exp.retainer_period_id, []);
      expByPeriodId.get(exp.retainer_period_id).push(exp);
      continue;
    }
    const ro = Number(exp.row_offset);
    if (Number.isInteger(ro) && ro >= 1) {
      if (!expByRowOffset.has(ro)) expByRowOffset.set(ro, []);
      expByRowOffset.get(ro).push(exp);
    }
  }

  const startParsed =
    parseJobDateToYmdParts(series?.start_date) ||
    parseJobDateToYmdParts(job?.start_date);
  const startYm =
    startParsed?.ym ||
    minExistingYm ||
    tiers[0]?.effectiveFromYm ||
    effTodayYm;

  const rawEnd = series?.end_date ?? job?.end_date ?? "";
  const noEndDate = Boolean(series?.no_end_date ?? job?.no_end_date ?? isNoEndDateSentinel(rawEnd));
  const endParsed = !noEndDate ? parseJobDateToYmdParts(rawEnd) : null;
  const horizonEndYm = ymAddMonths(effTodayYm, Math.max(1, Math.min(60, Number(horizonMonths) || 18)));
  const maxTierFromYm = tiers.length > 0 ? tiers[tiers.length - 1].effectiveFromYm : "";

  let effectiveEndYm = endParsed?.ym || horizonEndYm;
  if (noEndDate) {
    effectiveEndYm = horizonEndYm;
    if (maxExistingYm && ymCompare(maxExistingYm, effectiveEndYm) > 0) effectiveEndYm = maxExistingYm;
    if (maxTierFromYm && ymCompare(maxTierFromYm, effectiveEndYm) > 0) effectiveEndYm = maxTierFromYm;
  } else if (maxExistingYm && ymCompare(maxExistingYm, effectiveEndYm) > 0) {
    effectiveEndYm = maxExistingYm;
  }
  if (ymCompare(effectiveEndYm, startYm) < 0) effectiveEndYm = startYm;

  const months = ymSpanList(startYm, effectiveEndYm, { maxMonths: 240 });

  /** @type {import("../types/pulse-domain.js").CompiledRetainerPeriodPlan[]} */
  const periods = [];
  let hasPausedPeriods = false;
  let hasDecoupledBilling = false;
  let hasOverrides = false;
  let hasClosedPins = false;
  let totalScheduledRevenue = 0;
  let totalScheduledDirectCosts = 0;

  for (let i = 0; i < months.length; i++) {
    const ym = months[i];
    const existing = existingByYm.get(ym) || null;
    const lc = existing ? readRetainerPeriodLifecycle(existing) : {
      rateTierId: null,
      periodStatus: /** @type {import("../types/pulse-domain.js").RetainerPeriodStatus} */ ("active"),
      isManualOverride: false,
      billingGroupKey: "",
    };
    const tier = resolveEffectiveTierForYm(tiers, ym) || tiers[0] || null;
    const dates = ymToStartEndDates(ym);
    const periodIdx = existing && Number.isInteger(Number(existing.period_index)) ? Number(existing.period_index) : i;
    const rowOff = Number(existing?.metadata?.sourceRowOffset) || periodIdx + 1;
    const pInvs = [
      ...(existing?.id ? invByPeriodId.get(existing.id) || [] : []),
      ...(invByRowOffset.get(rowOff) || []),
    ];
    const seenInv = new Set();
    const uniqInvs = pInvs.filter((inv) => {
      const k = inv.id || `${inv.invoice_ref}:${inv.slot_index}:${inv.amount}`;
      if (seenInv.has(k)) return false;
      seenInv.add(k);
      return true;
    });
    const realInvs = uniqInvs.filter((inv) => {
      const ref = String(inv.invoice_ref || "").trim();
      const st = String(inv.status || "").trim();
      return !inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st) && !isDraftInvoice(ref, st);
    });
    const hasRealInvoice = realInvs.length > 0;
    const actualInvoicedNet = ROUND2(
      realInvs.reduce(
        (acc, inv) => {
          const amt = toNum(inv.amount, 0);
          const rech = toNum(inv.of_which_recharged ?? inv.ofWhichRechgd, 0);
          const absRech = Math.min(Math.abs(amt), Math.abs(rech));
          return acc + (amt < 0 ? Math.min(0, amt + absRech) : Math.max(0, amt - Math.max(0, rech)));
        },
        0
      )
    );
    const pExps = [
      ...(existing?.id ? expByPeriodId.get(existing.id) || [] : []),
      ...(expByRowOffset.get(rowOff) || []),
    ];
    const seenExp = new Set();
    const uniqExps = pExps.filter((exp) => {
      const k = exp.id || `${exp.external_app_id}:${exp.description}:${exp.slot_index}:${exp.amount}`;
      if (seenExp.has(k)) return false;
      seenExp.add(k);
      return true;
    });
    const realExps = uniqExps.filter((exp) => {
      if (!exp || exp.is_placeholder === true) return false;
      const appId = String(exp.external_app_id ?? exp.transactionId ?? exp.appId ?? "").trim();
      const desc = String(exp.description ?? exp.desc ?? "").trim();
      const st = String(exp.status ?? "").trim();
      if (!appId && !desc) return false;
      return !isPlaceholderExpense(appId, desc, st) && !isDraftExpense(exp, st);
    });
    const hasRealDirectCosts = realExps.length > 0;
    const actualDirectCosts = Math.max(
      0,
      ROUND2(realExps.reduce((acc, exp) => acc + toNum(exp.amount, 0), 0))
    );
    const isClosedMonth = Boolean(closedCutoff && ymCompare(ym, closedCutoff) <= 0);
    const tierRev = tier ? tier.monthlyRevenue : ROUND2(toNum(series?.base_revenue ?? job?.revenue, 0));
    const tierDc = tier ? tier.monthlyDirectCosts : ROUND2(toNum(series?.base_direct_costs ?? job?.direct_costs, 0));
    const interval = tier ? tier.billingIntervalMonths : 1;
    const timing = tier ? tier.billingTiming : "upfront";

    const extLinks = existing?.metadata?._externalLinks && typeof existing.metadata._externalLinks === "object"
      ? existing.metadata._externalLinks
      : null;
    const hasExtRevLink = Boolean(extLinks?.revenue?.spreadsheetId);
    const hasExtDcLink = Boolean(extLinks?.directCosts?.spreadsheetId);

    /** @type {import("../types/pulse-domain.js").RetainerPeriodStatus} */
    let status = lc.periodStatus;
    if (tier?.tierStatus === "paused" && status !== "closed_pin" && !lc.isManualOverride && !hasExtRevLink && !hasExtDcLink) {
      status = "paused";
    }
    const isManualOverride = Boolean(lc.isManualOverride || hasExtRevLink || hasExtDcLink);

    const hasWholeOverride = Boolean(lc.wholePeriodManualOverride);
    const revenueOverridden = Boolean(
      existing &&
        status !== "paused" &&
        (existing.metadata?.revenueOverridden === true || hasExtRevLink || hasWholeOverride || status === "closed_pin")
    );
    const directCostOverridden = Boolean(
      existing &&
        status !== "paused" &&
        (existing.metadata?.directCostOverridden === true || hasExtDcLink || hasWholeOverride || status === "closed_pin")
    );

    let effRev = tierRev;
    let effDc = tierDc;
    if (status === "paused") {
      effRev = 0;
      effDc = 0;
      hasPausedPeriods = true;
    } else if (status === "closed_pin" || isManualOverride) {
      if (existing) {
        if (revenueOverridden && (Number(existing.revenue) > 0 || hasExtRevLink || hasWholeOverride || status === "closed_pin")) {
          effRev = ROUND2(toNum(existing.revenue, tierRev));
        }
        if (directCostOverridden) {
          effDc = ROUND2(toNum(existing.direct_costs, tierDc));
        }
      }
      if (status === "closed_pin") hasClosedPins = true;
      if (isManualOverride) hasOverrides = true;
    }

    if (interval > 1) hasDecoupledBilling = true;
    totalScheduledRevenue = ROUND2(totalScheduledRevenue + effRev);
    totalScheduledDirectCosts = ROUND2(totalScheduledDirectCosts + effDc);

    let effContr = 0;
    let effPt = 0;
    if (status !== "paused" && effDc > 0) {
      const pickSplit = (cVal, pVal) => {
        const hasC = cVal !== undefined && cVal !== null && cVal !== "";
        const hasP = pVal !== undefined && pVal !== null && pVal !== "";
        return hasC || hasP ? { c: Math.max(0, toNum(cVal, 0)), p: Math.max(0, toNum(pVal, 0)) } : null;
      };
      const split =
        (directCostOverridden ? pickSplit(existing?.contractor_costs, existing?.passthrough_costs) : null) ||
        pickSplit(tier?.monthlyContractorCosts, tier?.monthlyPassthroughCosts) ||
        pickSplit(existing?.contractor_costs, existing?.passthrough_costs) ||
        pickSplit(series?.base_contractor_costs ?? job?.jc_contractor_costs, series?.base_passthrough_costs ?? job?.jc_external_costs);
      if (split && split.c + split.p > 0.0001) {
        if (Math.abs(split.c + split.p - effDc) <= 0.01) {
          effContr = ROUND2(split.c);
          effPt = ROUND2(Math.max(0, effDc - effContr));
        } else {
          effContr = ROUND2((effDc * split.c) / (split.c + split.p));
          effPt = ROUND2(Math.max(0, effDc - effContr));
        }
      } else {
        effContr = ROUND2(effDc);
      }
    }

    const sendInfo = computeSendDateForMonth(ym, tier?.invoiceSendDay ?? 28);
    periods.push({
      periodIndex: i,
      periodYm: ym,
      startDate: dates.startSheetDate,
      endDate: dates.endSheetDate,
      startYmd: dates.startYmd,
      endYmd: dates.endYmd,
      rateTierId: tier?.id || lc.rateTierId || null,
      periodStatus: status,
      isManualOverride,
      revenueOverridden,
      directCostOverridden,
      externalLinks: extLinks,
      monthlyRevenue: effRev,
      monthlyDirectCosts: effDc,
      monthlyContractorCosts: effContr,
      monthlyPassthroughCosts: effPt,
      tierMonthlyRevenue: tierRev,
      tierMonthlyDirectCosts: tierDc,
      productLine: tier?.productLine || String(existing?.product_line || series?.product_line || job?.product_line || "").trim(),
      billingIntervalMonths: interval,
      billingTiming: timing,
      billingGroupKey: "",
      isBillingAnchorMonth: true,
      expectsInvoice: status !== "paused",
      expectedGroupInvoiceNet: effRev,
      expectedGroupDirectCosts: effDc,
      expectedGroupSendDate: sendInfo.sheetDate,
      expectedGroupSendYmd: sendInfo.ymd,
      isClosedMonth,
      hasRealInvoice,
      actualInvoicedNet,
      hasRealDirectCosts,
      actualDirectCosts,
      invoiceRefs: uniqInvs.map((inv) => String(inv.invoice_ref || "").trim()).filter(Boolean),
      realInvoiceRefs: realInvs.map((inv) => String(inv.invoice_ref || "").trim()).filter(Boolean),
      invoiceStatuses: uniqInvs.map((inv) => String(inv.status || "").trim()).filter(Boolean),
      existingPeriodId: existing?.id ? String(existing.id) : null,
      notes: String(existing?.field_notes?.notes ?? existing?.metadata?.notes ?? "").trim(),
    });
  }

  // Assign deterministic multi-month billing groups per contiguous tier interval window
  let idx = 0;
  while (idx < periods.length) {
    const p = periods[idx];
    const interval = p.billingIntervalMonths;
    if (interval <= 1) {
      idx += 1;
      continue;
    }
    const anchorTierKey = p.rateTierId || `int_${interval}_${p.billingTiming}`;
    const groupSlice = [];
    let j = idx;
    while (
      j < periods.length &&
      groupSlice.length < interval &&
      periods[j].billingIntervalMonths === interval &&
      periods[j].billingTiming === p.billingTiming &&
      (periods[j].rateTierId || `int_${periods[j].billingIntervalMonths}_${periods[j].billingTiming}`) === anchorTierKey
    ) {
      groupSlice.push(periods[j]);
      j += 1;
    }
    const bgKey = `bg:${groupSlice[0].periodYm}:${interval}m`;
    const activeMembers = groupSlice.filter((m) => m.periodStatus !== "paused");
    const groupNet = ROUND2(activeMembers.reduce((s, m) => s + m.monthlyRevenue, 0));
    const groupDc = ROUND2(activeMembers.reduce((s, m) => s + m.monthlyDirectCosts, 0));
    const anchorMember =
      activeMembers.length > 0
        ? (p.billingTiming === "arrears" ? activeMembers[activeMembers.length - 1] : activeMembers[0])
        : null;
    const anchorTier = anchorMember ? resolveEffectiveTierForYm(tiers, anchorMember.periodYm) : null;
    const sendInfo = anchorMember
      ? computeSendDateForMonth(anchorMember.periodYm, anchorTier?.invoiceSendDay ?? 28)
      : { ymd: "", sheetDate: "" };

    for (const m of groupSlice) {
      m.billingGroupKey = bgKey;
      const isAnchor = Boolean(anchorMember && m.periodYm === anchorMember.periodYm);
      m.isBillingAnchorMonth = isAnchor;
      m.expectsInvoice = isAnchor && groupNet > 0.005;
      m.expectedGroupInvoiceNet = isAnchor ? groupNet : 0;
      m.expectedGroupDirectCosts = isAnchor ? groupDc : 0;
      m.expectedGroupSendDate = isAnchor ? sendInfo.sheetDate : "";
      m.expectedGroupSendYmd = isAnchor ? sendInfo.ymd : "";
    }
    idx = j;
  }

  const shouldUseUnifiedPeriodAnchor = Boolean(
    tiers.length > 1 ||
      tiers.some((t) => t.tierStatus === "paused" || t.billingIntervalMonths > 1) ||
      hasPausedPeriods ||
      hasDecoupledBilling ||
      hasClosedPins ||
      (Array.isArray(existingPeriods) && existingPeriods.some((ep) => ep?.metadata?.unifiedPeriodAnchor === true))
  );

  return {
    tiers,
    periods,
    startYm,
    effectiveEndYm,
    noEndDate,
    shouldUseUnifiedPeriodAnchor,
    hasPausedPeriods,
    hasDecoupledBilling,
    hasOverrides,
    hasClosedPins,
    totalScheduledRevenue,
    totalScheduledDirectCosts,
  };
}
