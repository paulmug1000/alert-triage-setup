// @ts-check
/**
 * ============================================================================
 * PURE BOOKING ADJUSTMENTS, REDUCTIONS & EXCLUSIONS ENGINE
 * (`utils/bookingAdjustmentsEngine.js`)
 * ============================================================================
 * Browser- and server-safe deterministic engine for:
 *   - Locked-past-month Bookings additions & separate Booking reductions
 *   - Scheduled retainer valuation (rate tiers, £0 pauses, manual overrides)
 *   - Rolling ("No end date") retainer rules using `no_end_date_retainer_months` (N)
 *   - Job-level and adjustment-level exclusion helpers
 *   - Live browser-side preview delta estimation for Admins & Client Managers
 *
 * Strictly zero Node/DB/Sheets imports (`AGENTS.md` Rules 13, 14, 15).
 * ============================================================================
 */

import {
  compileRetainerContractTimeline,
  ymCompare,
  ymSpanList,
  ymAddMonths,
} from "./retainerLifecycleEngine.js";
import { parseJobDateToYmdParts } from "./jobRecognitionScheduleEngine.js";
import {
  isNoEndDateSentinel,
  computeInclusiveRetainerMonths,
  normalizePeriodRevenueOverridesMap,
  normalizePeriodDirectCostOverridesMap,
} from "./helpers.js";
import { isWave10DirectCostsV2Active } from "../services/calcEngine/wave10DirectCostsVersion.js";

export const DEFAULT_STRETCH_LEAD_SOURCE = "STN - Stretch (non-proactive)";

export const ADDITION_REASON_LABELS = Object.freeze({
  retainer_extension: "Retainer extension",
  retainer_rolling_conversion: "Converted to rolling retainer",
  rate_uplift: "Rate uplift",
  monthly_override_up: "Monthly fee increase",
  pause_resumed: "Paused months resumed",
  project_scope_increase: "Project scope increase",
  other: "Bookings addition",
});

export const REDUCTION_REASON_LABELS = Object.freeze({
  retainer_ended_early: "Retainer ended early",
  paused_months: "Paused months",
  rate_reduction: "Rate reduction",
  monthly_override_down: "Monthly override",
  project_reduction: "Project reduction",
  project_cancelled: "Project cancelled",
  retainer_cancelled: "Retainer cancelled",
  other: "Booking reduction",
});

export const REDUCTION_REASON_ORDER = Object.freeze([
  "retainer_ended_early",
  "paused_months",
  "rate_reduction",
  "monthly_override_down",
  "project_reduction",
  "project_cancelled",
  "retainer_cancelled",
  "other",
]);

export const REDUCTION_CHART_PALETTE = Object.freeze([
  "#dc2626", // Red
  "#ea580c", // Burnt orange
  "#d97706", // Amber
  "#9333ea", // Purple
  "#be123c", // Rose
  "#475569", // Slate
  "#0284c7", // Sky blue
  "#64748b", // Grey
]);

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const YM_RE = /^\d{4}-\d{2}$/;

function toNum_(val, fallback = 0, thousandsSeparator = ",") {
  if (typeof val === "number") return Number.isFinite(val) ? val : fallback;
  const raw = String(val ?? "").trim();
  if (!raw) return fallback;
  const isParenNeg = raw.startsWith("(") && raw.endsWith(")");
  let cleaned = raw.replace(/[£$€\s()]/g, "").trim();
  if (!cleaned || cleaned === "-") return fallback;
  if (cleaned.startsWith("+")) cleaned = cleaned.slice(1);
  if (!cleaned || cleaned === "-") return fallback;
  if (thousandsSeparator === ".") {
    if (cleaned.includes(".") && cleaned.includes(",")) {
      if (cleaned.lastIndexOf(",") > cleaned.lastIndexOf(".")) {
        cleaned = cleaned.replace(/\./g, "").replace(/,/g, ".");
      } else {
        cleaned = cleaned.replace(/,/g, "");
      }
    } else if (cleaned.includes(",")) {
      const commaCount = (cleaned.match(/,/g) || []).length;
      cleaned = commaCount === 1
        ? cleaned.replace(",", ".")
        : cleaned.replace(/,/g, "");
    } else if (/^-?\d{1,3}(?:\.\d{3})+$/.test(cleaned)) {
      cleaned = cleaned.replace(/\./g, "");
    }
  } else {
    cleaned = cleaned.replace(/,/g, "");
  }
  if (isParenNeg && !cleaned.startsWith("-")) cleaned = `-${cleaned}`;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : fallback;
}

/**
 * Returns today's date in `Europe/London` timezone as `"YYYY-MM-DD"`.
 * @param {Date} [nowDate]
 * @returns {string}
 */
export function getLondonTodayYmd(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).formatToParts(dt);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    const d = parts.find((p) => p.type === "day")?.value;
    if (y && m && d) return `${y}-${m}-${d}`;
  } catch {
    // ignore
  }
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Returns current month in `Europe/London` timezone as `"YYYY-MM"`.
 * @param {Date} [nowDate]
 * @returns {string}
 */
export function getLondonTodayYm(nowDate = new Date()) {
  return getLondonTodayYmd(nowDate).slice(0, 7);
}

/**
 * Formats `"YYYY-MM-DD"` (or parseable date string) into sheet-style `"d-MMM-yy"`.
 * @param {any} rawDate
 * @returns {string}
 */
export function formatBookingDateSheet(rawDate) {
  const parsed = parseJobDateToYmdParts(rawDate);
  if (!parsed) return "";
  return `${parsed.day}-${MONTH_SHORT[parsed.month0]}-${String(parsed.year).slice(-2)}`;
}

