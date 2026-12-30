// @ts-check
/**
 * ============================================================================
 * BOOKING ADJUSTMENTS, REDUCTIONS & EXCLUSIONS SERVICE (Migration 0088)
 * ============================================================================
 * Server-only domain service implementing the locked-past-month Bookings
 * ledger across Confirmed Retainers and Confirmed Projects:
 *   - `captureJobBookingSnapshot`
 *   - `initializeConfirmedJobBookingsBaseline`
 *   - `reconcileJobBookingAfterMutation`
 *   - `reconcileJobBookingOnDelete`
 *   - `reconcileInboundBridgeConfirmedBookings`
 *   - `reconcileCrmConfirmedBookings`
 *   - `setJobExcludeFromBookings`
 *   - `updateBookingAdjustment`
 *   - `listJobBookingAdjustments`
 *   - `loadClientBookingReductionsSummaryForMonth`
 *
 * Pre-migration safe via `bookingAdjustmentsSchemaStatus.js`.
 * Strictly zero `sheetsClient` imports (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import {
  markClientRelationalInputsDirty,
  recalculateClientPureRelational,
} from "./calcEngine/pureRelationalCalcEngine.js";
import { loadClientRetainerRateTiersBundle } from "./retainerLifecycleSchemaStatus.js";
import {
  buildJobBookingsMetaDbPatch,
  checkBookingAdjustmentsSchemaStatus,
  extractJobBookingsMeta,
  loadClientBookingAdjustmentsBundle,
} from "./bookingAdjustmentsSchemaStatus.js";
import {
  computeConfirmedBookingEditDelta,
  computeScheduledBookedTotalsForJob,
  formatBookingDateSheet,
  getBookingReasonLabel,
  getLondonTodayYmd,
  parseBookingDateIso,
  parseBookingDateYm,
  resolveDefaultStretchLeadSource,
} from "../utils/bookingAdjustmentsEngine.js";
import { isNoEndDateSentinel, parseVariableRetainerTag } from "../utils/helpers.js";
import {
  addMonthsYm,
  getLondonLastCompletedYm,
} from "../utils/leadSourceAnalysisMath.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/bookingAdjustmentsService.js must never run in browser code."
  );
}

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const VALID_ORIGINS = new Set(["portal", "pma", "sheet_bridge", "crm_sync", "retainer_lifecycle", "manual"]);
const VALID_REDUCTION_CODES = new Set([
  "retainer_ended_early",
  "paused_months",
  "rate_reduction",
  "monthly_override_down",
  "project_reduction",
  "project_cancelled",
  "retainer_cancelled",
  "other",
]);
const VALID_ADDITION_CODES = new Set([
  "retainer_extension",
  "retainer_rolling_conversion",
  "rate_uplift",
  "monthly_override_up",
  "pause_resumed",
  "project_scope_increase",
  "other",
]);

/**
 * Returns true if `sessionUser` is an active (non-read-only) Admin or ClientManager.
 * @param {any} sessionUser
 * @returns {boolean}
 */
