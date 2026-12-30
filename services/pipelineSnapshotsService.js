/**
 * ============================================================================
 * PULSE SERVER SERVICE: WEEKLY OPEN PIPELINE SNAPSHOTS & TREND ASSEMBLY
 * ============================================================================
 * Captures weekly deal-level open pipeline snapshots (weighted & unweighted,
 * revenue & income modes, plus current-FY New Business to Find coverage) and
 * assembles historical + live "Current" series for Bookings & pipeline ->
 * Pipeline over time.
 *
 * Security invariants (`AGENTS.md` Rules 13, 14, 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Zero Google Sheets imports (pure relational).
 *   - Never exposes spreadsheet coordinates (`sheet_row_num`, tab names, etc.).
 *   - Reuses `jobVectors.js` verbatim date & retainer duration rules.
 * ============================================================================
 */

import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { fetchPaginatedMetricSeriesByScopes } from "./calcEngine/pureRelationalCalcEngine.js";
import { computeFyCalendar, loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { checkPipelineSnapshotsSchemaStatus } from "./pipelineSnapshotsSchemaStatus.js";
import { memoryCache } from "./cacheService.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { unwrapSheetId } from "./userPermissions.js";
import {
  NO_END_DATE_SERIAL,
  computeParentJobDatesAndMonths_,
  excelSerialToYmd,
  getLondonTodaySerial_,
  isYes_,
  normalizeLikelihoodPct_,
  parseDateToExcelSerial,
  resolveFullPrecisionAmount_,
  toNum_,
} from "./calcEngine/jobVectors.js";
import { evaluateSemanticFormula } from "./semanticFormulaService.js";
import { loadClientRetainerRateTiersBundle } from "./retainerLifecycleSchemaStatus.js";
import { computeScheduledBookedTotalsForJob } from "../utils/bookingAdjustmentsEngine.js";
import {
  NO_LEAD_SOURCE_KEY,
  NO_LEAD_SOURCE_LABEL,
  NO_PRODUCT_LINE_KEY,
  NO_PRODUCT_LINE_LABEL,
  getLondonCurrentYm,
  getShortLeadSourceLabel,
  normalizeLeadSourceLabel,
  normalizeProductLineLabel,
} from "../utils/leadSourceAnalysisMath.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/pipelineSnapshotsService.js must never run in browser code.");
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function round2_(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function round1_(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function formatSerialDateDisplay_(serial) {
  if (serial === null || serial === undefined || !Number.isFinite(serial)) return "";
  const ymd = excelSerialToYmd(serial);
  if (!ymd) return "";
  return `${ymd.day} ${MONTHS_SHORT[ymd.month1 - 1]} ${ymd.year}`;
}

function formatSerialDateIso_(serial) {
  if (serial === null || serial === undefined || !Number.isFinite(serial)) return "";
  const ymd = excelSerialToYmd(serial);
  if (!ymd) return "";
  return `${String(ymd.year).padStart(4, "0")}-${String(ymd.month1).padStart(2, "0")}-${String(ymd.day).padStart(2, "0")}`;
}

function formatYmdDisplay_(ymdStr) {
  const m = String(ymdStr || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return String(ymdStr || "");
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12) return String(ymdStr || "");
  return `${d} ${MONTHS_SHORT[mo - 1]} ${y}`;
}

/**
 * Returns London (`Europe/London`) calendar date and 24h hour parts.
 */
export function getLondonDateTimeParts(nowDate = new Date()) {
  const dt = nowDate instanceof Date && !Number.isNaN(nowDate.getTime()) ? nowDate : new Date();
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: "Europe/London",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(dt);
  const year = Number(parts.find((p) => p.type === "year")?.value);
  const month1 = Number(parts.find((p) => p.type === "month")?.value);
  const day = Number(parts.find((p) => p.type === "day")?.value);
  const hour = Number(parts.find((p) => p.type === "hour")?.value);
  const ymd = `${String(year).padStart(4, "0")}-${String(month1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month1, day, hour, ymd };
}

/**
 * Resolves the ISO Monday (`YYYY-MM-DD`) containing the given `YYYY-MM-DD` date.
 */
export function resolveIsoMondayYmd(ymdStr) {
  const m = String(ymdStr || "").trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return "";
  const dt = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(dt.getTime())) return "";
  const utcDay = dt.getUTCDay(); // 0=Sun..6=Sat
  const daysSinceMonday = (utcDay + 6) % 7;
  dt.setUTCDate(dt.getUTCDate() - daysSinceMonday);
  return `${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}-${String(dt.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Determines whether the weekly Monday 02:00-04:00 UK snapshot cron sweep should run.
 */
export function evaluateWeeklySnapshotDue({
  londonParts = getLondonDateTimeParts(),
  lastCapturedWeekStart = "",
  force = false,
} = {}) {
  const currentWeekMondayYmd = resolveIsoMondayYmd(londonParts.ymd);
  if (!currentWeekMondayYmd) {
    return { due: false, reason: "invalid_date", currentWeekMondayYmd: "" };
  }
  if (force) {
    return { due: true, reason: "forced", currentWeekMondayYmd, captureSource: "manual" };
  }
  const cleanLast = String(lastCapturedWeekStart || "").trim();
  if (!cleanLast) {
    return { due: true, reason: "initial_seed", currentWeekMondayYmd, captureSource: "initial_seed" };
  }
  if (cleanLast === currentWeekMondayYmd) {
    return { due: false, reason: "already_captured_this_week", currentWeekMondayYmd };
  }
  // Monday (ymd === monday) fires once London hour >= 2 (captures 02:00-04:00 window and catches up if delayed)
  // Later days in the week (ymd > monday) also catch up if Monday's run missed.
  if (londonParts.ymd > currentWeekMondayYmd || (londonParts.ymd === currentWeekMondayYmd && londonParts.hour >= 2)) {
    return { due: true, reason: "monday_window_due", currentWeekMondayYmd, captureSource: "weekly_cron" };
  }
  return { due: false, reason: "before_monday_2am", currentWeekMondayYmd };
}

/**
 * Resolves configured product lines (`KeyInfo!B23:B37`) into canonical matchers.
 */
export function resolveConfiguredProductLines(tenantKeyInfo = {}) {
  const rawList = Array.isArray(tenantKeyInfo?.product_lines) ? tenantKeyInfo.product_lines : [];
  const ordered = [];
  const byCode = new Map();
  const byLower = new Map();
  const byShortLower = new Map();

  rawList.forEach((rawVal, idx) => {
    const rawStr = String(rawVal || "").trim();
    if (!rawStr) return;
    const plCode = `PL${idx + 1}`;
    const explicitCodeMatch = rawStr.match(/^PL([1-9]\d*)(?:\b|[^0-9])/i);
    const code = explicitCodeMatch ? `PL${explicitCodeMatch[1]}` : plCode;
    const codeKey = code.toLowerCase();
    if (PROTOTYPE_KEYS.has(codeKey) || byCode.has(codeKey)) return;

    const displayLabel = normalizeProductLineLabel(rawStr) || code;
    const entry = {
      key: codeKey,
      code,
      fullLabel: rawStr,
      displayLabel,
    };
    ordered.push(entry);
    byCode.set(codeKey, entry);

    const fullLower = rawStr.toLowerCase();
    if (!PROTOTYPE_KEYS.has(fullLower) && !byLower.has(fullLower)) {
      byLower.set(fullLower, entry);
    }
    const shortLower = displayLabel.toLowerCase();
    if (shortLower && !PROTOTYPE_KEYS.has(shortLower)) {
      if (!byShortLower.has(shortLower)) byShortLower.set(shortLower, entry);
      else byShortLower.set(shortLower, null);
    }
  });

  return { ordered, byCode, byLower, byShortLower };
}

function buildLeadSourceMatcher_(tenantKeyInfo = {}) {
  const std = Array.isArray(tenantKeyInfo?.standard_lead_sources) ? tenantKeyInfo.standard_lead_sources : [];
  const allLeads = Array.isArray(tenantKeyInfo?.lead_sources) ? tenantKeyInfo.lead_sources : [];
  const extraLeads = Array.isArray(tenantKeyInfo?.key_info_extra?.clientLeadSources)
    ? tenantKeyInfo.key_info_extra.clientLeadSources
    : std.length > 0
      ? allLeads.slice(std.length)
      : allLeads;

  const ordered = [];
  const seenLower = new Set();
  const pushUnique = (val) => {
    const s = String(val || "").trim();
    if (!s) return;
    const lower = s.toLowerCase();
    if (PROTOTYPE_KEYS.has(lower) || seenLower.has(lower)) return;
    seenLower.add(lower);
    ordered.push(s);
  };
  for (const s of std.slice(0, 29)) pushUnique(s);
  for (const s of extraLeads.slice(0, 10)) pushUnique(s);
  for (const s of allLeads) pushUnique(s);

  const byLower = new Map();
  const byShortLower = new Map();
  for (const fullSrc of ordered) {
    const lower = fullSrc.toLowerCase();
    const shortLabel = getShortLeadSourceLabel(fullSrc);
    const entry = {
      key: lower,
      fullSrc,
      shortLabel,
      displayLabel: normalizeLeadSourceLabel(shortLabel),
    };
    byLower.set(lower, entry);
    const shortLower = shortLabel.trim().toLowerCase();
    if (shortLower && !PROTOTYPE_KEYS.has(shortLower)) {
      if (!byShortLower.has(shortLower)) byShortLower.set(shortLower, entry);
      else byShortLower.set(shortLower, null);
    }
  }
  return { ordered, byLower, byShortLower };
}

function matchProductLine_(rawPl, plMatcher) {
  const raw = String(rawPl || "").trim();
  if (!raw) return { key: NO_PRODUCT_LINE_KEY, label: NO_PRODUCT_LINE_LABEL, raw: "" };
  const lower = raw.toLowerCase();
  if (PROTOTYPE_KEYS.has(lower)) return { key: NO_PRODUCT_LINE_KEY, label: NO_PRODUCT_LINE_LABEL, raw: "" };

  const direct = plMatcher.byLower.get(lower) || plMatcher.byShortLower.get(lower);
  if (direct) return { key: direct.key, label: direct.displayLabel, raw };

  const codeMatch = raw.match(/^PL([1-9]\d*)(?:\b|[^0-9])/i);
  if (codeMatch) {
    const codeKey = `pl${codeMatch[1]}`;
    const byCode = plMatcher.byCode.get(codeKey);
    if (byCode) return { key: byCode.key, label: byCode.displayLabel, raw };
    const clean = normalizeProductLineLabel(raw);
    return { key: codeKey, label: clean || `PL${codeMatch[1]}`, raw };
  }

  const stripped = normalizeProductLineLabel(raw);
  const strippedLower = stripped.toLowerCase();
  const byStripped = strippedLower ? plMatcher.byShortLower.get(strippedLower) : null;
  if (byStripped) return { key: byStripped.key, label: byStripped.displayLabel, raw };

  return {
    key: `custom:${lower}`,
    label: stripped || raw,
    raw,
  };
}

function matchLeadSource_(rawLs, lsMatcher) {
  const raw = String(rawLs || "").trim();
  if (!raw) return { key: NO_LEAD_SOURCE_KEY, label: NO_LEAD_SOURCE_LABEL, raw: "" };
  const lower = raw.toLowerCase();
  if (PROTOTYPE_KEYS.has(lower)) return { key: NO_LEAD_SOURCE_KEY, label: NO_LEAD_SOURCE_LABEL, raw: "" };

  const matched = lsMatcher.byLower.get(lower) || lsMatcher.byShortLower.get(lower);
  if (matched) return { key: matched.key, label: matched.displayLabel, raw };

  const short = getShortLeadSourceLabel(raw);
  return {
    key: lower,
    label: normalizeLeadSourceLabel(short) || raw,
    raw,
  };
}

/**
 * Pure verbatim evaluation of open pipeline jobs (`pulse_jobs`) into a snapshot
 * summary + compact deal-level items.
 */
export function computeOpenPipelineSnapshotFromJobs({
  pipelineJobs = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  asOfDate = null,
  retainerPeriodsByJobId = null,
  retainerRateTiersBySeriesId = null,
  seriesById = null,
} = {}) {
  const todaySerial =
    asOfDate !== null && asOfDate !== undefined
      ? parseDateToExcelSerial(asOfDate)
      : getLondonTodaySerial_();
  const dateRules = tenantKeyInfo?.date_adjustment_rules || {};
  const noEndDateRetainerMonths = Math.max(
    1,
    Math.trunc(
      toNum_(
        tenantKeyInfo?.no_end_date_retainer_months ?? dateRules.noEndDateRetainerMonths,
        18
      )
    )
  );
  const revenueOrIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income"
      ? "Income"
      : "Revenue";
  const primaryCurrency = String(
    tenantKeyInfo?.primary_currency || tenantKeyInfo?.key_info_extra?.currencyCode || "GBP"
  ).trim().toUpperCase();

  const items = [];
  let projectCount = 0;
  let retainerCount = 0;
  let unweightedRevenue = 0;
  let weightedRevenue = 0;
  let unweightedIncome = 0;
  let weightedIncome = 0;
  let retainerMonthlyUnweightedRevenue = 0;
  let retainerMonthlyWeightedRevenue = 0;
  let retainerMonthlyUnweightedIncome = 0;
  let retainerMonthlyWeightedIncome = 0;

  for (let idx = 0; idx < (pipelineJobs || []).length; idx++) {
    const job = pipelineJobs[idx];
    if (!job || typeof job !== "object") continue;
    if (job.tab_type && String(job.tab_type).trim().toLowerCase() !== "pipeline") continue;
    if (/^(yes|true|y|1)$/i.test(String(job.copied_to_confirmed ?? "").trim())) continue;

    const jobType = String(job.job_type ?? "").trim();
    const jtLower = jobType.toLowerCase();
    if (jtLower !== "project" && jtLower !== "retainer") continue;

    const likelihoodPct = normalizeLikelihoodPct_(job.likelihood_pct, "pipeline");
    // 0% likelihood deals are marked Lost / dormant and excluded from open pipeline totals.
    if (!Number.isFinite(likelihoodPct) || likelihoodPct <= 0.0001) continue;

    const baseRevenue = resolveFullPrecisionAmount_(
      job.revenue,
      job.field_formulas?.revenue,
      job.raw_scalars,
      0,
      0,
      job.semantic_formulas?._exact?.revenue
    );
    const baseDirectCosts = resolveFullPrecisionAmount_(
      job.direct_costs,
      job.field_formulas?.direct_costs,
      job.raw_scalars,
      1,
      0,
      job.semantic_formulas?._exact?.direct_costs
    );
    const resolveSemAmt_ = (field, fallback) => {
      const sem = job.semantic_formulas?.[field];
      if (typeof sem !== "string" || !sem.trim().startsWith("=")) return fallback;
      const ev = evaluateSemanticFormula(
        sem,
        (refKey) => {
          const ks = String(refKey || "");
          if (ks.startsWith("keyinfo.")) {
            const k = ks.slice(8);
            if (!PROTOTYPE_KEYS.has(k) && tenantKeyInfo && Object.prototype.hasOwnProperty.call(tenantKeyInfo, k)) {
              const raw = tenantKeyInfo[k];
              return raw === "" || raw === null || raw === undefined ? 0 : Number.isFinite(Number(raw)) ? Number(raw) : raw;
            }
            return 0;
          }
          if (ks.startsWith("job.")) {
            const f = ks.slice(4);
            if (!PROTOTYPE_KEYS.has(f) && job && Object.prototype.hasOwnProperty.call(job, f)) {
              const raw = job[f];
              return raw === "" || raw === null || raw === undefined ? 0 : Number.isFinite(Number(raw)) ? Number(raw) : raw;
            }
            return 0;
          }
          return 0;
        },
        { strictNoSheetCoords: false }
      );
      return ev?.ok && typeof ev.value === "number" && Number.isFinite(ev.value) ? ev.value : fallback;
    };
    const jobCurrency = String(job.currency_code || job.raw_scalars?.currencyCode || "").trim().toUpperCase();
    const rawJobFx = Number(job.fx_rate ?? job.exchange_rate ?? job.currency_rate ?? job.raw_scalars?.exchangeRate ?? job.raw_scalars?.fxRate);
    const fxMult = jobCurrency && jobCurrency !== primaryCurrency && Number.isFinite(rawJobFx) && rawJobFx > 0 ? rawJobFx : 1;
    const revenue = resolveSemAmt_("revenue", baseRevenue) * fxMult;
    const directCosts = resolveSemAmt_("direct_costs", baseDirectCosts) * fxMult;
    const income = revenue - directCosts;

    const alSerial = parseDateToExcelSerial(job.start_date);
    const amSerial = parseDateToExcelSerial(job.end_date);
    const dConfSerial = parseDateToExcelSerial(job.date_confirmed);
    const isNoEnd = amSerial === NO_END_DATE_SERIAL || Boolean(job.no_end_date);
    const isProject = jtLower === "project";

    const parentDates = computeParentJobDatesAndMonths_({
      jobType,
      alSerial,
      amSerial,
      likelihoodPct,
      copiedToConfirmed: false,
      dateRules,
      isPipeline: true,
      todaySerial,
    });

    const esMonths = parentDates.esMonths || 0;
    let contractMonths = isProject ? 0 : (isNoEnd ? noEndDateRetainerMonths : esMonths);
    let itemUnweightedRev = round2_(isProject ? revenue : revenue * contractMonths);
    let itemUnweightedInc = round2_(isProject ? income : income * contractMonths);

    if (!isProject) {
      const jSeries = seriesById instanceof Map && job.retainer_series_id ? seriesById.get(job.retainer_series_id) || null : null;
      const jPeriods = retainerPeriodsByJobId instanceof Map && job.id ? retainerPeriodsByJobId.get(job.id) || [] : [];
      const jTiers =
        retainerRateTiersBySeriesId instanceof Map && job.retainer_series_id
          ? retainerRateTiersBySeriesId.get(job.retainer_series_id) || []
          : Array.isArray(jSeries?.metadata?._rateTiers)
            ? jSeries.metadata._rateTiers
            : [];
      const hasCustomOverrideOrSchedule =
        jPeriods.length > 0 ||
        jTiers.length > 0 ||
        Boolean(job.extra_fields?._periodRevenueOverrides && Object.keys(job.extra_fields._periodRevenueOverrides).length > 0) ||
        Boolean(job.extra_fields?._periodDirectCostOverrides && Object.keys(job.extra_fields._periodDirectCostOverrides).length > 0);
      if (hasCustomOverrideOrSchedule) {
        const scheduled = computeScheduledBookedTotalsForJob({
          job,
          periods: jPeriods,
          rateTiers: jTiers,
          series: jSeries,
          tenantKeyInfo,
          isPipeline: true,
          asOfDate,
        });
        itemUnweightedRev = round2_(scheduled.revenue);
        itemUnweightedInc = round2_(scheduled.income);
        contractMonths = scheduled.months;
      }
    }

    const itemWeightedRev = round2_(itemUnweightedRev * likelihoodPct);
    const itemWeightedInc = round2_(itemUnweightedInc * likelihoodPct);

    if (Math.abs(itemUnweightedRev) < 0.005 && Math.abs(itemUnweightedInc) < 0.005) continue;

    const customerName = String(job.customer_name || "").trim();
    const jobName = String(job.job_name || "").trim();
    const projectCode = String(job.project_code || "").trim();
    const dealFingerprint = job.id
      ? `id:${job.id}`
      : projectCode
        ? `code:${projectCode.toLowerCase()}`
        : `name:${customerName.toLowerCase()}::${jobName.toLowerCase()}::${jtLower}`;

    if (isProject) {
      projectCount++;
    } else {
      retainerCount++;
      retainerMonthlyUnweightedRevenue = round2_(retainerMonthlyUnweightedRevenue + revenue);
      retainerMonthlyWeightedRevenue = round2_(retainerMonthlyWeightedRevenue + revenue * likelihoodPct);
      retainerMonthlyUnweightedIncome = round2_(retainerMonthlyUnweightedIncome + income);
      retainerMonthlyWeightedIncome = round2_(retainerMonthlyWeightedIncome + income * likelihoodPct);
    }

    unweightedRevenue = round2_(unweightedRevenue + itemUnweightedRev);
    weightedRevenue = round2_(weightedRevenue + itemWeightedRev);
    unweightedIncome = round2_(unweightedIncome + itemUnweightedInc);
    weightedIncome = round2_(weightedIncome + itemWeightedInc);

    items.push({
      jobId: job.id || null,
      dealFingerprint,
      customerName,
      jobName,
      projectCode,
      jobType: isProject ? "Project" : "Retainer",
      isRetainer: !isProject,
      isNoEndDate: isNoEnd,
      contractMonths,
      likelihoodPct: Math.round(likelihoodPct * 1e6) / 1e6,
      productLineRaw: String(job.product_line || "").trim(),
      leadSourceRaw: String(job.lead_source || "").trim(),
      leadOwner: String(job.lead_owner || "").trim(),
      dateAddedIso: dConfSerial !== null ? formatSerialDateIso_(dConfSerial) : "",
      startDateIso: alSerial !== null ? formatSerialDateIso_(alSerial) : "",
      endDateIso: isNoEnd ? "2050-12-31" : (amSerial !== null ? formatSerialDateIso_(amSerial) : ""),
      monthlyRevenue: isProject ? null : round2_(revenue),
      monthlyIncome: isProject ? null : round2_(income),
      unweightedRevenue: itemUnweightedRev,
      weightedRevenue: itemWeightedRev,
      unweightedIncome: itemUnweightedInc,
      weightedIncome: itemWeightedInc,
    });
  }

  return {
    summary: {
      revenueOrIncomeMode,
      noEndDateRetainerMonths,
      dealCount: items.length,
      projectCount,
      retainerCount,
      unweightedRevenue,
      weightedRevenue,
      unweightedIncome,
      weightedIncome,
      retainerMonthlyUnweightedRevenue,
      retainerMonthlyWeightedRevenue,
      retainerMonthlyUnweightedIncome,
      retainerMonthlyWeightedIncome,
    },
    items,
  };
}

async function fetchPipelineRetainerContext_(supabase, clientId, pipelineJobs = []) {
  const seriesById = new Map();
  const retainerPeriodsByJobId = new Map();
  if (!supabase || !clientId || !Array.isArray(pipelineJobs) || pipelineJobs.length === 0) {
    return { seriesById, retainerPeriodsByJobId, retainerRateTiersBySeriesId: new Map() };
  }
  const jobIds = Array.from(new Set(pipelineJobs.map((j) => j?.id).filter(Boolean)));
  const seriesIds = Array.from(new Set(pipelineJobs.map((j) => j?.retainer_series_id).filter(Boolean)));
  const [serRes, perRes] = await Promise.all([
    seriesIds.length > 0
      ? fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_retainer_series")
            .select("*")
            .eq("client_id", clientId)
            .in("id", seriesIds)
            .order("id", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] }),
    jobIds.length > 0
      ? fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_retainer_periods")
            .select("*")
            .eq("client_id", clientId)
            .in("job_id", jobIds)
            .order("period_index", { ascending: true })
            .range(from, to)
        ).catch(() => ({ data: [] }))
      : Promise.resolve({ data: [] }),
  ]);
  for (const s of serRes?.data || []) {
    if (s?.id) seriesById.set(s.id, s);
  }
  for (const p of perRes?.data || []) {
    if (!p?.job_id) continue;
    if (!retainerPeriodsByJobId.has(p.job_id)) retainerPeriodsByJobId.set(p.job_id, []);
    retainerPeriodsByJobId.get(p.job_id).push(p);
  }
  const tiersBundle = await loadClientRetainerRateTiersBundle(supabase, clientId, {
    retainerSeries: [...seriesById.values()],
  }).catch(() => ({ tiersBySeriesId: new Map() }));
  return {
    seriesById,
    retainerPeriodsByJobId,
    retainerRateTiersBySeriesId:
      tiersBundle?.tiersBySeriesId instanceof Map ? tiersBundle.tiersBySeriesId : new Map(),
  };
}

async function fetchPaginatedPipelineJobs_(supabase, clientId) {
  const out = [];
  const PAGE = 1000;
  const cols =
    "id, client_id, tab_type, retainer_series_id, customer_name, job_name, project_code, lead_owner, date_confirmed, lead_source, revenue, direct_costs, job_type, product_line, start_date, end_date, no_end_date, likelihood_pct, copied_to_confirmed, raw_scalars, field_formulas, semantic_formulas, extra_fields";
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select(cols)
      .eq("client_id", clientId)
      .eq("tab_type", "pipeline")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Failed loading pipeline jobs: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) out.push(...data);
    if (!Array.isArray(data) || data.length < PAGE) break;
  }
  return out;
}

