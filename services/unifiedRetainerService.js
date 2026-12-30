// @ts-check
/**
 * ============================================================================
 * UNIFIED RETAINER LIFECYCLE SERVICE (Phase 4 / Migration 0076)
 * ============================================================================
 * Server-only domain service unifying Fixed and Variable retainers onto
 * `pulse_retainer_series` + `pulse_retainer_rate_tiers` + `pulse_retainer_periods`:
 *   - `getRetainerLifecycleTimeline`
 *   - `saveRetainerRateTier` / `deleteRetainerRateTier`
 *   - `setRetainerPauseRange`
 *   - `setRetainerPeriodOverride`
 *   - `promotePipelineRetainerToConfirmed`
 *   - `syncConfirmedRetainerLifecycleAfterPromotion`
 *
 * Pre-migration safe via `retainerLifecycleSchemaStatus.js`.
 * Strictly zero `sheetsClient` imports (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import crypto from "node:crypto";
import { getSupabaseAdmin, fetchAllPagedRows } from "./supabaseClient.js";
import { sanitizeFormulaInput } from "./userPermissions.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import {
  resolveClientReconciledThroughYm,
  loadSignedOffClosedMonthsSet,
} from "./jobRecognitionScheduleService.js";
import {
  captureJobBookingSnapshot,
  reconcileJobBookingAfterMutation,
  initializeConfirmedJobBookingsBaseline,
} from "./bookingAdjustmentsService.js";
import {
  buildFallbackSeriesRateTiersMetadata,
  buildRetainerPeriodLifecycleDbFields,
  checkRetainerLifecycleSchemaStatus,
  extractFallbackSeriesRateTiers,
  isMissingRetainerLifecycleSchemaError,
} from "./retainerLifecycleSchemaStatus.js";
import {
  compileRetainerContractTimeline,
  computeSendDateForMonth,
  normalizeRateTiers,
  readRetainerPeriodLifecycle,
  VALID_BILLING_INTERVALS,
  VALID_BILLING_TIMINGS,
  ymCompare,
  ymSpanList,
  ymToStartEndDates,
} from "../utils/retainerLifecycleEngine.js";
import { parseJobDateToYmdParts } from "../utils/jobRecognitionScheduleEngine.js";
import {
  isNoEndDateSentinel,
  isPlaceholderExpense,
  isPlaceholderInvoice,
  NO_END_DATE_SHEET_VALUE,
  parseVariableRetainerTag,
} from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/unifiedRetainerService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function canUnlockClosedMonths_(sessionUser) {
  return Boolean(
    sessionUser &&
      !sessionUser.isReadOnly &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
}

function normKey_(s) {
  return String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function ymToRefToken_(ym) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "Per";
  const moIdx = Number(m[2]) - 1;
  return `${MONTH_SHORT[moIdx] || "Per"}-${m[1].slice(-2)}`;
}

function makePlaceholderRef_(prefix, ym) {
  const tok = ymToRefToken_(ym);
  const rand = crypto.randomInt(1000, 9999);
  return `${prefix}-${tok}-${rand}`;
}

function isRealInvoiceRow_(inv) {
  if (!inv) return false;
  const ref = String(inv.invoice_ref || "").trim();
  const st = String(inv.status || "").trim().toLowerCase();
  if (!inv.is_placeholder && ref && !isPlaceholderInvoice(ref, st)) return true;
  if (!isPlaceholderInvoice(ref, st) && (st.includes("sent") || st.includes("paid"))) return true;
  return false;
}

function isRealExpenseRow_(exp) {
  if (!exp) return false;
  const ext = String(exp.external_app_id || "").trim();
  const desc = String(exp.description || "").trim();
  const st = String(exp.status || "").trim().toLowerCase();
  if (!exp.is_placeholder && (ext || desc) && !isPlaceholderExpense(ext, desc, st)) return true;
  return false;
}

function getLondonTodayYm_() {
  const now = new Date();
  try {
    const parts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(now);
    const y = parts.find((p) => p.type === "year")?.value;
    const m = parts.find((p) => p.type === "month")?.value;
    if (y && m) return `${y}-${m}`;
  } catch {
    // ignore
  }
  return `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}`;
}

async function resolveContext_(clientId, clientSheetId, clientName) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: clientSheetId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Workspace not found.");
  return { supabase, sbCtx };
}

async function ensureRetainerSeriesForJob_(supabase, sbCtx, jobRow) {
  if (!jobRow) throw new Error("Job not found.");
  if (jobRow.retainer_series_id) {
    const { data: existingSer } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", jobRow.retainer_series_id)
      .maybeSingle();
    if (existingSer) return existingSer;
  }

  const vrMeta = parseVariableRetainerTag(jobRow.uneven_split);
  const tabType = String(jobRow.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const seriesType = vrMeta ? "variable" : "fixed";
  const seriesName = vrMeta?.seriesName || String(jobRow.job_name || "").trim() || "Retainer";
  const seriesKey = vrMeta
    ? `vr::${normKey_(jobRow.customer_name)}::${normKey_(seriesName)}`
    : `fr::j${String(jobRow.id).slice(0, 8)}::${normKey_(jobRow.customer_name)}::${normKey_(seriesName)}`;

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || jobRow.client_name || "",
    tab_type: tabType,
    series_type: seriesType,
    series_key: seriesKey,
    customer_name: String(jobRow.customer_name || "").trim(),
    series_name: seriesName,
    project_code: String(jobRow.project_code || "").trim(),
    lead_source: String(jobRow.lead_source || "").trim(),
    product_line: String(jobRow.product_line || "").trim(),
    vat_applicable: String(jobRow.vat_applicable || "Yes").trim() || "Yes",
    base_revenue: ROUND2(Number(vrMeta?.baseRev ?? jobRow.revenue) || 0),
    base_direct_costs: ROUND2(Number(vrMeta?.baseDC ?? jobRow.direct_costs) || 0),
    billing_interval_months: 1,
    invoice_send_day: Math.max(1, Math.min(31, Number(vrMeta?.sendDay) || 28)),
    start_date: String(jobRow.start_date || "").trim(),
    end_date: String(vrMeta?.endDate || jobRow.end_date || "").trim(),
    no_end_date: Boolean(vrMeta?.noEndDate || jobRow.no_end_date || isNoEndDateSentinel(jobRow.end_date)),
    metadata: { source: "unified_retainer_service" },
  };

  const { data: upSer, error: upErr } = await supabase
    .from("pulse_retainer_series")
    .upsert(payload, { onConflict: "client_id,tab_type,series_key" })
    .select("*")
    .single();
  if (upErr) throw new Error(`Failed creating retainer series: ${upErr.message}`);

  const { error: linkErr } = await supabase
    .from("pulse_jobs")
    .update({ retainer_series_id: upSer.id })
    .eq("client_id", sbCtx.clientId)
    .eq("id", jobRow.id);
  if (linkErr) throw new Error(`Failed linking retainer series to job: ${linkErr.message}`);

  jobRow.retainer_series_id = upSer.id;
  return upSer;
}

async function readSeriesRateTiers_(supabase, clientId, seriesRow, status) {
  if (status?.rateTiersTableReady && seriesRow?.id) {
    const { data, error } = await supabase
      .from("pulse_retainer_rate_tiers")
      .select("*")
      .eq("client_id", clientId)
      .eq("retainer_series_id", seriesRow.id)
      .order("effective_from_ym", { ascending: true });
    if (!error && Array.isArray(data)) return data;
    if (error && !isMissingRetainerLifecycleSchemaError(error)) {
      throw new Error(`Failed loading retainer rate tiers: ${error.message}`);
    }
  }
  return extractFallbackSeriesRateTiers(seriesRow);
}

async function saveSeriesRateTiersFallback_(supabase, clientId, seriesRow, tiers) {
  const nextMeta = buildFallbackSeriesRateTiersMetadata(seriesRow.metadata, tiers);
  const { error } = await supabase
    .from("pulse_retainer_series")
    .update({ metadata: nextMeta })
    .eq("client_id", clientId)
    .eq("id", seriesRow.id);
  if (error) throw new Error(`Failed saving rate tiers fallback: ${error.message}`);
  seriesRow.metadata = nextMeta;
}

async function loadRetainerState_(supabase, sbCtx, { jobId = "", retainerSeriesId = "" }) {
  const status = await checkRetainerLifecycleSchemaStatus({ supabase });
  let jobRow = null;
  if (jobId) {
    const { data, error } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", jobId)
      .maybeSingle();
    if (error) throw new Error(`Failed loading retainer job: ${error.message}`);
    jobRow = data || null;
  }
  if (!jobRow && retainerSeriesId) {
    const { data } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("retainer_series_id", retainerSeriesId)
      .order("start_date", { ascending: true })
      .limit(1);
    jobRow = data?.[0] || null;
  }
  if (!jobRow) throw new Error("Retainer job not found.");
  if (!String(jobRow.job_type || "").toLowerCase().includes("retainer")) {
    throw new Error("Lifecycle schedules are only available for retainers.");
  }

  const seriesRow = await ensureRetainerSeriesForJob_(supabase, sbCtx, jobRow);
  const isLegacyVarFlag = String(seriesRow.series_type || "").toLowerCase() === "variable" || Boolean(parseVariableRetainerTag(jobRow.uneven_split));

  let siblingVarJobs = [];
  if (isLegacyVarFlag) {
    const { data: sibs } = await supabase
      .from("pulse_jobs")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", jobRow.tab_type)
      .eq("retainer_series_id", seriesRow.id)
      .order("sheet_row_num", { ascending: true });
    siblingVarJobs = Array.isArray(sibs) && sibs.length > 0 ? sibs : [jobRow];
  }

  const targetJobIds = isLegacyVarFlag ? siblingVarJobs.map((j) => j.id) : [jobRow.id];
  const [rawTiers, periodsRes, invRes, expRes, tki, reconciledThroughYm, signedOffMonths] = await Promise.all([
    readSeriesRateTiers_(supabase, sbCtx.clientId, seriesRow, status),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", jobRow.id)
        .order("period_index", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_invoices")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("job_id", targetJobIds)
        .order("slot_order", { ascending: true })
        .range(from, to)
    ),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_job_expenses")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .in("job_id", targetJobIds)
        .order("slot_order", { ascending: true })
        .range(from, to)
    ),
    loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
    resolveClientReconciledThroughYm(supabase, sbCtx.clientId),
    loadSignedOffClosedMonthsSet(supabase, sbCtx.clientId),
  ]);

  let existingPeriods = Array.isArray(periodsRes?.data) ? periodsRes.data : [];
  // Already-consolidated single-master variable retainers (1 pulse_jobs row + materialized
  // pulse_retainer_periods rows) are fully unlocked unified retainers!
  const isLegacyVar = Boolean(
    isLegacyVarFlag &&
      (siblingVarJobs.length > 1 || (existingPeriods.length === 0 && Boolean(parseVariableRetainerTag(jobRow.uneven_split))))
  );
  if (isLegacyVar && existingPeriods.length === 0) {
    // Synthesize virtual period rows for read-only display of legacy multi-row [VarRetainer]
    existingPeriods = siblingVarJobs
      .map((sj, idx) => {
        const sp = parseJobDateToYmdParts(sj.start_date);
        const ym = sp?.ym || "";
        return {
          id: null,
          job_id: sj.id,
          period_index: idx,
          period_ym: ym,
          start_date: sj.start_date || "",
          end_date: sj.end_date || "",
          revenue: Number(sj.revenue) || 0,
          direct_costs: Number(sj.direct_costs) || 0,
          product_line: sj.product_line || "",
          metadata: {
            sourceRowOffset: idx + 1,
            revenueOverridden: Math.abs((Number(sj.revenue) || 0) - (Number(seriesRow.base_revenue) || 0)) > 0.005,
            directCostOverridden: Math.abs((Number(sj.direct_costs) || 0) - (Number(seriesRow.base_direct_costs) || 0)) > 0.005,
          },
        };
      })
      .filter((p) => YM_RE.test(p.period_ym))
      .sort((a, b) => ymCompare(a.period_ym, b.period_ym));
  }

  return {
    status,
    jobRow,
    seriesRow,
    isLegacyVar,
    siblingVarJobs,
    rawTiers,
    existingPeriods,
    invoices: invRes?.data || [],
    expenses: expRes?.data || [],
    tki,
    reconciledThroughYm,
    signedOffMonths,
  };
}

async function applyPostMutationSync_(supabase, sbCtx, tabName) {
  await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
  await recalculateClientPureRelational({
    clientId: sbCtx.clientId,
    clientName: sbCtx.clientName,
    persist: true,
    dirtyDomains: [tabName === "Pipeline" ? "pipeline" : "confirmed"],
  });
  await invalidatePmaClientCache(sbCtx.clientSheetId, sbCtx.masterSheetId).catch(() => {});
  if (sbCtx.sheetBridgeMode === "live" && sbCtx.clientName) {
    scheduleOutboundSheetBridgeSync(sbCtx.clientName, [tabName]);
  }
}

async function materializeCompiledSchedule_(supabase, sbCtx, state, nextRawTiers, {
  pauseOverrides = null,
  periodOverrides = null,
  forceUnifiedAnchor = true,
} = {}) {
  const { status, jobRow, seriesRow, existingPeriods, invoices, expenses, tki, reconciledThroughYm } = state;
  const tabType = String(jobRow.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
  const tabName = tabType === "pipeline" ? "Pipeline" : "Confirmed";
  const defaultDaysToPay = Math.max(0, Math.min(365, Math.round(Number(tki?.default_days_to_pay) || 30)));
  const horizonMonths = Math.max(12, Math.min(120, Math.round(Number(tki?.no_end_date_retainer_months) || 18)));
  const todayYm = getLondonTodayYm_();

  const mergedPeriodsForCompile = existingPeriods.map((ep) => {
    const ym = String(ep.period_ym || "").trim();
    const lc = readRetainerPeriodLifecycle(ep);
    let nextStatus = lc.periodStatus;
    let nextManual = lc.isManualOverride;
    let nextRev = Number(ep.revenue) || 0;
    let nextDc = Number(ep.direct_costs) || 0;
    const nextMeta = ep.metadata && typeof ep.metadata === "object" ? { ...ep.metadata } : {};

    if (pauseOverrides instanceof Map && pauseOverrides.has(ym)) {
      const pVal = pauseOverrides.get(ym);
      nextStatus = pVal.paused ? "paused" : "active";
      if (pVal.paused) {
        nextRev = 0;
        nextDc = 0;
      } else {
        nextManual = false;
        delete nextMeta.revenueOverridden;
        delete nextMeta.directCostOverridden;
      }
      if (pVal.reason) nextMeta.notes = pVal.reason;
    }
    if (periodOverrides instanceof Map && periodOverrides.has(ym)) {
      const ov = periodOverrides.get(ym);
      if (ov.resetToTier) {
        nextManual = false;
        if (nextStatus !== "closed_pin") nextStatus = "active";
        delete nextMeta.revenueOverridden;
        delete nextMeta.directCostOverridden;
      } else {
        if (nextStatus === "paused") nextStatus = "active";
        const hasRevOv = ov.monthlyRevenue !== null && ov.monthlyRevenue !== undefined;
        const hasDcOv = ov.monthlyDirectCosts !== null && ov.monthlyDirectCosts !== undefined;
        if (hasRevOv) {
          nextRev = ROUND2(Number(ov.monthlyRevenue) || 0);
          nextMeta.revenueOverridden = true;
        }
        if (hasDcOv) {
          nextDc = ROUND2(Number(ov.monthlyDirectCosts) || 0);
          nextMeta.directCostOverridden = true;
        }
        nextManual = Boolean((hasRevOv && hasDcOv) || (nextMeta.revenueOverridden && nextMeta.directCostOverridden));
        if (ov.productLine) {
          nextMeta.productLineOverridden = ov.productLine;
        }
        if (ov.notes) nextMeta.notes = ov.notes;
      }
    }
    return {
      ...ep,
      revenue: nextRev,
      direct_costs: nextDc,
      metadata: nextMeta,
      ...(status.periodColsReady
        ? {
            rate_tier_id: lc.rateTierId,
            period_status: nextStatus,
            is_manual_override: nextManual,
            billing_group_key: lc.billingGroupKey,
          }
        : {
            metadata: {
              ...nextMeta,
              _lifecycle: {
                rateTierId: lc.rateTierId,
                periodStatus: nextStatus,
                isManualOverride: nextManual,
                billingGroupKey: lc.billingGroupKey,
              },
            },
          }),
    };
  });

  // Ensure any new pause/override YMs not yet in existingPeriods are seeded
  const existingYmSet = new Set(mergedPeriodsForCompile.map((p) => String(p.period_ym || "").trim()));
  const extraYms = new Set([
    ...(pauseOverrides instanceof Map ? pauseOverrides.keys() : []),
    ...(periodOverrides instanceof Map ? periodOverrides.keys() : []),
  ]);
  for (const ym of extraYms) {
    if (!YM_RE.test(ym) || existingYmSet.has(ym)) continue;
    const d = ymToStartEndDates(ym);
    const pOv = pauseOverrides instanceof Map ? pauseOverrides.get(ym) : null;
    const mOv = periodOverrides instanceof Map ? periodOverrides.get(ym) : null;
    const activeTiers = (Array.isArray(nextRawTiers) ? nextRawTiers : []).filter((t) => {
      const eff = String(t?.effective_from_ym || t?.effectiveFromYm || "").trim();
      return !eff || ymCompare(eff, ym) <= 0;
    });
    const effTier = activeTiers.length > 0 ? activeTiers[activeTiers.length - 1] : null;
    const tierRev = effTier ? ROUND2(Number(effTier.monthly_revenue ?? effTier.monthlyRevenue ?? seriesRow?.base_revenue ?? 0) || 0) : ROUND2(Number(seriesRow?.base_revenue ?? 0) || 0);
    const tierDc = effTier ? ROUND2(Number(effTier.monthly_direct_costs ?? effTier.monthlyDirectCosts ?? seriesRow?.base_direct_costs ?? 0) || 0) : ROUND2(Number(seriesRow?.base_direct_costs ?? 0) || 0);
    const hasRevOv = Boolean(mOv && !mOv.resetToTier && mOv.monthlyRevenue != null);
    const hasDcOv = Boolean(mOv && !mOv.resetToTier && mOv.monthlyDirectCosts != null);
    mergedPeriodsForCompile.push({
      id: null,
      job_id: jobRow.id,
      period_index: mergedPeriodsForCompile.length,
      period_ym: ym,
      start_date: d.startSheetDate,
      end_date: d.endSheetDate,
      revenue: hasRevOv ? ROUND2(Number(mOv.monthlyRevenue) || 0) : tierRev,
      direct_costs: hasDcOv ? ROUND2(Number(mOv.monthlyDirectCosts) || 0) : tierDc,
      vat_applicable: jobRow.vat_applicable || "Yes",
      product_line: (mOv && !mOv.resetToTier && mOv.productLine) || jobRow.product_line || "",
      period_status: pOv?.paused ? "paused" : "active",
      is_manual_override: Boolean(hasRevOv && hasDcOv),
      billing_group_key: "",
      rate_tier_id: null,
      metadata: {
        sourceRowOffset: mergedPeriodsForCompile.length + 1,
        unifiedPeriodAnchor: true,
        ...(hasRevOv ? { revenueOverridden: true } : {}),
        ...(hasDcOv ? { directCostOverridden: true } : {}),
        ...(mOv && !mOv.resetToTier && mOv.productLine ? { productLineOverridden: mOv.productLine } : {}),
      },
    });
  }

  const compiled = compileRetainerContractTimeline({
    series: seriesRow,
    job: jobRow,
    rateTiers: nextRawTiers,
    existingPeriods: mergedPeriodsForCompile,
    invoices,
    expenses,
    reconciledThroughYm,
    horizonMonths,
    todayYm,
  });

  const existingByYm = new Map(existingPeriods.map((ep) => [String(ep.period_ym || "").trim(), ep]));
  const periodPayloads = compiled.periods.map((cp) => {
    const prev = existingByYm.get(cp.periodYm);
    const prevMeta = prev?.metadata && typeof prev.metadata === "object" ? { ...prev.metadata } : {};
    prevMeta.sourceRowOffset = cp.periodIndex + 1;
    prevMeta.childCols = {
      ...(prevMeta.childCols && typeof prevMeta.childCols === "object" ? prevMeta.childCols : {}),
      "0": String(jobRow.customer_name || ""),
      "1": String(jobRow.job_name || ""),
      "34": String(prev?.vat_applicable || jobRow.vat_applicable || "Yes"),
    };
    if (forceUnifiedAnchor || compiled.shouldUseUnifiedPeriodAnchor) {
      prevMeta.unifiedPeriodAnchor = true;
    }
    if (cp.isManualOverride) {
      prevMeta.revenueOverridden = true;
      prevMeta.directCostOverridden = true;
    } else {
      delete prevMeta.revenueOverridden;
      delete prevMeta.directCostOverridden;
    }
    if (cp.notes) prevMeta.notes = cp.notes;

    const lcFields = buildRetainerPeriodLifecycleDbFields(
      {
        rateTierId: cp.rateTierId,
        periodStatus: cp.periodStatus,
        isManualOverride: cp.isManualOverride,
        billingGroupKey: cp.billingGroupKey,
      },
      { periodColsReady: status.periodColsReady, existingMetadata: prevMeta }
    );

    return {
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || jobRow.client_name || "",
      tab_type: tabType,
      retainer_series_id: seriesRow.id,
      job_id: jobRow.id,
      period_index: cp.periodIndex,
      period_ym: cp.periodYm,
      customer_name: String(jobRow.customer_name || ""),
      job_name: String(jobRow.job_name || ""),
      project_code: String(jobRow.project_code || ""),
      start_date: cp.startDate,
      end_date: cp.endDate,
      revenue: cp.monthlyRevenue,
      direct_costs: cp.monthlyDirectCosts,
      vat_applicable: String(prev?.vat_applicable || jobRow.vat_applicable || "Yes"),
      job_type: "Retainer",
      product_line: cp.productLine || String(jobRow.product_line || ""),
      likelihood_pct: prev?.likelihood_pct ?? null,
      field_formulas: prev?.field_formulas && typeof prev.field_formulas === "object" ? prev.field_formulas : {},
      field_notes: prev?.field_notes && typeof prev.field_notes === "object" ? prev.field_notes : {},
      ...lcFields,
    };
  });

  // Replace/upsert periods safely for this job (avoiding (job_id, period_index) vs (job_id, period_ym) 23505 collisions on start-month shifts)
  const keptYms = new Set(periodPayloads.map((p) => String(p.period_ym || "").trim()).filter(Boolean));
  const existingPeriodRows = (Array.isArray(existingPeriods) ? existingPeriods : []).filter((p) => p?.id);
  const obsoletePeriods = existingPeriodRows.filter((p) => p?.id && !keptYms.has(String(p.period_ym || "").trim()));
  if (obsoletePeriods.length > 0) {
    const obsIds = obsoletePeriods.map((p) => p.id);
    const { error: obsInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", jobRow.id)
      .eq("is_placeholder", true)
      .in("retainer_period_id", obsIds);
    if (obsInvErr) throw new Error(`Failed clearing obsolete period placeholder invoices: ${obsInvErr.message}`);
    const { error: obsExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", jobRow.id)
      .eq("is_placeholder", true)
      .in("retainer_period_id", obsIds);
    if (obsExpErr) throw new Error(`Failed clearing obsolete period placeholder expenses: ${obsExpErr.message}`);
    const { error: obsPerErr } = await supabase
      .from("pulse_retainer_periods")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", jobRow.id)
      .in("id", obsIds);
    if (obsPerErr) throw new Error(`Failed clearing obsolete retainer periods: ${obsPerErr.message}`);
  }
  const survivingIds = existingPeriodRows
    .filter((p) => p?.id && keptYms.has(String(p.period_ym || "").trim()))
    .map((p) => p.id);
  if (survivingIds.length > 0) {
    for (const ep of existingPeriodRows.filter((p) => survivingIds.includes(p?.id))) {
      const { error: shiftErr } = await supabase
        .from("pulse_retainer_periods")
        .update({ period_index: Number(ep.period_index || 0) + 10000 })
        .eq("client_id", sbCtx.clientId)
        .eq("id", ep.id);
      if (shiftErr) throw new Error(`Failed preparing retainer period reindex: ${shiftErr.message}`);
    }
  }
  const upsertedPeriods = [];
  for (let i = 0; i < periodPayloads.length; i += 200) {
    const chunk = periodPayloads.slice(i, i + 200);
    const { data: upData, error: upErr } = await supabase
      .from("pulse_retainer_periods")
      .upsert(chunk, { onConflict: "job_id,period_ym" })
      .select("*");
    if (upErr) throw new Error(`Failed saving retainer periods: ${upErr.message}`);
    if (Array.isArray(upData)) upsertedPeriods.push(...upData);
  }
  const periodIdByYm = new Map(upsertedPeriods.map((p) => [String(p.period_ym || "").trim(), p.id]));

  // Reconcile unbilled placeholder invoices & direct-cost placeholders per period (NEVER touch real invoices/expenses)
  const placeholderInvDeletes = [];
  const placeholderInvUpserts = [];
  const placeholderExpDeletes = [];
  const placeholderExpUpserts = [];

  for (const cp of compiled.periods) {
    const pId = periodIdByYm.get(cp.periodYm) || cp.existingPeriodId;
    const rowOff = cp.periodIndex + 1;
    const pInvs = invoices.filter(
      (inv) => (pId && inv.retainer_period_id === pId) || (cp.existingPeriodId && inv.retainer_period_id === cp.existingPeriodId)
    );
    const pExps = expenses.filter(
      (exp) => (pId && exp.retainer_period_id === pId) || (cp.existingPeriodId && exp.retainer_period_id === cp.existingPeriodId)
    );
    const hasRealInv = pInvs.some(isRealInvoiceRow_);
    const hasRealExp = pExps.some(isRealExpenseRow_);
    const phInvs = pInvs.filter((inv) => !isRealInvoiceRow_(inv));
    const phExps = pExps.filter((exp) => !isRealExpenseRow_(exp));

    if (!hasRealInv && tabType === "confirmed") {
      if (!cp.expectsInvoice || cp.expectedGroupInvoiceNet <= 0.005) {
        for (const ph of phInvs) if (ph.id) placeholderInvDeletes.push(ph.id);
      } else {
        const prefix = cp.billingIntervalMonths === 3 ? "PLACE-INV-QTR" : "PLACE-INV";
        const keepPh = phInvs[0] || null;
        for (const extra of phInvs.slice(1)) if (extra.id) placeholderInvDeletes.push(extra.id);
        const sendInfo = cp.expectedGroupSendDate || computeSendDateForMonth(cp.periodYm, 28).sheetDate;
        placeholderInvUpserts.push({
          ...(keepPh?.id ? { id: keepPh.id } : { id: crypto.randomUUID() }),
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || jobRow.client_name || "",
          job_id: jobRow.id,
          retainer_period_id: pId,
          row_offset: rowOff,
          slot_index: 0,
          slot_order: 0,
          invoice_ref: keepPh?.invoice_ref || makePlaceholderRef_(prefix, cp.periodYm),
          amount: cp.expectedGroupInvoiceNet,
          of_which_recharged: 0,
          send_date: sendInfo,
          days_to_pay: keepPh?.days_to_pay ?? defaultDaysToPay,
          status: "",
          is_placeholder: true,
          raw_cells: [cp.expectedGroupInvoiceNet, keepPh?.invoice_ref || makePlaceholderRef_(prefix, cp.periodYm), sendInfo, keepPh?.days_to_pay ?? defaultDaysToPay, "", 0, ""],
        });
      }
    }

    if (!hasRealExp && tabType === "confirmed") {
      // Only anchor billing-group months emit grouped placeholder direct costs (B02c-01)
      const targetDc = cp.expectsInvoice ? cp.expectedGroupDirectCosts : 0;
      if (targetDc <= 0.005) {
        for (const ph of phExps) if (ph.id) placeholderExpDeletes.push(ph.id);
      } else {
        const keepExp = phExps[0] || null;
        for (const extra of phExps.slice(1)) if (extra.id) placeholderExpDeletes.push(extra.id);
        const expDate = cp.expectedGroupSendDate || computeSendDateForMonth(cp.periodYm, 28).sheetDate;
        const extId = keepExp?.external_app_id || makePlaceholderRef_("PLACE-EXP", cp.periodYm);
        placeholderExpUpserts.push({
          ...(keepExp?.id ? { id: keepExp.id } : { id: crypto.randomUUID() }),
          client_id: sbCtx.clientId,
          client_name: sbCtx.clientName || jobRow.client_name || "",
          job_id: jobRow.id,
          retainer_period_id: pId,
          row_offset: rowOff,
          slot_index: 0,
          slot_order: 0,
          description: keepExp?.description || "Placeholder - auto",
          amount: targetDc,
          vat_applicable: keepExp?.vat_applicable || jobRow.vat_applicable || "Yes",
          received_date: expDate,
          days_to_pay: keepExp?.days_to_pay ?? defaultDaysToPay,
          status: "",
          external_app_id: extId,
          is_placeholder: true,
          raw_cells: [keepExp?.description || "Placeholder - auto", targetDc, keepExp?.vat_applicable || jobRow.vat_applicable || "Yes", expDate, keepExp?.days_to_pay ?? defaultDaysToPay, "", extId],
        });
      }
    }
  }

  for (let i = 0; i < placeholderInvDeletes.length; i += 200) {
    const { error } = await supabase.from("pulse_job_invoices").delete().in("id", placeholderInvDeletes.slice(i, i + 200));
    if (error) throw new Error(`Failed clearing obsolete placeholder invoices: ${error.message}`);
  }
  for (let i = 0; i < placeholderInvUpserts.length; i += 200) {
    const { error } = await supabase.from("pulse_job_invoices").upsert(placeholderInvUpserts.slice(i, i + 200), { onConflict: "id" });
    if (error) throw new Error(`Failed upserting placeholder invoices: ${error.message}`);
  }
  for (let i = 0; i < placeholderExpDeletes.length; i += 200) {
    const { error } = await supabase.from("pulse_job_expenses").delete().in("id", placeholderExpDeletes.slice(i, i + 200));
    if (error) throw new Error(`Failed clearing obsolete placeholder expenses: ${error.message}`);
  }
  for (let i = 0; i < placeholderExpUpserts.length; i += 200) {
    const { error } = await supabase.from("pulse_job_expenses").upsert(placeholderExpUpserts.slice(i, i + 200), { onConflict: "id" });
    if (error) throw new Error(`Failed upserting placeholder expenses: ${error.message}`);
  }

  // Update job child count so Sheet Bridge stays sized cleanly
  const { error: jobChildErr } = await supabase
    .from("pulse_jobs")
    .update({ sheet_child_row_count: compiled.periods.length })
    .eq("client_id", sbCtx.clientId)
    .eq("id", jobRow.id);
  if (jobChildErr) throw new Error(`Failed updating retainer child row count: ${jobChildErr.message}`);

  await applyPostMutationSync_(supabase, sbCtx, tabName);
  return compiled;
}

/**
 * Returns the full compiled unified retainer lifecycle timeline for UI hydration.
 * @param {{ clientId?: string, clientSheetId?: string, clientName?: string, jobId?: string, retainerSeriesId?: string }} params
 */