export function isAdminOrClientManager(sessionUser) {
  return Boolean(
    sessionUser &&
      !sessionUser.isReadOnly &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
}

function cleanOrigin_(origin) {
  const s = String(origin || "portal").trim().toLowerCase();
  return VALID_ORIGINS.has(s) ? s : "portal";
}

function cleanText_(val, maxLen = 240) {
  return String(sanitizeFormulaInput(String(val ?? "").trim().slice(0, maxLen)));
}

function resolveConfiguredSources_(tenantKeyInfo) {
  const std = Array.isArray(tenantKeyInfo?.standard_lead_sources) ? tenantKeyInfo.standard_lead_sources : [];
  const all = Array.isArray(tenantKeyInfo?.lead_sources) ? tenantKeyInfo.lead_sources : [];
  return [...std, ...all].map((s) => String(s || "").trim()).filter(Boolean);
}

async function bustLeadSourceCache_(clientSheetId, masterSheetId = "") {
  const sid = String(clientSheetId || "").trim();
  if (!sid) return;
  try {
    await invalidatePmaClientCache(sid, masterSheetId || null, ["views", "jobs", "retainers", "mgmtRep"]).catch(() => {});
    await ensureRedisConnected().catch(() => {});
    if (redisClient?.isOpen) {
      await redisClient.del(`pulse:portal:leadsource:${sid}`).catch(() => {});
    }
  } catch {
    // non-fatal
  }
}

async function insertAdjustmentRow_(supabase, status, sbCtx, rowPayload, jobForFallback = null) {
  const id = rowPayload.id || crypto.randomUUID();
  const fullRow = {
    id,
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || "",
    job_id: rowPayload.job_id || null,
    retainer_series_id: rowPayload.retainer_series_id || null,
    tab_type: rowPayload.tab_type === "pipeline" ? "pipeline" : "confirmed",
    customer_name: cleanText_(rowPayload.customer_name, 200),
    job_name: cleanText_(rowPayload.job_name, 240),
    job_type: cleanText_(rowPayload.job_type || "Retainer", 60),
    adjustment_kind: rowPayload.adjustment_kind === "reduction" ? "reduction" : "addition",
    reason_code:
      rowPayload.adjustment_kind === "reduction"
        ? (VALID_REDUCTION_CODES.has(rowPayload.reason_code) ? rowPayload.reason_code : "other")
        : (VALID_ADDITION_CODES.has(rowPayload.reason_code) ? rowPayload.reason_code : "other"),
    reason_label: cleanText_(
      rowPayload.reason_label || getBookingReasonLabel(rowPayload.reason_code, rowPayload.adjustment_kind),
      160
    ),
    effective_date: String(rowPayload.effective_date || "").trim(),
    effective_ym: String(rowPayload.effective_ym || "").trim(),
    revenue_delta: ROUND2(Number(rowPayload.revenue_delta) || 0),
    income_delta: ROUND2(Number(rowPayload.income_delta) || 0),
    lead_source: cleanText_(rowPayload.lead_source, 160),
    original_lead_source: cleanText_(rowPayload.original_lead_source, 160),
    months_delta: Math.trunc(Number(rowPayload.months_delta) || 0),
    source_origin: cleanOrigin_(rowPayload.source_origin),
    is_ignored: Boolean(rowPayload.is_ignored),
    ignore_reason: cleanText_(rowPayload.ignore_reason, 240),
    notes: cleanText_(rowPayload.notes, 300),
    created_by: String(rowPayload.created_by || "").slice(0, 160),
    updated_by: String(rowPayload.updated_by || rowPayload.created_by || "").slice(0, 160),
    metadata: rowPayload.metadata && typeof rowPayload.metadata === "object" ? rowPayload.metadata : {},
  };

  if (status?.adjustmentsTableReady) {
    const { data, error } = await supabase
      .from("pulse_booking_adjustments")
      .insert(fullRow)
      .select("*")
      .single();
    if (error) throw new Error(`Failed recording booking adjustment: ${error.message}`);
    return data;
  }

  // Pre-migration fallback stored in pulse_jobs.extra_fields._bookingAdjustments
  const targetJobId = jobForFallback?.id || rowPayload.job_id;
  if (targetJobId) {
    const { data: freshJob } = await supabase
      .from("pulse_jobs")
      .select("id, extra_fields")
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetJobId)
      .maybeSingle();
    if (freshJob?.id) {
      const nextExtra =
        freshJob.extra_fields && typeof freshJob.extra_fields === "object" && !Array.isArray(freshJob.extra_fields)
          ? { ...freshJob.extra_fields }
          : {};
      const prevArr = Array.isArray(nextExtra._bookingAdjustments) ? [...nextExtra._bookingAdjustments] : [];
      prevArr.push({
        ...fullRow,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      nextExtra._bookingAdjustments = prevArr;
      const { error: fbErr } = await supabase
        .from("pulse_jobs")
        .update({ extra_fields: nextExtra })
        .eq("client_id", sbCtx.clientId)
        .eq("id", freshJob.id);
      if (fbErr) throw new Error(`Failed recording booking adjustment fallback: ${fbErr.message}`);
    }
  }
  return fullRow;
}

/**
 * Loads a job's complete pre-mutation bookings snapshot (including periods, series,
 * rate tiers, and existing bookings metadata).
 * @param {any} supabase
 * @param {string} clientId
 * @param {string} jobId
 * @param {{
 *   tenantKeyInfo?: any,
 *   preloadedJob?: any,
 *   preloadedPeriods?: any[],
 *   preloadedTiers?: any[],
 *   preloadedSeries?: any,
 * }} [opts]
 */
export async function captureJobBookingSnapshot(
  supabase,
  clientId,
  jobId,
  {
    tenantKeyInfo = {},
    preloadedJob = null,
    preloadedPeriods = null,
    preloadedTiers = null,
    preloadedSeries = null,
  } = {}
) {
  if (!supabase || !clientId || (!jobId && !preloadedJob?.id)) return null;
  const effJobId = preloadedJob?.id || jobId;

  let job = preloadedJob;
  if (!job) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", clientId)
      .eq("id", effJobId)
      .maybeSingle();
    if (error || !data) return null;
    job = data;
  }

  let periods = preloadedPeriods;
  let series = preloadedSeries;
  let rateTiers = preloadedTiers;

  const isRet = String(job.job_type || "").toLowerCase().includes("retainer");
  if (isRet && periods === null) {
    const pRes = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", clientId)
        .eq("job_id", effJobId)
        .order("period_index", { ascending: true })
        .range(from, to)
    ).catch((err) => ({ data: [], error: err }));
    if (pRes?.error) {
      console.warn("[bookingAdjustments] Failed loading retainer periods:", pRes.error?.message || pRes.error);
    }
    periods = Array.isArray(pRes?.data) ? pRes.data : [];
  }
  if (isRet && series === null && job.retainer_series_id) {
    const { data: sRow } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", clientId)
      .eq("id", job.retainer_series_id)
      .maybeSingle();
    series = sRow || null;
  }
  if (isRet && rateTiers === null && job.retainer_series_id) {
    const tiersBundle = await loadClientRetainerRateTiersBundle(supabase, clientId, {
      retainerSeries: series ? [series] : [],
    }).catch(() => ({ tiersBySeriesId: new Map() }));
    rateTiers = tiersBundle.tiersBySeriesId?.get(job.retainer_series_id) || [];
  }

  // Handle legacy multi-row [VarRetainer] series across sibling job rows when capturing
  const vrMeta = parseVariableRetainerTag(job.uneven_split);
  const bookingsMeta = extractJobBookingsMeta(job);
  let computed = computeScheduledBookedTotalsForJob({
    job,
    periods: periods || [],
    rateTiers: rateTiers || [],
    series: series || null,
    tenantKeyInfo,
    isPipeline: String(job.tab_type || "confirmed").toLowerCase() === "pipeline",
  });

  if (vrMeta && job.retainer_series_id && (!Array.isArray(periods) || periods.length === 0)) {
    const { data: sibs } = await supabase
      .from("pulse_jobs")
      .select("id, revenue, direct_costs, start_date, end_date, date_confirmed, no_end_date, exclude_from_bookings, exclude_from_bookings_reason, bookings_baseline_revenue, bookings_baseline_income, bookings_baseline_months, extra_fields")
      .eq("client_id", clientId)
      .eq("retainer_series_id", job.retainer_series_id)
      .eq("tab_type", job.tab_type || "confirmed")
      .order("start_date", { ascending: true });
    if (Array.isArray(sibs) && sibs.length > 1) {
      const noEnd = Boolean(series?.no_end_date || vrMeta.noEndDate || isNoEndDateSentinel(series?.end_date || vrMeta.endDate));
      const bookedRev = ROUND2(sibs.reduce((s, r) => s + (Number(r.revenue) || 0), 0));
      const bookedInc = ROUND2(sibs.reduce((s, r) => s + ((Number(r.revenue) || 0) - (Number(r.direct_costs) || 0)), 0));
      computed = {
        ...computed,
        revenue: bookedRev,
        income: bookedInc,
        months: sibs.length,
        isNoEnd: noEnd,
        ongoingMonthlyRevenue: Number(series?.base_revenue ?? vrMeta.baseRev ?? job.revenue) || 0,
        ongoingMonthlyIncome:
          (Number(series?.base_revenue ?? vrMeta.baseRev ?? job.revenue) || 0) -
          (Number(series?.base_direct_costs ?? vrMeta.baseDC ?? job.direct_costs) || 0),
      };
    }
  }

  return {
    jobId: job.id,
    retainerSeriesId: job.retainer_series_id || null,
    tabType: String(job.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed",
    customerName: String(job.customer_name || "").trim(),
    jobName: String(job.job_name || "").trim(),
    jobType: String(job.job_type || "Retainer").trim(),
    leadSource: String(job.lead_source || "").trim(),
    dateConfirmed: String(job.date_confirmed || "").trim(),
    startDate: String(job.start_date || "").trim(),
    endDate: String(job.end_date || "").trim(),
    excludeFromBookings: bookingsMeta.excludeFromBookings,
    excludeFromBookingsReason: bookingsMeta.excludeFromBookingsReason,
    hasBaseline: bookingsMeta.hasBaseline,
    baselineRevenue: bookingsMeta.baselineRevenue,
    baselineIncome: bookingsMeta.baselineIncome,
    baselineMonths: bookingsMeta.baselineMonths,
    extraFields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
    ...computed,
  };
}

/**
 * Sets the initial locked bookings baseline on a newly created or newly confirmed job
 * (so subsequent later-month edits compare cleanly against its true initial scheduled amount).
 */
export async function initializeConfirmedJobBookingsBaseline({
  supabase,
  sbCtx,
  jobId,
  tenantKeyInfo = {},
  preloadedJob = null,
  preloadedPeriods = null,
  preloadedTiers = null,
  preloadedSeries = null,
  forceOverwrite = false,
  overrideBaseline = null,
}) {
  if (!supabase || !sbCtx?.clientId || (!jobId && !preloadedJob?.id)) return null;
  const effJobId = preloadedJob?.id || jobId;
  const snap = await captureJobBookingSnapshot(supabase, sbCtx.clientId, effJobId, {
    tenantKeyInfo,
    preloadedJob,
    preloadedPeriods,
    preloadedTiers,
    preloadedSeries,
  });
  if (!snap || snap.tabType !== "confirmed") return null;
  if (snap.hasBaseline && !forceOverwrite && !overrideBaseline) return snap;

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
  const baseRev = overrideBaseline?.revenue !== undefined ? ROUND2(overrideBaseline.revenue) : ROUND2(snap.revenue);
  const baseInc = overrideBaseline?.income !== undefined ? ROUND2(overrideBaseline.income) : ROUND2(snap.income);
  const baseMo = overrideBaseline?.months !== undefined ? Math.max(0, Math.trunc(overrideBaseline.months)) : Math.max(0, Math.trunc(snap.months));

  const patch = buildJobBookingsMetaDbPatch(
    {
      baselineRevenue: baseRev,
      baselineIncome: baseInc,
      baselineMonths: baseMo,
    },
    { jobColsReady: status.jobColsReady, existingExtraFields: snap.extraFields }
  );

  const { error } = await supabase
    .from("pulse_jobs")
    .update(patch)
    .eq("client_id", sbCtx.clientId)
    .eq("id", effJobId);
  if (error) throw new Error(`Failed initializing job bookings baseline: ${error.message}`);

  return {
    ...snap,
    hasBaseline: true,
    baselineRevenue: baseRev,
    baselineIncome: baseInc,
    baselineMonths: baseMo,
  };
}

/**
 * Reconciles Confirmed job Bookings after any mutation (Portal edit, PMA edit,
 * Retainer lifecycle tier/pause/override, split, variable retainer update,
 * Sheet Bridge inbound edit, or CRM sync).
 */
export async function reconcileJobBookingAfterMutation({
  supabase,
  sbCtx,
  beforeSnapshot,
  afterJobId = null,
  afterJob = null,
  tenantKeyInfo = {},
  sessionUser = null,
  sourceOrigin = "portal",
  bookingOptions = null,
  editContext = null,
  preloadedAfterPeriods = null,
  preloadedAfterTiers = null,
  preloadedAfterSeries = null,
  preloadedAfterSnapshot = null,
  skipCacheAndDirty = false,
}) {
  if (!supabase || !sbCtx?.clientId || !beforeSnapshot) return { mode: "noop", adjustment: null };
  if (beforeSnapshot.tabType !== "confirmed") return { mode: "noop", adjustment: null };

  const targetJobId = preloadedAfterSnapshot?.jobId || afterJob?.id || afterJobId || beforeSnapshot.jobId;
  if (!targetJobId) return { mode: "noop", adjustment: null };

  const afterSnap =
    preloadedAfterSnapshot ||
    (await captureJobBookingSnapshot(supabase, sbCtx.clientId, targetJobId, {
      tenantKeyInfo,
      preloadedJob: afterJob,
      preloadedPeriods: preloadedAfterPeriods,
      preloadedTiers: preloadedAfterTiers,
      preloadedSeries: preloadedAfterSeries,
    }));
  if (!afterSnap || afterSnap.tabType !== "confirmed" || afterSnap.excludeFromBookings) {
    return { mode: "noop", adjustment: null };
  }

  // Security: only Admin / ClientManager may supply override bookingOptions (correction / ignore / custom date / custom source)
  const allowOptions = isAdminOrClientManager(sessionUser);
  const safeOpts = allowOptions && bookingOptions && typeof bookingOptions === "object" ? bookingOptions : {};
  const treatAsCorrection = Boolean(safeOpts.treatAsCorrection);
  const todayYmd = getLondonTodayYmd();

  // Compute cumulative active booked totals so Rolling -> Finite reconciles conservatively
  let cumulativeBooked = null;
  if (beforeSnapshot?.isRetainer && beforeSnapshot?.isNoEnd && !afterSnap?.isNoEnd && beforeSnapshot.hasBaseline) {
    try {
      const { data: priorAdjs } = await supabase
        .from("pulse_booking_adjustments")
        .select("revenue_delta, income_delta, months_delta")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", targetJobId)
        .eq("is_ignored", false);
      if (Array.isArray(priorAdjs)) {
        const adjRev = priorAdjs.reduce((s, a) => s + (Number(a?.revenue_delta) || 0), 0);
        const adjInc = priorAdjs.reduce((s, a) => s + (Number(a?.income_delta) || 0), 0);
        const adjMo = priorAdjs.reduce((s, a) => s + (Number(a?.months_delta) || 0), 0);
        cumulativeBooked = {
          revenue: ROUND2((Number(beforeSnapshot.baselineRevenue) || 0) + adjRev),
          income: ROUND2((Number(beforeSnapshot.baselineIncome) || 0) + adjInc),
          months: Math.max(0, Math.trunc((Number(beforeSnapshot.baselineMonths) || 0) + adjMo)),
        };
      }
    } catch { }
  }

  const delta = computeConfirmedBookingEditDelta({
    beforeSnapshot,
    afterSnapshot: afterSnap,
    tenantKeyInfo,
    editContext,
    cumulativeBooked,
    treatAsCorrection,
    todayYmd,
  });

  if (delta.mode === "noop") {
    return { mode: "noop", adjustment: null, delta };
  }

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });

  if (delta.mode === "update_baseline") {
    const patch = buildJobBookingsMetaDbPatch(
      {
        baselineRevenue: ROUND2(afterSnap.revenue),
        baselineIncome: ROUND2(afterSnap.income),
        baselineMonths: Math.max(0, Math.trunc(afterSnap.months)),
      },
      { jobColsReady: status.jobColsReady, existingExtraFields: afterSnap.extraFields }
    );
    const { error } = await supabase
      .from("pulse_jobs")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetJobId);
    if (error) throw new Error(`Failed updating job bookings baseline: ${error.message}`);
    if (!skipCacheAndDirty) {
      await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
      await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
    }
    return { mode: "update_baseline", adjustment: null, delta };
  }

  // `record_adjustment`: First freeze pre-rollout job's baseline to `beforeSnapshot` so past months never move
  if (!beforeSnapshot.hasBaseline) {
    const freezePatch = buildJobBookingsMetaDbPatch(
      {
        baselineRevenue: ROUND2(beforeSnapshot.revenue),
        baselineIncome: ROUND2(beforeSnapshot.income),
        baselineMonths: Math.max(0, Math.trunc(beforeSnapshot.months)),
      },
      { jobColsReady: status.jobColsReady, existingExtraFields: afterSnap.extraFields }
    );
    const { error: freezeErr } = await supabase
      .from("pulse_jobs")
      .update(freezePatch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetJobId);
    if (freezeErr) throw new Error(`Failed freezing pre-rollout job bookings baseline: ${freezeErr.message}`);
  }

  const effDateIso = parseBookingDateIso(safeOpts.effectiveDate) || todayYmd;
  const effYm = parseBookingDateYm(effDateIso) || effDateIso.slice(0, 7);
  const configuredSources = resolveConfiguredSources_(tenantKeyInfo);
  const defaultLeadSource =
    delta.kind === "addition"
      ? resolveDefaultStretchLeadSource(configuredSources)
      : afterSnap.leadSource || beforeSnapshot.leadSource || "";
  const chosenLeadSource =
    allowOptions && typeof safeOpts.leadSource === "string" && safeOpts.leadSource.trim() !== ""
      ? safeOpts.leadSource.trim()
      : defaultLeadSource;

  const isIgnored = Boolean(allowOptions && safeOpts.ignoreAdjustment);
  const adjRow = await insertAdjustmentRow_(
    supabase,
    status,
    sbCtx,
    {
      job_id: targetJobId,
      retainer_series_id: afterSnap.retainerSeriesId || beforeSnapshot.retainerSeriesId || null,
      tab_type: "confirmed",
      customer_name: afterSnap.customerName || beforeSnapshot.customerName,
      job_name: afterSnap.jobName || beforeSnapshot.jobName,
      job_type: afterSnap.jobType || beforeSnapshot.jobType,
      adjustment_kind: delta.kind,
      reason_code: delta.reasonCode,
      reason_label: safeOpts.reasonLabel || delta.reasonLabel,
      effective_date: formatBookingDateSheet(effDateIso) || effDateIso,
      effective_ym: effYm,
      revenue_delta: delta.revenueDelta,
      income_delta: delta.incomeDelta,
      lead_source: chosenLeadSource,
      original_lead_source: beforeSnapshot.leadSource || afterSnap.leadSource || "",
      months_delta: delta.monthsDelta,
      source_origin: sourceOrigin,
      is_ignored: isIgnored,
      ignore_reason: isIgnored ? String(safeOpts.ignoreReason || "Ignored by user") : "",
      notes: safeOpts.notes || "",
      created_by: String(sessionUser?.email || sourceOrigin || "system"),
      metadata: {
        beforeRevenue: beforeSnapshot.revenue,
        afterRevenue: afterSnap.revenue,
        beforeIncome: beforeSnapshot.income,
        afterIncome: afterSnap.income,
        beforeMonths: beforeSnapshot.months,
        afterMonths: afterSnap.months,
      },
    },
    afterSnap.jobId ? { id: afterSnap.jobId } : null
  );

  if (!skipCacheAndDirty) {
    await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
    await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
  }
  return { mode: "record_adjustment", adjustment: adjRow, delta };
}