/**
 * Loads current-FY New Business to Find remaining gap vs in-FY weighted pipeline.
 */
export async function loadClientNbToFindCoverageSummary({
  supabase = getSupabaseAdmin(),
  clientId = undefined,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  nowDate = new Date(),
} = {}) {
  if (!supabase || !clientId) {
    return {
      hasNbToFind: false,
      fyLabel: "",
      nbToFindFyRemaining: 0,
      pipelineInFyWeighted: 0,
      unconfirmedFyTotal: 0,
      coveredPct: null,
    };
  }

  const fyCount = Math.max(3, Number(tenantKeyInfo?.fy_count) || 3);
  const fyCalendar = computeFyCalendar(tenantKeyInfo?.fy_start_date, { fyCount });
  const curYm = getLondonCurrentYm(nowDate);
  const months = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];

  let currentFyIdx = 1;
  const curEntry = fyCalendar?.monthByYm?.get(curYm);
  if (curEntry && Number.isInteger(curEntry.fyIndex)) {
    currentFyIdx = Math.min(fyCount, Math.max(1, curEntry.fyIndex));
  } else if (months.length > 0 && curYm > (months[months.length - 1]?.ym || "")) {
    currentFyIdx = fyCount;
  }

  const fyMonths = months.filter((m) => m.fyIndex === currentFyIdx);
  const fyYms = fyMonths.map((m) => m.ym);
  const lastFyMonth = fyMonths[fyMonths.length - 1] || fyMonths[0];
  const fyLabel = lastFyMonth ? `FY${String(lastFyMonth.year).slice(-2)}` : `FY${currentFyIdx}`;

  if (fyYms.length === 0) {
    return {
      hasNbToFind: false,
      fyLabel,
      nbToFindFyRemaining: 0,
      pipelineInFyWeighted: 0,
      unconfirmedFyTotal: 0,
      coveredPct: null,
    };
  }

  const { data: nbRow } = await supabase
    .from("pulse_nb_to_find")
    .select("id, use_targets, use_budget_for_targets")
    .eq("client_id", clientId)
    .maybeSingle();

  let seriesRows = [];
  try {
    seriesRows = await fetchPaginatedMetricSeriesByScopes(supabase, clientId, {
      scenarioId: "base",
      scopes: ["dashboard"],
      selectCols: "id, metric_key, period_ym, numeric_value",
      extraFilterFn: (q) =>
        q.eq("product_line_key", "").in("metric_key", ["R5", "R6"]).in("period_ym", fyYms),
    });
  } catch {
    seriesRows = [];
  }

  let pipelineInFyWeighted = 0;
  let nbToFindFyRemaining = 0;
  for (const r of seriesRows) {
    const v = Number(r?.numeric_value);
    if (!Number.isFinite(v)) continue;
    if (r.metric_key === "R5") pipelineInFyWeighted += v;
    else if (r.metric_key === "R6") nbToFindFyRemaining += v;
  }

  pipelineInFyWeighted = round2_(pipelineInFyWeighted);
  nbToFindFyRemaining = round2_(nbToFindFyRemaining);
  const unconfirmedFyTotal = round2_(Math.max(0, pipelineInFyWeighted) + Math.max(0, nbToFindFyRemaining));
  const hasNbToFind = Boolean(
    Math.abs(nbToFindFyRemaining) > 0.5 ||
    (isYes_(nbRow?.use_targets) && unconfirmedFyTotal > 0.5)
  );
  const coveredPct =
    unconfirmedFyTotal > 0.01
      ? round1_((Math.max(0, pipelineInFyWeighted) / unconfirmedFyTotal) * 100)
      : hasNbToFind
        ? 100
        : null;

  return {
    hasNbToFind,
    fyLabel,
    nbToFindFyRemaining,
    pipelineInFyWeighted,
    unconfirmedFyTotal,
    coveredPct,
  };
}