/**
 * Parses any supported date string into `"YYYY-MM-DD"` or `""`.
 * @param {any} rawDate
 * @returns {string}
 */
export function parseBookingDateIso(rawDate) {
  const parsed = parseJobDateToYmdParts(rawDate);
  return parsed?.ymd || "";
}

/**
 * Parses any supported date string into `"YYYY-MM"` or `""`.
 * @param {any} rawDate
 * @returns {string}
 */
export function parseBookingDateYm(rawDate) {
  const parsed = parseJobDateToYmdParts(rawDate);
  return parsed?.ym || "";
}

/**
 * Resolves the default Stretch lead source from the tenant's configured sources.
 * @param {string[]} [configuredSources]
 * @returns {string}
 */
export function resolveDefaultStretchLeadSource(configuredSources = []) {
  const list = Array.isArray(configuredSources)
    ? configuredSources.map((s) => String(s || "").trim()).filter(Boolean)
    : [];
  const exact = list.find((s) => s.toLowerCase() === DEFAULT_STRETCH_LEAD_SOURCE.toLowerCase());
  if (exact) return exact;
  const stn = list.find((s) => s.toLowerCase().startsWith("stn -") || s.toLowerCase().includes("stretch (non-proactive)"));
  if (stn) return stn;
  const anyStretch = list.find((s) => s.toLowerCase().includes("stretch"));
  if (anyStretch) return anyStretch;
  return DEFAULT_STRETCH_LEAD_SOURCE;
}

/**
 * Returns user-friendly display label for a `reason_code`.
 * @param {string} reasonCode
 * @param {string} [kind]
 * @returns {string}
 */
export function getBookingReasonLabel(reasonCode, kind = "addition") {
  const code = String(reasonCode || "other").trim().toLowerCase();
  if (kind === "reduction") {
    return REDUCTION_REASON_LABELS[code] || REDUCTION_REASON_LABELS.other;
  }
  return ADDITION_REASON_LABELS[code] || ADDITION_REASON_LABELS.other;
}

/**
 * Returns a clean, non-spreadsheet-aware label for `source_origin` in Portal UI.
 * @param {string} sourceOrigin
 * @returns {string}
 */
export function formatBookingOriginLabel(sourceOrigin) {
  const s = String(sourceOrigin || "portal").trim().toLowerCase();
  if (s === "sheet_bridge") return "Synced update";
  if (s === "crm_sync") return "CRM sync";
  if (s === "retainer_lifecycle") return "Retainer timeline";
  if (s === "pma") return "PMA";
  if (s === "manual") return "Manual entry";
  return "Pulse";
}

/**
 * Safely reads bookings exclusion & baseline metadata from either typed Migration `0088`
 * columns on `pulse_jobs` OR pre-migration `extra_fields._bookingsMeta`.
 * @param {any} job
 */
export function extractJobBookingsMeta(job) {
  if (!job || typeof job !== "object") {
    return {
      excludeFromBookings: false,
      excludeFromBookingsReason: "",
      hasBaseline: false,
      baselineRevenue: null,
      baselineIncome: null,
      baselineMonths: null,
    };
  }
  const fallback =
    job.extra_fields && typeof job.extra_fields === "object" && job.extra_fields._bookingsMeta
      ? job.extra_fields._bookingsMeta
      : null;

  const hasTypedExclude = Object.prototype.hasOwnProperty.call(job, "exclude_from_bookings");
  const hasTypedReason = Object.prototype.hasOwnProperty.call(job, "exclude_from_bookings_reason");
  const hasTypedBaseRev =
    Object.prototype.hasOwnProperty.call(job, "bookings_baseline_revenue") &&
    job.bookings_baseline_revenue !== null &&
    job.bookings_baseline_revenue !== undefined;
  const hasTypedBaseInc =
    Object.prototype.hasOwnProperty.call(job, "bookings_baseline_income") &&
    job.bookings_baseline_income !== null &&
    job.bookings_baseline_income !== undefined;
  const hasTypedBaseMo =
    Object.prototype.hasOwnProperty.call(job, "bookings_baseline_months") &&
    job.bookings_baseline_months !== null &&
    job.bookings_baseline_months !== undefined;

  const excludeFromBookings = hasTypedExclude
    ? Boolean(job.exclude_from_bookings)
    : Boolean(fallback?.excludeFromBookings ?? fallback?.exclude_from_bookings);
  const excludeFromBookingsReason = String(
    hasTypedReason
      ? job.exclude_from_bookings_reason ?? ""
      : fallback?.excludeFromBookingsReason ?? fallback?.exclude_from_bookings_reason ?? ""
  ).trim();

  const rawBaseRev = hasTypedBaseRev
    ? job.bookings_baseline_revenue
    : fallback?.baselineRevenue ?? fallback?.bookings_baseline_revenue;
  const rawBaseInc = hasTypedBaseInc
    ? job.bookings_baseline_income
    : fallback?.baselineIncome ?? fallback?.bookings_baseline_income;
  const rawBaseMo = hasTypedBaseMo
    ? job.bookings_baseline_months
    : fallback?.baselineMonths ?? fallback?.bookings_baseline_months;

  const baselineRevenue =
    rawBaseRev !== null && rawBaseRev !== undefined && rawBaseRev !== "" && Number.isFinite(Number(rawBaseRev))
      ? ROUND2(Number(rawBaseRev))
      : null;
  const baselineIncome =
    rawBaseInc !== null && rawBaseInc !== undefined && rawBaseInc !== "" && Number.isFinite(Number(rawBaseInc))
      ? ROUND2(Number(rawBaseInc))
      : null;
  const baselineMonths =
    rawBaseMo !== null && rawBaseMo !== undefined && rawBaseMo !== "" && Number.isFinite(Number(rawBaseMo))
      ? Math.max(0, Math.trunc(Number(rawBaseMo)))
      : null;

  return {
    excludeFromBookings,
    excludeFromBookingsReason,
    hasBaseline: baselineRevenue !== null,
    baselineRevenue,
    baselineIncome,
    baselineMonths,
  };
}