/**
 * Reconciles Confirmed job Bookings when a job is deleted (Portal / PMA / Sheet Bridge / CRM).
 * For later-month deletions (unless Admin/CM ticks `treatAsCorrection`), writes BOTH:
 *   1. A historical baseline tombstone (`addition` on original `date_confirmed` month with
 *      `metadata.isDeletedJobBaseline = true`) so past months stay locked after row deletion.
 *   2. A cancellation `reduction` (`project_cancelled` | `retainer_cancelled`) on today's date
 *      (or Admin/CM custom effective date) inside the separate Reductions stream.
 */
export async function reconcileJobBookingOnDelete({
  supabase,
  sbCtx,
  beforeSnapshot,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  sessionUser = null,
  sourceOrigin = "portal",
  bookingOptions = null,
  skipCacheAndDirty = false,
}) {
  if (!supabase || !sbCtx?.clientId || !beforeSnapshot) return { mode: "noop" };
  if (beforeSnapshot.tabType !== "confirmed" || beforeSnapshot.excludeFromBookings) {
    return { mode: "noop" };
  }

  const dateConfYm = parseBookingDateYm(beforeSnapshot.dateConfirmed);
  if (!dateConfYm) return { mode: "noop" };

  const allowOptions = isAdminOrClientManager(sessionUser);
  const safeOpts = allowOptions && bookingOptions && typeof bookingOptions === "object" ? bookingOptions : {};
  const todayYmd = getLondonTodayYmd();
  const todayYm = todayYmd.slice(0, 7);

  if (dateConfYm === todayYm || safeOpts.treatAsCorrection === true) {
    const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
    if (status.adjustmentsTableReady && beforeSnapshot.jobId) {
      const { error: delAdjErr } = await supabase
        .from("pulse_booking_adjustments")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", beforeSnapshot.jobId);
      if (delAdjErr) {
        console.warn("[bookingAdjustmentsService] Failed deleting adjustments on correction delete:", delAdjErr.message);
      }
    }
    if (!skipCacheAndDirty) {
      await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
      await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
    }
    return { mode: "removed_as_correction" };
  }

  const baseRev = ROUND2(
    beforeSnapshot.hasBaseline && beforeSnapshot.baselineRevenue !== null
      ? beforeSnapshot.baselineRevenue
      : beforeSnapshot.revenue
  );
  const baseInc = ROUND2(
    beforeSnapshot.hasBaseline && beforeSnapshot.baselineIncome !== null
      ? beforeSnapshot.baselineIncome
      : beforeSnapshot.income
  );
  const remRev = ROUND2(Math.abs(beforeSnapshot.revenue || 0));
  const remInc = ROUND2(Math.abs(beforeSnapshot.income || 0));
  const remMonths = Math.max(0, Math.trunc(Number(beforeSnapshot.months ?? beforeSnapshot.baselineMonths ?? 0) || 0));
  const isIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const basePrimary = isIncomeMode ? baseInc : baseRev;
  const remPrimary = isIncomeMode ? remInc : remRev;
  if (Math.abs(basePrimary) < 0.01 && Math.abs(remPrimary) < 0.01) return { mode: "noop" };

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
  if (!status.adjustmentsTableReady) {
    // Without the dedicated ledger table, deleting the job row removes its fallback JSON too.
    // Skip silent failure safely.
    return { mode: "skipped_pre_migration" };
  }

  // 1. Preserve original confirmation month via locked historical tombstone addition (only when non-zero)
  const tombstoneRow =
    Math.abs(basePrimary) >= 0.01
      ? await insertAdjustmentRow_(supabase, status, sbCtx, {
          job_id: null,
          retainer_series_id: null,
          tab_type: "confirmed",
          customer_name: beforeSnapshot.customerName,
          job_name: beforeSnapshot.jobName,
          job_type: beforeSnapshot.jobType,
          adjustment_kind: "addition",
          reason_code: "other",
          reason_label: beforeSnapshot.isRetainer ? "Original retainer booking" : "Original project booking",
          effective_date: formatBookingDateSheet(beforeSnapshot.dateConfirmed) || beforeSnapshot.dateConfirmed,
          effective_ym: dateConfYm,
          revenue_delta: baseRev,
          income_delta: baseInc,
          lead_source: beforeSnapshot.leadSource || "",
          original_lead_source: beforeSnapshot.leadSource || "",
          months_delta: beforeSnapshot.baselineMonths ?? beforeSnapshot.months ?? 0,
          source_origin: sourceOrigin,
          is_ignored: false,
          notes: "Preserved original booking when job was cancelled in a later month.",
          created_by: String(sessionUser?.email || sourceOrigin || "system"),
          metadata: {
            isDeletedJobBaseline: true,
            deletedJobId: beforeSnapshot.jobId,
            startDate: beforeSnapshot.startDate,
            endDate: beforeSnapshot.endDate,
          },
        })
      : null;

  // 2. Record cancellation in the separate Reductions stream using remaining active value so prior adjustments net to 0
  const effDateIso = parseBookingDateIso(safeOpts.effectiveDate) || todayYmd;
  const effYm = parseBookingDateYm(effDateIso) || effDateIso.slice(0, 7);
  const cancelCode = beforeSnapshot.isRetainer ? "retainer_cancelled" : "project_cancelled";
  const isIgnored = Boolean(allowOptions && safeOpts.ignoreAdjustment);
  let reductionRow = null;
  if (Math.abs(remPrimary) >= 0.01) {
    try {
      reductionRow = await insertAdjustmentRow_(supabase, status, sbCtx, {
        job_id: null,
        retainer_series_id: null,
        tab_type: "confirmed",
        customer_name: beforeSnapshot.customerName,
        job_name: beforeSnapshot.jobName,
        job_type: beforeSnapshot.jobType,
        adjustment_kind: "reduction",
        reason_code: cancelCode,
        reason_label: getBookingReasonLabel(cancelCode, "reduction"),
        effective_date: formatBookingDateSheet(effDateIso) || effDateIso,
        effective_ym: effYm,
        revenue_delta: -remRev,
        income_delta: -remInc,
        lead_source: beforeSnapshot.leadSource || "",
        original_lead_source: beforeSnapshot.leadSource || "",
        months_delta: -remMonths,
        source_origin: sourceOrigin,
        is_ignored: isIgnored,
        ignore_reason: isIgnored ? String(safeOpts.ignoreReason || "Ignored by user") : "",
        created_by: String(sessionUser?.email || sourceOrigin || "system"),
        metadata: {
          deletedJobId: beforeSnapshot.jobId,
          tombstoneAdjustmentId: tombstoneRow?.id || null,
        },
      });
    } catch (redErr) {
      if (tombstoneRow?.id) {
        try {
          const { error: rbTombErr } = await supabase
            .from("pulse_booking_adjustments")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("id", tombstoneRow.id);
          if (rbTombErr) console.warn("[bookingAdjustmentsService] tombstone rollback warning:", rbTombErr.message);
        } catch (rbTombEx) {
          console.warn("[bookingAdjustmentsService] tombstone rollback error:", rbTombEx?.message || rbTombEx);
        }
      }
      throw redErr;
    }
  }

  if (!skipCacheAndDirty) {
    await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
    await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
  }
  return { mode: "cancelled_with_tombstone", tombstoneRow, reductionRow };
}