export async function getRetainerLifecycleTimeline({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
}) {
  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  const horizonMonths = Math.max(12, Math.min(120, Math.round(Number(state.tki?.no_end_date_retainer_months) || 18)));
  const compiled = compileRetainerContractTimeline({
    series: state.seriesRow,
    job: state.jobRow,
    rateTiers: state.rawTiers,
    existingPeriods: state.existingPeriods,
    invoices: state.invoices,
    expenses: state.expenses,
    reconciledThroughYm: state.reconciledThroughYm,
    horizonMonths,
    todayYm: getLondonTodayYm_(),
  });

  return {
    success: true,
    schemaReady: state.status.schemaReady,
    rateTiersTableReady: state.status.rateTiersTableReady,
    periodColsReady: state.status.periodColsReady,
    isLegacyVariableRetainer: state.isLegacyVar,
    jobId: state.jobRow.id,
    retainerSeriesId: state.seriesRow.id,
    tabType: state.jobRow.tab_type,
    customerName: state.jobRow.customer_name || "",
    jobName: state.jobRow.job_name || "",
    reconciledThroughYm: state.reconciledThroughYm,
    signedOffMonths: state.signedOffMonths,
    compiled,
  };
}

/**
 * Creates or updates an effective-dated retainer rate tier (renewal, uplift, cadence change).
 */