/**
 * Captures (or updates idempotently) one client's weekly pipeline snapshot.
 */
export async function captureClientWeeklyPipelineSnapshot({
  supabase = getSupabaseAdmin(),
  clientId = undefined,
  clientName = "",
  clientSheetId = "",
  weekStartDate = null,
  captureSource = "weekly_cron",
  dryRun = false,
} = {}) {
  if (!supabase) throw new Error("Supabase admin client unavailable.");
  if (!clientId) throw new Error("clientId is required.");

  const schemaStatus = await checkPipelineSnapshotsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    return { skipped: true, reason: "schema_not_ready", clientId, clientName };
  }

  const targetWeekStart = weekStartDate || resolveIsoMondayYmd(getLondonDateTimeParts().ymd);
  const [tki, pipelineJobs] = await Promise.all([
    loadTenantKeyInfo(clientId, { supabase }).catch(() => ({})),
    fetchPaginatedPipelineJobs_(supabase, clientId),
  ]);
  const nbCoverage = await loadClientNbToFindCoverageSummary({
    supabase,
    clientId,
    tenantKeyInfo: tki || {},
  }).catch(() => ({
    hasNbToFind: false,
    fyLabel: "",
    nbToFindFyRemaining: 0,
    pipelineInFyWeighted: 0,
  }));

  const retCtx = await fetchPipelineRetainerContext_(supabase, clientId, pipelineJobs);
  const computed = computeOpenPipelineSnapshotFromJobs({
    pipelineJobs,
    tenantKeyInfo: tki || {},
    ...retCtx,
  });

  if (dryRun) {
    return {
      dryRun: true,
      clientId,
      clientName,
      weekStartDate: targetWeekStart,
      summary: computed.summary,
      itemCount: computed.items.length,
    };
  }

  const nowIso = new Date().toISOString();
  const headerPayload = {
    client_id: clientId,
    client_name: clientName || tki?.client_name || "",
    week_start_date: targetWeekStart,
    captured_at: nowIso,
    capture_source: captureSource,
    revenue_or_income_mode: computed.summary.revenueOrIncomeMode,
    no_end_date_retainer_months: computed.summary.noEndDateRetainerMonths,
    deal_count: computed.summary.dealCount,
    project_count: computed.summary.projectCount,
    retainer_count: computed.summary.retainerCount,
    unweighted_revenue: computed.summary.unweightedRevenue,
    weighted_revenue: computed.summary.weightedRevenue,
    unweighted_income: computed.summary.unweightedIncome,
    weighted_income: computed.summary.weightedIncome,
    retainer_monthly_unweighted_revenue: computed.summary.retainerMonthlyUnweightedRevenue,
    retainer_monthly_weighted_revenue: computed.summary.retainerMonthlyWeightedRevenue,
    retainer_monthly_unweighted_income: computed.summary.retainerMonthlyUnweightedIncome,
    retainer_monthly_weighted_income: computed.summary.retainerMonthlyWeightedIncome,
    nb_to_find_fy_label: nbCoverage?.hasNbToFind ? nbCoverage.fyLabel : "",
    nb_to_find_fy_remaining: nbCoverage?.hasNbToFind ? nbCoverage.nbToFindFyRemaining : null,
    pipeline_in_fy_weighted: nbCoverage?.hasNbToFind ? nbCoverage.pipelineInFyWeighted : null,
  };

  const { data: upsertedRows, error: upsertErr } = await supabase
    .from("pulse_pipeline_snapshots")
    .upsert(headerPayload, { onConflict: "client_id,week_start_date" })
    .select("id, week_start_date");

  if (upsertErr) {
    throw new Error(`Failed upserting pipeline snapshot header for ${clientName || clientId}: ${upsertErr.message}`);
  }

  const snapshotId = upsertedRows?.[0]?.id;
  if (!snapshotId) {
    throw new Error(`Missing snapshot id after upsert for ${clientName || clientId}.`);
  }

  const { data: prevSnapItems, error: prevSnapErr } = await fetchAllPagedRows((from, to) =>
    supabase
      .from("pulse_pipeline_snapshot_items")
      .select("*")
      .eq("snapshot_id", snapshotId)
      .order("id", { ascending: true })
      .range(from, to)
  );
  if (prevSnapErr) {
    throw new Error(`Failed snapshotting prior snapshot items for ${clientName || clientId}: ${prevSnapErr.message}`);
  }

  const { error: delErr } = await supabase
    .from("pulse_pipeline_snapshot_items")
    .delete()
    .eq("snapshot_id", snapshotId);
  if (delErr) {
    throw new Error(`Failed clearing prior snapshot items for ${clientName || clientId}: ${delErr.message}`);
  }

  if (computed.items.length > 0) {
    const itemRows = computed.items.map((it) => ({
      snapshot_id: snapshotId,
      client_id: clientId,
      client_name: clientName || tki?.client_name || "",
      week_start_date: targetWeekStart,
      job_id: it.jobId || null,
      deal_fingerprint: it.dealFingerprint,
      customer_name: it.customerName,
      job_name: it.jobName,
      project_code: it.projectCode,
      job_type: it.jobType,
      product_line: it.productLineRaw,
      lead_source: it.leadSourceRaw,
      lead_owner: it.leadOwner,
      date_added: it.dateAddedIso,
      start_date: it.startDateIso,
      end_date: it.endDateIso,
      no_end_date: Boolean(it.isNoEndDate),
      contract_months: it.contractMonths,
      likelihood_pct: it.likelihoodPct,
      monthly_revenue: it.monthlyRevenue,
      monthly_income: it.monthlyIncome,
      unweighted_revenue: it.unweightedRevenue,
      weighted_revenue: it.weightedRevenue,
      unweighted_income: it.unweightedIncome,
      weighted_income: it.weightedIncome,
    }));

    const CHUNK = 200;
    try {
      for (let i = 0; i < itemRows.length; i += CHUNK) {
        const slice = itemRows.slice(i, i + CHUNK);
        const { error: insErr } = await supabase
          .from("pulse_pipeline_snapshot_items")
          .insert(slice);
        if (insErr) {
          throw new Error(`Failed inserting pipeline snapshot items for ${clientName || clientId}: ${insErr.message}`);
        }
      }
    } catch (snapInsErr) {
      if (Array.isArray(prevSnapItems) && prevSnapItems.length > 0) {
        const rbErrors = [];
        const { error: rbDelErr } = await supabase
          .from("pulse_pipeline_snapshot_items")
          .delete()
          .eq("snapshot_id", snapshotId);
        if (rbDelErr) {
          console.error(`[pipelineSnapshotsService] Rollback delete failed for snapshot ${snapshotId}:`, rbDelErr.message);
          rbErrors.push(`rollback delete: ${rbDelErr.message}`);
        } else {
          for (let i = 0; i < prevSnapItems.length; i += CHUNK) {
            const { error: rbInsErr } = await supabase
              .from("pulse_pipeline_snapshot_items")
              .insert(prevSnapItems.slice(i, i + CHUNK));
            if (rbInsErr) {
              console.error(`[pipelineSnapshotsService] Rollback insert failed for snapshot ${snapshotId} (chunk ${i}):`, rbInsErr.message);
              rbErrors.push(`rollback insert (chunk ${i}): ${rbInsErr.message}`);
              break;
            }
          }
        }
        if (rbErrors.length > 0) {
          throw new Error(`${snapInsErr?.message || snapInsErr} [Rollback failed: ${rbErrors.join("; ")}]`);
        }
      }
      throw snapInsErr;
    }
  }

  const cleanSheetId = unwrapSheetId(clientSheetId);
  if (cleanSheetId) {
    const cacheKey = `pulse:portal:leadsource:${cleanSheetId}`;
    memoryCache.del(cacheKey);
    await ensureRedisConnected().catch(() => {});
    if (redisClient?.isOpen) {
      await redisClient.del(cacheKey).catch(() => {});
    }
  }

  return {
    captured: true,
    snapshotId,
    clientId,
    clientName: headerPayload.client_name,
    weekStartDate: targetWeekStart,
    dealCount: computed.items.length,
    weightedRevenue: computed.summary.weightedRevenue,
    unweightedRevenue: computed.summary.unweightedRevenue,
  };
}

