// @ts-check
/**
 * ============================================================================
 * UNIFIED RETAINER CONSOLIDATION HELPER
 * (`services/unifiedRetainerConsolidationHelper.js`)
 * ============================================================================
 * Extracted from `services/unifiedRetainerService.js` to keep module size
 * well under the ratchet ceiling. Consolidates a legacy multi-row
 * `[VarRetainer]` series onto its earliest anchor `pulse_jobs` row in place.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17).
 * ============================================================================
 */

import { markClientRelationalInputsDirty } from "./calcEngine/pureRelationalCalcEngine.js";
import { initializeConfirmedJobBookingsBaseline } from "./bookingAdjustmentsService.js";
import { parseJobDateToYmdParts } from "../utils/jobRecognitionScheduleEngine.js";
import { isNoEndDateSentinel, NO_END_DATE_SHEET_VALUE } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/unifiedRetainerConsolidationHelper.js must never run in browser code."
  );
}

const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

/**
 * Consolidates a legacy multi-row `[VarRetainer]` series onto its earliest anchor
 * `pulse_jobs` row in place, migrating invoices/expenses/commissions and upgrading
 * `pulse_retainer_series.series_type` to `"unified"`.
 */
export async function consolidateLegacyVariableRetainerInPlaceImpl({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId = "",
  retainerSeriesId = "",
  resolveContext_,
  loadRetainerState_,
  materializeCompiledSchedule_,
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

  // Capture combined bookings baseline and full contract end_date/no_end_date BEFORE deleting siblings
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