/**
 * Resolves the tenant's `no_end_date_retainer_months` cap (`N`, default 18).
 * @param {any} tenantKeyInfo
 * @returns {number}
 */
export function resolveNoEndDateRetainerMonths(tenantKeyInfo) {
  const raw =
    tenantKeyInfo?.no_end_date_retainer_months ??
    tenantKeyInfo?.date_adjustment_rules?.noEndDateRetainerMonths ??
    18;
  const n = Math.trunc(toNum_(raw, 18));
  return n >= 1 ? Math.min(120, n) : 18;
}

/**
 * Computes actual scheduled total booked revenue & income for a job (Project or Retainer),
 * respecting rate tiers, pause periods, manual overrides, `_periodRevenueOverrides`,
 * `_periodDirectCostOverrides`, and the client's `no_end_date_retainer_months` (`N`) cap
 * for rolling retainers.
 *
 * @param {{
 *   job: any,
 *   periods?: any[],
 *   rateTiers?: any[],
 *   series?: any,
 *   tenantKeyInfo?: any,
 *   isPipeline?: boolean,
 *   asOfDate?: Date | string | null,
 * }} params
 */
export function computeScheduledBookedTotalsForJob({
  job,
  periods = [],
  rateTiers = [],
  series = null,
  tenantKeyInfo = {},
  isPipeline = false,
  asOfDate = null,
}) {
  if (!job || typeof job !== "object") {
    return {
      revenue: 0,
      income: 0,
      months: 0,
      isNoEnd: false,
      isRetainer: false,
      isProject: false,
      monthlyRevenue: 0,
      monthlyIncome: 0,
      ongoingMonthlyRevenue: 0,
      ongoingMonthlyIncome: 0,
      pausedCount: 0,
      hasCustomSchedule: false,
      periodAmountsByYm: {},
    };
  }

  const jobType = String(job.job_type ?? job.projectRetainer ?? "").trim().toLowerCase();
  const isProject = jobType === "project";
  const isRetainer = jobType.includes("retainer") && !isProject;
  const noEndCap = resolveNoEndDateRetainerMonths(tenantKeyInfo);
  const dateRules = tenantKeyInfo?.date_adjustment_rules || {};
  const retainerDurMode = String(dateRules.retainerDur || "Raw date rounding").trim();

  const primaryCurrency = String(
    tenantKeyInfo?.primary_currency || tenantKeyInfo?.key_info_extra?.currencyCode || "GBP"
  ).trim().toUpperCase();
  const jobCurrency = String(job?.currency_code || job?.raw_scalars?.currencyCode || "").trim().toUpperCase();
  const rawJobFx = Number(
    job?.fx_rate ?? job?.exchange_rate ?? job?.currency_rate ?? job?.raw_scalars?.exchangeRate ?? job?.raw_scalars?.fxRate
  );
  const fxMult =
    jobCurrency && jobCurrency !== primaryCurrency && Number.isFinite(rawJobFx) && rawJobFx > 0 ? rawJobFx : 1;

  const v10Bookings = isWave10DirectCostsV2Active(tenantKeyInfo);
  const baseMonthlyRev = ROUND2(toNum_(job.revenue, 0) * fxMult);
  const baseMonthlyDc = ROUND2(toNum_(job.direct_costs, 0) * fxMult);
  const baseMonthlyPtDc = ROUND2(toNum_(job.jc_external_costs, 0) * fxMult);
  const baseMonthlyContrDc = ROUND2(
    job.jc_contractor_costs !== undefined && job.jc_contractor_costs !== null && job.jc_contractor_costs !== ""
      ? Math.max(0, toNum_(job.jc_contractor_costs, 0) * fxMult)
      : Math.max(0, baseMonthlyDc - baseMonthlyPtDc)
  );
  const baseMonthlyInc = ROUND2(baseMonthlyRev - (v10Bookings ? baseMonthlyPtDc : baseMonthlyDc));

  if (!isRetainer) {
    return {
      revenue: baseMonthlyRev,
      income: baseMonthlyInc,
      months: isProject ? 1 : 0,
      isNoEnd: false,
      isRetainer: false,
      isProject,
      monthlyRevenue: baseMonthlyRev,
      monthlyIncome: baseMonthlyInc,
      ongoingMonthlyRevenue: baseMonthlyRev,
      ongoingMonthlyIncome: baseMonthlyInc,
      pausedCount: 0,
      hasCustomSchedule: false,
      periodAmountsByYm: {},
    };
  }

  const startRaw = job.start_date || series?.start_date || "";
  const endRaw = job.end_date || series?.end_date || "";
  const isNoEnd = Boolean(
    job.no_end_date ||
      series?.no_end_date ||
      isNoEndDateSentinel(endRaw)
  );
  const startParsed = parseJobDateToYmdParts(startRaw);
  const endParsed = !isNoEnd ? parseJobDateToYmdParts(endRaw) : null;

  const finiteMonths =
    !isNoEnd && startParsed && endParsed
      ? Math.max(1, computeInclusiveRetainerMonths(startParsed.ymd, endParsed.ymd, retainerDurMode))
      : !isNoEnd
        ? Math.max(1, Array.isArray(periods) && periods.length > 0 ? periods.length : 1)
        : noEndCap;

  const bookedMonths = isNoEnd ? noEndCap : finiteMonths;
  const safePeriods = Array.isArray(periods) ? periods : [];
  const safeTiers = Array.isArray(rateTiers) && rateTiers.length > 0
    ? rateTiers
    : Array.isArray(series?.metadata?._rateTiers)
      ? series.metadata._rateTiers
      : [];

  const revOverrides = normalizePeriodRevenueOverridesMap(job.extra_fields?._periodRevenueOverrides);
  const dcOverrides = normalizePeriodDirectCostOverridesMap(job.extra_fields?._periodDirectCostOverrides);
  const hasAnyPeriodOverride = Object.keys(revOverrides).length > 0 || Object.keys(dcOverrides).length > 0;
  const hasLifecycleData =
    safeTiers.length > 1 ||
    safeTiers.some((t) => String(t?.tier_status ?? t?.tierStatus ?? "").toLowerCase() === "paused") ||
    safePeriods.some(
      (p) =>
        p?.period_status === "paused" ||
        p?.is_manual_override === true ||
        p?.metadata?.revenueOverridden === true ||
        p?.metadata?.directCostOverridden === true ||
        p?.metadata?._lifecycle?.periodStatus === "paused" ||
        p?.metadata?._lifecycle?.isManualOverride === true
    ) ||
    hasAnyPeriodOverride;

  if (!hasLifecycleData) {
    const totRev = ROUND2(baseMonthlyRev * bookedMonths);
    const totInc = ROUND2(baseMonthlyInc * bookedMonths);
    const periodAmountsByYm = {};
    if (startParsed?.ym) {
      for (let i = 0; i < bookedMonths; i++) {
        const ym = ymAddMonths(startParsed.ym, i);
        if (YM_RE.test(ym)) {
          periodAmountsByYm[ym] = {
            revenue: baseMonthlyRev,
            directCosts: baseMonthlyDc,
            income: baseMonthlyInc,
            ...(v10Bookings ? { monthlyContractorCosts: baseMonthlyContrDc, monthlyPassthroughCosts: baseMonthlyPtDc } : {}),
            status: "active",
            isManualOverride: false,
          };
        }
      }
    }
    return {
      revenue: totRev,
      income: totInc,
      months: bookedMonths,
      isNoEnd,
      isRetainer: true,
      isProject: false,
      monthlyRevenue: baseMonthlyRev,
      monthlyIncome: baseMonthlyInc,
      ongoingMonthlyRevenue: baseMonthlyRev,
      ongoingMonthlyIncome: baseMonthlyInc,
      pausedCount: 0,
      hasCustomSchedule: false,
      periodAmountsByYm,
    };
  }

  const todayYm = asOfDate ? parseBookingDateYm(asOfDate) || getLondonTodayYm() : getLondonTodayYm();
  const effTodayYm = startParsed?.ym && ymCompare(startParsed.ym, todayYm) > 0 ? startParsed.ym : todayYm;
  const compiled = compileRetainerContractTimeline({
    series: series || null,
    job,
    rateTiers: safeTiers,
    existingPeriods: safePeriods,
    horizonMonths: Math.max(noEndCap + 12, bookedMonths + 12, 60),
    todayYm: effTodayYm,
  });

  // For rolling retainers, evaluate strictly the first `noEndCap` (N) scheduled months starting from startYm.
  // For finite retainers, evaluate `bookedMonths` from startYm when available (avoiding mid-month +1 phantom month).
  const startYm = startParsed?.ym || compiled.startYm || todayYm;
  const targetYms = isNoEnd
    ? Array.from({ length: noEndCap }, (_, i) => ymAddMonths(startYm, i)).filter((ym) => YM_RE.test(ym))
    : bookedMonths > 0 && YM_RE.test(startYm)
      ? Array.from({ length: bookedMonths }, (_, i) => ymAddMonths(startYm, i)).filter((ym) => YM_RE.test(ym))
      : endParsed?.ym && ymCompare(endParsed.ym, startYm) >= 0
        ? ymSpanList(startYm, endParsed.ym, { maxMonths: 240 })
        : compiled.periods.map((p) => p.periodYm);

  const compiledByYm = new Map(compiled.periods.map((p) => [p.periodYm, p]));
  const periodAmountsByYm = {};
  let totalRev = 0;
  let totalInc = 0;
  let pausedCount = 0;
  let ongoingMonthlyRev = baseMonthlyRev;
  let ongoingMonthlyInc = baseMonthlyInc;

  for (let idx = 0; idx < targetYms.length; idx++) {
    const ym = targetYms[idx];
    const cp = compiledByYm.get(ym);
    let mRev = baseMonthlyRev;
    let mDc = baseMonthlyDc;
    let st = "active";
    let isOv = false;
    let dcOverriddenByLegacy = false;

    if (cp) {
      mRev = toNum_(cp.monthlyRevenue, 0) * fxMult;
      mDc = toNum_(cp.monthlyDirectCosts, 0) * fxMult;
      st = cp.periodStatus || "active";
      isOv = Boolean(cp.isManualOverride);
    } else if (Array.isArray(compiled.tiers) && compiled.tiers.length > 0) {
      const matchedTier =
        compiled.tiers.find(
          (t) =>
            t.effectiveFromYm &&
            ymCompare(t.effectiveFromYm, ym) <= 0 &&
            (!t.effectiveToYm || ymCompare(ym, t.effectiveToYm) <= 0)
        ) ||
        [...compiled.tiers].reverse().find((t) => t.effectiveFromYm && ymCompare(t.effectiveFromYm, ym) <= 0) ||
        null;
      if (matchedTier) {
        mRev = toNum_(matchedTier.monthlyRevenue, baseMonthlyRev) * fxMult;
        mDc = toNum_(matchedTier.monthlyDirectCosts, baseMonthlyDc) * fxMult;
        st = matchedTier.tierStatus === "paused" ? "paused" : "active";
      }
    }

    // Apply legacy `_periodRevenueOverrides` / `_periodDirectCostOverrides` when present
    if (!cp?.isManualOverride && hasAnyPeriodOverride) {
      const rOvEntry =
        Object.values(revOverrides).find((e) => e && typeof e === "object" && e.ym === ym) ||
        revOverrides[ym] ||
        revOverrides[String(idx)];
      if (rOvEntry) {
        const rawAmt =
          rOvEntry.amount !== undefined && rOvEntry.amount !== null
            ? rOvEntry.amount
            : rOvEntry.targetRevenue;
        if (rawAmt !== undefined && rawAmt !== null && Number.isFinite(toNum_(rawAmt, NaN))) {
          mRev = ROUND2(toNum_(rawAmt, mRev) * fxMult);
          isOv = true;
        }
      }
      const dOvEntry =
        Object.values(dcOverrides).find((e) => e && typeof e === "object" && e.ym === ym) ||
        dcOverrides[ym] ||
        dcOverrides[String(idx)];
      if (dOvEntry) {
        const rawAmt =
          dOvEntry.amount !== undefined && dOvEntry.amount !== null
            ? dOvEntry.amount
            : dOvEntry.targetDirectCosts;
        if (rawAmt !== undefined && rawAmt !== null && Number.isFinite(toNum_(rawAmt, NaN))) {
          mDc = ROUND2(toNum_(rawAmt, mDc) * fxMult);
          isOv = true;
          dcOverriddenByLegacy = true;
        }
      }
    }

    if (st === "paused") {
      mRev = 0;
      mDc = 0;
      pausedCount += 1;
    }

    let mPt = 0;
    let mContr = 0;
    if (st !== "paused") {
      const hasCpSplit = cp && (cp.monthlyPassthroughCosts != null || cp.monthlyContractorCosts != null);
      if (hasCpSplit && !dcOverriddenByLegacy) {
        mPt = ROUND2(toNum_(cp.monthlyPassthroughCosts, 0) * fxMult);
        mContr = ROUND2(toNum_(cp.monthlyContractorCosts, 0) * fxMult);
      } else {
        const refPt = hasCpSplit ? toNum_(cp.monthlyPassthroughCosts, 0) * fxMult : baseMonthlyPtDc;
        const refContr = hasCpSplit ? toNum_(cp.monthlyContractorCosts, 0) * fxMult : baseMonthlyContrDc;
        const refTotal = refPt + refContr;
        if (refTotal > 0.0001) {
          mPt = ROUND2((mDc * refPt) / refTotal);
          mContr = ROUND2(Math.max(0, mDc - mPt));
        } else {
          mContr = ROUND2(mDc);
        }
      }
    }
    const mInc = ROUND2(v10Bookings ? mRev - mPt : mRev - mDc);
    totalRev = ROUND2(totalRev + mRev);
    totalInc = ROUND2(totalInc + mInc);
    periodAmountsByYm[ym] = {
      revenue: ROUND2(mRev),
      directCosts: ROUND2(mDc),
      income: mInc,
      ...(v10Bookings ? { monthlyContractorCosts: ROUND2(mContr), monthlyPassthroughCosts: ROUND2(mPt) } : {}),
      status: st,
      isManualOverride: isOv,
    };
  }

  // Ongoing rate for rolling rate uplifts/reductions comes from the latest active tier (if any)
  if (Array.isArray(compiled.tiers) && compiled.tiers.length > 0) {
    const activeTiers = compiled.tiers.filter((t) => t.tierStatus !== "paused");
    const lastActive = activeTiers[activeTiers.length - 1] || compiled.tiers[compiled.tiers.length - 1];
    if (lastActive) {
      ongoingMonthlyRev = ROUND2(toNum_(lastActive.monthlyRevenue, baseMonthlyRev) * fxMult);
      ongoingMonthlyInc = ROUND2(v10Bookings
        ? (toNum_(lastActive.monthlyRevenue, baseMonthlyRev) - (lastActive.monthlyPassthroughCosts != null ? toNum_(lastActive.monthlyPassthroughCosts, 0) : toNum_(job.jc_external_costs, 0))) * fxMult
        : (toNum_(lastActive.monthlyRevenue, baseMonthlyRev) - toNum_(lastActive.monthlyDirectCosts, baseMonthlyDc)) * fxMult);
    }
  }

  return {
    revenue: totalRev,
    income: totalInc,
    months: targetYms.length,
    isNoEnd,
    isRetainer: true,
    isProject: false,
    monthlyRevenue: baseMonthlyRev,
    monthlyIncome: baseMonthlyInc,
    ongoingMonthlyRevenue: ongoingMonthlyRev,
    ongoingMonthlyIncome: ongoingMonthlyInc,
    pausedCount,
    hasCustomSchedule: true,
    periodAmountsByYm,
    // Keep unused parameter referenced for API stability
    _isPipeline: Boolean(isPipeline),
  };
}

