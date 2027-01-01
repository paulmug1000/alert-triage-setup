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
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { classifyInvoiceEntityTier, classifyExpenseEntityTier } from "./domain/jobItemsDomainService.js";
import { isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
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
 * `pulse_retainer_series.series_type` to `"fixed"` (with `metadata.retainerFlavor = "variable"`).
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
  return await withDeferredClientCommit(sbCtx, async () => {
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
  const isWave10 = isWave10DirectCostsV2Active(state?.tki);
  const combinedBookedRev = ROUND2(sortedSibs.reduce((s, r) => s + (Number(r?.revenue) || 0), 0));
  const combinedBookedInc = ROUND2(sortedSibs.reduce((s, r) => s + ((Number(r?.revenue) || 0) - (isWave10 ? (Number(r?.jc_external_costs) || 0) : (Number(r?.direct_costs) || 0))), 0));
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
      loadPagedChildren_("pulse_job_invoices", "id, job_id, is_placeholder, invoice_ref, status, send_date"),
      loadPagedChildren_("pulse_job_expenses", "id, job_id, is_placeholder, external_app_id, description, status, received_date"),
    ]);
    const autoInvIds = [];
    const autoExpIds = [];
    for (const r of preInvs || []) {
      const invCls = classifyInvoiceEntityTier(r, true);
      const isAutoPh = Boolean(invCls.isAuto || /^PLACE-INV/i.test(String(r?.invoice_ref || "").trim()));
      if (isAutoPh) {
        if (r?.id) autoInvIds.push(r.id);
        continue;
      }
      const ym = sibYmById.get(r.job_id) || parseJobDateToYmdParts(r.send_date)?.ym || "";
      if (r?.id && ym) preMigInvYmById.set(r.id, ym);
    }
    for (const r of preExps || []) {
      const expCls = classifyExpenseEntityTier(r);
      const isAutoPh = Boolean(expCls.isAuto || /^PLACE-EXP/i.test(String(r?.external_app_id || "").trim()));
      if (isAutoPh) {
        if (r?.id) autoExpIds.push(r.id);
        continue;
      }
      const ym = sibYmById.get(r.job_id) || parseJobDateToYmdParts(r.received_date)?.ym || "";
      if (r?.id && ym) preMigExpYmById.set(r.id, ym);
    }
    // Remove ONLY auto-generated placeholders; preserve user-created manual placeholders
    for (let i = 0; i < autoInvIds.length; i += 200) {
      const { error: delPreInvErr } = await supabase
        .from("pulse_job_invoices")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", autoInvIds.slice(i, i + 200));
      if (delPreInvErr) throw new Error(`Failed removing auto placeholder invoices: ${delPreInvErr.message}`);
    }
    for (let i = 0; i < autoExpIds.length; i += 200) {
      const { error: delPreExpErr } = await supabase
        .from("pulse_job_expenses")
        .delete()
        .eq("client_id", sbCtx.clientId)
        .in("id", autoExpIds.slice(i, i + 200));
      if (delPreExpErr) throw new Error(`Failed removing auto placeholder expenses: ${delPreExpErr.message}`);
    }
    for (const [tableName, fkCol] of [
      ["pulse_job_invoices", "job_id"],
      ["pulse_job_expenses", "job_id"],
      ["pulse_job_commissions", "job_id"],
      ["pulse_job_commission_instalments", "job_id"],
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
    // Repoint pulse_job_recognition_schedules skipping (client_id, anchorJob.id, period_ym) conflicts
    let recScheduleTableAvailable = true;
    const loadPagedRecognition_ = async (jobIdsList, selectCols) => {
      const rows = [];
      const PAGE = 1000;
      for (let from = 0; ; from += PAGE) {
        const { data, error } = await supabase
          .from("pulse_job_recognition_schedules")
          .select(selectCols)
          .eq("client_id", sbCtx.clientId)
          .in("job_id", jobIdsList)
          .order("id", { ascending: true })
          .range(from, from + PAGE - 1);
        if (error) {
          if (error.code === "42P01" || error.code === "PGRST205") {
            recScheduleTableAvailable = false;
            return [];
          }
          console.warn("[unifiedRetainerConsolidationHelper] recognition schedule lookup warning:", error.message);
          recScheduleTableAvailable = false;
          return [];
        }
        if (Array.isArray(data) && data.length > 0) rows.push(...data);
        if (!Array.isArray(data) || data.length < PAGE) break;
      }
      return rows;
    };
    const anchorRecRows = await loadPagedRecognition_([anchorJob.id], "id, period_ym");
    if (recScheduleTableAvailable) {
      const usedYms = new Set((anchorRecRows || []).map((r) => String(r?.period_ym || "").trim()).filter(Boolean));
      const redRecRows = await loadPagedRecognition_(redundantIds, "id, period_ym");
      if (recScheduleTableAvailable && Array.isArray(redRecRows) && redRecRows.length > 0) {
        const recDeleteIds = [];
        const recMoveIds = [];
        for (const rr of redRecRows) {
          const ymKey = String(rr?.period_ym || "").trim();
          if (!rr?.id) continue;
          if (!ymKey || usedYms.has(ymKey)) {
            recDeleteIds.push(rr.id);
          } else {
            usedYms.add(ymKey);
            recMoveIds.push(rr.id);
          }
        }
        for (let i = 0; i < recDeleteIds.length; i += 200) {
          const { error: dErr } = await supabase
            .from("pulse_job_recognition_schedules")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .in("id", recDeleteIds.slice(i, i + 200));
          if (dErr && dErr.code !== "42P01" && dErr.code !== "PGRST205") {
            console.warn("[unifiedRetainerConsolidationHelper] recognition schedule conflict cleanup warning:", dErr.message);
          }
        }
        for (let i = 0; i < recMoveIds.length; i += 200) {
          const { error: mErr } = await supabase
            .from("pulse_job_recognition_schedules")
            .update({ job_id: anchorJob.id })
            .eq("client_id", sbCtx.clientId)
            .in("id", recMoveIds.slice(i, i + 200));
          if (mErr && mErr.code !== "42P01" && mErr.code !== "PGRST205") {
            console.warn("[unifiedRetainerConsolidationHelper] recognition schedule migration warning:", mErr.message);
          }
        }
      }
    }
    // Repoint pulse_alerts (job_id / secondary_job_id) tolerating missing table/columns
    for (const alertCol of ["job_id", "secondary_job_id"]) {
      const { error: alErr } = await supabase
        .from("pulse_alerts")
        .update({ [alertCol]: anchorJob.id })
        .eq("client_id", sbCtx.clientId)
        .in(alertCol, redundantIds);
      if (alErr && !["42P01", "42703", "PGRST205", "PGRST204"].includes(String(alErr.code || ""))) {
        console.warn(`[unifiedRetainerConsolidationHelper] pulse_alerts.${alertCol} migration warning:`, alErr.message);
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
    .update({ series_type: "fixed", metadata: nextSeriesMeta })
    .eq("client_id", sbCtx.clientId)
    .eq("id", seriesRow.id);
  if (serErr) throw new Error(`Failed upgrading retainer series: ${serErr.message}`);

  const nextAnchorRawScalars =
    anchorJob.raw_scalars && typeof anchorJob.raw_scalars === "object" ? { ...anchorJob.raw_scalars } : {};
  const nextAnchorCustomFormulas =
    anchorJob.custom_formulas && typeof anchorJob.custom_formulas === "object" ? { ...anchorJob.custom_formulas } : {};
  const nextAnchorFieldFormulas =
    anchorJob.field_formulas && typeof anchorJob.field_formulas === "object" ? { ...anchorJob.field_formulas } : {};
  const resolvedAnchorJobName = seriesRow.series_name || anchorJob.job_name;
  const resolvedAnchorEndDate = consolidatedEndDate || anchorJob.end_date;
  delete nextAnchorRawScalars["30"];
  delete nextAnchorCustomFormulas["30"];
  delete nextAnchorFieldFormulas.uneven_split;
  if (resolvedAnchorJobName !== undefined) nextAnchorRawScalars["1"] = resolvedAnchorJobName;
  if (resolvedAnchorEndDate !== undefined) nextAnchorRawScalars["38"] = resolvedAnchorEndDate;

  const { error: jobErr } = await supabase
    .from("pulse_jobs")
    .update({
      job_name: resolvedAnchorJobName,
      uneven_split: "",
      retainer_series_id: seriesRow.id,
      end_date: resolvedAnchorEndDate,
      no_end_date: consolidatedNoEnd,
      raw_scalars: nextAnchorRawScalars,
      custom_formulas: nextAnchorCustomFormulas,
      field_formulas: nextAnchorFieldFormulas,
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
    const rawOrder = invSlotCounts.get(ym) || 0;
    invSlotCounts.set(ym, rawOrder + 1);
    const slotIdx = rawOrder;
    const rowOff = Number(p.period_index) + 1;
    const { error: bindErr } = await supabase
      .from("pulse_job_invoices")
      .update({ retainer_period_id: p.id, row_offset: rowOff, slot_index: slotIdx, slot_order: rawOrder })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", anchorJob.id)
      .eq("id", invId);
    if (bindErr) {
      console.warn(`[unifiedRetainerConsolidationHelper] Failed rebinding invoice ${invId} to period ${ym}:`, bindErr.message);
    } else {
      reboundAny = true;
    }
  }
  const expSlotCounts = new Map();
  for (const [expId, ym] of preMigExpYmById.entries()) {
    const p = pByYm.get(ym);
    if (!p) continue;
    const rawOrder = expSlotCounts.get(ym) || 0;
    expSlotCounts.set(ym, rawOrder + 1);
    const slotIdx = rawOrder;
    const rowOff = Number(p.period_index) + 1;
    const { error: bindErr } = await supabase
      .from("pulse_job_expenses")
      .update({ retainer_period_id: p.id, row_offset: rowOff, slot_index: slotIdx, slot_order: rawOrder })
      .eq("client_id", sbCtx.clientId)
      .eq("job_id", anchorJob.id)
      .eq("id", expId);
    if (bindErr) {
      console.warn(`[unifiedRetainerConsolidationHelper] Failed rebinding expense ${expId} to period ${ym}:`, bindErr.message);
    } else {
      reboundAny = true;
    }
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
  });
}