/**
 * Diffs Confirmed jobs before/after an inbound Google Sheet Bridge or CRM sync commit,
 * recording additions/reductions automatically with zero user prompts.
 */
async function reconcileBulkConfirmedBookings_(
  supabase,
  sbCtx,
  { beforeBundle, afterBundle, tenantKeyInfo = {}, sourceOrigin = "sheet_bridge" }
) {
  if (!supabase || !sbCtx?.clientId || !beforeBundle || !afterBundle) return { additions: 0, reductions: 0 };

  const beforeJobs = beforeBundle.jobsByTab?.Confirmed || [];
  const afterJobs = afterBundle.jobsByTab?.Confirmed || [];
  const afterById = new Map(afterJobs.filter((j) => j?.id).map((j) => [j.id, j]));
  const beforeById = new Map(beforeJobs.filter((j) => j?.id).map((j) => [j.id, j]));

  // Preload retainer rate tiers for all Confirmed retainer_series_ids so rolling/tiered baselines compute accurately
  const allSeriesIds = new Set();
  for (const j of [...beforeJobs, ...afterJobs]) {
    if (j?.retainer_series_id) allSeriesIds.add(j.retainer_series_id);
  }
  const preloadedTiersBySeriesId = new Map();
  if (allSeriesIds.size > 0 && supabase) {
    const allSeriesObjs = [...allSeriesIds].map((id) => ({
      id,
      ...(afterBundle.relLookup?.seriesById?.get(id) || beforeBundle.relLookup?.seriesById?.get(id) || {}),
    }));
    const tiersBundle = await loadClientRetainerRateTiersBundle(supabase, sbCtx.clientId, {
      retainerSeries: allSeriesObjs,
    }).catch(() => ({ tiersBySeriesId: new Map() }));
    if (tiersBundle?.tiersBySeriesId instanceof Map) {
      for (const [k, v] of tiersBundle.tiersBySeriesId.entries()) {
        preloadedTiersBySeriesId.set(k, v);
      }
    }
  }

  let additions = 0;
  let reductions = 0;

  const snapFromBundle = (job, bundle) => {
    const periods = bundle.retainerPeriodsByJobId?.get(job.id) || [];
    const series = job.retainer_series_id ? bundle.relLookup?.seriesById?.get(job.retainer_series_id) || null : null;
    const tiers = job.retainer_series_id
      ? (bundle.relLookup?.retainerRateTiersBySeriesId?.get(job.retainer_series_id) ||
          preloadedTiersBySeriesId.get(job.retainer_series_id) ||
          [])
      : [];
    const bMeta = extractJobBookingsMeta(job);
    const computed = computeScheduledBookedTotalsForJob({
      job,
      periods,
      rateTiers: tiers,
      series,
      tenantKeyInfo,
      isPipeline: false,
    });
    return {
      jobId: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      tabType: "confirmed",
      customerName: String(job.customer_name || "").trim(),
      jobName: String(job.job_name || "").trim(),
      jobType: String(job.job_type || "Retainer").trim(),
      leadSource: String(job.lead_source || "").trim(),
      dateConfirmed: String(job.date_confirmed || "").trim(),
      startDate: String(job.start_date || "").trim(),
      endDate: String(job.end_date || "").trim(),
      excludeFromBookings: bMeta.excludeFromBookings,
      excludeFromBookingsReason: bMeta.excludeFromBookingsReason,
      hasBaseline: bMeta.hasBaseline,
      baselineRevenue: bMeta.baselineRevenue,
      baselineIncome: bMeta.baselineIncome,
      baselineMonths: bMeta.baselineMonths,
      extraFields: job.extra_fields && typeof job.extra_fields === "object" ? { ...job.extra_fields } : {},
      ...computed,
    };
  };

  // Existing jobs modified
  for (const [jobId, bJob] of beforeById.entries()) {
    const aJob = afterById.get(jobId);
    if (!aJob) {
      const bSnap = snapFromBundle(bJob, beforeBundle);
      const delRes = await reconcileJobBookingOnDelete({
        supabase,
        sbCtx,
        beforeSnapshot: bSnap,
        tenantKeyInfo,
        sessionUser: null,
        sourceOrigin,
        skipCacheAndDirty: true,
      });
      if (delRes?.reductionRow) reductions++;
      continue;
    }

    const bSnap = snapFromBundle(bJob, beforeBundle);
    const aSnap = snapFromBundle(aJob, afterBundle);
    if (
      Math.abs(aSnap.revenue - bSnap.revenue) < 0.01 &&
      Math.abs(aSnap.income - bSnap.income) < 0.01 &&
      aSnap.months === bSnap.months &&
      aSnap.isNoEnd === bSnap.isNoEnd
    ) {
      continue;
    }

    const res = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: bSnap,
      afterJob: aJob,
      tenantKeyInfo,
      sessionUser: null,
      sourceOrigin,
      preloadedAfterPeriods: afterBundle.retainerPeriodsByJobId?.get(jobId) || [],
      preloadedAfterSeries: aJob.retainer_series_id ? afterBundle.relLookup?.seriesById?.get(aJob.retainer_series_id) || null : null,
      preloadedAfterTiers: aJob.retainer_series_id
        ? (afterBundle.relLookup?.retainerRateTiersBySeriesId?.get(aJob.retainer_series_id) ||
            preloadedTiersBySeriesId.get(aJob.retainer_series_id) ||
            [])
        : [],
      skipCacheAndDirty: true,
    });
    if (res?.adjustment?.adjustment_kind === "addition") additions++;
    else if (res?.adjustment?.adjustment_kind === "reduction") reductions++;
  }

  // Newly added Confirmed jobs: seed initial baseline
  for (const [jobId, aJob] of afterById.entries()) {
    if (beforeById.has(jobId)) continue;
    await initializeConfirmedJobBookingsBaseline({
      supabase,
      sbCtx,
      jobId,
      tenantKeyInfo,
      preloadedJob: aJob,
      preloadedPeriods: afterBundle.retainerPeriodsByJobId?.get(jobId) || [],
      preloadedSeries: aJob.retainer_series_id ? afterBundle.relLookup?.seriesById?.get(aJob.retainer_series_id) || null : null,
      preloadedTiers: aJob.retainer_series_id
        ? (afterBundle.relLookup?.retainerRateTiersBySeriesId?.get(aJob.retainer_series_id) ||
            preloadedTiersBySeriesId.get(aJob.retainer_series_id) ||
            [])
        : [],
    }).catch(() => {});
  }

  if (additions > 0 || reductions > 0) {
    await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
    await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
  }
  return { additions, reductions };
}