export async function saveRetainerRateTier({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
  tierId = null,
  effectiveFromYm,
  effectiveToYm = null,
  monthlyRevenue,
  monthlyDirectCosts = 0,
  billingIntervalMonths = 1,
  billingTiming = "upfront",
  invoiceSendDay = 28,
  tierStatus = "active",
  productLine = "",
  changeReason = "",
  unlockClosedMonths = false,
  bookingOptions = null,
}) {
  const fromYm = String(effectiveFromYm || "").trim();
  if (!YM_RE.test(fromYm)) throw new Error("Please select a valid effective month (YYYY-MM).");
  const toYm = effectiveToYm && YM_RE.test(String(effectiveToYm).trim()) ? String(effectiveToYm).trim() : null;
  if (toYm && ymCompare(toYm, fromYm) < 0) throw new Error("End month cannot be earlier than effective start month.");
  const revNum = ROUND2(Number(monthlyRevenue));
  const dcNum = ROUND2(Number(monthlyDirectCosts) || 0);
  if (!Number.isFinite(revNum) || revNum < 0) throw new Error("Monthly fee must be zero or greater.");
  if (!Number.isFinite(dcNum) || dcNum < 0) throw new Error("Monthly direct costs must be zero or greater.");
  const interval = Math.trunc(Number(billingIntervalMonths) || 1);
  if (!VALID_BILLING_INTERVALS.has(interval)) throw new Error("Billing cadence must be 1, 2, 3, 6, or 12 months.");
  const timing = VALID_BILLING_TIMINGS.has(String(billingTiming || "").toLowerCase())
    ? String(billingTiming).toLowerCase()
    : "upfront";
  const sendDay = Math.max(1, Math.min(31, Math.trunc(Number(invoiceSendDay) || 28)));
  const cleanTierStatus = String(tierStatus || "active").toLowerCase() === "paused" ? "paused" : "active";

  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  if (state.isLegacyVar) {
    throw new Error("Please consolidate this legacy variable retainer before adding rate tiers.");
  }

  const allowUnlock = Boolean(unlockClosedMonths && canUnlockClosedMonths_(sessionUser));
  if (state.reconciledThroughYm && ymCompare(fromYm, state.reconciledThroughYm) <= 0 && !allowUnlock) {
    throw new Error(
      `Month ${fromYm} is closed (reconciled through ${state.reconciledThroughYm}). Choose a later month or enable unlock closed months.`
    );
  }

  const payload = {
    client_id: sbCtx.clientId,
    client_name: sbCtx.clientName || state.jobRow.client_name || "",
    retainer_series_id: state.seriesRow.id,
    effective_from_ym: fromYm,
    effective_to_ym: toYm,
    monthly_revenue: revNum,
    monthly_direct_costs: dcNum,
    billing_interval_months: interval,
    billing_timing: timing,
    invoice_send_day: sendDay,
    tier_status: cleanTierStatus,
    product_line: String(productLine || state.seriesRow.product_line || state.jobRow.product_line || "").trim(),
    change_reason: String(sanitizeFormulaInput(String(changeReason || "").trim().slice(0, 240))),
    created_by: String(sessionUser?.email || ""),
  };

  const prevNormalizedTiers = normalizeRateTiers(state.rawTiers, state.seriesRow, state.jobRow);
  const prevActiveTier =
    prevNormalizedTiers.find(
      (t) =>
        t.effectiveFromYm &&
        ymCompare(t.effectiveFromYm, fromYm) <= 0 &&
        (!t.effectiveToYm || ymCompare(fromYm, t.effectiveToYm) <= 0)
    ) ||
    [...prevNormalizedTiers].reverse().find((t) => t.effectiveFromYm && ymCompare(t.effectiveFromYm, fromYm) <= 0) ||
    null;
  const beforeBookingSnap = String(state.jobRow.tab_type || "").toLowerCase() === "confirmed"
    ? await captureJobBookingSnapshot(supabase, sbCtx.clientId, state.jobRow.id, {
        tenantKeyInfo: state.tki || {},
        preloadedJob: state.jobRow,
        preloadedPeriods: state.existingPeriods,
        preloadedTiers: state.rawTiers,
        preloadedSeries: state.seriesRow,
      }).catch(() => null)
    : null;

  let nextRawTiers = [...state.rawTiers];
  if (state.status.rateTiersTableReady) {
    // Ensure a baseline tier exists if this is the very first tier added later than contract start
    const startYm = parseJobDateToYmdParts(state.seriesRow.start_date || state.jobRow.start_date)?.ym || "";
    if (nextRawTiers.length === 0 && startYm && ymCompare(startYm, fromYm) < 0) {
      const baseTierPayload = {
        client_id: sbCtx.clientId,
        client_name: sbCtx.clientName || state.jobRow.client_name || "",
        retainer_series_id: state.seriesRow.id,
        effective_from_ym: startYm,
        effective_to_ym: null,
        monthly_revenue: ROUND2(Number(state.seriesRow.base_revenue ?? state.jobRow.revenue) || 0),
        monthly_direct_costs: ROUND2(Number(state.seriesRow.base_direct_costs ?? state.jobRow.direct_costs) || 0),
        billing_interval_months: VALID_BILLING_INTERVALS.has(Number(state.seriesRow.billing_interval_months))
          ? Number(state.seriesRow.billing_interval_months)
          : 1,
        billing_timing: "upfront",
        invoice_send_day: Math.max(1, Math.min(31, Number(state.seriesRow.invoice_send_day) || 28)),
        tier_status: "active",
        product_line: String(state.seriesRow.product_line || state.jobRow.product_line || "").trim(),
        change_reason: "Baseline contract terms",
        created_by: String(sessionUser?.email || ""),
      };
      const { error: baseErr } = await supabase
        .from("pulse_retainer_rate_tiers")
        .upsert(baseTierPayload, { onConflict: "client_id,retainer_series_id,effective_from_ym" });
      if (baseErr && !isMissingRetainerLifecycleSchemaError(baseErr)) {
        throw new Error(`Failed seeding baseline rate tier: ${baseErr.message}`);
      }
    }

    const q = tierId
      ? supabase.from("pulse_retainer_rate_tiers").update(payload).eq("id", tierId).eq("client_id", sbCtx.clientId)
      : supabase.from("pulse_retainer_rate_tiers").upsert(payload, { onConflict: "client_id,retainer_series_id,effective_from_ym" });
    const { error } = await q;
    if (error) throw new Error(`Failed saving retainer rate tier: ${error.message}`);
    nextRawTiers = await readSeriesRateTiers_(supabase, sbCtx.clientId, state.seriesRow, state.status);
  } else {
    const idx = nextRawTiers.findIndex((t) => (tierId && t.id === tierId) || (t.effective_from_ym ?? t.effectiveFromYm) === fromYm);
    const fallbackRow = { ...payload, id: tierId || crypto.randomUUID() };
    if (idx >= 0) nextRawTiers[idx] = fallbackRow;
    else nextRawTiers.push(fallbackRow);
    await saveSeriesRateTiersFallback_(supabase, sbCtx.clientId, state.seriesRow, nextRawTiers);
  }

  const normalized = normalizeRateTiers(nextRawTiers, state.seriesRow, state.jobRow);
  const currentYm = getLondonTodayYm_();
  const activeTier =
    normalized.find((t) => ymCompare(t.effectiveFromYm, currentYm) <= 0 && (!t.effectiveToYm || ymCompare(currentYm, t.effectiveToYm) <= 0)) ||
    normalized[0];
  if (activeTier && activeTier.tierStatus === "active") {
    const { error: serCadenceErr } = await supabase
      .from("pulse_retainer_series")
      .update({
        billing_interval_months: activeTier.billingIntervalMonths,
        invoice_send_day: activeTier.invoiceSendDay,
      })
      .eq("client_id", sbCtx.clientId)
      .eq("id", state.seriesRow.id);
    if (serCadenceErr) throw new Error(`Failed updating retainer series cadence: ${serCadenceErr.message}`);
  }

  const compiled = await materializeCompiledSchedule_(supabase, sbCtx, state, nextRawTiers, { forceUnifiedAnchor: true });
  let bookingAdjustment = null;
  if (beforeBookingSnap) {
    const bAdj = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeBookingSnap,
      afterJobId: state.jobRow.id,
      tenantKeyInfo: state.tki || {},
      sessionUser,
      sourceOrigin: "retainer_lifecycle",
      bookingOptions,
      editContext: {
        kind: "rate_tier",
        tierMonthlyRevDelta: revNum - (prevActiveTier?.monthlyRevenue ?? (Number(state.jobRow.revenue) || 0)),
        tierMonthlyIncDelta:
          (revNum - dcNum) -
          ((prevActiveTier?.monthlyRevenue ?? (Number(state.jobRow.revenue) || 0)) -
            (prevActiveTier?.monthlyDirectCosts ?? (Number(state.jobRow.direct_costs) || 0))),
      },
    }).catch(() => null);
    bookingAdjustment = bAdj?.adjustment || null;
  }
  return {
    success: true,
    schemaReady: state.status.schemaReady,
    compiled,
    bookingAdjustment,
    message: "Rate tier saved.",
  };
}