/**
 * Computes the booking delta and action (`noop` | `update_baseline` | `record_adjustment`)
 * when a Confirmed job (Project or Retainer) is modified.
 *
 * Implements every user-confirmed rule:
 *   1. Excluded or undated jobs -> `noop`.
 *   2. Same calendar month as `date_confirmed` OR `treatAsCorrection` -> `update_baseline`.
 *   3. Later calendar month:
 *      - Finite -> Rolling ("No end date") -> `+N` additional months at effective ongoing rate.
 *      - Rolling rate tier uplift/reduction -> `monthlyDelta * N` (no phantom auto-renewals).
 *      - Rolling pause / single-month override -> strictly inside first `N` months.
 *      - Rolling -> Finite -> negative delta if shortened below `N`, positive if beyond `N`.
 *      - Finite -> Finite / Projects -> exact `after - before`.
 *
 * @param {{
 *   beforeSnapshot: any,
 *   afterSnapshot: any,
 *   tenantKeyInfo?: any,
 *   editContext?: { kind?: string, tierMonthlyRevDelta?: number, tierMonthlyIncDelta?: number },
 *   cumulativeBooked?: { revenue?: number, income?: number, months?: number } | null,
 *   treatAsCorrection?: boolean,
 *   todayYmd?: string,
 * }} params
 */