/**
 * Runs the fleet-wide weekly open pipeline snapshot sweep across all active clients.
 */
export async function runWeeklyPipelineSnapshotSweep({
  supabase = getSupabaseAdmin(),
  weekStartDate = null,
  captureSource = "weekly_cron",
  dryRun = false,
  force = false,
  maxConcurrency = 3,
} = {}) {
  if (!supabase) {
    return { success: false, skipped: true, reason: "supabase_unavailable" };
  }
  const schemaStatus = await checkPipelineSnapshotsSchemaStatus(supabase);
  if (!schemaStatus.schemaReady) {
    return { success: true, skipped: true, reason: "schema_not_ready", clientsChecked: 0, snapshotsCaptured: 0, skippedExisting: 0, errors: [] };
  }

  const targetWeekStart = weekStartDate || resolveIsoMondayYmd(getLondonDateTimeParts().ymd);
  const allClients = [];
  const PAGE = 1000;
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await supabase
      .from("clients")
      .select("id, client_name, client_sheet_id, status, metadata")
      .order("id", { ascending: true })
      .range(from, from + PAGE - 1);
    if (error) throw new Error(`Failed loading clients for weekly pipeline sweep: ${error.message}`);
    if (Array.isArray(data) && data.length > 0) allClients.push(...data);
    if (!Array.isArray(data) || data.length < PAGE) break;
  }

  const activeClients = allClients.filter((c) => {
    const st = String(c?.metadata?.statusOverride || c?.status || "live").trim().toLowerCase();
    return st !== "archived" && Boolean(c?.id);
  });

  const existingClientIds = new Set();
  if (!force && !dryRun) {
    for (let from = 0; ; from += PAGE) {
      const { data, error } = await supabase
        .from("pulse_pipeline_snapshots")
        .select("id, client_id")
        .eq("week_start_date", targetWeekStart)
        .order("id", { ascending: true })
        .range(from, from + PAGE - 1);
      if (error) break;
      for (const r of data || []) {
        if (r?.client_id) existingClientIds.add(String(r.client_id));
      }
      if (!Array.isArray(data) || data.length < PAGE) break;
    }
  }

  const queue = activeClients.filter((c) => !existingClientIds.has(String(c.id)));
  const skippedExisting = activeClients.length - queue.length;
  let snapshotsCaptured = 0;
  const errors = [];

  const workers = Array.from({ length: Math.min(Math.max(1, maxConcurrency), Math.max(1, queue.length)) }, async () => {
    while (queue.length > 0) {
      const client = queue.shift();
      if (!client) break;
      try {
        const res = await captureClientWeeklyPipelineSnapshot({
          supabase,
          clientId: client.id,
          clientName: client.client_name || "",
          clientSheetId: client.client_sheet_id || "",
          weekStartDate: targetWeekStart,
          captureSource,
          dryRun,
        });
        if (res?.captured || res?.dryRun) snapshotsCaptured++;
      } catch (err) {
        errors.push({
          clientId: client.id,
          clientName: client.client_name || "",
          error: err?.message || String(err),
        });
      }
    }
  });
  await Promise.all(workers);

  return {
    success: errors.length === 0,
    weekStartDate: targetWeekStart,
    clientsChecked: activeClients.length,
    snapshotsCaptured,
    skippedExisting,
    errors,
  };
}