/**
 * Deletes an unbilled open rate tier and recompiles the retainer timeline.
 */
export async function deleteRetainerRateTier({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
  tierId,
  unlockClosedMonths = false,
  bookingOptions = null,
}) {
  if (!tierId) throw new Error("Missing rate tier identifier.");
  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  const target = state.rawTiers.find((t) => String(t.id || "") === String(tierId));
  if (!target) throw new Error("Rate tier not found.");
  const fromYm = String(target.effective_from_ym ?? target.effectiveFromYm ?? "");
  const allowUnlock = Boolean(unlockClosedMonths && canUnlockClosedMonths_(sessionUser));
  if (state.reconciledThroughYm && fromYm && ymCompare(fromYm, state.reconciledThroughYm) <= 0 && !allowUnlock) {
    throw new Error(`Cannot delete a tier covering closed month ${fromYm} without unlocking closed months.`);
  }

  const beforeBookingSnap = String(state.jobRow.tab_type || "").toLowerCase() === "confirmed"
    ? await captureJobBookingSnapshot(supabase, sbCtx.clientId, state.jobRow.id, {
        tenantKeyInfo: state.tki || {},
        preloadedJob: state.jobRow,
        preloadedPeriods: state.existingPeriods,
        preloadedTiers: state.rawTiers,
        preloadedSeries: state.seriesRow,
      }).catch(() => null)
    : null;

  let nextRawTiers = state.rawTiers.filter((t) => String(t.id || "") !== String(tierId));
  if (state.status.rateTiersTableReady) {
    const { error } = await supabase
      .from("pulse_retainer_rate_tiers")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .eq("id", tierId);
    if (error) throw new Error(`Failed deleting rate tier: ${error.message}`);
    nextRawTiers = await readSeriesRateTiers_(supabase, sbCtx.clientId, state.seriesRow, state.status);
  } else {
    await saveSeriesRateTiersFallback_(supabase, sbCtx.clientId, state.seriesRow, nextRawTiers);
  }
  const compiled = await materializeCompiledSchedule_(supabase, sbCtx, state, nextRawTiers, { forceUnifiedAnchor: true });
  let bookingAdjustment = null;
  if (beforeBookingSnap) {
    const bAdj = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeBookingSnap,
      afterJobId: state.jobRow.id,
      tenantKeyInfo: state.tki || {},
      sessionUser,
      sourceOrigin: "retainer_lifecycle",
      bookingOptions,
      editContext: { kind: "rate_tier" },
    }).catch(() => null);
    bookingAdjustment = bAdj?.adjustment || null;
  }
  return { success: true, schemaReady: state.status.schemaReady, compiled, bookingAdjustment, message: "Rate tier removed." };
}