export async function reconcileInboundBridgeConfirmedBookings(supabase, sbCtx, opts) {
  return reconcileBulkConfirmedBookings_(supabase, sbCtx, { ...opts, sourceOrigin: "sheet_bridge" });
}

export async function reconcileCrmConfirmedBookings(supabase, sbCtx, opts) {
  return reconcileBulkConfirmedBookings_(supabase, sbCtx, { ...opts, sourceOrigin: "crm_sync" });
}

/**
 * Toggles a job's `exclude_from_bookings` flag (Admin / ClientManager only).
 */
export async function setJobExcludeFromBookings({
  supabase = getSupabaseAdmin(),
  sbCtx,
  jobId,
  exclude = true,
  reason = "",
  sessionUser,
}) {
  if (!isAdminOrClientManager(sessionUser)) {
    throw new Error("Only admins and client managers can exclude jobs from bookings.");
  }
  if (!supabase || !sbCtx?.clientId || !jobId) throw new Error("Missing required workspace or job identifier.");

  const { data: job, error: loadErr } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", jobId)
    .maybeSingle();
  if (loadErr || !job) throw new Error("Job not found.");

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
  const patch = buildJobBookingsMetaDbPatch(
    {
      excludeFromBookings: Boolean(exclude),
      excludeFromBookingsReason: exclude ? cleanText_(reason, 240) : "",
    },
    { jobColsReady: status.jobColsReady, existingExtraFields: job.extra_fields }
  );
  const { error: updErr } = await supabase
    .from("pulse_jobs")
    .update(patch)
    .eq("client_id", sbCtx.clientId)
    .eq("id", jobId);
  if (updErr) throw new Error(`Failed updating job exclusion: ${updErr.message}`);

  await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
  await recalculateClientPureRelational({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    persist: true,
    dirtyDomains: [String(job.tab_type || "").toLowerCase() === "pipeline" ? "pipeline" : "confirmed"],
  }).catch(() => {});
  await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);

  return { success: true, jobId, excludeFromBookings: Boolean(exclude) };
}