function normalizeTrendItemDto_({
  rawItem,
  isIncomeMode,
  plMatcher,
  lsMatcher,
}) {
  const pl = matchProductLine_(rawItem.productLineRaw ?? rawItem.product_line, plMatcher);
  const ls = matchLeadSource_(rawItem.leadSourceRaw ?? rawItem.lead_source, lsMatcher);

  const unwRev = round2_(toNum_(rawItem.unweightedRevenue ?? rawItem.unweighted_revenue, 0));
  const wRev = round2_(toNum_(rawItem.weightedRevenue ?? rawItem.weighted_revenue, 0));
  const unwInc = round2_(toNum_(rawItem.unweightedIncome ?? rawItem.unweighted_income, 0));
  const wInc = round2_(toNum_(rawItem.weightedIncome ?? rawItem.weighted_income, 0));

  const unweightedAmount = isIncomeMode ? unwInc : unwRev;
  const weightedAmount = isIncomeMode ? wInc : wRev;

  const isRetainer = String(rawItem.jobType ?? rawItem.job_type ?? "").trim().toLowerCase() === "retainer";
  const mRev = rawItem.monthlyRevenue ?? rawItem.monthly_revenue;
  const mInc = rawItem.monthlyIncome ?? rawItem.monthly_income;
  const monthlyAmount = isRetainer
    ? round2_(toNum_(isIncomeMode ? mInc : mRev, 0))
    : null;

  const isNoEnd = Boolean(rawItem.isNoEndDate ?? rawItem.no_end_date);
  const startIso = String(rawItem.startDateIso ?? rawItem.start_date ?? "").trim();
  const endIso = isNoEnd ? "2050-12-31" : String(rawItem.endDateIso ?? rawItem.end_date ?? "").trim();
  const dateAddedIso = String(rawItem.dateAddedIso ?? rawItem.date_added ?? "").trim();

  return {
    id: String(rawItem.id || rawItem.jobId || rawItem.dealFingerprint || ""),
    jobId: rawItem.jobId ?? rawItem.job_id ?? null,
    dealFingerprint: String(rawItem.dealFingerprint ?? rawItem.deal_fingerprint ?? ""),
    customerName: String(rawItem.customerName ?? rawItem.customer_name ?? "").trim(),
    jobName: String(rawItem.jobName ?? rawItem.job_name ?? "").trim(),
    projectCode: String(rawItem.projectCode ?? rawItem.project_code ?? "").trim(),
    jobType: isRetainer ? "Retainer" : "Project",
    isRetainer,
    isNoEndDate: isNoEnd,
    contractMonths: toNum_(rawItem.contractMonths ?? rawItem.contract_months, 0),
    likelihoodPct: toNum_(rawItem.likelihoodPct ?? rawItem.likelihood_pct, 0),
    monthlyAmount,
    unweightedAmount,
    weightedAmount,
    unweightedRevenue: unwRev,
    weightedRevenue: wRev,
    unweightedIncome: unwInc,
    weightedIncome: wInc,
    startDateIso: startIso,
    startDateDisplay: startIso ? formatYmdDisplay_(startIso) : "",
    endDateIso: endIso,
    endDateDisplay: isNoEnd ? "Ongoing" : (endIso ? formatYmdDisplay_(endIso) : ""),
    dateAddedIso,
    dateAddedDisplay: dateAddedIso ? formatYmdDisplay_(dateAddedIso) : "",
    leadSourceKey: ls.key,
    leadSourceLabel: ls.label,
    leadSourceRaw: ls.raw,
    productLineKey: pl.key,
    productLineLabel: pl.label,
    productLineRaw: pl.raw,
    leadOwner: String(rawItem.leadOwner ?? rawItem.lead_owner ?? "").trim(),
  };
}