/**
 * Pauses or resumes a range of retainer months (`startYm..endYm`).
 */
export async function setRetainerPauseRange({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
  startYm,
  endYm,
  paused = true,
  reason = "",
  unlockClosedMonths = false,
  bookingOptions = null,
}) {
  const sYm = String(startYm || "").trim();
  const eYm = String(endYm || startYm || "").trim();
  const yms = ymSpanList(sYm, eYm, { maxMonths: 120 });
  if (yms.length === 0) throw new Error("Please select a valid month range.");

  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  if (state.isLegacyVar) throw new Error("Please consolidate this legacy variable retainer before pausing months.");

  const allowUnlock = Boolean(unlockClosedMonths && canUnlockClosedMonths_(sessionUser));
  if (state.reconciledThroughYm && yms.some((ym) => ymCompare(ym, state.reconciledThroughYm) <= 0) && !allowUnlock) {
    throw new Error(`One or more months in this range are closed (reconciled through ${state.reconciledThroughYm}).`);
  }

  if (paused) {
    const existingByYm = new Map(state.existingPeriods.map((p) => [String(p.period_ym || "").trim(), p]));
    for (const ym of yms) {
      const ep = existingByYm.get(ym);
      if (!ep?.id) continue;
      const hasReal = state.invoices.some((i) => i.retainer_period_id === ep.id && isRealInvoiceRow_(i));
      if (hasReal) throw new Error(`Month ${ym} already has a real invoice recorded and cannot be paused.`);
    }
  }

  const pauseOverrides = new Map();
  for (const ym of yms) pauseOverrides.set(ym, { paused: Boolean(paused), reason: String(sanitizeFormulaInput(String(reason || "").trim().slice(0, 200))) });

  const beforeBookingSnap = String(state.jobRow.tab_type || "").toLowerCase() === "confirmed"
    ? await captureJobBookingSnapshot(supabase, sbCtx.clientId, state.jobRow.id, {
        tenantKeyInfo: state.tki || {},
        preloadedJob: state.jobRow,
        preloadedPeriods: state.existingPeriods,
        preloadedTiers: state.rawTiers,
        preloadedSeries: state.seriesRow,
      }).catch(() => null)
    : null;
  const compiled = await materializeCompiledSchedule_(supabase, sbCtx, state, state.rawTiers, {
    pauseOverrides,
    forceUnifiedAnchor: true,
  });
  let bookingAdjustment = null;
  if (beforeBookingSnap) {
    const bAdj = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeBookingSnap,
      afterJobId: state.jobRow.id,
      tenantKeyInfo: state.tki || {},
      sessionUser,
      sourceOrigin: "retainer_lifecycle",
      bookingOptions,
      editContext: { kind: "pause" },
    }).catch(() => null);
    bookingAdjustment = bAdj?.adjustment || null;
  }
  return {
    success: true,
    schemaReady: state.status.schemaReady,
    compiled,
    bookingAdjustment,
    message: paused ? "Retainer months paused." : "Retainer months resumed.",
  };
}