/**
 * Lists booking adjustments for a single job/series (or full client when omitted).
 */
export async function listJobBookingAdjustments({
  supabase = getSupabaseAdmin(),
  sbCtx,
  jobId = "",
  retainerSeriesId = "",
}) {
  if (!supabase || !sbCtx?.clientId) throw new Error("Missing workspace identifier.");
  const bundle = await loadClientBookingAdjustmentsBundle(supabase, sbCtx.clientId, { jobs: null });
  let list = bundle.adjustments || [];
  if (jobId || retainerSeriesId) {
    list = list.filter(
      (a) =>
        (jobId && a.job_id === jobId) ||
        (retainerSeriesId && a.retainer_series_id === retainerSeriesId)
    );
  }
  return {
    success: true,
    schemaReady: bundle.schemaReady,
    adjustments: list.sort((a, b) => String(b.effective_ym || "").localeCompare(String(a.effective_ym || ""))),
  };
}

/**
 * Updates an existing booking adjustment row (date, lead source, reason, ignore/restore,
 * or convert-to-correction which rolls its delta into the parent job's locked baseline).
 */
export async function updateBookingAdjustment({
  supabase = getSupabaseAdmin(),
  sbCtx,
  adjustmentId,
  effectiveDate = undefined,
  leadSource = undefined,
  reasonLabel = undefined,
  notes = undefined,
  isIgnored = undefined,
  ignoreReason = undefined,
  convertToCorrection = false,
  sessionUser,
}) {
  if (!isAdminOrClientManager(sessionUser)) {
    throw new Error("Only admins and client managers can edit booking adjustments.");
  }
  if (!supabase || !sbCtx?.clientId || !adjustmentId) throw new Error("Missing adjustment identifier.");

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
  if (!status.adjustmentsTableReady) {
    throw new Error("Booking adjustment editing requires the latest database update to be applied.");
  }

  const { data: adj, error: loadErr } = await supabase
    .from("pulse_booking_adjustments")
    .select("*")
    .eq("client_id", sbCtx.clientId)
    .eq("id", adjustmentId)
    .maybeSingle();
  if (loadErr || !adj) throw new Error("Booking adjustment not found.");

  if (convertToCorrection) {
    if (adj.is_ignored === true) {
      throw new Error("Ignored booking adjustments cannot be moved to the original booking. Restore it first.");
    }
    let rollbackBaseline = null;
    if (adj.job_id) {
      const { data: job } = await supabase
        .from("pulse_jobs")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("id", adj.job_id)
        .maybeSingle();
      if (!job?.id) {
        throw new Error("The original booking for this adjustment could not be found.");
      }
      const meta = extractJobBookingsMeta(job);
      let curBaseRev = meta.baselineRevenue ?? 0;
      let curBaseInc = meta.baselineIncome ?? 0;
      let curBaseMo = meta.baselineMonths ?? 0;
      if (!meta.hasBaseline) {
        const snap = await captureJobBookingSnapshot(supabase, sbCtx.clientId, job.id, { preloadedJob: job }).catch(() => null);
        const { data: jobAdjs } = await supabase
          .from("pulse_booking_adjustments")
          .select("revenue_delta, income_delta, months_delta, is_ignored")
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", job.id);
        let activeAdjRev = 0;
        let activeAdjInc = 0;
        let activeAdjMo = 0;
        for (const row of jobAdjs || []) {
          if (row?.is_ignored) continue;
          activeAdjRev = ROUND2(activeAdjRev + (Number(row.revenue_delta) || 0));
          activeAdjInc = ROUND2(activeAdjInc + (Number(row.income_delta) || 0));
          activeAdjMo += Math.trunc(Number(row.months_delta) || 0);
        }
        curBaseRev = ROUND2((snap?.revenue ?? 0) - activeAdjRev);
        curBaseInc = ROUND2((snap?.income ?? 0) - activeAdjInc);
        curBaseMo = Math.max(0, Math.trunc(snap?.months ?? 0) - activeAdjMo);
      }
      const prevPatch = buildJobBookingsMetaDbPatch(
        {
          baselineRevenue: meta.baselineRevenue,
          baselineIncome: meta.baselineIncome,
          baselineMonths: meta.baselineMonths,
        },
        { jobColsReady: status.jobColsReady, existingExtraFields: job.extra_fields }
      );
      const nextPatch = buildJobBookingsMetaDbPatch(
        {
          baselineRevenue: ROUND2(curBaseRev + (Number(adj.revenue_delta) || 0)),
          baselineIncome: ROUND2(curBaseInc + (Number(adj.income_delta) || 0)),
          baselineMonths: Math.max(0, curBaseMo + Math.trunc(Number(adj.months_delta) || 0)),
        },
        { jobColsReady: status.jobColsReady, existingExtraFields: job.extra_fields }
      );
      const { error: jbErr } = await supabase
        .from("pulse_jobs")
        .update(nextPatch)
        .eq("client_id", sbCtx.clientId)
        .eq("id", job.id);
      if (jbErr) throw new Error(`Failed updating job baseline during correction conversion: ${jbErr.message}`);
      rollbackBaseline = async () => {
        try {
          const { error: rbJobErr } = await supabase
            .from("pulse_jobs")
            .update(prevPatch)
            .eq("client_id", sbCtx.clientId)
            .eq("id", job.id);
          if (rbJobErr) console.warn("[bookingAdjustmentsService] job baseline rollback warning:", rbJobErr.message);
        } catch (rbJobEx) {
          console.warn("[bookingAdjustmentsService] job baseline rollback error:", rbJobEx?.message || rbJobEx);
        }
      };
    } else if (adj.metadata?.tombstoneAdjustmentId) {
      const tombId = String(adj.metadata.tombstoneAdjustmentId);
      const { data: tomb, error: tombLoadErr } = await supabase
        .from("pulse_booking_adjustments")
        .select("id, revenue_delta, income_delta, months_delta, updated_by")
        .eq("client_id", sbCtx.clientId)
        .eq("id", tombId)
        .maybeSingle();
      if (tombLoadErr || !tomb?.id) {
        throw new Error("The original cancelled booking baseline could not be found.");
      }
      const { error: tombUpdErr } = await supabase
        .from("pulse_booking_adjustments")
        .update({
          revenue_delta: ROUND2((Number(tomb.revenue_delta) || 0) + (Number(adj.revenue_delta) || 0)),
          income_delta: ROUND2((Number(tomb.income_delta) || 0) + (Number(adj.income_delta) || 0)),
          months_delta: Math.max(0, Math.trunc(Number(tomb.months_delta) || 0) + Math.trunc(Number(adj.months_delta) || 0)),
          updated_by: String(sessionUser?.email || ""),
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", tomb.id);
      if (tombUpdErr) throw new Error(`Failed updating cancelled booking baseline: ${tombUpdErr.message}`);
      rollbackBaseline = async () => {
        try {
          const { error: rbTombErr } = await supabase
            .from("pulse_booking_adjustments")
            .update({
              revenue_delta: tomb.revenue_delta,
              income_delta: tomb.income_delta,
              months_delta: tomb.months_delta,
              updated_by: tomb.updated_by ?? "",
            })
            .eq("client_id", sbCtx.clientId)
            .eq("id", tomb.id);
          if (rbTombErr) console.warn("[bookingAdjustmentsService] cancelled baseline rollback warning:", rbTombErr.message);
        } catch (rbTombEx) {
          console.warn("[bookingAdjustmentsService] cancelled baseline rollback error:", rbTombEx?.message || rbTombEx);
        }
      };
    } else {
      throw new Error("This adjustment is not linked to an editable original booking.");
    }
    const { error: delErr } = await supabase
      .from("pulse_booking_adjustments")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", adjustmentId);
    if (delErr) {
      if (rollbackBaseline) await rollbackBaseline();
      throw new Error(`Failed removing converted adjustment: ${delErr.message}`);
    }
  } else {
    /** @type {Record<string, any>} */
    const patch = { updated_by: String(sessionUser?.email || "") };
    if (effectiveDate !== undefined && String(effectiveDate).trim() !== "") {
      const iso = parseBookingDateIso(effectiveDate);
      if (!iso) throw new Error("Please enter a valid effective date.");
      patch.effective_date = formatBookingDateSheet(iso) || iso;
      patch.effective_ym = iso.slice(0, 7);
    }
    if (leadSource !== undefined) patch.lead_source = cleanText_(leadSource, 160);
    if (reasonLabel !== undefined) patch.reason_label = cleanText_(reasonLabel, 160);
    if (notes !== undefined) patch.notes = cleanText_(notes, 300);
    if (isIgnored !== undefined) {
      patch.is_ignored = Boolean(isIgnored);
      patch.ignore_reason = isIgnored ? cleanText_(ignoreReason || "Ignored by user", 240) : "";
    }
    const { error: updErr } = await supabase
      .from("pulse_booking_adjustments")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", adjustmentId);
    if (updErr) throw new Error(`Failed updating booking adjustment: ${updErr.message}`);
  }

  await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
  await recalculateClientPureRelational({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    persist: true,
    dirtyDomains: ["confirmed"],
  }).catch(() => {});
  await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);

  return { success: true, adjustmentId, convertedToCorrection: Boolean(convertToCorrection) };
}

/**
 * Computes Booking reductions & Net bookings totals across `12m / 6m / 3m / 1m`
 * windows ending at `targetYm` (for Management Reports footnotes & EOM narrative).
 */
export async function loadClientBookingReductionsSummaryForMonth({
  supabase = getSupabaseAdmin(),
  clientId,
  targetYm = getLondonLastCompletedYm(),
  grossBookingsByWindow = null,
  tenantKeyInfo = /** @type {Record<string, any>} */ ({}),
  excludedJobIds = null,
}) {
  if (!supabase || !clientId) {
    return { windows: {}, hasAnyReductions: false };
  }
  const bundle = await loadClientBookingAdjustmentsBundle(supabase, clientId, { jobs: null });
  const isIncomeMode =
    String(tenantKeyInfo?.revenue_or_income_mode || "Revenue").trim().toLowerCase() === "income";
  const rawActiveReductions = (bundle.adjustments || []).filter(
    (a) => a && a.adjustment_kind === "reduction" && !a.is_ignored
  );
  if (rawActiveReductions.length === 0) {
    return { windows: {}, hasAnyReductions: false };
  }

  let exclSet = excludedJobIds instanceof Set ? excludedJobIds : null;
  if (exclSet === null && rawActiveReductions.some((a) => a.job_id)) {
    exclSet = new Set();
    const jobIds = [...new Set(rawActiveReductions.map((a) => a.job_id).filter(Boolean))];
    const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
    const selectCols = status.jobColsReady
      ? "id, exclude_from_bookings, extra_fields"
      : "id, extra_fields";
    const { data: jobRows } = await supabase
      .from("pulse_jobs")
      .select(selectCols)
      .eq("client_id", clientId)
      .in("id", jobIds);
    for (const j of jobRows || []) {
      if (j?.id && extractJobBookingsMeta(j).excludeFromBookings) {
        exclSet.add(j.id);
      }
    }
  }
  const activeReductions = rawActiveReductions.filter(
    (a) => !(a.job_id && exclSet && exclSet.has(a.job_id))
  );
  if (activeReductions.length === 0) {
    return { windows: {}, hasAnyReductions: false };
  }

  const endYm = /^\d{4}-\d{2}$/.test(String(targetYm || "").trim())
    ? String(targetYm).trim()
    : getLondonLastCompletedYm();
  const windows = {};
  let hasAnyReductions = false;

  for (const w of [12, 6, 3, 1]) {
    const startYm = addMonthsYm(endYm, -(w - 1));
    let reductionsTotal = 0;
    let count = 0;
    for (const r of activeReductions) {
      const ym = String(r.effective_ym || "").trim();
      if (ym >= startYm && ym <= endYm) {
        const raw = isIncomeMode ? Number(r.income_delta) : Number(r.revenue_delta);
        reductionsTotal = ROUND2(reductionsTotal + Math.abs(raw || 0));
        count += 1;
      }
    }
    const gross = grossBookingsByWindow && Number.isFinite(Number(grossBookingsByWindow[w]))
      ? ROUND2(Number(grossBookingsByWindow[w]))
      : null;
    if (reductionsTotal > 0) hasAnyReductions = true;
    windows[w] = {
      months: w,
      startYm,
      endYm,
      reductionsTotal,
      count,
      grossBookings: gross,
      netBookings: gross !== null ? ROUND2(gross - reductionsTotal) : null,
    };
  }

  return { windows, hasAnyReductions };
}

/**
 * Captures combined Confirmed totals across a legacy variable retainer series
 * (multiple sibling `pulse_jobs` rows sharing `retainer_series_id`).
 * Used to reconcile extensions / rate edits cleanly without bloating
 * `relationalVariableRetainersService.js`.
 */
export async function captureVariableRetainerSeriesSnapshot(supabase, clientId, retainerSeriesId, { tenantKeyInfo = {} } = {}) {
  if (!supabase || !clientId || !retainerSeriesId) return null;
  const { data: rows, error } = await supabase
    .from("pulse_jobs")
    .select("*")
    .eq("client_id", clientId)
    .eq("tab_type", "confirmed")
    .eq("retainer_series_id", retainerSeriesId)
    .order("start_date", { ascending: true });
  if (error || !Array.isArray(rows) || rows.length === 0) return null;

  const anchorJob = rows[0];
  const meta = extractJobBookingsMeta(anchorJob);
  let totalRev = 0;
  let totalInc = 0;
  let hasNoEnd = false;
  let latestEnd = "";
  for (const r of rows) {
    const rev = Number(r.revenue) || 0;
    const dc = Number(r.direct_costs) || 0;
    totalRev = ROUND2(totalRev + rev);
    totalInc = ROUND2(totalInc + (rev - dc));
    if (r.no_end_date || isNoEndDateSentinel(r.end_date)) hasNoEnd = true;
    const endIso = parseBookingDateIso(r.end_date);
    if (endIso && endIso > latestEnd) latestEnd = endIso;
  }
  const hasAnyExcluded = rows.some((r) => extractJobBookingsMeta(r).excludeFromBookings);
  return {
    jobId: anchorJob.id,
    retainerSeriesId,
    tabType: "confirmed",
    customerName: String(anchorJob.customer_name || "").trim(),
    jobName: String(anchorJob.job_name || "").trim(),
    jobType: "Retainer",
    isRetainer: true,
    isProject: false,
    isNoEnd: hasNoEnd,
    leadSource: String(anchorJob.lead_source || "").trim(),
    dateConfirmed: String(anchorJob.date_confirmed || "").trim(),
    startDate: String(anchorJob.start_date || "").trim(),
    endDate: hasNoEnd ? "2050-12-31" : latestEnd,
    revenue: totalRev,
    income: totalInc,
    months: rows.length,
    excludeFromBookings: hasAnyExcluded,
    excludeFromBookingsReason: meta.excludeFromBookingsReason,
    hasBaseline: meta.hasBaseline,
    baselineRevenue: meta.baselineRevenue,
    baselineIncome: meta.baselineIncome,
    baselineMonths: meta.baselineMonths,
    extraFields: anchorJob.extra_fields && typeof anchorJob.extra_fields === "object" ? { ...anchorJob.extra_fields } : {},
  };
}

/**
 * Reconciles a legacy variable retainer series' combined Confirmed delta after
 * `updateVariableRetainerBaseDirect` or `saveVariableRetainerSeriesDirect`.
 */
export async function reconcileVariableRetainerSeriesAfterMutation({
  supabase,
  sbCtx,
  beforeSeriesSnapshot,
  tenantKeyInfo = {},
  sessionUser = null,
  sourceOrigin = "portal",
  bookingOptions = null,
}) {
  if (!supabase || !sbCtx?.clientId || !beforeSeriesSnapshot?.retainerSeriesId) {
    return { mode: "noop", adjustment: null };
  }
  const afterSeriesSnap = await captureVariableRetainerSeriesSnapshot(
    supabase,
    sbCtx.clientId,
    beforeSeriesSnapshot.retainerSeriesId,
    { tenantKeyInfo }
  );
  if (!afterSeriesSnap || afterSeriesSnap.excludeFromBookings) {
    return { mode: "noop", adjustment: null };
  }
  const fakeAfterJob = {
    id: afterSeriesSnap.jobId,
    retainer_series_id: afterSeriesSnap.retainerSeriesId,
    tab_type: "confirmed",
    customer_name: afterSeriesSnap.customerName,
    job_name: afterSeriesSnap.jobName,
    job_type: "Retainer",
    lead_source: afterSeriesSnap.leadSource,
    date_confirmed: afterSeriesSnap.dateConfirmed,
    start_date: afterSeriesSnap.startDate,
    end_date: afterSeriesSnap.endDate,
    no_end_date: afterSeriesSnap.isNoEnd,
    revenue: afterSeriesSnap.revenue,
    direct_costs: ROUND2(afterSeriesSnap.revenue - afterSeriesSnap.income),
    extra_fields: afterSeriesSnap.extraFields,
  };
  const allowOptions = isAdminOrClientManager(sessionUser);
  const safeOpts = allowOptions && bookingOptions && typeof bookingOptions === "object" ? bookingOptions : {};
  const todayYmd = getLondonTodayYmd();
  const delta = computeConfirmedBookingEditDelta({
    beforeSnapshot: beforeSeriesSnapshot,
    afterSnapshot: afterSeriesSnap,
    tenantKeyInfo,
    treatAsCorrection: Boolean(safeOpts.treatAsCorrection),
    todayYmd,
  });
  if (delta.mode === "noop") return { mode: "noop", adjustment: null, delta };

  const status = await checkBookingAdjustmentsSchemaStatus({ supabase });
  if (delta.mode === "update_baseline") {
    const patch = buildJobBookingsMetaDbPatch(
      {
        baselineRevenue: afterSeriesSnap.revenue,
        baselineIncome: afterSeriesSnap.income,
        baselineMonths: afterSeriesSnap.months,
      },
      { jobColsReady: status.jobColsReady, existingExtraFields: afterSeriesSnap.extraFields }
    );
    const { error: baseErr } = await supabase
      .from("pulse_jobs")
      .update(patch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", afterSeriesSnap.jobId);
    if (baseErr) throw new Error(`Failed updating variable retainer bookings baseline: ${baseErr.message}`);
    await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
    await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
    return { mode: "update_baseline", adjustment: null, delta };
  }

  if (!beforeSeriesSnapshot.hasBaseline) {
    const freezePatch = buildJobBookingsMetaDbPatch(
      {
        baselineRevenue: beforeSeriesSnapshot.revenue,
        baselineIncome: beforeSeriesSnapshot.income,
        baselineMonths: beforeSeriesSnapshot.months,
      },
      { jobColsReady: status.jobColsReady, existingExtraFields: afterSeriesSnap.extraFields }
    );
    const { error: freezeErr } = await supabase
      .from("pulse_jobs")
      .update(freezePatch)
      .eq("client_id", sbCtx.clientId)
      .eq("id", afterSeriesSnap.jobId);
    if (freezeErr) throw new Error(`Failed freezing variable retainer bookings baseline: ${freezeErr.message}`);
  }
  const effDateIso = parseBookingDateIso(safeOpts.effectiveDate) || todayYmd;
  const effYm = parseBookingDateYm(effDateIso) || effDateIso.slice(0, 7);
  const configuredSources = resolveConfiguredSources_(tenantKeyInfo);
  const defaultLeadSource =
    delta.kind === "addition"
      ? resolveDefaultStretchLeadSource(configuredSources)
      : afterSeriesSnap.leadSource || beforeSeriesSnapshot.leadSource || "";
  const chosenLeadSource =
    allowOptions && typeof safeOpts.leadSource === "string" && safeOpts.leadSource.trim() !== ""
      ? safeOpts.leadSource.trim()
      : defaultLeadSource;
  const isIgnored = Boolean(allowOptions && safeOpts.ignoreAdjustment);
  const adjRow = await insertAdjustmentRow_(
    supabase,
    status,
    sbCtx,
    {
      job_id: fakeAfterJob.id,
      retainer_series_id: fakeAfterJob.retainer_series_id,
      tab_type: "confirmed",
      customer_name: afterSeriesSnap.customerName,
      job_name: afterSeriesSnap.jobName,
      job_type: "Retainer",
      adjustment_kind: delta.kind,
      reason_code: delta.reasonCode,
      reason_label: safeOpts.reasonLabel || delta.reasonLabel,
      effective_date: formatBookingDateSheet(effDateIso) || effDateIso,
      effective_ym: effYm,
      revenue_delta: delta.revenueDelta,
      income_delta: delta.incomeDelta,
      lead_source: chosenLeadSource,
      original_lead_source: beforeSeriesSnapshot.leadSource || afterSeriesSnap.leadSource || "",
      months_delta: delta.monthsDelta,
      source_origin: sourceOrigin,
      is_ignored: isIgnored,
      ignore_reason: isIgnored ? String(safeOpts.ignoreReason || "Ignored by user") : "",
      notes: safeOpts.notes || "",
      created_by: String(sessionUser?.email || sourceOrigin || "system"),
      metadata: {
        beforeRevenue: beforeSeriesSnapshot.revenue,
        afterRevenue: afterSeriesSnap.revenue,
        beforeIncome: beforeSeriesSnapshot.income,
        afterIncome: afterSeriesSnap.income,
        beforeMonths: beforeSeriesSnapshot.months,
        afterMonths: afterSeriesSnap.months,
        isLegacyVariableSeries: true,
      },
    },
    { id: fakeAfterJob.id }
  );
  await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
  await bustLeadSourceCache_(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId);
  return { mode: "record_adjustment", adjustment: adjRow, delta };
}