function liveDiffersFromSnapshot_(livePoint, latestSnap) {
  if (!latestSnap) return true;
  if (livePoint.dealCount !== latestSnap.dealCount) return true;
  if (Math.abs(livePoint.weightedTotal - latestSnap.weightedTotal) >= 0.01) return true;
  if (Math.abs(livePoint.unweightedTotal - latestSnap.unweightedTotal) >= 0.01) return true;
  const liveKeys = (livePoint.items || []).map((i) => `${i.dealFingerprint}:${i.likelihoodPct}:${i.weightedAmount}`).sort();
  const snapKeys = (latestSnap.items || []).map((i) => `${i.dealFingerprint}:${i.likelihoodPct}:${i.weightedAmount}`).sort();
  if (liveKeys.length !== snapKeys.length) return true;
  for (let i = 0; i < liveKeys.length; i++) {
    if (liveKeys[i] !== snapKeys[i]) return true;
  }
  return false;
}

/**
 * Loads historical weekly snapshots + live "Current" open pipeline + NB-to-find
 * coverage + confirmed deal matchers for the portal Bookings & pipeline view.
 */
export async function loadClientPipelineTrendsPayload({
  supabase = getSupabaseAdmin(),
  sbCtx = undefined,
  confirmedJobs = [],
  pipelineJobs = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  nowDate = new Date(),
} = {}) {
  const clientId = sbCtx?.clientId;
  const isIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const plMatcher = resolveConfiguredProductLines(tenantKeyInfo);
  const lsMatcher = buildLeadSourceMatcher_(tenantKeyInfo);
  const londonNow = getLondonDateTimeParts(nowDate);
  const currentWeekMondayYmd = resolveIsoMondayYmd(londonNow.ymd);

  // 1. Live "Current" open pipeline computed in memory from canonical pipelineJobs
  const liveRetCtx = await fetchPipelineRetainerContext_(supabase, clientId, pipelineJobs);
  const liveComputed = computeOpenPipelineSnapshotFromJobs({
    pipelineJobs,
    tenantKeyInfo,
    asOfDate: londonNow.ymd,
    ...liveRetCtx,
  });

  const liveItems = liveComputed.items.map((it) =>
    normalizeTrendItemDto_({
      rawItem: it,
      isIncomeMode,
      plMatcher,
      lsMatcher,
    })
  );

  const livePoint = {
    pointKey: "current",
    weekStartDate: londonNow.ymd,
    capturedAt: nowDate.toISOString(),
    captureSource: "live",
    isLiveCurrent: true,
    label: "Current",
    shortLabel: "Current",
    dealCount: liveItems.length,
    projectCount: liveComputed.summary.projectCount,
    retainerCount: liveComputed.summary.retainerCount,
    unweightedRevenue: liveComputed.summary.unweightedRevenue,
    weightedRevenue: liveComputed.summary.weightedRevenue,
    unweightedIncome: liveComputed.summary.unweightedIncome,
    weightedIncome: liveComputed.summary.weightedIncome,
    unweightedTotal: isIncomeMode ? liveComputed.summary.unweightedIncome : liveComputed.summary.unweightedRevenue,
    weightedTotal: isIncomeMode ? liveComputed.summary.weightedIncome : liveComputed.summary.weightedRevenue,
    retainerMonthlyUnweighted: isIncomeMode
      ? liveComputed.summary.retainerMonthlyUnweightedIncome
      : liveComputed.summary.retainerMonthlyUnweightedRevenue,
    retainerMonthlyWeighted: isIncomeMode
      ? liveComputed.summary.retainerMonthlyWeightedIncome
      : liveComputed.summary.retainerMonthlyWeightedRevenue,
    items: liveItems,
  };

  // 2. Historical persisted weekly snapshots (if Migration 0049 is live)
  const snapshotPoints = [];
  let hasStoredSnapshots = false;
  if (supabase && clientId) {
    const schemaStatus = await checkPipelineSnapshotsSchemaStatus(supabase);
    if (schemaStatus.schemaReady) {
      const headers = [];
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("pulse_pipeline_snapshots")
          .select(
            "id, week_start_date, captured_at, capture_source, deal_count, project_count, retainer_count, unweighted_revenue, weighted_revenue, unweighted_income, weighted_income, retainer_monthly_unweighted_revenue, retainer_monthly_weighted_revenue, retainer_monthly_unweighted_income, retainer_monthly_weighted_income"
          )
          .eq("client_id", clientId)
          .order("id", { ascending: true })
          .range(from, from + PAGE - 1);
        if (error) break;
        if (Array.isArray(data) && data.length > 0) headers.push(...data);
        if (!Array.isArray(data) || data.length < PAGE) break;
      }

      headers.sort((a, b) => String(a.week_start_date || "").localeCompare(String(b.week_start_date || "")));

      if (headers.length > 0) {
        hasStoredSnapshots = true;
        const itemRows = [];
        for (let from = 0; ; from += PAGE) {
          const { data, error } = await supabase
            .from("pulse_pipeline_snapshot_items")
            .select(
              "id, snapshot_id, job_id, deal_fingerprint, customer_name, job_name, project_code, job_type, product_line, lead_source, lead_owner, date_added, start_date, end_date, no_end_date, contract_months, likelihood_pct, monthly_revenue, monthly_income, unweighted_revenue, weighted_revenue, unweighted_income, weighted_income"
            )
            .eq("client_id", clientId)
            .order("id", { ascending: true })
            .range(from, from + PAGE - 1);
          if (error) break;
          if (Array.isArray(data) && data.length > 0) itemRows.push(...data);
          if (!Array.isArray(data) || data.length < PAGE) break;
        }

        const itemsBySnapId = new Map();
        for (const row of itemRows) {
          if (!row?.snapshot_id) continue;
          if (!itemsBySnapId.has(row.snapshot_id)) itemsBySnapId.set(row.snapshot_id, []);
          itemsBySnapId.get(row.snapshot_id).push(
            normalizeTrendItemDto_({
              rawItem: row,
              isIncomeMode,
              plMatcher,
              lsMatcher,
            })
          );
        }

        for (const h of headers) {
          const snapItems = itemsBySnapId.get(h.id) || [];
          const unwRev = round2_(toNum_(h.unweighted_revenue, 0));
          const wRev = round2_(toNum_(h.weighted_revenue, 0));
          const unwInc = round2_(toNum_(h.unweighted_income, 0));
          const wInc = round2_(toNum_(h.weighted_income, 0));
          snapshotPoints.push({
            pointKey: h.week_start_date,
            weekStartDate: h.week_start_date,
            capturedAt: h.captured_at,
            captureSource: h.capture_source || "weekly_cron",
            isLiveCurrent: false,
            label: formatYmdDisplay_(h.week_start_date),
            shortLabel: formatYmdDisplay_(h.week_start_date).replace(/\s\d{4}$/, ""),
            dealCount: Number(h.deal_count) || snapItems.length,
            projectCount: Number(h.project_count) || 0,
            retainerCount: Number(h.retainer_count) || 0,
            unweightedRevenue: unwRev,
            weightedRevenue: wRev,
            unweightedIncome: unwInc,
            weightedIncome: wInc,
            unweightedTotal: isIncomeMode ? unwInc : unwRev,
            weightedTotal: isIncomeMode ? wInc : wRev,
            retainerMonthlyUnweighted: isIncomeMode
              ? round2_(toNum_(h.retainer_monthly_unweighted_income, 0))
              : round2_(toNum_(h.retainer_monthly_unweighted_revenue, 0)),
            retainerMonthlyWeighted: isIncomeMode
              ? round2_(toNum_(h.retainer_monthly_weighted_income, 0))
              : round2_(toNum_(h.retainer_monthly_weighted_revenue, 0)),
            items: snapItems,
          });
        }
      }
    }
  }

  // Append live "Current" point if no snapshot exists yet, today is after latest Monday, or live pipeline changed
  const latestSnap = snapshotPoints[snapshotPoints.length - 1] || null;
  const shouldAppendLiveCurrent =
    !latestSnap ||
    latestSnap.weekStartDate < currentWeekMondayYmd ||
    londonNow.ymd > latestSnap.weekStartDate ||
    liveDiffersFromSnapshot_(livePoint, latestSnap);

  const points = shouldAppendLiveCurrent ? [...snapshotPoints, livePoint] : snapshotPoints;

  // 3. Confirmed deal matchers for classifying exits into "Won" vs "Lost / removed"
  const confirmedJobIds = new Set();
  const confirmedProjectCodes = new Set();
  const confirmedCustomerJobKeys = new Set();

  for (const cj of confirmedJobs || []) {
    if (!cj) continue;
    if (cj.id) confirmedJobIds.add(String(cj.id));
    const pc = String(cj.project_code || "").trim().toLowerCase();
    if (pc) confirmedProjectCodes.add(pc);
    const cust = String(cj.customer_name || "").trim().toLowerCase();
    const jn = String(cj.job_name || "").trim().toLowerCase();
    if (cust || jn) confirmedCustomerJobKeys.add(`${cust}::${jn}`);
  }
  for (const pj of pipelineJobs || []) {
    if (!pj || !/^(yes|true|y|1)$/i.test(String(pj.copied_to_confirmed ?? "").trim())) continue;
    if (pj.id) confirmedJobIds.add(String(pj.id));
    const pc = String(pj.project_code || "").trim().toLowerCase();
    if (pc) confirmedProjectCodes.add(pc);
    const cust = String(pj.customer_name || "").trim().toLowerCase();
    const jn = String(pj.job_name || "").trim().toLowerCase();
    if (cust || jn) confirmedCustomerJobKeys.add(`${cust}::${jn}`);
  }

  // 4. Current-FY New Business to Find coverage comparison
  const nbToFindCoverage = await loadClientNbToFindCoverageSummary({
    supabase,
    clientId,
    tenantKeyInfo,
    nowDate,
  }).catch(() => ({
    hasNbToFind: false,
    fyLabel: "",
    nbToFindFyRemaining: 0,
    pipelineInFyWeighted: 0,
    unconfirmedFyTotal: 0,
    coveredPct: null,
  }));

  return {
    hasProductLines: plMatcher.ordered.length > 0,
    configuredProductLines: plMatcher.ordered,
    hasStoredSnapshots,
    currentWeekStartDate: currentWeekMondayYmd,
    points,
    nbToFindCoverage,
    confirmedDealMatchers: {
      jobIds: [...confirmedJobIds],
      projectCodes: [...confirmedProjectCodes],
      customerJobKeys: [...confirmedCustomerJobKeys],
    },
  };
}
