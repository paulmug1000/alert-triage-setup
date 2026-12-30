/**
 * ============================================================================
 * PULSE SERVER SERVICE: LEAD SOURCE, BOOKINGS & PIPELINE ANALYSIS
 * ============================================================================
 * Computes verbatim Management Report Section J ("Bookings per month / by source"
 * & "Pipeline additions per month / by source") datasets directly from canonical
 * `pulse_jobs` + `tenant_key_info`, preserving individual job records for interactive
 * popover drill-down.
 *
 * Security invariants (`AGENTS.md` Rules 13, 14, 15):
 *   - Strictly server-only (`typeof window !== "undefined"` throws).
 *   - Never exposes spreadsheet coordinates (`sheet_row_num`, tab names, cell refs).
 *   - Reuses `jobVectors.js` verbatim date & retainer duration rules.
 * ============================================================================
 */

import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { preloadClientRelationalJobsBundle } from "./relationalJobsService.js";
import { loadClientPipelineTrendsPayload } from "./pipelineSnapshotsService.js";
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
import { getSupabaseAdmin } from "./supabaseClient.js";
import { loadClientRetainerRateTiersBundle } from "./retainerLifecycleSchemaStatus.js";
import { loadClientBookingAdjustmentsBundle } from "./bookingAdjustmentsSchemaStatus.js";
import {
  computeScheduledBookedTotalsForJob,
  extractJobBookingsMeta,
  formatBookingDateSheet,
  formatBookingOriginLabel,
  getBookingReasonLabel,
  parseBookingDateIso,
} from "../utils/bookingAdjustmentsEngine.js";
import {
  NO_LEAD_SOURCE_KEY,
  NO_LEAD_SOURCE_LABEL,
  formatYm,
  getLondonCurrentYm,
  getLondonLastCompletedYm,
  getShortLeadSourceLabel,
  normalizeLeadSourceLabel,
} from "../utils/leadSourceAnalysisMath.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/leadSourceAnalysisService.js must never run in browser code.");
}

const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const PROTOTYPE_KEYS = new Set(["__proto__", "constructor", "prototype"]);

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

/**
 * Resolves the canonical ordered list of configured lead sources matching
 * `KeyInfo!G32:G60` (`standard_lead_sources`) + `KeyInfo!G63:G72` (`clientLeadSources` / `lead_sources`).
 */
export function resolveConfiguredLeadSources(tenantKeyInfo = {}) {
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

  return ordered;
}

/**
 * Pure verbatim transformation from Confirmed & Pipeline `pulse_jobs` rows into
 * chart-ready + drill-down items matching `mgmtRepEngine.js` lines 1124-1161 & 2698-2758.
 */