/**
 * Sets or resets a single month's revenue/direct-cost override without splitting the retainer job.
 */
export async function setRetainerPeriodOverride({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
  periodYm,
  monthlyRevenue = null,
  monthlyDirectCosts = null,
  resetToTier = false,
  notes = "",
  unlockClosedMonths = false,
  bookingOptions = null,
}) {
  const ym = String(periodYm || "").trim();
  if (!YM_RE.test(ym)) throw new Error("Please select a valid month (YYYY-MM).");

  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  if (state.isLegacyVar) throw new Error("Please consolidate this legacy variable retainer before overriding months.");

  const allowUnlock = Boolean(unlockClosedMonths && canUnlockClosedMonths_(sessionUser));
  if (state.reconciledThroughYm && ymCompare(ym, state.reconciledThroughYm) <= 0 && !allowUnlock) {
    throw new Error(`Month ${ym} is closed (reconciled through ${state.reconciledThroughYm}).`);
  }

  let validatedRev = null;
  if (monthlyRevenue !== null && monthlyRevenue !== undefined && monthlyRevenue !== "") {
    const n = Number(monthlyRevenue);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error("Monthly revenue must be a finite non-negative number.");
    }
    validatedRev = ROUND2(n);
  }
  let validatedDc = null;
  if (monthlyDirectCosts !== null && monthlyDirectCosts !== undefined && monthlyDirectCosts !== "") {
    const n = Number(monthlyDirectCosts);
    if (!Number.isFinite(n) || n < 0) {
      throw new Error("Monthly direct costs must be a finite non-negative number.");
    }
    validatedDc = ROUND2(n);
  }

  const periodOverrides = new Map([
    [
      ym,
      {
        resetToTier: Boolean(resetToTier),
        monthlyRevenue: validatedRev,
        monthlyDirectCosts: validatedDc,
        notes: String(sanitizeFormulaInput(String(notes || "").trim().slice(0, 240))),
      },
    ],
  ]);

  const beforeBookingSnap = String(state.jobRow.tab_type || "").toLowerCase() === "confirmed"
    ? await captureJobBookingSnapshot(supabase, sbCtx.clientId, state.jobRow.id, {
        tenantKeyInfo: state.tki || {},
        preloadedJob: state.jobRow,
        preloadedPeriods: state.existingPeriods,
        preloadedTiers: state.rawTiers,
        preloadedSeries: state.seriesRow,
      }).catch(() => null)
    : null;
  const compiled = await materializeCompiledSchedule_(supabase, sbCtx, state, state.rawTiers, {
    periodOverrides,
    forceUnifiedAnchor: true,
  });
  let bookingAdjustment = null;
  if (beforeBookingSnap) {
    const bAdj = await reconcileJobBookingAfterMutation({
      supabase,
      sbCtx,
      beforeSnapshot: beforeBookingSnap,
      afterJobId: state.jobRow.id,
      tenantKeyInfo: state.tki || {},
      sessionUser,
      sourceOrigin: "retainer_lifecycle",
      bookingOptions,
      editContext: { kind: "override" },
    }).catch(() => null);
    bookingAdjustment = bAdj?.adjustment || null;
  }
  return {
    success: true,
    schemaReady: state.status.schemaReady,
    compiled,
    bookingAdjustment,
    message: resetToTier ? "Month reset to contract tier." : "Month override saved.",
  };
}