export function computeConfirmedBookingEditDelta({
  beforeSnapshot,
  afterSnapshot,
  tenantKeyInfo = {},
  editContext = null,
  cumulativeBooked = null,
  treatAsCorrection = false,
  todayYmd = getLondonTodayYmd(),
}) {
  const noEndCap = resolveNoEndDateRetainerMonths(tenantKeyInfo);
  const isIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";

  const before = beforeSnapshot || null;
  const after = afterSnapshot || null;
  if (!before || !after) {
    return { mode: "noop", revenueDelta: 0, incomeDelta: 0, monthsDelta: 0, kind: null, reasonCode: "other", reasonLabel: "" };
  }

  // If job is excluded from bookings before or after (without being restored), skip delta
  if (after.excludeFromBookings) {
    return { mode: "noop", revenueDelta: 0, incomeDelta: 0, monthsDelta: 0, kind: null, reasonCode: "other", reasonLabel: "" };
  }
  const dateConfYm = parseBookingDateYm(after.dateConfirmed || before.dateConfirmed);
  if (!dateConfYm) {
    return { mode: "noop", revenueDelta: 0, incomeDelta: 0, monthsDelta: 0, kind: null, reasonCode: "other", reasonLabel: "" };
  }

  const effTodayYmd = parseBookingDateIso(todayYmd) || getLondonTodayYmd();
  const effTodayYm = effTodayYmd.slice(0, 7);
  const isSameMonth = effTodayYm === dateConfYm;

  if (isSameMonth || treatAsCorrection) {
    return {
      mode: "update_baseline",
      revenueDelta: 0,
      incomeDelta: 0,
      monthsDelta: 0,
      kind: null,
      reasonCode: "other",
      reasonLabel: "",
    };
  }

  let revDelta = 0;
  let incDelta = 0;
  let monthsDelta = 0;
  let reasonCode = "other";

  const bRet = Boolean(before.isRetainer);
  const aRet = Boolean(after.isRetainer);

  if (bRet && aRet) {
    const bNoEnd = Boolean(before.isNoEnd);
    const aNoEnd = Boolean(after.isNoEnd);
    const bMonths = Math.max(0, Math.trunc(Number(before.months) || 0));
    const aMonths = Math.max(0, Math.trunc(Number(after.months) || 0));
    const bOngoingRev = toNum_(before.ongoingMonthlyRevenue ?? before.monthlyRevenue, 0);
    const aOngoingRev = toNum_(after.ongoingMonthlyRevenue ?? after.monthlyRevenue, 0);
    const bOngoingInc = toNum_(before.ongoingMonthlyIncome ?? before.monthlyIncome, 0);
    const aOngoingInc = toNum_(after.ongoingMonthlyIncome ?? after.monthlyIncome, 0);

    if (!bNoEnd && aNoEnd) {
      // Finite -> "No end date": book +N additional months at effective ongoing rate
      revDelta = ROUND2(aOngoingRev * noEndCap);
      incDelta = ROUND2(aOngoingInc * noEndCap);
      monthsDelta = noEndCap;
      reasonCode = "retainer_rolling_conversion";
    } else if (bNoEnd && aNoEnd && (editContext?.kind === "rate_tier" || editContext?.kind === "base_rate")) {
      // Rolling retainer rate tier uplift/reduction: multiply monthly delta by full N months
      const dMonthlyRev =
        editContext?.tierMonthlyRevDelta !== undefined
          ? toNum_(editContext.tierMonthlyRevDelta, 0)
          : aOngoingRev - bOngoingRev;
      const dMonthlyInc =
        editContext?.tierMonthlyIncDelta !== undefined
          ? toNum_(editContext.tierMonthlyIncDelta, 0)
          : aOngoingInc - bOngoingInc;
      revDelta = ROUND2(dMonthlyRev * noEndCap);
      incDelta = ROUND2(dMonthlyInc * noEndCap);
      monthsDelta = 0;
      const primaryD = isIncomeMode ? incDelta : revDelta;
      reasonCode = primaryD >= 0 ? "rate_uplift" : "rate_reduction";
    } else if (bNoEnd && aNoEnd) {
      // Rolling retainer pause/resume/monthly override: compare strictly within the first N months
      const bMap = before.periodAmountsByYm || {};
      const aMap = after.periodAmountsByYm || {};
      const allYms = new Set([...Object.keys(bMap), ...Object.keys(aMap)]);
      if (allYms.size > 0 && (editContext?.kind === "pause" || editContext?.kind === "override" || editContext?.kind === "rate_tier")) {
        for (const ym of allYms) {
          const bv = bMap[ym] || { revenue: 0, income: 0 };
          const av = aMap[ym] || { revenue: 0, income: 0 };
          revDelta = ROUND2(revDelta + (toNum_(av.revenue, 0) - toNum_(bv.revenue, 0)));
          incDelta = ROUND2(incDelta + (toNum_(av.income, 0) - toNum_(bv.income, 0)));
        }
      } else {
        revDelta = ROUND2(toNum_(after.revenue, 0) - toNum_(before.revenue, 0));
        incDelta = ROUND2(toNum_(after.income, 0) - toNum_(before.income, 0));
      }
      const bPaused = Math.trunc(Number(before.pausedCount) || 0);
      const aPaused = Math.trunc(Number(after.pausedCount) || 0);
      if (aPaused > bPaused) {
        reasonCode = "paused_months";
        monthsDelta = -(aPaused - bPaused);
      } else if (aPaused < bPaused) {
        reasonCode = "pause_resumed";
        monthsDelta = bPaused - aPaused;
      } else if (editContext?.kind === "override") {
        const primaryD = isIncomeMode ? incDelta : revDelta;
        reasonCode = primaryD >= 0 ? "monthly_override_up" : "monthly_override_down";
      } else {
        const primaryD = isIncomeMode ? incDelta : revDelta;
        reasonCode = primaryD >= 0 ? "rate_uplift" : "rate_reduction";
      }
    } else {
      // Finite -> Finite OR Rolling -> Finite
      const useCumulativeBase =
        bNoEnd &&
        !aNoEnd &&
        cumulativeBooked &&
        typeof cumulativeBooked === "object" &&
        Number.isFinite(Number(cumulativeBooked.revenue));
      const baseRev = useCumulativeBase ? Number(cumulativeBooked.revenue) : toNum_(before.revenue, 0);
      const baseInc = useCumulativeBase && Number.isFinite(Number(cumulativeBooked.income))
        ? Number(cumulativeBooked.income)
        : toNum_(before.income, 0);
      const baseMonths = useCumulativeBase && Number.isFinite(Number(cumulativeBooked.months))
        ? Math.max(0, Math.trunc(Number(cumulativeBooked.months)))
        : bMonths;
      revDelta = ROUND2(toNum_(after.revenue, 0) - baseRev);
      incDelta = ROUND2(toNum_(after.income, 0) - baseInc);
      monthsDelta = aMonths - baseMonths;
      const bPaused = Math.trunc(Number(before.pausedCount) || 0);
      const aPaused = Math.trunc(Number(after.pausedCount) || 0);
      const primaryD = isIncomeMode ? incDelta : revDelta;

      if (editContext?.kind === "pause" || aPaused !== bPaused) {
        if (aPaused > bPaused) {
          reasonCode = "paused_months";
          monthsDelta = -(aPaused - bPaused);
        } else {
          reasonCode = "pause_resumed";
          monthsDelta = bPaused - aPaused;
        }
      } else if (editContext?.kind === "override") {
        reasonCode = primaryD >= 0 ? "monthly_override_up" : "monthly_override_down";
      } else if (monthsDelta > 0 && Math.abs(aOngoingRev - bOngoingRev) < 0.01) {
        reasonCode = "retainer_extension";
      } else if (monthsDelta < 0 && Math.abs(aOngoingRev - bOngoingRev) < 0.01) {
        reasonCode = "retainer_ended_early";
      } else if (monthsDelta > 0 && primaryD > 0) {
        reasonCode = "retainer_extension";
      } else if (monthsDelta < 0 && primaryD < 0) {
        reasonCode = "retainer_ended_early";
      } else {
        reasonCode = primaryD >= 0 ? "rate_uplift" : "rate_reduction";
      }
    }
  } else {
    // Projects (or type conversion)
    revDelta = ROUND2(toNum_(after.revenue, 0) - toNum_(before.revenue, 0));
    incDelta = ROUND2(toNum_(after.income, 0) - toNum_(before.income, 0));
    const primaryD = isIncomeMode ? incDelta : revDelta;
    reasonCode = primaryD >= 0 ? "project_scope_increase" : "project_reduction";
  }

  const primaryDelta = isIncomeMode ? incDelta : revDelta;
  if (Math.abs(primaryDelta) < 0.01) {
    return {
      mode: "noop",
      revenueDelta: 0,
      incomeDelta: 0,
      monthsDelta: 0,
      kind: null,
      reasonCode: "other",
      reasonLabel: "",
    };
  }

  const kind = primaryDelta >= 0 ? "addition" : "reduction";
  return {
    mode: "record_adjustment",
    kind,
    revenueDelta: revDelta,
    incomeDelta: incDelta,
    primaryDelta: ROUND2(primaryDelta),
    monthsDelta,
    reasonCode,
    reasonLabel: getBookingReasonLabel(reasonCode, kind),
  };
}