export function computeBookingsAndPipelineItemsFromJobs({
  confirmedJobs = [],
  pipelineJobs = [],
  retainerPeriodsByJobId = null,
  seriesById = null,
  retainerRateTiersBySeriesId = null,
  bookingAdjustments = [],
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  asOfDate = null,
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
  const isIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";

  const configuredSources = resolveConfiguredLeadSources(tenantKeyInfo);
  const configuredSourceByLower = new Map();
  const uniqueShortSourceByLower = new Map();
  for (const fullSrc of configuredSources) {
    const lower = fullSrc.toLowerCase();
    if (!PROTOTYPE_KEYS.has(lower) && !configuredSourceByLower.has(lower)) {
      const shortLabel = getShortLeadSourceLabel(fullSrc);
      const sourceEntry = {
        fullSrc,
        lower,
        shortLabel,
        displayLabel: normalizeLeadSourceLabel(shortLabel),
      };
      configuredSourceByLower.set(lower, sourceEntry);
      const shortLower = shortLabel.trim().toLowerCase();
      if (shortLower && !PROTOTYPE_KEYS.has(shortLower)) {
        if (!uniqueShortSourceByLower.has(shortLower)) {
          uniqueShortSourceByLower.set(shortLower, sourceEntry);
        } else {
          // Ambiguous short label across multiple configured sources: disable short-label fallback.
          uniqueShortSourceByLower.set(shortLower, null);
        }
      }
    }
  }

  const transformTabJobs = (jobs, isPipeline) => {
    const items = [];
    const excludedItems = [];
    const prefix = isPipeline ? "pipe" : "conf";

    (jobs || []).forEach((job, idx) => {
      const jobType = String(job?.job_type ?? "").trim();
      if (!jobType) return;

      const dSerial = parseDateToExcelSerial(job?.date_confirmed);
      if (dSerial === null) return;
      const dYmd = excelSerialToYmd(dSerial);
      if (!dYmd) return;

      const jtLower = jobType.toLowerCase();
      const isProject = jtLower === "project";
      const baseRevenue = resolveFullPrecisionAmount_(
        job?.revenue,
        job?.field_formulas?.revenue,
        job?.raw_scalars,
        0,
        0,
        job?.semantic_formulas?._exact?.revenue
      );
      const baseDirectCosts = resolveFullPrecisionAmount_(
        job?.direct_costs,
        job?.field_formulas?.direct_costs,
        job?.raw_scalars,
        1,
        0,
        job?.semantic_formulas?._exact?.direct_costs
      );
      const resolveSemAmt_ = (field, fallback) => {
        const sem = job?.semantic_formulas?.[field];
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
      const primaryCurrency = String(tenantKeyInfo?.primary_currency || tenantKeyInfo?.key_info_extra?.currencyCode || "GBP").trim().toUpperCase();
      const jobCurrency = String(job?.currency_code || job?.raw_scalars?.currencyCode || "").trim().toUpperCase();
      const rawJobFx = Number(job?.fx_rate ?? job?.exchange_rate ?? job?.currency_rate ?? job?.raw_scalars?.exchangeRate ?? job?.raw_scalars?.fxRate);
      const fxMult = jobCurrency && jobCurrency !== primaryCurrency && Number.isFinite(rawJobFx) && rawJobFx > 0 ? rawJobFx : 1;
      const revenue = resolveSemAmt_("revenue", baseRevenue) * fxMult;
      const directCosts = resolveSemAmt_("direct_costs", baseDirectCosts) * fxMult;
      const epInc = revenue - directCosts;

      const alSerial = parseDateToExcelSerial(job?.start_date);
      const amSerial = parseDateToExcelSerial(job?.end_date);
      const likelihoodPct = normalizeLikelihoodPct_(
        job?.likelihood_pct,
        isPipeline ? "pipeline" : "confirmed"
      );
      const ddCopied = isPipeline && isYes_(job?.copied_to_confirmed);

      const parentDates = computeParentJobDatesAndMonths_({
        jobType,
        alSerial,
        amSerial,
        likelihoodPct,
        copiedToConfirmed: ddCopied,
        dateRules,
        isPipeline,
        todaySerial,
      });

      const esMonths = parentDates.esMonths || 0;
      const isNoEnd = amSerial === NO_END_DATE_SERIAL || Boolean(job?.no_end_date);
      const bookedMult = isNoEnd ? noEndDateRetainerMonths : esMonths;
      const bookingsMeta = extractJobBookingsMeta(job);

      const jobPeriods =
        retainerPeriodsByJobId instanceof Map && job?.id ? retainerPeriodsByJobId.get(job.id) || [] : [];
      const jobSeries =
        seriesById instanceof Map && job?.retainer_series_id ? seriesById.get(job.retainer_series_id) || null : null;
      const jobRateTiers =
        retainerRateTiersBySeriesId instanceof Map && job?.retainer_series_id
          ? retainerRateTiersBySeriesId.get(job.retainer_series_id) || []
          : [];

      let amount = 0;
      let displayBookedMonths = isProject ? null : bookedMult;
      let displayMonthlyAmt = isProject ? null : (isIncomeMode ? epInc : revenue);
      const hasCustomOverrideOrSchedule =
        !isProject &&
        (jobPeriods.length > 0 ||
          jobRateTiers.length > 0 ||
          Boolean(job?.extra_fields?._periodRevenueOverrides && Object.keys(job.extra_fields._periodRevenueOverrides).length > 0) ||
          Boolean(job?.extra_fields?._periodDirectCostOverrides && Object.keys(job.extra_fields._periodDirectCostOverrides).length > 0));
      if (!isPipeline && bookingsMeta.hasBaseline) {
        amount = isIncomeMode
          ? (bookingsMeta.baselineIncome ?? (epInc * bookedMult))
          : (bookingsMeta.baselineRevenue ?? (revenue * bookedMult));
        if (!isProject && bookingsMeta.baselineMonths !== null) {
          displayBookedMonths = bookingsMeta.baselineMonths;
        }
      } else if (hasCustomOverrideOrSchedule) {
        const scheduled = computeScheduledBookedTotalsForJob({
          job,
          periods: jobPeriods,
          rateTiers: jobRateTiers,
          series: jobSeries,
          tenantKeyInfo,
          isPipeline,
          asOfDate,
        });
        amount = isIncomeMode ? scheduled.income : scheduled.revenue;
        displayBookedMonths = scheduled.months;
      } else {
        const hmInc = isProject ? epInc : epInc * bookedMult;
        const hnRev = isProject ? revenue : revenue * bookedMult;
        amount = isIncomeMode ? hmInc : hnRev;
      }

      const srcRaw = String(job?.lead_source ?? "").trim();
      const srcLower = srcRaw.toLowerCase();
      let matchedSource = null;
      if (srcRaw && !PROTOTYPE_KEYS.has(srcLower)) {
        matchedSource = configuredSourceByLower.get(srcLower) || uniqueShortSourceByLower.get(srcLower) || null;
      }

      const entry = {
        id: String(job?.id || `${prefix}-${idx}`),
        jobId: job?.id || null,
        itemKind: "job",
        isAdjustment: false,
        customerName: String(job?.customer_name || "").trim(),
        jobName: String(job?.job_name || "").trim(),
        jobType,
        isRetainer: !isProject,
        isNoEndDate: isNoEnd,
        monthlyAmount: displayMonthlyAmt,
        bookedMonths: displayBookedMonths,
        amount,
        monthYm: formatYm(dYmd.year, dYmd.month1),
        dateIso: formatSerialDateIso_(dSerial),
        dateDisplay: formatSerialDateDisplay_(dSerial),
        startDateIso: alSerial !== null ? formatSerialDateIso_(alSerial) : "",
        startDateDisplay: alSerial !== null ? formatSerialDateDisplay_(alSerial) : "",
        endDateIso: isNoEnd ? "2050-12-31" : (amSerial !== null ? formatSerialDateIso_(amSerial) : ""),
        endDateDisplay: isNoEnd ? "Ongoing" : (amSerial !== null ? formatSerialDateDisplay_(amSerial) : ""),
        leadSourceRaw: srcRaw,
        leadSourceKey: matchedSource ? matchedSource.lower : NO_LEAD_SOURCE_KEY,
        leadSourceLabel: matchedSource ? matchedSource.displayLabel : NO_LEAD_SOURCE_LABEL,
        excludeFromBookings: bookingsMeta.excludeFromBookings,
        excludeReason: bookingsMeta.excludeFromBookingsReason || "",
      };

      if (bookingsMeta.excludeFromBookings) {
        if (!isPipeline && job?.id) excludedConfirmedJobIds.add(job.id);
        if (Number.isFinite(amount) && amount !== 0) excludedItems.push(entry);
        return;
      }
      if (!Number.isFinite(amount) || amount === 0) return;

      items.push(entry);
    });

    return { items, excludedItems };
  };

  const excludedConfirmedJobIds = new Set();
  const bookings = transformTabJobs(confirmedJobs, false);
  const pipeline = transformTabJobs(pipelineJobs, true);
  const reductions = { items: [], excludedItems: [] };

  // Merge locked-past-month ledger rows (`pulse_booking_adjustments`)
  const matchSource_ = (raw) => {
    const s = String(raw || "").trim();
    const low = s.toLowerCase();
    const matched = s && !PROTOTYPE_KEYS.has(low)
      ? (configuredSourceByLower.get(low) || uniqueShortSourceByLower.get(low) || null)
      : null;
    return {
      raw: s,
      key: matched ? matched.lower : NO_LEAD_SOURCE_KEY,
      label: matched ? matched.displayLabel : NO_LEAD_SOURCE_LABEL,
    };
  };

  for (const adj of Array.isArray(bookingAdjustments) ? bookingAdjustments : []) {
    if (!adj || typeof adj !== "object") continue;
    const effYm = String(adj.effective_ym || "").trim();
    if (!/^\d{4}-\d{2}$/.test(effYm)) continue;
    const rawDelta = isIncomeMode ? Number(adj.income_delta) : Number(adj.revenue_delta);
    if (!Number.isFinite(rawDelta) || Math.abs(rawDelta) < 0.005) continue;

    const effIso = parseBookingDateIso(adj.effective_date) || `${effYm}-01`;
    const effDisp = formatBookingDateSheet(effIso) || effIso;
    const srcInfo = matchSource_(adj.lead_source);
    const origSrcInfo = matchSource_(adj.original_lead_source || adj.lead_source);
    const isReduction = adj.adjustment_kind === "reduction";
    const reasonCode = String(adj.reason_code || "other").trim().toLowerCase();
    const reasonLabel = String(adj.reason_label || getBookingReasonLabel(reasonCode, adj.adjustment_kind)).trim();

    const adjEntry = {
      id: `adj:${adj.id}`,
      adjustmentId: adj.id,
      jobId: adj.job_id || null,
      retainerSeriesId: adj.retainer_series_id || null,
      itemKind: "adjustment",
      isAdjustment: true,
      customerName: String(adj.customer_name || "").trim(),
      jobName: String(adj.job_name || "").trim(),
      jobType: String(adj.job_type || "Retainer").trim(),
      isRetainer: String(adj.job_type || "").toLowerCase().includes("retainer"),
      reasonCode,
      reasonLabel,
      sourceOrigin: String(adj.source_origin || "portal"),
      sourceOriginLabel: formatBookingOriginLabel(adj.source_origin),
      monthsDelta: Math.trunc(Number(adj.months_delta) || 0),
      amount: Math.abs(rawDelta),
      signedAmount: isReduction ? -Math.abs(rawDelta) : Math.abs(rawDelta),
      monthYm: effYm,
      dateIso: effIso,
      dateDisplay: effDisp,
      leadSourceRaw: srcInfo.raw,
      leadSourceKey: srcInfo.key,
      leadSourceLabel: srcInfo.label,
      originalLeadSourceRaw: origSrcInfo.raw,
      originalLeadSourceLabel: origSrcInfo.label,
      isIgnored: Boolean(adj.is_ignored),
      excludeReason: String(adj.ignore_reason || "").trim(),
      isDeletedJobBaseline: Boolean(adj.metadata?.isDeletedJobBaseline),
      notes: String(adj.notes || "").trim(),
    };

    const isJobExcluded = Boolean(adj.job_id && excludedConfirmedJobIds.has(adj.job_id));
    if (isReduction) {
      if (adj.is_ignored || isJobExcluded) reductions.excludedItems.push(adjEntry);
      else reductions.items.push(adjEntry);
    } else {
      if (adj.is_ignored || isJobExcluded) bookings.excludedItems.push(adjEntry);
      else bookings.items.push(adjEntry);
    }
  }

  return {
    configuredSources,
    isIncomeMode,
    noEndDateRetainerMonths,
    bookings,
    reductions,
    pipeline,
  };
}

/**
 * Builds the full portal payload for the Bookings & pipeline analysis screen.
 * Checks `tenant_key_info.portal_feature_flags.showLeadSourceAnalysis` server-side.
 */
export async function buildLeadSourceAnalysisPayload({
  clientSheetId = "",
  clientName = "",
} = {}) {
  const cleanSheetId = unwrapSheetId(clientSheetId);
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: cleanSheetId,
    clientName,
  });
  if (!sbCtx?.clientId) {
    throw new Error(`Client context not found for "${clientName || cleanSheetId}".`);
  }

  const tki = await loadTenantKeyInfo(sbCtx.clientId || sbCtx.clientName || clientName);
  const enabled =
    String(tki?.portal_feature_flags?.showLeadSourceAnalysis || "No").trim().toLowerCase() === "yes";

  if (!enabled) {
    return {
      enabled: false,
      _skipCache: true,
    };
  }

  const jobsBundle = await preloadClientRelationalJobsBundle(sbCtx, {
    includeConfirmed: true,
    includePipeline: true,
  });

  const confirmedJobs = jobsBundle?.jobsByTab?.Confirmed || [];
  const pipelineJobs = jobsBundle?.jobsByTab?.Pipeline || [];
  const allJobs = [...confirmedJobs, ...pipelineJobs];
  const sb = getSupabaseAdmin();
  const [rateTiersBundle, bookingAdjBundle] = sb && sbCtx.clientId
    ? await Promise.all([
        loadClientRetainerRateTiersBundle(sb, sbCtx.clientId, {
          retainerSeries: [...(jobsBundle?.relLookup?.seriesById?.values?.() || [])],
        }).catch(() => ({ tiersBySeriesId: new Map() })),
        loadClientBookingAdjustmentsBundle(sb, sbCtx.clientId, { jobs: allJobs }).catch(() => ({
          adjustments: [],
          transientError: false,
        })),
      ])
    : [{ tiersBySeriesId: new Map() }, { adjustments: [], transientError: false }];

  const computed = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs,
    pipelineJobs,
    retainerPeriodsByJobId: jobsBundle?.retainerPeriodsByJobId || null,
    seriesById: jobsBundle?.relLookup?.seriesById || null,
    retainerRateTiersBySeriesId: rateTiersBundle.tiersBySeriesId || null,
    bookingAdjustments: bookingAdjBundle.adjustments || [],
    tenantKeyInfo: tki,
  });

  const pipelineTrends = await loadClientPipelineTrendsPayload({
    sbCtx,
    confirmedJobs,
    pipelineJobs,
    tenantKeyInfo: tki,
  });

  return {
    enabled: true,
    ...(bookingAdjBundle?.transientError ? { _skipCache: true } : {}),
    schemaVersion: 3,
    clientName: sbCtx.clientName || clientName || "",
    mode: computed.isIncomeMode ? "Income" : "Revenue",
    currencySymbol: String(tki?.currency_symbol || "£").trim() || "£",
    thousandsSeparator: String(tki?.thousands_separator || ",").trim() || ",",
    noEndDateRetainerMonths: computed.noEndDateRetainerMonths,
    defaultEndYm: getLondonLastCompletedYm(),
    currentYm: getLondonCurrentYm(),
    configuredSources: computed.configuredSources,
    bookings: computed.bookings,
    reductions: computed.reductions,
    pipeline: computed.pipeline,
    pipelineTrends,
    generatedAt: new Date().toISOString(),
  };
}