/**
 * Seeds or mirrors `pulse_retainer_rate_tiers` onto a newly confirmed retainer job
 * after `confirmPortalJobDirect` promotes a Pipeline retainer.
 */
export async function syncConfirmedRetainerLifecycleAfterPromotion({
  supabase,
  sbCtx,
  pipelineJob,
  confirmedJobId,
  confirmedSeriesId,
  sessionUser = null,
}) {
  if (!supabase || !sbCtx?.clientId || !confirmedJobId || !confirmedSeriesId) return;
  const status = await checkRetainerLifecycleSchemaStatus({ supabase }).catch(() => ({
    schemaReady: false,
    rateTiersTableReady: false,
    periodColsReady: false,
  }));
  const [{ data: confJob }, { data: confSer }, { data: confPeriods }] = await Promise.all([
    supabase.from("pulse_jobs").select("*").eq("client_id", sbCtx.clientId).eq("id", confirmedJobId).maybeSingle(),
    supabase.from("pulse_retainer_series").select("*").eq("client_id", sbCtx.clientId).eq("id", confirmedSeriesId).maybeSingle(),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_retainer_periods")
        .select("*")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", confirmedJobId)
        .order("period_index", { ascending: true })
        .range(from, to)
    ),
  ]);
  if (!confJob || !confSer) return;

  let sourceTiers = [];
  if (pipelineJob?.retainer_series_id) {
    const { data: pipeSer } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", sbCtx.clientId)
      .eq("id", pipelineJob.retainer_series_id)
      .maybeSingle();
    if (pipeSer) sourceTiers = await readSeriesRateTiers_(supabase, sbCtx.clientId, pipeSer, status);
  }
  const normalized = normalizeRateTiers(sourceTiers, confSer, confJob);
  if (status.rateTiersTableReady && normalized.length > 0) {
    const tierPayloads = normalized.map((t) => ({
      client_id: sbCtx.clientId,
      client_name: sbCtx.clientName || confJob.client_name || "",
      retainer_series_id: confirmedSeriesId,
      effective_from_ym: t.effectiveFromYm,
      effective_to_ym: t.effectiveToYm || null,
      monthly_revenue: t.monthlyRevenue,
      monthly_direct_costs: t.monthlyDirectCosts,
      billing_interval_months: t.billingIntervalMonths,
      billing_timing: t.billingTiming,
      invoice_send_day: t.invoiceSendDay,
      tier_status: t.tierStatus,
      product_line: t.productLine || String(confJob.product_line || ""),
      change_reason: t.changeReason || "Promoted from pipeline",
      created_by: String(sessionUser?.email || ""),
    }));
    const { data: upTiers, error: tErr } = await supabase
      .from("pulse_retainer_rate_tiers")
      .upsert(tierPayloads, { onConflict: "client_id,retainer_series_id,effective_from_ym" })
      .select("id, effective_from_ym, effective_to_ym");
    if (!tErr && Array.isArray(upTiers) && upTiers.length > 0 && status.periodColsReady && Array.isArray(confPeriods) && confPeriods.length > 0) {
      for (const p of confPeriods) {
        const ym = String(p.period_ym || "").trim();
        const match = upTiers.find((ut) => ym >= ut.effective_from_ym && (!ut.effective_to_ym || ym <= ut.effective_to_ym)) || upTiers[0];
        if (match?.id && p.id) {
          const { error: pTierErr } = await supabase
            .from("pulse_retainer_periods")
            .update({ rate_tier_id: match.id })
            .eq("client_id", sbCtx.clientId)
            .eq("id", p.id);
          if (pTierErr) throw new Error(`Failed linking promoted period rate tier: ${pTierErr.message}`);
        }
      }
    }
  }
}

/**
 * One-click Pipeline -> Confirmed retainer promotion preserving custom rate tiers,
 * pause periods, commissions, notes, and CRM stage overrides.
 */
export async function promotePipelineRetainerToConfirmed({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  crmOverride = false,
  crmOverrideNote = "",
}) {
  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId });
  if (String(state.jobRow.tab_type || "").toLowerCase() !== "pipeline") {
    throw new Error("Only pipeline retainers can be promoted to confirmed.");
  }

  const isAdmin = Boolean(!sessionUser?.isReadOnly && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
  const canOverrideCrm = Boolean(isAdmin || sessionUser?.role === "ClientManager");

  const { confirmPortalJobDirect } = await import("./relationalPortalJobsService.js");
  const res = await confirmPortalJobDirect({
    clientSheetId: sbCtx.clientSheetId || clientSheetId,
    clientName: sbCtx.clientName,
    jobUuid: state.jobRow.id,
    isAdmin,
    canOverrideCrm,
    crmOverride: Boolean(crmOverride),
    crmOverrideNote: String(crmOverrideNote || "").slice(0, 300),
    userEmail: String(sessionUser?.email || ""),
    userRole: String(sessionUser?.role || ""),
  });
  if (!res?.handled || !("success" in res) || !res.success) {
    const errMsg = res && "error" in res && res.error ? String(res.error) : "Failed to promote pipeline retainer.";
    throw new Error(errMsg);
  }

  const confirmedJobId = "confirmedJobUuid" in res && res.confirmedJobUuid ? String(res.confirmedJobUuid) : null;

  return {
    success: true,
    confirmedJobUuid: confirmedJobId,
    message: "Pipeline retainer promoted to confirmed.",
  };
}

/**
 * Consolidates a legacy multi-row `[VarRetainer]` series onto its earliest anchor
 * `pulse_jobs` row in place, migrating invoices/expenses/commissions and upgrading
 * `pulse_retainer_series.series_type` to `"unified"`.
 */
