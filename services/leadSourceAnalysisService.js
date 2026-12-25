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
  toNum_,
} from "./calcEngine/jobVectors.js";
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
      const revenue = toNum_(job?.revenue, 0);
      const directCosts = toNum_(job?.direct_costs, 0);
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

      const hmInc = isProject ? epInc : epInc * bookedMult;
      const hnRev = isProject ? revenue : revenue * bookedMult;
      const amount = isIncomeMode ? hmInc : hnRev;
      if (!Number.isFinite(amount) || amount === 0) return;

      const srcRaw = String(job?.lead_source ?? "").trim();
      const srcLower = srcRaw.toLowerCase();
      let matchedSource = null;
      if (srcRaw && !PROTOTYPE_KEYS.has(srcLower)) {
        matchedSource = configuredSourceByLower.get(srcLower) || uniqueShortSourceByLower.get(srcLower) || null;
      }

      const entry = {
        id: String(job?.id || `${prefix}-${idx}`),
        customerName: String(job?.customer_name || "").trim(),
        jobName: String(job?.job_name || "").trim(),
        jobType,
        isRetainer: !isProject,
        isNoEndDate: isNoEnd,
        monthlyAmount: isProject ? null : (isIncomeMode ? epInc : revenue),
        bookedMonths: isProject ? null : bookedMult,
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
      };

      items.push(entry);
    });

    return { items, excludedItems };
  };

  return {
    configuredSources,
    isIncomeMode,
    noEndDateRetainerMonths,
    bookings: transformTabJobs(confirmedJobs, false),
    pipeline: transformTabJobs(pipelineJobs, true),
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

  const computed = computeBookingsAndPipelineItemsFromJobs({
    confirmedJobs,
    pipelineJobs,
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
    schemaVersion: 2,
    clientName: sbCtx.clientName || clientName || "",
    mode: computed.isIncomeMode ? "Income" : "Revenue",
    currencySymbol: String(tki?.currency_symbol || "£").trim() || "£",
    thousandsSeparator: String(tki?.thousands_separator || ",").trim() || ",",
    noEndDateRetainerMonths: computed.noEndDateRetainerMonths,
    defaultEndYm: getLondonLastCompletedYm(),
    currentYm: getLondonCurrentYm(),
    configuredSources: computed.configuredSources,
    bookings: computed.bookings,
    pipeline: computed.pipeline,
    pipelineTrends,
    generatedAt: new Date().toISOString(),
  };
}