/**
 * Browser-safe live delta estimator used inside `PortalJobEditModal` for Admins &
 * Client Managers when editing an existing Confirmed Project or Retainer.
 *
 * @param {{
 *   editingJob: any,
 *   revenueOrIncomeMode?: string,
 *   noEndDateRetainerMonths?: number,
 *   configuredSources?: string[],
 *   todayYmd?: string,
 *   thousandsSeparator?: string,
 *   primaryCurrency?: string,
 *   dateAdjustmentRules?: any,
 * }} params
 */
export function estimateModalBookingsDeltaPreview({
  editingJob,
  revenueOrIncomeMode = "Revenue",
  noEndDateRetainerMonths = 18,
  configuredSources = [],
  todayYmd = getLondonTodayYmd(),
  thousandsSeparator = ",",
  primaryCurrency = "GBP",
  dateAdjustmentRules = null,
}) {
  if (!editingJob || editingJob.id === "new" || !editingJob.jobUuid) return null;
  if (String(editingJob.type || "").toLowerCase() !== "confirmed") return null;
  if (String(editingJob.originalType || editingJob.type || "").toLowerCase() !== "confirmed") return null;
  if (editingJob.excludeFromBookings) return null;

  const origConfYm = parseBookingDateYm(editingJob.originalDateConfirmed || editingJob.dateConfirmed);
  const effTodayYm = String(todayYmd || getLondonTodayYmd()).slice(0, 7);
  if (!origConfYm || origConfYm === effTodayYm) return null;

  const tki = {
    revenue_or_income_mode: revenueOrIncomeMode,
    no_end_date_retainer_months: noEndDateRetainerMonths,
    primary_currency: editingJob.primaryCurrency || primaryCurrency || "GBP",
    ...(dateAdjustmentRules || editingJob.dateAdjustmentRules
      ? { date_adjustment_rules: dateAdjustmentRules || editingJob.dateAdjustmentRules }
      : {}),
  };
  const isBeforeRet = String(editingJob.originalProjectRetainer || editingJob.projectRetainer || "").toLowerCase().includes("retainer");
  const isRet = String(editingJob.projectRetainer || "").toLowerCase().includes("retainer");
  const parseMoney = (v) => toNum_(v, 0, thousandsSeparator);

  const sharedFxFields = {
    ...(editingJob.currencyCode || editingJob.currency_code
      ? { currency_code: editingJob.currencyCode || editingJob.currency_code }
      : {}),
    ...(editingJob.fxRate !== undefined || editingJob.fx_rate !== undefined || editingJob.exchangeRate !== undefined
      ? { fx_rate: editingJob.fxRate ?? editingJob.fx_rate ?? editingJob.exchangeRate }
      : {}),
  };
  const beforeExtra = editingJob.originalExtraFields || editingJob.extraFields || editingJob.extra_fields || null;
  const afterExtra = editingJob.extraFields || editingJob.extra_fields || null;
  const beforePeriods = editingJob.originalRetainerPeriods || editingJob.retainerPeriods || editingJob.periods || null;
  const afterPeriods = editingJob.retainerPeriods || editingJob.periods || null;
  const beforeTiers = editingJob.originalRateTiers || editingJob.rateTiers || null;
  const afterTiers = editingJob.rateTiers || null;

  const beforeJob = {
    job_type: isBeforeRet ? "Retainer" : "Project",
    revenue: parseMoney(editingJob.originalRevenue ?? editingJob.revenue),
    direct_costs: parseMoney(editingJob.originalDirectCosts ?? editingJob.directCosts),
    start_date: editingJob.originalStartDate ?? editingJob.startDate,
    end_date: editingJob.originalEndDate ?? editingJob.endDate,
    no_end_date: Boolean(editingJob.originalNoEndDate ?? editingJob.noEndDate),
    date_confirmed: editingJob.originalDateConfirmed || editingJob.dateConfirmed,
    ...sharedFxFields,
    ...(beforeExtra ? { extra_fields: beforeExtra } : {}),
  };
  const afterJob = {
    job_type: isRet ? "Retainer" : "Project",
    revenue: parseMoney(editingJob.revenue),
    direct_costs: parseMoney(editingJob.directCosts),
    start_date: editingJob.startDate,
    end_date: editingJob.endDate,
    no_end_date: Boolean(editingJob.noEndDate),
    date_confirmed: editingJob.dateConfirmed,
    ...sharedFxFields,
    ...(afterExtra ? { extra_fields: afterExtra } : {}),
  };

  const beforeSnap = {
    ...computeScheduledBookedTotalsForJob({
      job: beforeJob,
      tenantKeyInfo: tki,
      periods: beforePeriods || undefined,
      rateTiers: beforeTiers || undefined,
    }),
    dateConfirmed: beforeJob.date_confirmed,
    excludeFromBookings: false,
    ...(editingJob.cumulativeBooked !== undefined ? { cumulativeBooked: editingJob.cumulativeBooked } : {}),
  };
  const afterSnap = {
    ...computeScheduledBookedTotalsForJob({
      job: afterJob,
      tenantKeyInfo: tki,
      periods: afterPeriods || undefined,
      rateTiers: afterTiers || undefined,
    }),
    dateConfirmed: afterJob.date_confirmed,
    excludeFromBookings: false,
  };

  const res = computeConfirmedBookingEditDelta({
    beforeSnapshot: beforeSnap,
    afterSnapshot: afterSnap,
    tenantKeyInfo: tki,
    todayYmd,
  });
  if (res.mode !== "record_adjustment") return null;

  const defaultLeadSource =
    res.kind === "addition"
      ? resolveDefaultStretchLeadSource(configuredSources)
      : String(editingJob.leadSource || "").trim();

  return {
    ...res,
    requiresAdjustment: true,
    originalLeadSource: String(editingJob.leadSource || "").trim(),
    defaultEffectiveDate: todayYmd,
    defaultLeadSource,
  };
}