export async function consolidateLegacyVariableRetainerInPlace({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
}) {
  const { supabase, sbCtx } = await resolveContext_(clientId, clientSheetId, clientName);
  const state = await loadRetainerState_(supabase, sbCtx, { jobId, retainerSeriesId });
  const { jobRow, seriesRow, siblingVarJobs = [] } = state;

  const sortedSibs = (Array.isArray(siblingVarJobs) && siblingVarJobs.length > 0 ? [...siblingVarJobs] : [jobRow]).sort(
    (a, b) => {
      const da = parseJobDateToYmdParts(a?.start_date)?.ymd || String(a?.start_date || "");
      const db = parseJobDateToYmdParts(b?.start_date)?.ymd || String(b?.start_date || "");
      if (da !== db) return da.localeCompare(db);
      const ra = Number(a?.sheet_row_num) > 0 ? Number(a.sheet_row_num) : 999999;
      const rb = Number(b?.sheet_row_num) > 0 ? Number(b.sheet_row_num) : 999999;
      return ra - rb;
    }
  );
  const anchorJob = sortedSibs[0];
  const lastSib = sortedSibs[sortedSibs.length - 1];
  const redundantIds = sortedSibs.slice(1).map((j) => j.id).filter(Boolean);

  // Bug 1 fix: capture combined bookings baseline and full contract end_date/no_end_date BEFORE deleting siblings
  const consolidatedEndDate = String(
    seriesRow.no_end_date
      ? NO_END_DATE_SHEET_VALUE
      : (seriesRow.end_date || lastSib?.end_date || anchorJob.end_date || "")
  ).trim();
  const consolidatedNoEnd = Boolean(
    seriesRow.no_end_date || isNoEndDateSentinel(consolidatedEndDate)
  );
  const combinedBookedRev = ROUND2(sortedSibs.reduce((s, r) => s + (Number(r?.revenue) || 0), 0));
  const combinedBookedInc = ROUND2(sortedSibs.reduce((s, r) => s + ((Number(r?.revenue) || 0) - (Number(r?.direct_costs) || 0)), 0));
  const combinedBookedMonths = sortedSibs.length;

  const sibYmById = new Map();
  const legacyPeriodOverrides = new Map();
  const baseRevRef = ROUND2(Number(seriesRow.base_revenue) || 0);
  const baseDcRef = ROUND2(Number(seriesRow.base_direct_costs) || 0);
  const basePlRef = String(seriesRow.product_line || "").trim();
  for (const sib of sortedSibs) {
    if (!sib?.id) continue;
    const ym = parseJobDateToYmdParts(sib.start_date)?.ym || String(sib.retainer_period_ym || "").trim();
    if (!/^\d{4}-\d{2}$/.test(ym)) continue;
    sibYmById.set(sib.id, ym);
    const sibRev = ROUND2(Number(sib.revenue) || 0);
    const sibDc = ROUND2(Number(sib.direct_costs) || 0);
    const sibPl = String(sib.product_line || "").trim();
    if (
      Math.abs(sibRev - baseRevRef) > 0.005 ||
      Math.abs(sibDc - baseDcRef) > 0.005 ||
      (sibPl && sibPl !== basePlRef)
    ) {
      legacyPeriodOverrides.set(ym, {
        resetToTier: false,
        monthlyRevenue: sibRev,
        monthlyDirectCosts: sibDc,
        ...(sibPl && sibPl !== basePlRef ? { productLine: sibPl } : {}),
      });
    }
  }
  const preMigInvYmById = new Map();
  const preMigExpYmById = new Map();
  if (redundantIds.length > 0) {
    const allSibIds = sortedSibs.map((s) => s.id).filter(Boolean);
    const loadPagedChildren_ = async (tableName, selectCols) => {
      const rows = [];
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from(tableName)
          .select(selectCols)
          .eq("client_id", sbCtx.clientId)
          .in("job_id", allSibIds)
          .order("id", { ascending: true })
          .range(from, from + PAGE - 1);
        if (error) throw new Error(`Failed loading ${tableName}: ${error.message}`);
        if (Array.isArray(data) && data.length > 0) rows.push(...data);
        if (!Array.isArray(data) || data.length < PAGE) break;
      }
      return rows;
    };
    const [preInvs, preExps] = await Promise.all([
      loadPagedChildren_("pulse_job_invoices", "id, job_id, is_placeholder, send_date"),
      loadPagedChildren_("pulse_job_expenses", "id, job_id, is_placeholder, received_date"),
    ]);
    for (const r of preInvs || []) {
      const ym = sibYmById.get(r.job_id) || parseJobDateToYmdParts(r.send_date)?.ym || "";
      if (r?.id && ym) preMigInvYmById.set(r.id, ym);
    }
    for (const r of preExps || []) {
      const ym = sibYmById.get(r.job_id) || parseJobDateToYmdParts(r.received_date)?.ym || "";
      if (r?.id && ym) preMigExpYmById.set(r.id, ym);
    }
    // Remove legacy unlinked placeholders before migrating real children onto anchorJob
    const [{ error: delPreInvErr }, { error: delPreExpErr }] = await Promise.all([
      supabase.from("pulse_job_invoices").delete().eq("client_id", sbCtx.clientId).eq("is_placeholder", true).in("job_id", allSibIds),
      supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).eq("is_placeholder", true).in("job_id", allSibIds),
    ]);
    if (delPreInvErr) throw new Error(`Failed removing placeholder invoices: ${delPreInvErr.message}`);
    if (delPreExpErr) throw new Error(`Failed removing placeholder expenses: ${delPreExpErr.message}`);
    for (const [tableName, fkCol] of [
      ["pulse_job_invoices", "job_id"],
      ["pulse_job_expenses", "job_id"],
      ["pulse_job_commissions", "job_id"],
      ["pulse_notes", "job_id"],
      ["crm_deals_raw", "matched_job_id"],
      ["pulse_crm_overrides", "job_id"],
      ["pulse_booking_adjustments", "job_id"],
    ]) {
      const { error: migErr } = await supabase
        .from(tableName)
        .update({ [fkCol]: anchorJob.id })
        .eq("client_id", sbCtx.clientId)
        .in(fkCol, redundantIds);
      if (migErr && migErr.code !== "42P01" && migErr.code !== "PGRST205") {
        throw new Error(`Failed migrating ${tableName}: ${migErr.message}`);
      }
    }
    const { error: delErr } = await supabase
      .from("pulse_jobs")
      .delete()
      .eq("client_id", sbCtx.clientId)
      .in("id", redundantIds);
    if (delErr) throw new Error(`Failed removing redundant variable retainer rows: ${delErr.message}`);
  }

  const nextSeriesMeta = {
    ...(seriesRow.metadata && typeof seriesRow.metadata === "object" ? seriesRow.metadata : {}),
    retainerFlavor: "variable",
    consolidatedAt: new Date().toISOString(),
    consolidatedBy: String(sessionUser?.email || ""),
  };
  const { error: serErr } = await supabase
    .from("pulse_retainer_series")
    .update({ series_type: "unified", metadata: nextSeriesMeta })
    .eq("client_id", sbCtx.clientId)
    .eq("id", seriesRow.id);
  if (serErr) throw new Error(`Failed upgrading retainer series: ${serErr.message}`);

  const { error: jobErr } = await supabase
    .from("pulse_jobs")
    .update({
      uneven_split: "",
      retainer_series_id: seriesRow.id,
      end_date: consolidatedEndDate || anchorJob.end_date,
      no_end_date: consolidatedNoEnd,
      updated_at: new Date().toISOString(),
    })
    .eq("client_id", sbCtx.clientId)
    .eq("id", anchorJob.id);
  if (jobErr) throw new Error(`Failed updating anchor retainer job: ${jobErr.message}`);

  // Refresh state & materialize unified schedule
  const freshState = await loadRetainerState_(supabase, sbCtx, { jobId: anchorJob.id, retainerSeriesId: seriesRow.id });
  const compiled = await materializeCompiledSchedule_(supabase, sbCtx, freshState, freshState.rawTiers, {
    ...(legacyPeriodOverrides.size > 0 ? { periodOverrides: legacyPeriodOverrides } : {}),
    forceUnifiedAnchor: true,
  });
  // Bind migrated real invoices/expenses to their matching compiled period_id & row_offset, then re-reconcile placeholders
  const { data: postPeriods } = await supabase
    .from("pulse_retainer_periods")
    .select("id, period_ym, period_index")
    .eq("client_id", sbCtx.clientId)
    .eq("job_id", anchorJob.id);
  const pByYm = new Map((postPeriods || []).map((p) => [String(p.period_ym || "").trim(), p]));
  let reboundAny = false;
  const invSlotCounts = new Map();
  for (const [invId, ym] of preMigInvYmById.entries()) {
    const p = pByYm.get(ym);
    if (!p) continue;
    const slotIdx = invSlotCounts.get(ym) || 0;
    invSlotCounts.set(ym, slotIdx + 1);
    const { error: bindErr } = await supabase
      .from("pulse_job_invoices")
      .update({ retainer_period_id: p.id, row_offset: Number(p.period_index) + 1, slot_index: slotIdx, slot_order: slotIdx })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", anchorJob.id)
      .eq("id", invId);
    if (!bindErr) reboundAny = true;
  }
  const expSlotCounts = new Map();
  for (const [expId, ym] of preMigExpYmById.entries()) {
    const p = pByYm.get(ym);
    if (!p) continue;
    const slotIdx = expSlotCounts.get(ym) || 0;
    expSlotCounts.set(ym, slotIdx + 1);
    const { error: bindErr } = await supabase
      .from("pulse_job_expenses")
      .update({ retainer_period_id: p.id, row_offset: Number(p.period_index) + 1, slot_index: slotIdx, slot_order: slotIdx })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", anchorJob.id)
      .eq("id", expId);
    if (!bindErr) reboundAny = true;
  }
  if (reboundAny) {
    const reboundState = await loadRetainerState_(supabase, sbCtx, { jobId: anchorJob.id, retainerSeriesId: seriesRow.id });
    await materializeCompiledSchedule_(supabase, sbCtx, reboundState, reboundState.rawTiers, {
      ...(legacyPeriodOverrides.size > 0 ? { periodOverrides: legacyPeriodOverrides } : {}),
      forceUnifiedAnchor: true,
    });
  }

  if (String(anchorJob.tab_type || "").toLowerCase() === "confirmed" && combinedBookedMonths > 0) {
    await initializeConfirmedJobBookingsBaseline({
      supabase,
      sbCtx,
      jobId: anchorJob.id,
      tenantKeyInfo: freshState.tki || {},
      forceOverwrite: true,
      overrideBaseline: {
        revenue: combinedBookedRev,
        income: combinedBookedInc,
        months: combinedBookedMonths,
      },
    }).catch(() => {});
  }

  await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});

  return {
    success: true,
    schemaReady: freshState.status.schemaReady,
    isLegacyVariableRetainer: false,
    anchorJobUuid: anchorJob.id,
    mergedRowsCount: redundantIds.length,
    compiled,
    message: redundantIds.length > 0
      ? `Consolidated ${redundantIds.length + 1} monthly rows into a unified retainer schedule.`
      : "Upgraded retainer to unified schedule.",
  };
}
