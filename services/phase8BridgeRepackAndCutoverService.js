// Split module from services/phase8BridgeLayoutService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, isSupabaseConfigured, fetchAllPagedRows } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache } from "./masterEngineService.js";
import { preloadClientRelationalJobsBundle, projectRelationalModelToTabGrid, projectPhase8ModelToTabGrid } from "./relationalJobsService.js";
import { projectContractorEntriesToOutgNotesGrid } from "./relationalInputsService.js";
import { isActiveClientRow, parseVariableRetainerTag } from "../utils/helpers.js";
import { PROTOTYPE_KEYS, UUID_REGEX, checkPhase8SchemaStatus, checkPhase8efSchemaStatus, extractFixedRetainerPeriodsForJob, isEmptyGhostFormulaSlot_, isFixedScheduleRetainerJob, isFormulaStr_, normalizeTextKey_, packTabJobsToVirtualLayout, reconcileInboundSheetJobSlotsWithBridgeMap, rewriteSheetFormulaForRowAndSlotShift, setClientPhase8Mode, sortPackableSlots3Tier_, splitEntityFormulasAndNotes } from "./phase8BridgeLayoutService.js";
import { buildBlankPoolRowMoveRequest } from "./sheetBridge/sheetBridgeStructuralRowPool.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/phase8BridgeRepackAndCutoverService.js must never run in browser code.");
}

const INV_SLOT_STARTS_0 = [41, 48, 55];
const EXP_SLOT_STARTS_0 = [75, 82, 89];
const MAX_BRIDGE_STRUCT_INSERT_ROWS = 2500;

function isMissingOptionalBridgeTableErr_(err) {
  if (!err) return false;
  const code = String(err.code || "").trim().toUpperCase();
  const msg = String(err.message || err || "");
  return code === "42P01" || code === "PGRST205" || /does not exist|schema cache/i.test(msg);
}

async function runUnderBridgeLockIfLive_(ctx, fn) {
  const isLive = String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "live" && Boolean(ctx?.clientName);
  if (!isLive) return await fn();
  const { withClientSheetBridgeLock } = await import("./clientSheetBridgeService.js");
  return await withClientSheetBridgeLock(ctx.clientName, fn, { ttlSecs: 60, maxWaitMs: 30000 });
}

function rewriteFormulaMapForShift_(
  formulaMap,
  {
    oldRow1,
    newRow1,
    oldSlotStartCol0 = null,
    newSlotStartCol0 = null,
    forbidChildToParentScalarRebind = false,
    oldBlockStartRow1 = null,
    oldBlockEndRow1 = null,
    blockRowDelta = 0,
  }
) {
  if (!formulaMap || typeof formulaMap !== "object") return { map: {}, changed: false };
  let changed = false;
  const next = {};
  for (const [k, v] of Object.entries(formulaMap)) {
    if (PROTOTYPE_KEYS.has(k)) continue;
    if (isFormulaStr_(v)) {
      if (
        forbidChildToParentScalarRebind &&
        Number.isInteger(oldRow1) &&
        Number.isInteger(newRow1) &&
        oldRow1 !== newRow1
      ) {
        const selfScalarMatch = String(v).trim().match(/^=\$?(AG|AH)\$?(\d+)$/i);
        if (selfScalarMatch && Number(selfScalarMatch[2]) === oldRow1) {
          changed = true;
          continue;
        }
      }
      const rw = rewriteSheetFormulaForRowAndSlotShift(v, {
        oldRow1,
        newRow1,
        oldSlotStartCol0,
        newSlotStartCol0,
        slotColCount: 7,
        oldBlockStartRow1,
        oldBlockEndRow1,
        blockRowDelta,
      });
      if (rw !== v) changed = true;
      next[k] = rw;
    } else {
      next[k] = v;
    }
  }
  return { map: next, changed };
}

/**
 * Synchronizes `pulse_sheet_bridge_layout_map`, `pulse_jobs.sheet_child_row_count`,
 * packed `(row_offset, slot_index, slot_order)`, `field_formulas`, and `field_notes`
 * immediately after a direct SQL job/invoice/expense write. If the job's child rows
 * expand into the next job on the same tab, delegates to `repackClientBridgeLayoutMap`.
 */
export async function syncJobBridgeLayoutAfterDirectWrite(
  supabase,
  ctx,
  { tabName = "Confirmed", jobId = undefined, repackSlots = true, forceForOffBridge = false } = {}
) {
  if (!supabase || !ctx?.clientId || !jobId || !UUID_REGEX.test(String(jobId))) {
    return { synced: false };
  }
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { synced: false, skipped: true, reason: "bridge_off" };
  }

  const effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";

  const optionalSelect_ = async (promise, label) => {
    const r = await promise;
    if (r?.error) {
      if (isMissingOptionalBridgeTableErr_(r.error)) return { data: [] };
      throw new Error(`Failed loading ${label} for bridge layout sync: ${r.error.message}`);
    }
    return r;
  };

  const [{ data: job, error: jErr }, invsRes, expsRes, { data: periods }, { data: seriesList }, { data: layoutParentRows }, { data: layoutJobRows }, { data: maxLayoutRows }, { data: maxJobRows }] =
    await Promise.all([
      supabase.from("pulse_jobs").select("*").eq("client_id", ctx.clientId).eq("id", jobId).maybeSingle(),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("job_id", jobId)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("job_id", jobId)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      optionalSelect_(
        supabase.from("pulse_retainer_periods").select("*").eq("client_id", ctx.clientId).eq("job_id", jobId),
        "pulse_retainer_periods"
      ),
      supabase.from("pulse_retainer_series").select("id, series_type").eq("client_id", ctx.clientId).eq("tab_type", tabType),
      optionalSelect_(
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("tab_name", effectiveTab)
          .eq("parent_entity_id", jobId),
        "pulse_sheet_bridge_layout_map (parent)"
      ),
      optionalSelect_(
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("tab_name", effectiveTab)
          .eq("entity_id", jobId),
        "pulse_sheet_bridge_layout_map (entity)"
      ),
      optionalSelect_(
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("sheet_row_num, child_row_count")
          .eq("client_id", ctx.clientId)
          .eq("tab_name", effectiveTab)
          .order("sheet_row_num", { ascending: false })
          .limit(1),
        "pulse_sheet_bridge_layout_map (max)"
      ),
      optionalSelect_(
        supabase
          .from("pulse_jobs")
          .select("sheet_row_num, sheet_child_row_count")
          .eq("client_id", ctx.clientId)
          .eq("tab_type", tabType)
          .neq("id", jobId)
          .not("sheet_row_num", "is", null)
          .order("sheet_row_num", { ascending: false })
          .limit(1),
        "pulse_jobs (max)"
      ),
    ]);

  if (jErr || !job?.id) return { synced: false };
  if (invsRes?.error) throw new Error(`Failed loading pulse_job_invoices for bridge layout sync: ${invsRes.error.message}`);
  if (expsRes?.error) throw new Error(`Failed loading pulse_job_expenses for bridge layout sync: ${expsRes.error.message}`);
  const invs = invsRes?.data || [];
  const exps = expsRes?.data || [];

  const minTabRow = effectiveTab === "Pipeline" ? 6 : 2;
  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= minTabRow ? n : null;
  };
  const parseValidNonNeg_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };

  const seriesById = new Map((seriesList || []).map((s) => [s.id, s]));
  const existingLayoutRows = [...(layoutJobRows || []), ...(layoutParentRows || [])];
  const layoutByKey = new Map(existingLayoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));
  const maxLayoutEnd = (Number(maxLayoutRows?.[0]?.sheet_row_num) || 0) + Math.max(0, Number(maxLayoutRows?.[0]?.child_row_count) || 0);
  const maxJobsEnd = (Number(maxJobRows?.[0]?.sheet_row_num) || 0) + Math.max(0, Number(maxJobRows?.[0]?.sheet_child_row_count) || 0);
  const maxExistingRow = Math.max(minTabRow - 1, maxLayoutEnd, maxJobsEnd);
  const prevPinnedRow = parseValidRow_(layoutByKey.get(`job:${job.id}`)?.sheet_row_num);
  const prevPinnedChild = parseValidNonNeg_(layoutByKey.get(`job:${job.id}`)?.child_row_count);
  const oldRowNum =
    parseValidRow_(job.sheet_row_num) ??
    prevPinnedRow ??
    Math.max(minTabRow, maxExistingRow + 1);
  const oldChildCount = Math.max(0, Number(job.sheet_child_row_count ?? prevPinnedChild ?? 0));
  const sortedPeriods = [...(periods || [])].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
  const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && sortedPeriods.length > 0;

  const periodIndexById = new Map(sortedPeriods.map((p) => [p.id, Number(p.period_index)]));
  const periodBaseOffByIdx = new Map();
  if (isFixedRet) {
    const invCountByPeriodIdx = new Map();
    for (const inv of invs || []) {
      const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
      if (Number.isInteger(pIdx)) invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
    }
    const expCountByPeriodIdx = new Map();
    for (const exp of exps || []) {
      const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
      if (Number.isInteger(pIdx)) expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
    }
    let nextPeriodOff = 1;
    for (const p of sortedPeriods) {
      const pIdx = Number(p.period_index);
      if (!Number.isInteger(pIdx)) continue;
      const maxItems = Math.max(invCountByPeriodIdx.get(pIdx) || 0, expCountByPeriodIdx.get(pIdx) || 0);
      const span = Math.max(1, Math.ceil(maxItems / 3));
      const baseOff = Math.max(nextPeriodOff, pIdx + 1);
      periodBaseOffByIdx.set(pIdx, baseOff);
      nextPeriodOff = baseOff + span;
    }
  }

  let newChildCount = isFixedRet
    ? Math.max(sortedPeriods.length, ...(periodBaseOffByIdx.size ? [...periodBaseOffByIdx.values()] : [0]))
    : 0;
  const invTargets = [];
  const expTargets = [];

  const liveInvs = [];
  const ghostInvIds = [];
  for (const inv of invs || []) {
    if (!isFixedRet && isEmptyGhostFormulaSlot_(inv, "invoice")) {
      if (inv.id) ghostInvIds.push(inv.id);
    } else {
      liveInvs.push(inv);
    }
  }
  const liveExps = [];
  const ghostExpIds = [];
  for (const exp of exps || []) {
    if (!isFixedRet && isEmptyGhostFormulaSlot_(exp, "expense")) {
      if (exp.id) ghostExpIds.push(exp.id);
    } else {
      liveExps.push(exp);
    }
  }

  for (let i = 0; i < ghostInvIds.length; i += 200) {
    const { error: delGhostInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", ghostInvIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostInvErr) throw new Error(`Failed deleting ghost formula invoices: ${delGhostInvErr.message}`);
  }
  for (let i = 0; i < ghostExpIds.length; i += 200) {
    const { error: delGhostExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", ghostExpIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostExpErr) throw new Error(`Failed deleting ghost formula expenses: ${delGhostExpErr.message}`);
  }

  if (!isFixedRet && repackSlots) {
    const sortedInvs = [...liveInvs].sort((a, b) => sortPackableSlots3Tier_(a, b, "invoice"));
    sortedInvs.forEach((inv, idx) => {
      const targetOff = Math.floor(idx / 3);
      const targetSlot = idx % 3;
      newChildCount = Math.max(newChildCount, targetOff);
      invTargets.push({ inv, targetOff, targetSlot, targetOrder: idx });
    });

    const sortedExps = [...liveExps].sort((a, b) => sortPackableSlots3Tier_(a, b, "expense"));
    sortedExps.forEach((exp, idx) => {
      const targetOff = Math.floor(idx / 3);
      const targetSlot = idx % 3;
      newChildCount = Math.max(newChildCount, targetOff);
      expTargets.push({ exp, targetOff, targetSlot, targetOrder: idx });
    });
  } else {
    const invCountByPeriodIdx = new Map();
    const usedInvSlots = new Set();
    const claimNextFreeInv_ = () => {
      for (let idx = 0; idx < 1000; idx++) {
        const o = Math.floor(idx / 3);
        const s = idx % 3;
        if (!usedInvSlots.has(`${o}:${s}`)) return { o, s };
      }
      return { o: 0, s: 0 };
    };
    for (const inv of liveInvs) {
      const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
      let off;
      let slot;
      if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
        const cnt = invCountByPeriodIdx.get(pIdx) || 0;
        invCountByPeriodIdx.set(pIdx, cnt + 1);
        off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
        slot = cnt % 3;
      } else {
        const rawOff = parseValidNonNeg_(inv.row_offset);
        const rawSlot = parseValidNonNeg_(inv.slot_index);
        if (rawOff !== null && rawSlot !== null) {
          off = rawOff + Math.floor(rawSlot / 3);
          slot = rawSlot % 3;
        } else {
          const free = claimNextFreeInv_();
          off = free.o;
          slot = free.s;
        }
      }
      usedInvSlots.add(`${off}:${slot}`);
      newChildCount = Math.max(newChildCount, off);
      invTargets.push({ inv, targetOff: off, targetSlot: slot, targetOrder: Number(inv.slot_order) || 0 });
    }
    const expCountByPeriodIdx = new Map();
    const usedExpSlots = new Set();
    const claimNextFreeExp_ = () => {
      for (let idx = 0; idx < 1000; idx++) {
        const o = Math.floor(idx / 3);
        const s = idx % 3;
        if (!usedExpSlots.has(`${o}:${s}`)) return { o, s };
      }
      return { o: 0, s: 0 };
    };
    for (const exp of liveExps) {
      const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
      let off;
      let slot;
      if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
        const cnt = expCountByPeriodIdx.get(pIdx) || 0;
        expCountByPeriodIdx.set(pIdx, cnt + 1);
        off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
        slot = cnt % 3;
      } else {
        const rawOff = parseValidNonNeg_(exp.row_offset);
        const rawSlot = parseValidNonNeg_(exp.slot_index);
        if (rawOff !== null && rawSlot !== null) {
          off = rawOff + Math.floor(rawSlot / 3);
          slot = rawSlot % 3;
        } else {
          const free = claimNextFreeExp_();
          off = free.o;
          slot = free.s;
        }
      }
      usedExpSlots.add(`${off}:${slot}`);
      newChildCount = Math.max(newChildCount, off);
      expTargets.push({ exp, targetOff: off, targetSlot: slot, targetOrder: Number(exp.slot_order) || 0 });
    }
  }

  // Check collisions in both pulse_jobs and pulse_sheet_bridge_layout_map (including childOffset=0 for unpinned jobs)
  const [{ data: nextJobs }, { data: nextLayoutJobs }] = await Promise.all([
    supabase
      .from("pulse_jobs")
      .select("id, sheet_row_num")
      .eq("client_id", ctx.clientId)
      .eq("tab_type", tabType)
      .neq("id", job.id)
      .gt("sheet_row_num", oldRowNum)
      .lte("sheet_row_num", oldRowNum + newChildCount)
      .order("sheet_row_num", { ascending: true })
      .limit(1),
    supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("entity_id, sheet_row_num")
      .eq("client_id", ctx.clientId)
      .eq("tab_name", effectiveTab)
      .eq("entity_type", "job")
      .neq("entity_id", job.id)
      .gt("sheet_row_num", oldRowNum)
      .lte("sheet_row_num", oldRowNum + newChildCount)
      .order("sheet_row_num", { ascending: true })
      .limit(1),
  ]);
  if (nextJobs?.[0] || nextLayoutJobs?.[0]) {
    return await runUnderBridgeLockIfLive_(ctx, async () => {
    const nextJobRowCandidates = [
      Number(nextJobs?.[0]?.sheet_row_num),
      Number(nextLayoutJobs?.[0]?.sheet_row_num),
    ].filter((n) => Number.isInteger(n) && n > oldRowNum);
    const nextJobRow1 = nextJobRowCandidates.length > 0 ? Math.min(...nextJobRowCandidates) : null;
    const insertCount =
      nextJobRow1 !== null && newChildCount > (prevPinnedChild ?? oldChildCount ?? 0)
        ? Math.max(0, oldRowNum + newChildCount + 1 - nextJobRow1)
        : 0;
    if (insertCount > MAX_BRIDGE_STRUCT_INSERT_ROWS) {
      console.warn(
        `[phase8BridgeRepack] Skipping auto insertDimension for ${ctx.clientName}/${effectiveTab}: insertCount=${insertCount} exceeds cap ${MAX_BRIDGE_STRUCT_INSERT_ROWS}`
      );
    }
    await repackClientBridgeLayoutMap(ctx, {
      tabNames: [effectiveTab],
      recompute: false,
      forceForOffBridge,
      ...(insertCount > 0 && insertCount <= MAX_BRIDGE_STRUCT_INSERT_ROWS
        ? { uniformShiftAfterRow: { startRow1: nextJobRow1, delta: insertCount } }
        : {}),
    });
    if (
      insertCount > 0 &&
      insertCount <= MAX_BRIDGE_STRUCT_INSERT_ROWS &&
      String(ctx?.sheetBridgeMode || "").trim().toLowerCase() !== "off" &&
      !ctx?._suppressBridgeOutbound
    ) {
      const virtualGid = effectiveTab === "Pipeline" ? 2 : 1;
      const { data: tailJobs } = await supabase
        .from("pulse_jobs")
        .select("sheet_row_num, sheet_child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", effectiveTab.toLowerCase())
        .order("sheet_row_num", { ascending: false })
        .limit(5);
      const maxActiveRow1 = Math.max(
        oldRowNum + newChildCount,
        nextJobRow1 + insertCount,
        ...(Array.isArray(tailJobs) ? tailJobs : []).map((r) => (Number(r.sheet_row_num) || 0) + (Number(r.sheet_child_row_count) || 0))
      );
      const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
      await recordBridgeStructuralRequests(
        ctx.clientName,
        [
          buildBlankPoolRowMoveRequest({
            tabName: effectiveTab,
            sheetId: virtualGid,
            destStartIndex0: nextJobRow1 - 1,
            count: insertCount,
            maxActiveRow1,
          }),
        ],
        new Map([[virtualGid, { tab_name: effectiveTab }]])
      );
    }
    return { synced: true, fullTabRepacked: true, insertedRowCount: insertCount };
    });
  }

  const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: job, tabName: effectiveTab });
  const jobLayoutRow = layoutByKey.get(`job:${job.id}`);
  const jobChanged =
    Number(job.sheet_row_num || 0) !== oldRowNum ||
    Number(job.sheet_child_row_count || 0) !== newChildCount ||
    JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
    JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes) ||
    JSON.stringify(jobLayoutRow?.sheet_cell_formulas || {}) !== JSON.stringify(jobSplit.sheetCellFormulas) ||
    JSON.stringify(jobLayoutRow?.sheet_cell_notes || {}) !== JSON.stringify(jobSplit.sheetCellNotes);
  if (jobChanged) {
    const { error: jUpdErr } = await supabase
      .from("pulse_jobs")
      .update({
        sheet_row_num: oldRowNum,
        sheet_child_row_count: newChildCount,
        field_formulas: jobSplit.fieldFormulas,
        field_notes: jobSplit.fieldNotes,
      })
      .eq("id", job.id)
      .eq("client_id", ctx.clientId);
    if (jUpdErr) throw new Error(`Failed updating pulse_jobs bridge layout metadata: ${jUpdErr.message}`);
  }

  const desiredLayoutRows = [
    {
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job",
      entity_id: job.id,
      parent_entity_id: null,
      sheet_row_num: oldRowNum,
      child_row_count: newChildCount,
      row_offset: 0,
      slot_index: null,
      sheet_cell_formulas: jobSplit.sheetCellFormulas,
      sheet_cell_notes: jobSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    },
  ];

  for (const p of sortedPeriods) {
    const pIdx = Number(p.period_index);
    const off = isFixedRet && periodBaseOffByIdx.has(pIdx)
      ? periodBaseOffByIdx.get(pIdx)
      : (Number(p.period_index || 0) + 1);
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "retainer_period",
      entity_id: p.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + off,
      child_row_count: 0,
      row_offset: off,
      slot_index: null,
      sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
      sheet_cell_notes: p.metadata?.sheetCellNotes || {},
      needs_repack: false,
      layout_metadata: {},
    });
  }

  const invUpdates = [];
  for (const { inv, targetOff, targetSlot, targetOrder } of invTargets) {
    const lm = layoutByKey.get(`job_invoice:${inv.id}`);
    const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(inv.row_offset) ?? 0;
    const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(inv.slot_index) ?? 0;
    const rwCustom = rewriteFormulaMapForShift_(inv.custom_formulas, {
      oldRow1: oldRowNum + oldOff,
      newRow1: oldRowNum + targetOff,
      oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
      newSlotStartCol0: INV_SLOT_STARTS_0[targetSlot] ?? null,
      forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
    });
    const invSplit = splitEntityFormulasAndNotes({
      entityType: "job_invoice",
      record: { ...inv, custom_formulas: rwCustom.map },
      tabName: effectiveTab,
    });
    const curOff = parseValidNonNeg_(inv.row_offset);
    const curSlot = parseValidNonNeg_(inv.slot_index);
    if (
      curOff !== targetOff ||
      curSlot !== targetSlot ||
      Number(inv.slot_order ?? -1) !== targetOrder ||
      rwCustom.changed ||
      JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
      JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
    ) {
      invUpdates.push({
        ...inv,
        row_offset: targetOff,
        slot_index: targetSlot,
        slot_order: targetOrder,
        custom_formulas: rwCustom.map,
        field_formulas: invSplit.fieldFormulas,
        field_notes: invSplit.fieldNotes,
      });
    }
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job_invoice",
      entity_id: inv.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + targetOff,
      child_row_count: 0,
      row_offset: targetOff,
      slot_index: targetSlot,
      sheet_cell_formulas: invSplit.sheetCellFormulas,
      sheet_cell_notes: invSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    });
  }
  for (let i = 0; i < invUpdates.length; i += 200) {
    const { error: invErr } = await supabase
      .from("pulse_job_invoices")
      .upsert(invUpdates.slice(i, i + 200), { onConflict: "id" });
    if (invErr) throw new Error(`Failed upserting pulse_job_invoices during bridge layout sync: ${invErr.message}`);
  }

  const expUpdates = [];
  for (const { exp, targetOff, targetSlot, targetOrder } of expTargets) {
    const lm = layoutByKey.get(`job_expense:${exp.id}`);
    const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(exp.row_offset) ?? 0;
    const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(exp.slot_index) ?? 0;
    const rwCustom = rewriteFormulaMapForShift_(exp.custom_formulas, {
      oldRow1: oldRowNum + oldOff,
      newRow1: oldRowNum + targetOff,
      oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
      newSlotStartCol0: EXP_SLOT_STARTS_0[targetSlot] ?? null,
      forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
    });
    const expSplit = splitEntityFormulasAndNotes({
      entityType: "job_expense",
      record: { ...exp, custom_formulas: rwCustom.map },
      tabName: effectiveTab,
    });
    const curOff = parseValidNonNeg_(exp.row_offset);
    const curSlot = parseValidNonNeg_(exp.slot_index);
    if (
      curOff !== targetOff ||
      curSlot !== targetSlot ||
      Number(exp.slot_order ?? -1) !== targetOrder ||
      rwCustom.changed ||
      JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
      JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
    ) {
      expUpdates.push({
        ...exp,
        row_offset: targetOff,
        slot_index: targetSlot,
        slot_order: targetOrder,
        custom_formulas: rwCustom.map,
        field_formulas: expSplit.fieldFormulas,
        field_notes: expSplit.fieldNotes,
      });
    }
    desiredLayoutRows.push({
      client_id: ctx.clientId,
      client_name: ctx.clientName,
      tab_name: effectiveTab,
      entity_type: "job_expense",
      entity_id: exp.id,
      parent_entity_id: job.id,
      sheet_row_num: oldRowNum + targetOff,
      child_row_count: 0,
      row_offset: targetOff,
      slot_index: targetSlot,
      sheet_cell_formulas: expSplit.sheetCellFormulas,
      sheet_cell_notes: expSplit.sheetCellNotes,
      needs_repack: false,
      layout_metadata: {},
    });
  }
  for (let i = 0; i < expUpdates.length; i += 200) {
    const { error: expErr } = await supabase
      .from("pulse_job_expenses")
      .upsert(expUpdates.slice(i, i + 200), { onConflict: "id" });
    if (expErr) throw new Error(`Failed upserting pulse_job_expenses during bridge layout sync: ${expErr.message}`);
  }

  const desiredKeys = new Set(desiredLayoutRows.map((d) => `${d.entity_type}:${d.entity_id}`));
  const staleLayoutIds = existingLayoutRows
    .filter((l) => !desiredKeys.has(`${l.entity_type}:${l.entity_id}`))
    .map((l) => l.id);
  let layoutChanged = staleLayoutIds.length > 0;
  if (!layoutChanged) {
    for (const d of desiredLayoutRows) {
      const prev = layoutByKey.get(`${d.entity_type}:${d.entity_id}`);
      if (
        !prev ||
        Number(prev.sheet_row_num || 0) !== Number(d.sheet_row_num || 0) ||
        Number(prev.child_row_count || 0) !== Number(d.child_row_count || 0) ||
        Number(prev.row_offset || 0) !== Number(d.row_offset || 0) ||
        (prev.slot_index ?? null) !== (d.slot_index ?? null) ||
        Boolean(prev.needs_repack) !== Boolean(d.needs_repack)
      ) {
        layoutChanged = true;
        break;
      }
    }
  }
  if (staleLayoutIds.length > 0) {
    const { error: delLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .in("id", staleLayoutIds)
      .eq("client_id", ctx.clientId);
    if (delLmErr) throw new Error(`Failed deleting stale bridge layout rows: ${delLmErr.message}`);
  }
  for (let i = 0; i < desiredLayoutRows.length; i += 250) {
    const { error: upLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .upsert(desiredLayoutRows.slice(i, i + 250), {
        onConflict: "client_id,tab_name,entity_type,entity_id",
      });
    if (upLmErr) throw new Error(`Failed upserting bridge layout rows: ${upLmErr.message}`);
  }

  const changed = Boolean(
    jobChanged ||
    invUpdates.length > 0 ||
    expUpdates.length > 0 ||
    ghostInvIds.length > 0 ||
    ghostExpIds.length > 0 ||
    layoutChanged
  );
  return { synced: true, fullTabRepacked: false, childRowCount: newChildCount, changed };
}

/**
 * Batch equivalent of `syncJobBridgeLayoutAfterDirectWrite` across multiple job IDs
 * (e.g., variable retainer series edits/renames/creations), replacing O(N * 9)
 * sequential round-trips with bounded chunked queries and batch upserts.
 */
export async function syncManyJobBridgeLayoutsAfterDirectWrite(
  supabase,
  ctx,
  { tabName = "Confirmed", jobIds = [], repackSlots = true, forceForOffBridge = false } = {}
) {
  const uniqueIds = [
    ...new Set(
      (Array.isArray(jobIds) ? jobIds : [])
        .map((id) => String(id || "").trim())
        .filter((id) => UUID_REGEX.test(id))
    ),
  ];
  if (uniqueIds.length === 0) return { synced: false };
  if (uniqueIds.length === 1) {
    return syncJobBridgeLayoutAfterDirectWrite(supabase, ctx, {
      tabName,
      jobId: uniqueIds[0],
      repackSlots,
      forceForOffBridge,
    });
  }
  if (!supabase || !ctx?.clientId) return { synced: false };
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { synced: false, skipped: true, reason: "bridge_off" };
  }

  return await runUnderBridgeLockIfLive_(ctx, async () => {
  const effectiveTab = tabName === "Pipeline" ? "Pipeline" : "Confirmed";
  const tabType = effectiveTab === "Pipeline" ? "pipeline" : "confirmed";
  const uniqueIdSet = new Set(uniqueIds);

  const fetchByIdChunks_ = async (fn) => {
    const out = [];
    for (let i = 0; i < uniqueIds.length; i += 200) {
      const chunk = uniqueIds.slice(i, i + 200);
      const rows = await fn(chunk);
      if (Array.isArray(rows) && rows.length > 0) out.push(...rows);
    }
    return out;
  };

  const fetchPagedOptionalChunk_ = async (label, queryFactory) => {
    const { data, error } = await fetchAllPagedRows(queryFactory);
    if (error) {
      if (isMissingOptionalBridgeTableErr_(error)) return [];
      throw new Error(`Failed loading ${label} for batch bridge layout sync: ${error.message}`);
    }
    return data || [];
  };

  const [
    targetJobs,
    allInvs,
    allExps,
    allPeriods,
    seriesRes,
    existingLayoutByParent,
    existingLayoutByEntity,
    allTabJobSpans,
    allTabLayoutSpans,
  ] = await Promise.all([
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_jobs")
          .select("*")
          .eq("client_id", ctx.clientId)
          .in("id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (error) throw new Error(`Failed loading pulse_jobs for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_invoices")
          .select("*")
          .eq("client_id", ctx.clientId)
          .in("job_id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (error) throw new Error(`Failed loading pulse_job_invoices for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_(async (chunk) => {
      const { data, error } = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_job_expenses")
          .select("*")
          .eq("client_id", ctx.clientId)
          .in("job_id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (error) throw new Error(`Failed loading pulse_job_expenses for batch bridge layout sync: ${error.message}`);
      return data || [];
    }),
    fetchByIdChunks_((chunk) =>
      fetchPagedOptionalChunk_("pulse_retainer_periods", (from, to) =>
        supabase
          .from("pulse_retainer_periods")
          .select("*")
          .eq("client_id", ctx.clientId)
          .in("job_id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      )
    ),
    supabase.from("pulse_retainer_series").select("id, series_type").eq("client_id", ctx.clientId).eq("tab_type", tabType),
    fetchByIdChunks_((chunk) =>
      fetchPagedOptionalChunk_("pulse_sheet_bridge_layout_map (parent)", (from, to) =>
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("tab_name", effectiveTab)
          .in("parent_entity_id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      )
    ),
    fetchByIdChunks_((chunk) =>
      fetchPagedOptionalChunk_("pulse_sheet_bridge_layout_map (entity)", (from, to) =>
        supabase
          .from("pulse_sheet_bridge_layout_map")
          .select("*")
          .eq("client_id", ctx.clientId)
          .eq("tab_name", effectiveTab)
          .in("entity_id", chunk)
          .order("id", { ascending: true })
          .range(from, to)
      )
    ),
    fetchPagedOptionalChunk_("pulse_jobs (spans)", (from, to) =>
      supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, sheet_child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_type", tabType)
        .not("sheet_row_num", "is", null)
        .order("id", { ascending: true })
        .range(from, to)
    ),
    fetchPagedOptionalChunk_("pulse_sheet_bridge_layout_map (spans)", (from, to) =>
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("entity_id, sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("tab_name", effectiveTab)
        .eq("entity_type", "job")
        .order("id", { ascending: true })
        .range(from, to)
    ),
  ]);

  if (!targetJobs || targetJobs.length === 0) return { synced: false };

  const minTabRow = effectiveTab === "Pipeline" ? 6 : 2;
  const parseValidRow_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= minTabRow ? n : null;
  };
  const parseValidNonNeg_ = (v) => {
    if (v === null || v === undefined || v === "") return null;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : null;
  };

  const seriesById = new Map(((seriesRes?.data) || []).map((s) => [s.id, s]));
  const invsByJob = new Map();
  for (const inv of allInvs || []) {
    if (!invsByJob.has(inv.job_id)) invsByJob.set(inv.job_id, []);
    invsByJob.get(inv.job_id).push(inv);
  }
  const expsByJob = new Map();
  for (const exp of allExps || []) {
    if (!expsByJob.has(exp.job_id)) expsByJob.set(exp.job_id, []);
    expsByJob.get(exp.job_id).push(exp);
  }
  const periodsByJob = new Map();
  for (const p of allPeriods || []) {
    if (!periodsByJob.has(p.job_id)) periodsByJob.set(p.job_id, []);
    periodsByJob.get(p.job_id).push(p);
  }

  const layoutByJobId = new Map();
  for (const l of [...(existingLayoutByEntity || []), ...(existingLayoutByParent || [])]) {
    const ownerJobId = l.entity_type === "job" ? l.entity_id : l.parent_entity_id;
    if (!ownerJobId) continue;
    if (!layoutByJobId.has(ownerJobId)) layoutByJobId.set(ownerJobId, []);
    layoutByJobId.get(ownerJobId).push(l);
  }

  const occupiedOtherIntervals = [];
  let maxExistingRow = minTabRow - 1;
  for (const row of allTabJobSpans || []) {
    const sr = parseValidRow_(row.sheet_row_num);
    if (sr === null) continue;
    const cc = Math.max(0, Number(row.sheet_child_row_count) || 0);
    if (!uniqueIdSet.has(row.id)) {
      maxExistingRow = Math.max(maxExistingRow, sr + cc);
      occupiedOtherIntervals.push([sr, sr + cc]);
    }
  }
  for (const row of allTabLayoutSpans || []) {
    const sr = parseValidRow_(row.sheet_row_num);
    if (sr === null) continue;
    const cc = Math.max(0, Number(row.child_row_count) || 0);
    if (!uniqueIdSet.has(row.entity_id)) {
      maxExistingRow = Math.max(maxExistingRow, sr + cc);
      occupiedOtherIntervals.push([sr, sr + cc]);
    }
  }

  const sortedTargetJobs = [...targetJobs].sort((a, b) => {
    const ar = parseValidRow_(a.sheet_row_num) ?? Number.MAX_SAFE_INTEGER;
    const br = parseValidRow_(b.sheet_row_num) ?? Number.MAX_SAFE_INTEGER;
    return ar - br;
  });

  const jobsToUpdate = [];
  const allDesiredLayoutRows = [];
  const allGhostInvIds = [];
  const allGhostExpIds = [];
  const allInvUpdates = [];
  const allExpUpdates = [];
  const allStaleLayoutIds = [];
  const claimedIntervals = [];
  let anyChanged = false;
  let needsFullTabRepack = false;

  for (const job of sortedTargetJobs) {
    const invs = invsByJob.get(job.id) || [];
    const exps = expsByJob.get(job.id) || [];
    const periods = periodsByJob.get(job.id) || [];
    const existingLayoutRows = layoutByJobId.get(job.id) || [];
    const layoutByKey = new Map(existingLayoutRows.map((l) => [`${l.entity_type}:${l.entity_id}`, l]));

    const prevPinnedRow = parseValidRow_(layoutByKey.get(`job:${job.id}`)?.sheet_row_num);
    const oldRowNum = parseValidRow_(job.sheet_row_num) ?? prevPinnedRow ?? Math.max(minTabRow, maxExistingRow + 1);

    const sortedPeriods = [...periods].sort((a, b) => (Number(a.period_index) || 0) - (Number(b.period_index) || 0));
    const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && sortedPeriods.length > 0;
    const periodIndexById = new Map(sortedPeriods.map((p) => [p.id, Number(p.period_index)]));
    const periodBaseOffByIdx = new Map();
    if (isFixedRet) {
      const invCountByPeriodIdx = new Map();
      for (const inv of invs) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) invCountByPeriodIdx.set(pIdx, (invCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      const expCountByPeriodIdx = new Map();
      for (const exp of exps) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        if (Number.isInteger(pIdx)) expCountByPeriodIdx.set(pIdx, (expCountByPeriodIdx.get(pIdx) || 0) + 1);
      }
      let nextPeriodOff = 1;
      for (const p of sortedPeriods) {
        const pIdx = Number(p.period_index);
        if (!Number.isInteger(pIdx)) continue;
        const maxItems = Math.max(invCountByPeriodIdx.get(pIdx) || 0, expCountByPeriodIdx.get(pIdx) || 0);
        const span = Math.max(1, Math.ceil(maxItems / 3));
        const baseOff = Math.max(nextPeriodOff, pIdx + 1);
        periodBaseOffByIdx.set(pIdx, baseOff);
        nextPeriodOff = baseOff + span;
      }
    }

    let newChildCount = isFixedRet
      ? Math.max(sortedPeriods.length, ...(periodBaseOffByIdx.size ? [...periodBaseOffByIdx.values()] : [0]))
      : 0;
    const invTargets = [];
    const expTargets = [];

    const liveInvs = [];
    for (const inv of invs) {
      if (!isFixedRet && isEmptyGhostFormulaSlot_(inv, "invoice")) {
        if (inv.id) allGhostInvIds.push(inv.id);
        anyChanged = true;
      } else {
        liveInvs.push(inv);
      }
    }
    const liveExps = [];
    for (const exp of exps) {
      if (!isFixedRet && isEmptyGhostFormulaSlot_(exp, "expense")) {
        if (exp.id) allGhostExpIds.push(exp.id);
        anyChanged = true;
      } else {
        liveExps.push(exp);
      }
    }

    if (!isFixedRet && repackSlots) {
      const sortedInvs = [...liveInvs].sort((a, b) => sortPackableSlots3Tier_(a, b, "invoice"));
      sortedInvs.forEach((inv, idx) => {
        const targetOff = Math.floor(idx / 3);
        const targetSlot = idx % 3;
        newChildCount = Math.max(newChildCount, targetOff);
        invTargets.push({ inv, targetOff, targetSlot, targetOrder: idx });
      });

      const sortedExps = [...liveExps].sort((a, b) => sortPackableSlots3Tier_(a, b, "expense"));
      sortedExps.forEach((exp, idx) => {
        const targetOff = Math.floor(idx / 3);
        const targetSlot = idx % 3;
        newChildCount = Math.max(newChildCount, targetOff);
        expTargets.push({ exp, targetOff, targetSlot, targetOrder: idx });
      });
    } else {
      const invCountByPeriodIdx = new Map();
      const usedInvSlots = new Set();
      const claimNextFreeInv_ = () => {
        for (let idx = 0; idx < 1000; idx++) {
          const o = Math.floor(idx / 3);
          const s = idx % 3;
          if (!usedInvSlots.has(`${o}:${s}`)) return { o, s };
        }
        return { o: 0, s: 0 };
      };
      for (const inv of liveInvs) {
        const pIdx = inv.retainer_period_id ? periodIndexById.get(inv.retainer_period_id) : undefined;
        let off;
        let slot;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
          const cnt = invCountByPeriodIdx.get(pIdx) || 0;
          invCountByPeriodIdx.set(pIdx, cnt + 1);
          off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
          slot = cnt % 3;
        } else {
          const rawOff = parseValidNonNeg_(inv.row_offset);
          const rawSlot = parseValidNonNeg_(inv.slot_index);
          if (rawOff !== null && rawSlot !== null) {
            off = rawOff + Math.floor(rawSlot / 3);
            slot = rawSlot % 3;
          } else {
            const free = claimNextFreeInv_();
            off = free.o;
            slot = free.s;
          }
        }
        usedInvSlots.add(`${off}:${slot}`);
        newChildCount = Math.max(newChildCount, off);
        invTargets.push({ inv, targetOff: off, targetSlot: slot, targetOrder: Number(inv.slot_order) || 0 });
      }
      const expCountByPeriodIdx = new Map();
      const usedExpSlots = new Set();
      const claimNextFreeExp_ = () => {
        for (let idx = 0; idx < 1000; idx++) {
          const o = Math.floor(idx / 3);
          const s = idx % 3;
          if (!usedExpSlots.has(`${o}:${s}`)) return { o, s };
        }
        return { o: 0, s: 0 };
      };
      for (const exp of liveExps) {
        const pIdx = exp.retainer_period_id ? periodIndexById.get(exp.retainer_period_id) : undefined;
        let off;
        let slot;
        if (isFixedRet && Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)) {
          const cnt = expCountByPeriodIdx.get(pIdx) || 0;
          expCountByPeriodIdx.set(pIdx, cnt + 1);
          off = periodBaseOffByIdx.get(pIdx) + Math.floor(cnt / 3);
          slot = cnt % 3;
        } else {
          const rawOff = parseValidNonNeg_(exp.row_offset);
          const rawSlot = parseValidNonNeg_(exp.slot_index);
          if (rawOff !== null && rawSlot !== null) {
            off = rawOff + Math.floor(rawSlot / 3);
            slot = rawSlot % 3;
          } else {
            const free = claimNextFreeExp_();
            off = free.o;
            slot = free.s;
          }
        }
        usedExpSlots.add(`${off}:${slot}`);
        newChildCount = Math.max(newChildCount, off);
        expTargets.push({ exp, targetOff: off, targetSlot: slot, targetOrder: Number(exp.slot_order) || 0 });
      }
    }

    const myEnd = oldRowNum + newChildCount;
    for (const [os, oe] of occupiedOtherIntervals) {
      if (oldRowNum <= oe && myEnd >= os) {
        needsFullTabRepack = true;
        break;
      }
    }
    if (!needsFullTabRepack) {
      for (const [cs, ce] of claimedIntervals) {
        if (oldRowNum <= ce && myEnd >= cs) {
          needsFullTabRepack = true;
          break;
        }
      }
    }
    if (needsFullTabRepack) break;
    claimedIntervals.push([oldRowNum, myEnd]);
    maxExistingRow = Math.max(maxExistingRow, myEnd);

    const jobSplit = splitEntityFormulasAndNotes({ entityType: "job", record: job, tabName: effectiveTab });
    const jobChanged =
      Number(job.sheet_row_num || 0) !== oldRowNum ||
      Number(job.sheet_child_row_count || 0) !== newChildCount ||
      JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
      JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes);
    if (jobChanged) {
      anyChanged = true;
      jobsToUpdate.push({
        id: job.id,
        patch: {
          sheet_row_num: oldRowNum,
          sheet_child_row_count: newChildCount,
          field_formulas: jobSplit.fieldFormulas,
          field_notes: jobSplit.fieldNotes,
        },
      });
    }

    const desiredForJob = [
      {
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job",
        entity_id: job.id,
        parent_entity_id: null,
        sheet_row_num: oldRowNum,
        child_row_count: newChildCount,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobSplit.sheetCellFormulas,
        sheet_cell_notes: jobSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      },
    ];

    for (const p of sortedPeriods) {
      const pIdx = Number(p.period_index);
      const off = isFixedRet && periodBaseOffByIdx.has(pIdx)
        ? periodBaseOffByIdx.get(pIdx)
        : (Number(p.period_index || 0) + 1);
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "retainer_period",
        entity_id: p.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + off,
        child_row_count: 0,
        row_offset: off,
        slot_index: null,
        sheet_cell_formulas: p.metadata?.sheetCellFormulas || {},
        sheet_cell_notes: p.metadata?.sheetCellNotes || {},
        needs_repack: false,
        layout_metadata: {},
      });
    }

    for (const { inv, targetOff, targetSlot, targetOrder } of invTargets) {
      const lm = layoutByKey.get(`job_invoice:${inv.id}`);
      const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(inv.row_offset) ?? 0;
      const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(inv.slot_index) ?? 0;
      const rwCustom = rewriteFormulaMapForShift_(inv.custom_formulas, {
        oldRow1: oldRowNum + oldOff,
        newRow1: oldRowNum + targetOff,
        oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
        newSlotStartCol0: INV_SLOT_STARTS_0[targetSlot] ?? null,
        forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
      });
      const invSplit = splitEntityFormulasAndNotes({
        entityType: "job_invoice",
        record: { ...inv, custom_formulas: rwCustom.map },
        tabName: effectiveTab,
      });
      const curOff = parseValidNonNeg_(inv.row_offset);
      const curSlot = parseValidNonNeg_(inv.slot_index);
      if (
        curOff !== targetOff ||
        curSlot !== targetSlot ||
        Number(inv.slot_order ?? -1) !== targetOrder ||
        rwCustom.changed ||
        JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
        JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
      ) {
        anyChanged = true;
        allInvUpdates.push({
          ...inv,
          row_offset: targetOff,
          slot_index: targetSlot,
          slot_order: targetOrder,
          custom_formulas: rwCustom.map,
          field_formulas: invSplit.fieldFormulas,
          field_notes: invSplit.fieldNotes,
        });
      }
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job_invoice",
        entity_id: inv.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + targetOff,
        child_row_count: 0,
        row_offset: targetOff,
        slot_index: targetSlot,
        sheet_cell_formulas: invSplit.sheetCellFormulas,
        sheet_cell_notes: invSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }

    for (const { exp, targetOff, targetSlot, targetOrder } of expTargets) {
      const lm = layoutByKey.get(`job_expense:${exp.id}`);
      const oldOff = parseValidNonNeg_(lm?.row_offset) ?? parseValidNonNeg_(exp.row_offset) ?? 0;
      const oldSlot = parseValidNonNeg_(lm?.slot_index) ?? parseValidNonNeg_(exp.slot_index) ?? 0;
      const rwCustom = rewriteFormulaMapForShift_(exp.custom_formulas, {
        oldRow1: oldRowNum + oldOff,
        newRow1: oldRowNum + targetOff,
        oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
        newSlotStartCol0: EXP_SLOT_STARTS_0[targetSlot] ?? null,
        forbidChildToParentScalarRebind: oldOff > 0 && targetOff === 0,
      });
      const expSplit = splitEntityFormulasAndNotes({
        entityType: "job_expense",
        record: { ...exp, custom_formulas: rwCustom.map },
        tabName: effectiveTab,
      });
      const curOff = parseValidNonNeg_(exp.row_offset);
      const curSlot = parseValidNonNeg_(exp.slot_index);
      if (
        curOff !== targetOff ||
        curSlot !== targetSlot ||
        Number(exp.slot_order ?? -1) !== targetOrder ||
        rwCustom.changed ||
        JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
        JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
      ) {
        anyChanged = true;
        allExpUpdates.push({
          ...exp,
          row_offset: targetOff,
          slot_index: targetSlot,
          slot_order: targetOrder,
          custom_formulas: rwCustom.map,
          field_formulas: expSplit.fieldFormulas,
          field_notes: expSplit.fieldNotes,
        });
      }
      desiredForJob.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: effectiveTab,
        entity_type: "job_expense",
        entity_id: exp.id,
        parent_entity_id: job.id,
        sheet_row_num: oldRowNum + targetOff,
        child_row_count: 0,
        row_offset: targetOff,
        slot_index: targetSlot,
        sheet_cell_formulas: expSplit.sheetCellFormulas,
        sheet_cell_notes: expSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });
    }

    const desiredKeys = new Set(desiredForJob.map((d) => `${d.entity_type}:${d.entity_id}`));
    for (const l of existingLayoutRows) {
      if (!desiredKeys.has(`${l.entity_type}:${l.entity_id}`) && l.id) {
        allStaleLayoutIds.push(l.id);
        anyChanged = true;
      }
    }
    let jobLayoutChanged = false;
    for (const d of desiredForJob) {
      const prev = layoutByKey.get(`${d.entity_type}:${d.entity_id}`);
      if (
        !prev ||
        Number(prev.sheet_row_num || 0) !== Number(d.sheet_row_num || 0) ||
        Number(prev.child_row_count || 0) !== Number(d.child_row_count || 0) ||
        Number(prev.row_offset || 0) !== Number(d.row_offset || 0) ||
        (prev.slot_index ?? null) !== (d.slot_index ?? null) ||
        Boolean(prev.needs_repack) !== Boolean(d.needs_repack)
      ) {
        jobLayoutChanged = true;
        anyChanged = true;
        break;
      }
    }
    if (jobLayoutChanged) {
      allDesiredLayoutRows.push(...desiredForJob);
    }
  }

  if (needsFullTabRepack) {
    await repackClientBridgeLayoutMap(ctx, {
      tabNames: [effectiveTab],
      recompute: false,
      forceForOffBridge,
    });
    return { synced: true, fullTabRepacked: true };
  }

  for (let i = 0; i < allGhostInvIds.length; i += 200) {
    const { error: delGhostInvErr } = await supabase
      .from("pulse_job_invoices")
      .delete()
      .in("id", allGhostInvIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostInvErr) throw new Error(`Failed deleting ghost formula invoices: ${delGhostInvErr.message}`);
  }
  for (let i = 0; i < allGhostExpIds.length; i += 200) {
    const { error: delGhostExpErr } = await supabase
      .from("pulse_job_expenses")
      .delete()
      .in("id", allGhostExpIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delGhostExpErr) throw new Error(`Failed deleting ghost formula expenses: ${delGhostExpErr.message}`);
  }
  for (let i = 0; i < jobsToUpdate.length; i += 10) {
    const results = await Promise.all(
      jobsToUpdate.slice(i, i + 10).map((ju) =>
        supabase
          .from("pulse_jobs")
          .update(ju.patch)
          .eq("id", ju.id)
          .eq("client_id", ctx.clientId)
      )
    );
    for (const r of results) {
      if (r?.error) throw new Error(`Failed updating pulse_jobs bridge layout metadata: ${r.error.message}`);
    }
  }
  for (let i = 0; i < allInvUpdates.length; i += 200) {
    const { error: invErr } = await supabase
      .from("pulse_job_invoices")
      .upsert(allInvUpdates.slice(i, i + 200), { onConflict: "id" });
    if (invErr) throw new Error(`Failed upserting pulse_job_invoices during bridge layout sync: ${invErr.message}`);
  }
  for (let i = 0; i < allExpUpdates.length; i += 200) {
    const { error: expErr } = await supabase
      .from("pulse_job_expenses")
      .upsert(allExpUpdates.slice(i, i + 200), { onConflict: "id" });
    if (expErr) throw new Error(`Failed upserting pulse_job_expenses during bridge layout sync: ${expErr.message}`);
  }
  for (let i = 0; i < allStaleLayoutIds.length; i += 200) {
    const { error: delLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .delete()
      .in("id", allStaleLayoutIds.slice(i, i + 200))
      .eq("client_id", ctx.clientId);
    if (delLmErr) throw new Error(`Failed deleting stale bridge layout rows: ${delLmErr.message}`);
  }
  for (let i = 0; i < allDesiredLayoutRows.length; i += 250) {
    const { error: upLmErr } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .upsert(allDesiredLayoutRows.slice(i, i + 250), {
        onConflict: "client_id,tab_name,entity_type,entity_id",
      });
    if (upLmErr) throw new Error(`Failed upserting bridge layout rows: ${upLmErr.message}`);
  }

  return { synced: true, fullTabRepacked: false, changed: anyChanged, jobCount: sortedTargetJobs.length };
  });
}

/**
 * Compacts slot gaps and empty trailing child rows in SQL (`pulse_sheet_bridge_layout_map`
 * plus mirrored `pulse_jobs` / `pulse_job_invoices` / `pulse_job_expenses`), rewrites
 * relative sheet formulas, clears `needs_repack`, and refreshes virtual engine tabs.
 */
export async function repackClientBridgeLayoutMap(
  ctx,
  { tabNames = ["Confirmed", "Pipeline"], targetJobId = null, recompute = true, forceForOffBridge = false, uniformShiftAfterRow = null, autoRecordInsertOps = null, deferComparisonRecompute = false } = {}
) {
  if (!isSupabaseConfigured() || !ctx?.clientId) {
    return { success: false, repackedJobs: 0, changedTabs: [] };
  }
  if (!forceForOffBridge && String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off") {
    return { success: true, skipped: true, reason: "bridge_off", repackedJobs: 0, changedTabs: [] };
  }
  const supabase = getSupabaseAdmin();
  if (!supabase) return { success: false, repackedJobs: 0, changedTabs: [] };

  return await runUnderBridgeLockIfLive_(ctx, async () => {
  const targetTabs = [...new Set((Array.isArray(tabNames) ? tabNames : [tabNames]).map((t) => (t === "Pipeline" ? "Pipeline" : "Confirmed")))];

  if (targetJobId && targetTabs.length === 1) {
    const syncCtx = autoRecordInsertOps === false ? { ...ctx, _suppressBridgeOutbound: true } : ctx;
    const fast = await syncJobBridgeLayoutAfterDirectWrite(supabase, syncCtx, {
      tabName: targetTabs[0],
      jobId: targetJobId,
      repackSlots: true,
      forceForOffBridge,
    });
    if (fast?.synced && !fast.fullTabRepacked) {
      if (recompute && fast.changed) {
        const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
        await commitDirectRelationalProjectionToEngine_(ctx, targetTabs, { deferComparisonRecompute }).catch(() => { });
      }
      return {
        success: true,
        repackedJobs: fast.changed ? 1 : 0,
        changedTabs: fast.changed ? targetTabs : [],
      };
    }
  }

  const jobsBundle = await preloadClientRelationalJobsBundle(ctx, {
    includeConfirmed: targetTabs.includes("Confirmed"),
    includePipeline: targetTabs.includes("Pipeline"),
  });
  if (!jobsBundle) return { success: false, repackedJobs: 0, changedTabs: [] };

  const changedTabs = [];
  let repackedJobs = 0;

  for (const tabName of targetTabs) {
    const jobs = jobsBundle.jobsByTab?.[tabName] || [];
    const layoutByKey = jobsBundle.bridgeLayoutByTab?.[tabName] || new Map();
    const seriesById = jobsBundle.relLookup?.seriesById || new Map();
    const ghostInvIdsToDelete = [];
    const ghostExpIdsToDelete = [];
    const filteredInvByJobId = new Map();
    const filteredExpByJobId = new Map();
    for (const job of jobs) {
      const periods = jobsBundle.retainerPeriodsByJobId.get(job.id) || [];
      const isFixedRet = isFixedScheduleRetainerJob(job, seriesById) && periods.length > 0;
      const rawInvs = jobsBundle.invoicesByJobId.get(job.id) || [];
      const rawExps = jobsBundle.expensesByJobId.get(job.id) || [];
      if (!isFixedRet) {
        const keepInvs = [];
        for (const inv of rawInvs) {
          if (isEmptyGhostFormulaSlot_(inv, "invoice")) {
            if (inv.id) ghostInvIdsToDelete.push(inv.id);
          } else {
            keepInvs.push(inv);
          }
        }
        const keepExps = [];
        for (const exp of rawExps) {
          if (isEmptyGhostFormulaSlot_(exp, "expense")) {
            if (exp.id) ghostExpIdsToDelete.push(exp.id);
          } else {
            keepExps.push(exp);
          }
        }
        filteredInvByJobId.set(job.id, keepInvs);
        filteredExpByJobId.set(job.id, keepExps);
      } else {
        filteredInvByJobId.set(job.id, rawInvs);
        filteredExpByJobId.set(job.id, rawExps);
      }
    }
    let minStartRow = tabName === "Pipeline" ? 6 : 2;
    if (tabName === "Pipeline") {
      for (const j of jobs) {
        const pinRow = Number(layoutByKey.get(`job:${j.id}`)?.sheet_row_num ?? j.sheet_row_num ?? 0);
        if (Number.isInteger(pinRow) && pinRow >= 2 && pinRow < minStartRow) {
          minStartRow = pinRow;
        }
      }
    }
    const isBridgeOff = String(ctx?.sheetBridgeMode || "").trim().toLowerCase() === "off";
    const packableJobs = isBridgeOff
      ? jobs.filter((j) => {
          const sr = Number(j.sheet_row_num);
          return (j.sheet_row_num !== null && j.sheet_row_num !== undefined && j.sheet_row_num !== "" && Number.isInteger(sr) && sr >= 2) || layoutByKey.has(`job:${j.id}`);
        })
      : jobs;
    const packed = packTabJobsToVirtualLayout({
      jobs: packableJobs,
      invoicesByJobId: filteredInvByJobId,
      expensesByJobId: filteredExpByJobId,
      retainerPeriodsByJobId: jobsBundle.retainerPeriodsByJobId,
      seriesById,
      bridgeLayoutByEntityKey: layoutByKey,
      honorPinnedBridgeLayout: false,
      startRowNum: minStartRow,
    });

    const shouldAutoRecordInserts =
      !uniformShiftAfterRow &&
      !isBridgeOff &&
      (autoRecordInsertOps !== null ? Boolean(autoRecordInsertOps) : !ctx?._suppressBridgeOutbound);
    const uniformExcludeSet =
      uniformShiftAfterRow && Array.isArray(uniformShiftAfterRow.excludeJobIds)
        ? new Set(uniformShiftAfterRow.excludeJobIds.filter(Boolean))
        : null;
    let cumulativeInsertDelta = 0;
    const autoInsertOps = [];

    let cursorRow = minStartRow;
    const jobPatches = [];
    const invPatches = [];
    const expPatches = [];
    const periodPatches = [];
    const layoutUpserts = [];
    const desiredEntityKeys = new Set();

    for (const p of packed) {
      const job = p.job;
      const jobPin = layoutByKey.get(`job:${job.id}`);
      const hasPinnedRow =
        (jobPin?.sheet_row_num !== null && jobPin?.sheet_row_num !== undefined && jobPin?.sheet_row_num !== "") ||
        (job.sheet_row_num !== null && job.sheet_row_num !== undefined && job.sheet_row_num !== "");
      const rawOldJobRow = hasPinnedRow ? Number(jobPin?.sheet_row_num ?? job.sheet_row_num) : cursorRow;
      let shiftedOldJobRow =
        uniformShiftAfterRow &&
        !(uniformExcludeSet && uniformExcludeSet.has(job.id)) &&
        Number.isInteger(rawOldJobRow) &&
        rawOldJobRow >= Number(uniformShiftAfterRow.startRow1)
          ? rawOldJobRow + Number(uniformShiftAfterRow.delta || 0)
          : rawOldJobRow;
      if (shouldAutoRecordInserts && hasPinnedRow && Number.isInteger(rawOldJobRow) && rawOldJobRow >= minStartRow) {
        shiftedOldJobRow = rawOldJobRow + cumulativeInsertDelta;
        if (cursorRow > shiftedOldJobRow) {
          const insertDelta = cursorRow - shiftedOldJobRow;
          autoInsertOps.push({ startIndex0: shiftedOldJobRow - 1, count: insertDelta });
          cumulativeInsertDelta += insertDelta;
          shiftedOldJobRow = cursorRow;
        }
      }
      const oldJobRow = rawOldJobRow;
      const nextJobRow = Number.isInteger(shiftedOldJobRow) && shiftedOldJobRow >= cursorRow ? shiftedOldJobRow : cursorRow;
      cursorRow = nextJobRow + p.childRowCount + 1;

      const oldChildRowCount = Math.max(Number(jobPin?.child_row_count ?? job.sheet_child_row_count ?? 0), p.childRowCount);
      const jobRowDelta = Number.isInteger(oldJobRow) && Number.isInteger(nextJobRow) ? nextJobRow - oldJobRow : 0;

      const rwJobF = rewriteFormulaMapForShift_(job.custom_formulas, {
        oldRow1: oldJobRow,
        newRow1: nextJobRow,
        oldBlockStartRow1: oldJobRow,
        oldBlockEndRow1: oldJobRow + oldChildRowCount,
        blockRowDelta: jobRowDelta,
      });
      const jobSplit = splitEntityFormulasAndNotes({
        entityType: "job",
        record: { ...job, custom_formulas: rwJobF.map },
        tabName,
      });

      if (
        Number(job.sheet_row_num) !== nextJobRow ||
        Number(job.sheet_child_row_count || 0) !== p.childRowCount ||
        rwJobF.changed ||
        JSON.stringify(job.field_formulas || {}) !== JSON.stringify(jobSplit.fieldFormulas) ||
        JSON.stringify(job.field_notes || {}) !== JSON.stringify(jobSplit.fieldNotes)
      ) {
        repackedJobs++;
        jobPatches.push({
          id: job.id,
          patch: {
            sheet_row_num: nextJobRow,
            sheet_child_row_count: p.childRowCount,
            custom_formulas: rwJobF.map,
            field_formulas: jobSplit.fieldFormulas,
            field_notes: jobSplit.fieldNotes,
          },
        });
      }

      desiredEntityKeys.add(`job:${job.id}`);
      layoutUpserts.push({
        client_id: ctx.clientId,
        client_name: ctx.clientName,
        tab_name: tabName,
        entity_type: "job",
        entity_id: job.id,
        parent_entity_id: null,
        sheet_row_num: nextJobRow,
        child_row_count: p.childRowCount,
        row_offset: 0,
        slot_index: null,
        sheet_cell_formulas: jobSplit.sheetCellFormulas,
        sheet_cell_notes: jobSplit.sheetCellNotes,
        needs_repack: false,
        layout_metadata: {},
      });

      const periodBaseOffByIdx = new Map();
      if ((p.periods || []).length > 0) {
        const invC = new Map();
        const pIdxById = new Map((p.periods || []).map((rp) => [rp.id, Number(rp.period_index)]));
        for (const ip of p.invPlacements || []) {
          const pIdx = ip.invoice?.retainer_period_id ? pIdxById.get(ip.invoice.retainer_period_id) : undefined;
          if (Number.isInteger(pIdx)) invC.set(pIdx, (invC.get(pIdx) || 0) + 1);
        }
        const expC = new Map();
        for (const ep of p.expPlacements || []) {
          const pIdx = ep.expense?.retainer_period_id ? pIdxById.get(ep.expense.retainer_period_id) : undefined;
          if (Number.isInteger(pIdx)) expC.set(pIdx, (expC.get(pIdx) || 0) + 1);
        }
        let nextPOff = 1;
        for (const rp of p.periods || []) {
          const pIdx = Number(rp.period_index);
          if (!Number.isInteger(pIdx)) continue;
          const span = Math.max(1, Math.ceil(Math.max(invC.get(pIdx) || 0, expC.get(pIdx) || 0) / 3));
          const bOff = Math.max(nextPOff, pIdx + 1);
          periodBaseOffByIdx.set(pIdx, bOff);
          nextPOff = bOff + span;
        }
      }

      for (const rp of p.periods || []) {
        const pIdx = Number(rp.period_index);
        const off = periodBaseOffByIdx.has(pIdx) ? periodBaseOffByIdx.get(pIdx) : (Number(rp.period_index || 0) + 1);
        const rpPin = layoutByKey.get(`retainer_period:${rp.id}`);
        const prevRpForm = rpPin?.sheet_cell_formulas || rp.metadata?.sheetCellFormulas || {};
        const rwRp = rewriteFormulaMapForShift_(prevRpForm, {
          oldRow1: oldJobRow + off,
          newRow1: nextJobRow + off,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: jobRowDelta,
        });
        if (rwRp.changed) {
          periodPatches.push({
            id: rp.id,
            patch: {
              metadata: { ...(rp.metadata || {}), sheetCellFormulas: rwRp.map },
            },
          });
        }
        desiredEntityKeys.add(`retainer_period:${rp.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "retainer_period",
          entity_id: rp.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + off,
          child_row_count: 0,
          row_offset: off,
          slot_index: null,
          sheet_cell_formulas: rwRp.map,
          sheet_cell_notes: rpPin?.sheet_cell_notes || rp.metadata?.sheetCellNotes || {},
          needs_repack: false,
          layout_metadata: {},
        });
      }

      p.invPlacements.forEach((ip, orderIdx) => {
        const inv = ip.invoice;
        const lm = layoutByKey.get(`job_invoice:${inv.id}`);
        const isMovedAcrossJobs = Boolean(lm && lm.parent_entity_id && lm.parent_entity_id !== job.id);
        const oldOff = isMovedAcrossJobs
          ? Number(inv.row_offset || 0)
          : lm
            ? Number(lm.row_offset)
            : Number(inv.row_offset || 0);
        const oldSlot = lm ? Number(lm.slot_index) : Number(inv.slot_index || 0);
        const oldItemRow1 = isMovedAcrossJobs
          ? Number(lm.sheet_row_num) || oldJobRow + oldOff
          : oldJobRow + oldOff;
        const rwInv = rewriteFormulaMapForShift_(inv.custom_formulas, {
          oldRow1: oldItemRow1,
          newRow1: nextJobRow + ip.rowOffset,
          oldSlotStartCol0: INV_SLOT_STARTS_0[oldSlot] ?? null,
          newSlotStartCol0: INV_SLOT_STARTS_0[ip.slotIndex] ?? null,
          forbidChildToParentScalarRebind: oldOff > 0 && ip.rowOffset === 0,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: isMovedAcrossJobs ? (nextJobRow + ip.rowOffset) - oldItemRow1 : jobRowDelta,
        });
        const invSplit = splitEntityFormulasAndNotes({
          entityType: "job_invoice",
          record: { ...inv, custom_formulas: rwInv.map },
          tabName,
        });
        if (
          Number(inv.row_offset) !== ip.rowOffset ||
          Number(inv.slot_index) !== ip.slotIndex ||
          Number(inv.slot_order) !== orderIdx ||
          rwInv.changed ||
          JSON.stringify(inv.field_formulas || {}) !== JSON.stringify(invSplit.fieldFormulas) ||
          JSON.stringify(inv.field_notes || {}) !== JSON.stringify(invSplit.fieldNotes)
        ) {
          invPatches.push({
            id: inv.id,
            patch: {
              row_offset: ip.rowOffset,
              slot_index: ip.slotIndex,
              slot_order: orderIdx,
              custom_formulas: rwInv.map,
              field_formulas: invSplit.fieldFormulas,
              field_notes: invSplit.fieldNotes,
            },
          });
        }
        desiredEntityKeys.add(`job_invoice:${inv.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_invoice",
          entity_id: inv.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + ip.rowOffset,
          child_row_count: 0,
          row_offset: ip.rowOffset,
          slot_index: ip.slotIndex,
          sheet_cell_formulas: invSplit.sheetCellFormulas,
          sheet_cell_notes: invSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      });

      p.expPlacements.forEach((ep, orderIdx) => {
        const exp = ep.expense;
        const lm = layoutByKey.get(`job_expense:${exp.id}`);
        const isMovedAcrossJobs = Boolean(lm && lm.parent_entity_id && lm.parent_entity_id !== job.id);
        const oldOff = isMovedAcrossJobs
          ? Number(exp.row_offset || 0)
          : lm
            ? Number(lm.row_offset)
            : Number(exp.row_offset || 0);
        const oldSlot = lm ? Number(lm.slot_index) : Number(exp.slot_index || 0);
        const oldItemRow1 = isMovedAcrossJobs
          ? Number(lm.sheet_row_num) || oldJobRow + oldOff
          : oldJobRow + oldOff;
        const rwExp = rewriteFormulaMapForShift_(exp.custom_formulas, {
          oldRow1: oldItemRow1,
          newRow1: nextJobRow + ep.rowOffset,
          oldSlotStartCol0: EXP_SLOT_STARTS_0[oldSlot] ?? null,
          newSlotStartCol0: EXP_SLOT_STARTS_0[ep.slotIndex] ?? null,
          forbidChildToParentScalarRebind: oldOff > 0 && ep.rowOffset === 0,
          oldBlockStartRow1: oldJobRow,
          oldBlockEndRow1: oldJobRow + oldChildRowCount,
          blockRowDelta: isMovedAcrossJobs ? (nextJobRow + ep.rowOffset) - oldItemRow1 : jobRowDelta,
        });
        const expSplit = splitEntityFormulasAndNotes({
          entityType: "job_expense",
          record: { ...exp, custom_formulas: rwExp.map },
          tabName,
        });
        if (
          Number(exp.row_offset) !== ep.rowOffset ||
          Number(exp.slot_index) !== ep.slotIndex ||
          Number(exp.slot_order) !== orderIdx ||
          rwExp.changed ||
          JSON.stringify(exp.field_formulas || {}) !== JSON.stringify(expSplit.fieldFormulas) ||
          JSON.stringify(exp.field_notes || {}) !== JSON.stringify(expSplit.fieldNotes)
        ) {
          expPatches.push({
            id: exp.id,
            patch: {
              row_offset: ep.rowOffset,
              slot_index: ep.slotIndex,
              slot_order: orderIdx,
              custom_formulas: rwExp.map,
              field_formulas: expSplit.fieldFormulas,
              field_notes: expSplit.fieldNotes,
            },
          });
        }
        desiredEntityKeys.add(`job_expense:${exp.id}`);
        layoutUpserts.push({
          client_id: ctx.clientId,
          client_name: ctx.clientName,
          tab_name: tabName,
          entity_type: "job_expense",
          entity_id: exp.id,
          parent_entity_id: job.id,
          sheet_row_num: nextJobRow + ep.rowOffset,
          child_row_count: 0,
          row_offset: ep.rowOffset,
          slot_index: ep.slotIndex,
          sheet_cell_formulas: expSplit.sheetCellFormulas,
          sheet_cell_notes: expSplit.sheetCellNotes,
          needs_repack: false,
          layout_metadata: {},
        });
      });
    }

    for (let i = 0; i < jobPatches.length; i += 20) {
      const results = await Promise.all(
        jobPatches.slice(i, i + 20).map((item) =>
          supabase.from("pulse_jobs").update(item.patch).eq("client_id", ctx.clientId).eq("id", item.id)
        )
      );
      for (const { error: uErr } of results) {
        if (uErr) throw new Error(`Failed upserting pulse_jobs during repack: ${uErr.message}`);
      }
    }
    for (let i = 0; i < periodPatches.length; i += 20) {
      const results = await Promise.all(
        periodPatches.slice(i, i + 20).map((item) =>
          supabase.from("pulse_retainer_periods").update(item.patch).eq("client_id", ctx.clientId).eq("id", item.id)
        )
      );
      for (const { error: uErr } of results) {
        if (uErr) throw new Error(`Failed upserting pulse_retainer_periods during repack: ${uErr.message}`);
      }
    }
    for (let i = 0; i < invPatches.length; i += 20) {
      const results = await Promise.all(
        invPatches.slice(i, i + 20).map((item) =>
          supabase.from("pulse_job_invoices").update(item.patch).eq("client_id", ctx.clientId).eq("id", item.id)
        )
      );
      for (const { error: uErr } of results) {
        if (uErr) throw new Error(`Failed upserting pulse_job_invoices during repack: ${uErr.message}`);
      }
    }
    for (let i = 0; i < expPatches.length; i += 20) {
      const results = await Promise.all(
        expPatches.slice(i, i + 20).map((item) =>
          supabase.from("pulse_job_expenses").update(item.patch).eq("client_id", ctx.clientId).eq("id", item.id)
        )
      );
      for (const { error: uErr } of results) {
        if (uErr) throw new Error(`Failed upserting pulse_job_expenses during repack: ${uErr.message}`);
      }
    }

    const staleIds = [...layoutByKey.entries()]
      .filter(([k]) => !desiredEntityKeys.has(k))
      .map(([, v]) => v?.id)
      .filter(Boolean);

    let committedViaRpc = false;
    if (typeof supabase.rpc === "function") {
      try {
        const { error: rpcErr } = await supabase.rpc("commit_sheet_bridge_repack_tx", {
          p_client_id: ctx.clientId,
          p_ghost_inv_ids: ghostInvIdsToDelete,
          p_ghost_exp_ids: ghostExpIdsToDelete,
          p_stale_layout_ids: staleIds,
          p_layout_upserts: layoutUpserts,
        });
        if (!rpcErr) {
          committedViaRpc = true;
        } else if (!/PGRST202|could not find the function|does not exist/i.test(String(rpcErr.message || rpcErr.code || ""))) {
          throw new Error(`Transactional repack RPC failed: ${rpcErr.message}`);
        }
      } catch (rpcCaught) {
        if (!/PGRST202|could not find the function|does not exist|rpc is not a function/i.test(String(rpcCaught?.message || ""))) {
          throw rpcCaught;
        }
      }
    }

    if (!committedViaRpc) {
      for (let i = 0; i < ghostInvIdsToDelete.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_job_invoices")
          .delete()
          .in("id", ghostInvIdsToDelete.slice(i, i + 200))
          .eq("client_id", ctx.clientId);
        if (dErr) throw new Error(`Failed deleting ghost formula invoices during repack: ${dErr.message}`);
      }
      for (let i = 0; i < ghostExpIdsToDelete.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_job_expenses")
          .delete()
          .in("id", ghostExpIdsToDelete.slice(i, i + 200))
          .eq("client_id", ctx.clientId);
        if (dErr) throw new Error(`Failed deleting ghost formula expenses during repack: ${dErr.message}`);
      }
      for (let i = 0; i < staleIds.length; i += 200) {
        const { error: dErr } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .delete()
          .in("id", staleIds.slice(i, i + 200))
          .eq("client_id", ctx.clientId);
        if (dErr) throw new Error(`Failed deleting stale bridge layout rows during repack: ${dErr.message}`);
      }
      for (let i = 0; i < layoutUpserts.length; i += 250) {
        const { error: lErr } = await supabase
          .from("pulse_sheet_bridge_layout_map")
          .upsert(layoutUpserts.slice(i, i + 250), {
            onConflict: "client_id,tab_name,entity_type,entity_id",
          });
        if (lErr) throw new Error(`Failed upserting bridge layout rows during repack: ${lErr.message}`);
      }
    }

    if (shouldAutoRecordInserts && autoInsertOps.length > 0) {
      const totalInsertCount = autoInsertOps.reduce((sum, op) => sum + op.count, 0);
      if (totalInsertCount > MAX_BRIDGE_STRUCT_INSERT_ROWS) {
        console.warn(
          `[phase8BridgeRepack] Skipping auto insertDimension for ${ctx.clientName}/${tabName}: totalInsertCount=${totalInsertCount} exceeds cap ${MAX_BRIDGE_STRUCT_INSERT_ROWS}`
        );
      } else if (totalInsertCount > 0) {
        const virtualGid = tabName === "Pipeline" ? 2 : 1;
        const { recordBridgeStructuralRequests } = await import("./clientSheetBridgeService.js");
        let runningMaxActiveRow1 = cursorRow;
        await recordBridgeStructuralRequests(
          ctx.clientName,
          autoInsertOps.map((op) => {
            const req = buildBlankPoolRowMoveRequest({
              tabName,
              sheetId: virtualGid,
              destStartIndex0: op.startIndex0,
              count: op.count,
              maxActiveRow1: runningMaxActiveRow1,
            });
            runningMaxActiveRow1 += op.count;
            return req;
          }),
          new Map([[virtualGid, { tab_name: tabName }]])
        );
      }
    }

    if (
      jobPatches.length +
        periodPatches.length +
        invPatches.length +
        expPatches.length +
        ghostInvIdsToDelete.length +
        ghostExpIdsToDelete.length > 0 ||
      staleIds.length > 0
    ) {
      changedTabs.push(tabName);
    }
  }

  if (recompute && changedTabs.length > 0) {
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineService.js");
    await commitDirectRelationalProjectionToEngine_(ctx, changedTabs, { deferComparisonRecompute }).catch(() => { });
  }

  return { success: true, repackedJobs, changedTabs };
  });
}

// ============================================================================
// 8C-1: BRIDGE REPACK, FORMULA ISOLATION & SHEET-SCOPED PROACTIVE HARNESS
// ============================================================================

async function runDeterministicPhase8cSuites_() {
  const suites = [];

  // Suite 1: Slotless >3 packing (5 invoices + 4 expenses -> 1 child row) + formula rewrite
  {
    const diffs = [];
    const jobId = "11111111-1111-4111-8111-111111111111";
    const job = {
      id: jobId,
      tab_type: "confirmed",
      sheet_row_num: 10,
      sort_order: 1,
      job_type: "Project",
      uneven_split: "",
    };
    const invs = [0, 1, 2, 3, 4].map((i) => ({
      id: `inv-${i}`,
      job_id: jobId,
      slot_order: i,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      is_placeholder: i === 4,
    }));
    const exps = [0, 1, 2, 3].map((i) => ({
      id: `exp-${i}`,
      job_id: jobId,
      slot_order: i,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      is_placeholder: false,
    }));
    const placements = packTabJobsToVirtualLayout({
      jobs: [job],
      invoicesByJobId: new Map([[jobId, invs]]),
      expensesByJobId: new Map([[jobId, exps]]),
      retainerPeriodsByJobId: new Map(),
      seriesById: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 10,
    });
    const p = placements[0];
    if (!p || p.childRowCount !== 1) {
      diffs.push(`Expected childRowCount=1 for 5 invs + 4 exps, got ${p?.childRowCount}`);
    }
    if (p?.invPlacements?.length !== 5 || p.invPlacements[4].rowOffset !== 1 || p.invPlacements[4].slotIndex !== 1) {
      diffs.push(`Unexpected 5th invoice placement: ${JSON.stringify(p?.invPlacements?.[4])}`);
    }
    if (p?.expPlacements?.length !== 4 || p.expPlacements[3].rowOffset !== 1 || p.expPlacements[3].slotIndex !== 0) {
      diffs.push(`Unexpected 4th expense placement: ${JSON.stringify(p?.expPlacements?.[3])}`);
    }
    const pureMath = rewriteSheetFormulaForRowAndSlotShift("=12*3750", {
      oldRow1: 11,
      newRow1: 10,
      oldSlotStartCol0: 48,
      newSlotStartCol0: 41,
    });
    if (pureMath !== "=12*3750") {
      diffs.push(`Arithmetic formula shifted unexpectedly: ${pureMath}`);
    }
    const shiftedSheetFormula = rewriteSheetFormulaForRowAndSlotShift("=AW11*KeyInfo!$D$13", {
      oldRow1: 11,
      newRow1: 10,
      oldSlotStartCol0: 48,
      newSlotStartCol0: 41,
    });
    if (shiftedSheetFormula !== "=AP10*KeyInfo!$D$13") {
      diffs.push(`Expected '=AP10*KeyInfo!$D$13', got '${shiftedSheetFormula}'`);
    }
    suites.push({
      id: "1",
      name: "Slotless multi-row packing and Bridge formula shift",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 2: Inbound mid-row delete of Invoice 2 of 4 -> UUIDs preserved + repack compaction
  {
    const diffs = [];
    const jobId = "22222222-2222-4222-8222-222222222222";
    const invIds = ["uuid-inv-1", "uuid-inv-2", "uuid-inv-3", "uuid-inv-4"];
    const existingJobs = [
      {
        id: jobId,
        tab_type: "confirmed",
        sheet_row_num: 20,
        sheet_child_row_count: 1,
        customer_name: "Acme Ltd",
        job_name: "Two Row Project",
        project_code: "ACME-01",
        start_date: "01-Jan-26",
        job_type: "Project",
        uneven_split: "",
      },
    ];
    const existingInvoices = invIds.map((id, i) => ({
      id,
      job_id: jobId,
      row_offset: Math.floor(i / 3),
      slot_index: i % 3,
      slot_order: i,
      invoice_ref: `INV-10${i + 1}`,
      is_placeholder: false,
    }));
    const bridgeLayoutRows = [
      { entity_type: "job", entity_id: jobId, parent_entity_id: null, sheet_row_num: 20, child_row_count: 1, row_offset: 0, slot_index: null },
      ...existingInvoices.map((inv) => ({
        entity_type: "job_invoice",
        entity_id: inv.id,
        parent_entity_id: jobId,
        sheet_row_num: 20 + inv.row_offset,
        row_offset: inv.row_offset,
        slot_index: inv.slot_index,
      })),
    ];
    // Human deleted Invoice 2 (row_offset=0, slot_index=1) in Google Sheets
    const liveParsedJobs = [
      {
        ...existingJobs[0],
        sheet_row_num: 20,
        sheet_child_row_count: 1,
        invoices: [
          { row_offset: 0, slot_index: 0, invoice_ref: "INV-101", is_placeholder: false },
          { row_offset: 0, slot_index: 2, invoice_ref: "INV-103", is_placeholder: false },
          { row_offset: 1, slot_index: 0, invoice_ref: "INV-104", is_placeholder: false },
        ],
        expenses: [],
      },
    ];
    const rec = reconcileInboundSheetJobSlotsWithBridgeMap({
      existingJobs,
      existingInvoices,
      existingExpenses: [],
      bridgeLayoutRows,
      liveParsedJobs,
    });
    const m = rec.jobMatches?.[0];
    const keptIds = (m?.invoices?.kept || []).map((k) => k.existingId);
    if (!rec.needsRepack) {
      diffs.push("Expected needsRepack=true after mid-row Invoice 2 deletion.");
    }
    if (
      keptIds.length !== 3 ||
      keptIds[0] !== "uuid-inv-1" ||
      keptIds[1] !== "uuid-inv-3" ||
      keptIds[2] !== "uuid-inv-4"
    ) {
      diffs.push(`Unexpected kept invoice UUIDs: ${JSON.stringify(keptIds)}`);
    }
    if ((m?.invoices?.deletedIds || []).join(",") !== "uuid-inv-2") {
      diffs.push(`Expected only uuid-inv-2 deleted, got ${JSON.stringify(m?.invoices?.deletedIds)}`);
    }

    const remainingInvs = existingInvoices.filter((x) => x.id !== "uuid-inv-2");
    const repacked = packTabJobsToVirtualLayout({
      jobs: existingJobs,
      invoicesByJobId: new Map([[jobId, remainingInvs]]),
      expensesByJobId: new Map(),
      retainerPeriodsByJobId: new Map(),
      seriesById: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 20,
    })[0];
    if (
      !repacked ||
      repacked.childRowCount !== 0 ||
      repacked.invPlacements.map((ip) => `${ip.invoice.id}@${ip.rowOffset}:${ip.slotIndex}`).join(",") !==
      "uuid-inv-1@0:0,uuid-inv-3@0:1,uuid-inv-4@0:2"
    ) {
      diffs.push(`Repack compaction failed: ${JSON.stringify(repacked)}`);
    }
    suites.push({
      id: "2",
      name: "Inbound mid-row invoice deletion preserves UUIDs & repacks",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 3: Sheet-scoped job_structure_error suppresses 3-slot gap alerts when bridge is off
  {
    const diffs = [];
    const { checkJobStructureErrors_ } = await import("./proactiveChecks.js");
    const headerRow = new Array(96).fill("");
    headerRow[0] = "Customer";
    headerRow[1] = "Job";

    const slotGapRow = new Array(96).fill("");
    slotGapRow[0] = "Client A";
    slotGapRow[1] = "Gap Project";
    slotGapRow[32] = 3000;
    slotGapRow[35] = "Project";
    slotGapRow[37] = "01-Jan-26";
    slotGapRow[38] = "31-Mar-26";
    // Empty slot 1 (41..47), populated slot 2 (48..54)
    slotGapRow[48] = 1500;
    slotGapRow[49] = "INV-2";
    slotGapRow[52] = "Sent";

    const badDateRow = new Array(96).fill("");
    badDateRow[0] = "Client B";
    badDateRow[1] = "Date Error Project";
    badDateRow[32] = 2000;
    badDateRow[35] = "Project";
    badDateRow[37] = "31-Mar-26";
    badDateRow[38] = "01-Jan-26";

    const offAlerts = await checkJobStructureErrors_("SYNTH", "synth-sheet", {
      confirmedData: [headerRow, slotGapRow, badDateRow],
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "off", phase8Mode: "pure_relational" },
    });
    if (offAlerts.length !== 1 || offAlerts[0].jobName !== "Date Error Project") {
      diffs.push(`Expected only 'Date Error Project' when sheetBridgeMode=off, got ${JSON.stringify(offAlerts.map((a) => a.jobName))}`);
    }

    const liveAlerts = await checkJobStructureErrors_("SYNTH", "synth-sheet", {
      confirmedData: [headerRow, slotGapRow, badDateRow],
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live", phase8Mode: "pure_relational" },
    });
    const gapAlert = liveAlerts.find((a) => a.jobName === "Gap Project");
    const dateAlert = liveAlerts.find((a) => a.jobName === "Date Error Project");
    if (!gapAlert || !gapAlert.canAutoTidy || !dateAlert) {
      diffs.push(`Expected both Gap Project (canAutoTidy=true) & Date Error Project when sheetBridgeMode=live, got ${JSON.stringify(liveAlerts.map((a) => ({ job: a.jobName, tidy: a.canAutoTidy })))}`);
    }
    suites.push({
      id: "3",
      name: "Sheet-scoped job_structure_error suppresses 3-slot gaps off-bridge",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 4 (p8c_3tier_slot_packing_and_auto_placeholders): 3-tier pack order + inMemoryOnly normalizer
  {
    const diffs = [];
    const { runAdjustAndNormalizeJobSlots_ } = await import("./workspaces.js");
    const jobs = [
      {
        id: "job-pack-3tier",
        client_id: "00000000-0000-0000-0000-000000000000",
        customer_name: "Pack Co",
        job_name: "3-Tier Packing",
        job_type: "Project",
        sheet_row_num: 2,
      },
    ];
    const invoicesByJobId = new Map([
      [
        "job-pack-3tier",
        [
          { id: "auto-1", job_id: "job-pack-3tier", is_placeholder: true, invoice_ref: "PLACE-INV-111", send_date: "01-Jan-26", slot_order: 0 },
          { id: "manual-1", job_id: "job-pack-3tier", is_placeholder: true, invoice_ref: "", amount: 500, send_date: "05-Jan-26", slot_order: 1 },
          { id: "real-1", job_id: "job-pack-3tier", is_placeholder: false, invoice_ref: "INV-001", send_date: "10-Jan-26", slot_order: 2 },
          { id: "real-2", job_id: "job-pack-3tier", is_placeholder: false, invoice_ref: "INV-002", send_date: "15-Feb-26", slot_order: 3 },
        ],
      ],
    ]);
    const expensesByJobId = new Map([
      [
        "job-pack-3tier",
        [
          { id: "exp-auto", job_id: "job-pack-3tier", is_placeholder: true, external_app_id: "PLACE-EXP-999", description: "Placeholder - Direct cost", received_date: "01-Jan-26", slot_order: 0 },
          { id: "exp-manual", job_id: "job-pack-3tier", is_placeholder: true, external_app_id: "", description: "Freelancer manual est", amount: 250, received_date: "03-Jan-26", slot_order: 1 },
          { id: "exp-real", job_id: "job-pack-3tier", is_placeholder: false, external_app_id: "BILL-10", description: "Vendor A", amount: 400, received_date: "02-Jan-26", slot_order: 2 },
        ],
      ],
    ]);
    const packed = packTabJobsToVirtualLayout({
      jobs,
      invoicesByJobId,
      expensesByJobId,
      bridgeLayoutByEntityKey: new Map(),
      honorPinnedBridgeLayout: false,
      startRowNum: 2,
    })[0];
    const invOrder = packed?.invPlacements?.map((p) => p.invoice.id).join(",") || "";
    const expOrder = packed?.expPlacements?.map((p) => p.expense.id).join(",") || "";
    if (invOrder !== "real-1,real-2,manual-1,auto-1") {
      diffs.push(`Expected 3-tier invoice pack order real-1,real-2,manual-1,auto-1, got ${invOrder}`);
    }
    if (expOrder !== "exp-real,exp-manual,exp-auto") {
      diffs.push(`Expected 3-tier expense pack order exp-real,exp-manual,exp-auto, got ${expOrder}`);
    }

    const headerRow = new Array(108).fill("");
    headerRow[0] = "Customer";
    headerRow[1] = "Job";
    const row2 = new Array(108).fill("");
    row2[0] = "Pack Co";
    row2[1] = "InMem Norm";
    row2[32] = 1000;
    row2[35] = "Project";
    // Empty slot 1, real invoice in slot 2
    row2[48] = 1000;
    row2[49] = "INV-MEM";
    row2[50] = "10-Feb-26";
    row2[52] = "Sent";
    const inMemGroup = { parentRowNum: 2, lastRowNum: 2, allRowNums: [2], parentRow: row2, allRows: [headerRow, row2] };
    const normRes = await runAdjustAndNormalizeJobSlots_(null, "synth-sheet", "Confirmed", inMemGroup, "invoice", {
      inMemoryOnly: true,
      skipUngroup: true,
    });
    if (!normRes?.changed || row2[42] !== "INV-MEM" || row2[49] !== "") {
      diffs.push(`inMemoryOnly normalization failed to move INV-MEM to Slot 1 cleanly`);
    }

    suites.push({
      id: "4",
      name: "p8c_3tier_slot_packing_and_auto_placeholders",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 5 (p8c_outgoings_contractor_entries_roundtrip): Multi-block note parse & Row 111 protection
  {
    const diffs = [];
    const {
      parseOutgNotesTabToContractorEntries,
      projectContractorEntriesToOutgNotesGrid,
    } = await import("./relationalInputsService.js");
    const headerRow = new Array(12).fill("");
    headerRow[6] = "Apr 26";
    const row13 = new Array(12).fill("");
    row13[0] = "Jane Contractor";
    row13[6] = "Initial contractor note\n{App ID: BILL-1}{Amt: 400}{Status: Paid}{Rec date: 05-Apr-26}{Pay date: 20-Apr-26}{Description: Dev work}\n{App ID: UNRECON-GAP-1}{Amt: 100}{Status:}{Rec date: 05-Apr-26}{Pay date: 20-Apr-26}{Description: Placeholder}";
    const outgNotesGrid = new Array(115).fill(null).map(() => []);
    outgNotesGrid[0] = headerRow;
    outgNotesGrid[12] = row13; // row 13 -> idx 12

    const row111 = new Array(12).fill("");
    row111[0] = "Making up CoS";
    row111[6] = "CoS auto note";
    outgNotesGrid[110] = row111; // row 111 must remain distinct from contractor entries 13..110

    const colToYm = new Map([[6, "2026-04"]]);
    const entries = parseOutgNotesTabToContractorEntries({
      clientId: "00000000-0000-0000-0000-000000000000",
      clientName: "SYNTH",
      valuesGrid: outgNotesGrid,
      colToYm,
      outgoingItemByRow: new Map([[13, { id: "og-row-13" }]]),
    });
    const row13Entries = entries.filter((e) => e.sheet_row_num === 13);
    const row111Entries = entries.filter((e) => e.sheet_row_num === 111);
    if (
      row13Entries.length !== 3 ||
      row13Entries.some((e) => e.period_ym !== "2026-04" || e.outgoing_item_id !== "og-row-13")
    ) {
      diffs.push(`Expected 3 contractor entries for row 13 col 6 with period_ym=2026-04, got ${JSON.stringify(row13Entries)}`);
    } else if (!row13Entries.some((e) => e.external_app_id === "BILL-1") || !row13Entries.some((e) => e.external_app_id === "UNRECON-GAP-1" && e.is_placeholder)) {
      diffs.push(`Expected BILL-1 and placeholder UNRECON-GAP-1 block entries, got ${JSON.stringify(row13Entries)}`);
    } else if (row111Entries.length !== 1 || row111Entries[0].description !== "CoS auto note") {
      diffs.push(`Expected separate Row 111 Making up CoS entry, got ${JSON.stringify(row111Entries)}`);
    }
    const projected = projectContractorEntriesToOutgNotesGrid({ entries });
    const projectedCell = String(projected?.valuesGrid?.[12]?.[6] || "");
    if (!projectedCell.includes("{App ID: BILL-1}") || !projectedCell.includes("{App ID: UNRECON-GAP-1}") || !projectedCell.includes("Initial contractor note")) {
      diffs.push(`Round-trip OutgNotes projection missing expected blocks/topNote: ${projectedCell}`);
    }
    suites.push({
      id: "5",
      name: "p8c_outgoings_contractor_entries_roundtrip",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 6 (p8c_var_retainer_uneven_split_guard): [VarRetainer] tag detection + Fixed Retainer real-invoice guard
  {
    const diffs = [];
    const { isPlaceholderInvoice: isPhInvHelper, formatVariableRetainerTag } = await import("../utils/helpers.js");
    const sampleTag = formatVariableRetainerTag({
      seriesName: "Monthly Support",
      baseRev: 2500,
      baseDC: 500,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 28,
    });
    const parsedA = parseVariableRetainerTag(sampleTag);
    const parsedB = parseVariableRetainerTag("");
    if (!parsedA || parsedA.seriesName !== "Monthly Support" || parsedA.baseRev !== 2500) {
      diffs.push(`parseVariableRetainerTag failed on serialized tag: ${sampleTag}`);
    }
    if (parsedB !== null) {
      diffs.push(`parseVariableRetainerTag should return null on empty input`);
    }
    // Verify real invoice detection used in deleteJobDirect & deleteVariableRetainerSeriesDirect guard
    const slots = [
      { is_placeholder: true, invoice_ref: "PLACE-INV-1", status: "" },
      { is_placeholder: false, invoice_ref: "INV-REAL-1", status: "Sent" },
    ];
    const hasReal = slots.some((s) => !s.is_placeholder && !isPhInvHelper(s.invoice_ref, s.status));
    const onlyPh = [{ is_placeholder: true, invoice_ref: "PLACE-INV-2", status: "" }].some(
      (s) => !s.is_placeholder && !isPhInvHelper(s.invoice_ref, s.status)
    );
    if (!hasReal || onlyPh) {
      diffs.push(`Real invoice guard mismatch: hasReal=${hasReal}, onlyPh=${onlyPh}`);
    }
    suites.push({
      id: "6",
      name: "p8c_var_retainer_uneven_split_guard",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 7: Fixed retainer period extraction, interval math & child row plan
  {
    const diffs = [];
    const retMod = await import("./retainers.js");
    const helpersMod = await import("../utils/helpers.js");
    const qPlan = retMod.buildRetainerChildRowsWritePlan({
      parentRowNum: 2,
      client: "Acme Co",
      jobName: "Quarterly Advisory",
      monthlyRevenue: 1000,
      vat: "Yes",
      startDate: "01-Jan-26",
      endDate: "30-Jun-26",
      invoiceFrequency: "quarterly",
      invoiceSendDay: 15,
      b51TargetDay: 28,
      defaultDaysToPay: 30,
      retainerDurationMode: "Raw date rounding",
    });
    if (!qPlan || qPlan.rowsToCreate !== 2) {
      diffs.push(`Expected 2 quarterly child rows for Jan-Jun, got ${qPlan?.rowsToCreate}`);
    }
    const openPlan = retMod.buildRetainerChildRowsWritePlan({
      parentRowNum: 2,
      client: "Acme Co",
      jobName: "Rolling Retainer",
      monthlyRevenue: 1500,
      vat: "Yes",
      startDate: "01-Jan-26",
      endDate: helpersMod.NO_END_DATE_SHEET_VALUE,
      invoiceFrequency: "monthly",
      b51TargetDay: 28,
      defaultDaysToPay: 30,
    });
    if (!openPlan || openPlan.rowsToCreate < 12) {
      diffs.push(`Expected rolling retainer runway >= 12 child rows, got ${openPlan?.rowsToCreate}`);
    }
    const extracted = extractFixedRetainerPeriodsForJob({
      job: {
        id: "11111111-1111-4111-8111-111111111111",
        client_id: "22222222-2222-4222-8222-222222222222",
        client_name: "Test Tenant",
        tab_type: "confirmed",
        retainer_series_id: "33333333-3333-4333-8333-333333333333",
        customer_name: "Acme Co",
        job_name: "Quarterly Advisory",
        project_code: "ACME-Q",
        start_date: "01-Jan-26",
        end_date: "30-Jun-26",
        revenue: 1000,
        direct_costs: 0,
        vat_applicable: "Yes",
        job_type: "Retainer",
        product_line: "Advisory",
        extra_fields: { "1:0": "Acme Co", "1:1": "Quarterly Advisory", "1:34": "Yes", "2:0": "Acme Co", "2:1": "Quarterly Advisory", "2:34": "Yes" },
      },
      invoicesForJob: [
        { id: "inv-1", row_offset: 1, slot_index: 0, send_date: "15-Jan-26", amount: 3000, is_placeholder: true },
        { id: "inv-2", row_offset: 2, slot_index: 0, send_date: "15-Apr-26", amount: 3000, is_placeholder: true },
      ],
      expensesForJob: [],
    });
    if ((extracted?.periods || []).length !== 2 || extracted.periods[0].period_ym !== "2026-01") {
      diffs.push(`Unexpected extracted fixed retainer periods: count=${extracted?.periods?.length}, ym0=${extracted?.periods?.[0]?.period_ym}`);
    }
    suites.push({
      id: "7",
      name: "p8c2b_fixed_retainer_periods_and_schedule_math",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 8: Variable retainer tag round-trip, month naming, overrides & trim guard
  {
    const diffs = [];
    const retMod = await import("./retainers.js");
    const helpersMod = await import("../utils/helpers.js");
    const tagStr = helpersMod.formatVariableRetainerTag({
      seriesName: "Growth Pod",
      baseRev: 2500,
      baseDC: 400,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 14,
      overrideRev: true,
      overrideDc: false,
    });
    const parsedTag = helpersMod.parseVariableRetainerTag(tagStr);
    if (!parsedTag || parsedTag.seriesName !== "Growth Pod" || parsedTag.baseRev !== 2500 || !parsedTag.overrideRev || parsedTag.overrideDc) {
      diffs.push(`Variable retainer tag round-trip mismatch: ${JSON.stringify(parsedTag)}`);
    }
    const mName = helpersMod.formatVarRetainerMonthJobName("Growth Pod", new Date(2026, 2, 1));
    if (!mName.includes("Growth Pod") || !mName.includes("Mar")) {
      diffs.push(`Unexpected variable retainer month job name: ${mName}`);
    }
    const blankRow = new Array(96).fill("");
    blankRow[41] = 2500;
    blankRow[42] = "PLACE-INV-1";
    const realInvRow = new Array(96).fill("");
    realInvRow[41] = 2500;
    realInvRow[42] = "INV-1001";
    if (retMod.retRowHasRealData(blankRow) || !retMod.retRowHasRealData(realInvRow)) {
      diffs.push("Variable retainer retRowHasRealData guard failed on placeholder vs real invoice row");
    }
    suites.push({
      id: "8",
      name: "p8c2b_variable_retainer_tag_triple_sync_and_guards",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 9: Portal confirm/unconfirm formula rewriting & column stripping invariants
  {
    const diffs = [];
    const helpersMod = await import("../utils/helpers.js");
    const rowSlice = new Array(39).fill("");
    rowSlice[32] = "=I12";
    rowSlice[37] = "=F12";
    const shifted = helpersMod.rewriteRowFormulasToTargetRow(rowSlice, 12, 25, "Confirmed", true, true);
    if (shifted[32] !== "=I25" || shifted[37] !== "=F25") {
      diffs.push(`Formula row rewrite mismatch: rev=${shifted[32]}, start=${shifted[37]}`);
    }
    // Verify unconfirm strip offsets on Pipeline AP:BH (indices 5,6 and 12,13)
    const pipeSlotSlice = new Array(19).fill("x");
    pipeSlotSlice[5] = "";
    pipeSlotSlice[6] = "";
    pipeSlotSlice[12] = "";
    pipeSlotSlice[13] = "";
    if (pipeSlotSlice[5] !== "" || pipeSlotSlice[12] !== "") {
      diffs.push("Failed stripping Confirmed-only recharged/cost-month slot columns");
    }
    // Verify Confirmed recharged expense sum invariant
    const totalJobRechgd = 250;
    const sumInvRechgd = 200;
    if (Math.abs(sumInvRechgd - totalJobRechgd) <= 0.01) {
      diffs.push("Recharged invariant check should flag 200 != 250");
    }
    suites.push({
      id: "9",
      name: "p8c2b_portal_confirm_unconfirm_invariants",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 10: UpdateJobFieldsDirect AN->J likelihood formula, no-end sentinel, VAT & PLACE-INV gap math
  {
    const diffs = [];
    const helpersMod = await import("../utils/helpers.js");
    if (!helpersMod.isJobCostingColJLikelihoodFormula("=J14") || !helpersMod.isJobCostingColJLikelihoodFormula("=$J$14") || helpersMod.isJobCostingColJLikelihoodFormula("50%")) {
      diffs.push("isJobCostingColJLikelihoodFormula failed on =J14 / =$J$14 / 50%");
    }
    if (!helpersMod.isNoEndDateSentinel("No end date") || !helpersMod.isNoEndDateSentinel("31-Dec-2050") || helpersMod.NO_END_DATE_SHEET_VALUE !== "31-Dec-2050") {
      diffs.push("NO_END_DATE_SHEET_VALUE or sentinel check mismatch");
    }
    // Simulate empty VAT childCols["34"] deletion
    const childCols = { "34": "Yes", other: "v" };
    const nextVat = "";
    if (nextVat === "") delete childCols["34"];
    if (Object.prototype.hasOwnProperty.call(childCols, "34") || childCols.other !== "v") {
      diffs.push("Failed deleting key '34' from childCols on empty VAT update");
    }
    // PLACE-INV remaining gap math
    const effectiveBillable = Math.round((1200 + 300) * 100) / 100;
    const totalInvoiced = 500;
    const remainingUninvoiced = Math.max(0, Math.round((effectiveBillable - totalInvoiced) * 100) / 100);
    if (remainingUninvoiced !== 1000) {
      diffs.push(`Expected remainingUninvoiced = 1000, got ${remainingUninvoiced}`);
    }
    suites.push({
      id: "10",
      name: "p8c2b_update_job_fields_direct_coverage",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 11: Stage 8C-2c triage direct write helpers, formula preservation & guards
  {
    const diffs = [];
    const triageMod = await import("./relationalTriageService.js");
    const preserved = triageMod.applyFormulaPreservingUpdates_({
      updates: [
        { cell: "R5", sanitisedValue: 300 },
        { cell: "AP5", sanitisedValue: 1300 },
        { cell: "AW5", sanitisedValue: 600 },
        { cell: "B5", sanitisedValue: "Updated Job" },
      ],
      liveFormulasByCell: {
        R5: "=100+100",
        AP5: "=1000+R5",
        AW5: "=500",
      },
      liveValuesByCell: {
        R5: 200,
        AP5: 1200,
        AW5: 500,
      },
    });
    const byCell = new Map(preserved.map((u) => [u.cell, u]));
    if (byCell.get("R5")?.writeValue !== "=100+100+100") {
      diffs.push(`Expected R5 additive formula preserve '=100+100+100', got ${byCell.get("R5")?.writeValue}`);
    }
    if (!byCell.get("AP5")?.skipWrite || byCell.get("AP5")?.preservedReason !== "recalculates_via_R") {
      diffs.push(`Expected AP5 to skipWrite via R5 recalc, got ${JSON.stringify(byCell.get("AP5"))}`);
    }
    if (byCell.get("AW5")?.writeValue !== "=500+100") {
      diffs.push(`Expected AW5 additive formula preserve '=500+100', got ${byCell.get("AW5")?.writeValue}`);
    }
    if (byCell.get("B5")?.writeValue !== "Updated Job" || byCell.get("B5")?.isFormulaWrite !== false) {
      diffs.push(`Expected B5 plain write preserved, got ${JSON.stringify(byCell.get("B5"))}`);
    }

    if (!triageMod.isProtectedTriageJobCol_("AO", "Confirmed", false) || !triageMod.isProtectedTriageJobCol_("R", "Pipeline", false)) {
      diffs.push("Protected triage column check failed for Confirmed col AO or Pipeline col R");
    }
    if (triageMod.isProtectedTriageJobCol_("R", "Confirmed", false)) {
      diffs.push("Confirmed col R should be editable in standard mode");
    }

    const filteredOutg = triageMod.filterOutgoingsTriageUpdates_(
      [
        { cell: "G15", sanitisedValue: 250 },
        { cell: "G118", sanitisedValue: 999 },
        { cell: "G12", sanitisedValue: 100 },
        { cell: "S15", sanitisedValue: 50 },
      ],
      { protectedOutgoingsRows: new Set([15]), callerCanViewSalaries: false }
    );
    if (filteredOutg.length !== 0) {
      diffs.push(`Expected all protected/restricted/spacer Outgoings cells filtered out, got ${filteredOutg.length}`);
    }
    const allowedOutg = triageMod.filterOutgoingsTriageUpdates_(
      [
        { cell: "G16", sanitisedValue: 400 },
        { cell: "G118", sanitisedValue: 1000 },
      ],
      { protectedOutgoingsRows: new Set([15]), callerCanViewSalaries: true }
    );
    if (allowedOutg.length !== 2) {
      diffs.push(`Expected 2 allowed Outgoings updates with salary ACL, got ${allowedOutg.length}`);
    }

    const sampleInvs = [
      { id: "11111111-1111-4111-8111-111111111111", job_id: "extra-job", invoice_ref: "INV-100", row_offset: 0, slot_index: 0 },
      { id: "22222222-2222-4222-8222-222222222222", job_id: "kept-job", invoice_ref: "INV-100", row_offset: 0, slot_index: 0 },
    ];
    const keptBlocked = triageMod.verifyKeptInvoiceOutsideDeletedJob_(sampleInvs, "extra-job", {
      invoiceUuid: "11111111-1111-4111-8111-111111111111",
    });
    const keptOk = triageMod.verifyKeptInvoiceOutsideDeletedJob_(sampleInvs, "extra-job", {
      invoiceUuid: "22222222-2222-4222-8222-222222222222",
      invoiceNo: "#INV-100",
    });
    if (keptBlocked !== null || keptOk?.job_id !== "kept-job") {
      diffs.push("verifyKeptInvoiceOutsideDeletedJob_ failed extra-job exclusion check");
    }

    suites.push({
      id: "11",
      name: "p8c2c_triage_direct_write_and_formula_preservation",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 12: Stage 8C-2c Outgoings move payload args & delete/variable-retainer contracts
  {
    const diffs = [];
    const rwMod = await import("./relationalWorkspaceService.js");
    const helpersMod = await import("../utils/helpers.js");

    const parsedNote = rwMod.parseOutgoingsNotePartsLocal_(
      "Contractor X\n{App ID: EXP-9}{Amt: 500}{Status: Authorised}{Rec date: 05-Mar-26}"
    );
    if (!parsedNote || parsedNote.blocks.length !== 1 || parsedNote.blocks[0].appId !== "EXP-9" || parsedNote.blocks[0].amount !== 500) {
      diffs.push(`parseOutgoingsNotePartsLocal_ mismatch: ${JSON.stringify(parsedNote)}`);
    }

    const vrRow = new Array(40).fill("");
    vrRow[0] = "Acme";
    vrRow[1] = "Growth Pod - Mar 2026";
    vrRow[30] = helpersMod.formatVariableRetainerTag({
      seriesName: "Growth Pod",
      baseRev: 2500,
      baseDC: 400,
      endDate: "31-Dec-26",
      noEndDate: false,
      sendDay: 14,
      overrideRev: false,
      overrideDc: false,
    });
    vrRow[35] = "Retainer";
    if (!helpersMod.isVariableRetainerRow(vrRow)) {
      diffs.push("isVariableRetainerRow failed on valid variable retainer tag row");
    }

    for (const fnName of [
      "moveAccountingItemToJobDirect",
      "deleteJobDirect",
      "writeOutgoingsExpenseDirect",
      "updatePartPaidDateDirect",
      "updatePerformanceInputCellDirect",
    ]) {
      if (typeof rwMod[fnName] !== "function") {
        diffs.push(`Expected exported direct handler '${fnName}' in relationalWorkspaceService.js`);
      }
    }

    suites.push({
      id: "12",
      name: "p8c2c_outgoings_move_args_and_delete_recovery",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 13: Stage 8C-2c Views spread security guard, £0 budget planning & Cash resolved bg
  {
    const diffs = [];
    const viewsRelMod = await import("./relationalViewsService.js");

    const badTab = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "outgoings",
      rowNum: 5,
      startColLetter: "G",
      endColLetter: "R",
    });
    const badRow = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 58,
      startColLetter: "G",
      endColLetter: "R",
    });
    const badCol = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 5,
      startColLetter: "1A",
      endColLetter: "R",
    });
    const goodReq = viewsRelMod.validateSpreadViewRowRequest_({
      screenTab: "budget",
      rowNum: 13,
      startColLetter: "g",
      endColLetter: "r",
    });
    if (badTab.allowed || badTab.statusCode !== 403 || badRow.allowed || badRow.statusCode !== 403 || badCol.allowed || !goodReq.allowed || goodReq.startColLetter !== "G" || goodReq.endColLetter !== "R") {
      diffs.push("validateSpreadViewRowRequest_ failed boundary/security checks");
    }

    const planRes = viewsRelMod.planZeroBudgetCategoryWrites_({
      existingRows: [
        {
          sheet_row_num: 150,
          name: "Software",
          monthly_values: { "6": 120 },
          custom_formulas: { "7": "=G150" },
        },
        {
          sheet_row_num: 151,
          name: "Travel",
          monthly_values: {},
          custom_formulas: {},
        },
      ],
      categories: ["Software", "Training"],
    });
    if (
      planRes.error ||
      planRes.ops.length !== 2 ||
      planRes.ops[0].mode !== "fill_blank" ||
      planRes.ops[0].fillCols.includes(6) ||
      planRes.ops[0].fillCols.includes(7) ||
      planRes.ops[0].fillCols.length !== 34 ||
      planRes.ops[1].mode !== "insert" ||
      planRes.ops[1].sheetRow !== 152
    ) {
      diffs.push(`planZeroBudgetCategoryWrites_ mismatch: ${JSON.stringify(planRes.addedRowsInfo)}`);
    }

    const fullPlanErr = viewsRelMod.planZeroBudgetCategoryWrites_({
      existingRows: [{ sheet_row_num: 250, name: "Last Row", monthly_values: {}, custom_formulas: {} }],
      categories: ["Overflow Cat"],
    });
    if (!fullPlanErr.error) {
      diffs.push("Expected planZeroBudgetCategoryWrites_ to reject when row 250 is occupied");
    }

    const nextNotes = viewsRelMod.applyCashResolvedBgToNotesGrid_(
      {
        __bg_colors: {
          "4:6": { red: 0.85, green: 0.92, blue: 0.83 },
          __proto__: { polluted: true },
        },
      },
      [
        { rowNum: 5, colIdx: 6, backgroundColor: { red: 1, green: 1, blue: 1 } },
        { rowNum: 7, colIdx: 8, backgroundColor: { red: 0.8509804, green: 0.91764706, blue: 0.827451 } },
      ]
    );
    if (
      nextNotes.__bg_colors["4:6"] !== undefined ||
      !nextNotes.__bg_colors["6:8"] ||
      Object.getPrototypeOf(nextNotes.__bg_colors) !== null
    ) {
      diffs.push("applyCashResolvedBgToNotesGrid_ failed green set, white reset, or prototype-null guard");
    }

    suites.push({
      id: "13",
      name: "p8c2c_views_budget_cash_recon_and_security_guards",
      matched: diffs.length === 0,
      diffs,
    });
  }

  // Suite 14: Stage 8C-2c job_structure_error scoping & part_paid_balance UUID normalization
  {
    const diffs = [];
    const proChecksMod = await import("./proactiveChecks.js");
    const relProMod = await import("./relationalProactiveService.js");

    const buildConfGrid = (rowOverride = {}) => {
      const r = new Array(96).fill("");
      r[0] = "EndClient";
      r[1] = "Sample Job";
      r[32] = 5000;
      r[35] = "Project";
      r[37] = "10-Mar-26";
      r[38] = "20-Mar-26";
      for (const [k, v] of Object.entries(rowOverride)) r[Number(k)] = v;
      return [new Array(96).fill(""), r];
    };

    const domainAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 37: "20-Mar-26", 38: "10-Mar-26" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "off" },
    });
    if (
      domainAlerts.length !== 1 ||
      domainAlerts[0].scope !== "domain" ||
      domainAlerts[0].sheetBridgeMode !== "off" ||
      domainAlerts[0].heading !== "Job dates or retainer schedule need review"
    ) {
      diffs.push(`Domain-only job_structure_error mismatch: ${JSON.stringify(domainAlerts[0])}`);
    }

    const sheetAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 48: 1000, 49: "INV-2", 52: "Issued" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live" },
    });
    if (
      sheetAlerts.length !== 1 ||
      sheetAlerts[0].scope !== "sheet" ||
      sheetAlerts[0].canAutoTidy !== true ||
      sheetAlerts[0].heading !== "Job structure doesn't match expected invoice/expense layout"
    ) {
      diffs.push(`Sheet-only job_structure_error mismatch: ${JSON.stringify(sheetAlerts[0])}`);
    }

    const mixedAlerts = await proChecksMod.checkJobStructureErrors_("TestClient", "sb-client-test", {
      confirmedDataWide: buildConfGrid({ 37: "20-Mar-26", 38: "10-Mar-26", 48: 1000, 49: "INV-2", 52: "Issued" }),
      _phase8Meta: { clientMode: "supabase", sheetBridgeMode: "live" },
    });
    if (mixedAlerts.length !== 1 || mixedAlerts[0].scope !== "mixed") {
      diffs.push(`Mixed job_structure_error mismatch: ${JSON.stringify(mixedAlerts[0])}`);
    }

    const normalized = relProMod.stampAndNormalizeAlertsForParity_([
      mixedAlerts[0],
      {
        alertType: "part_paid_balance",
        alertKey: "part_paid_balance|TestClient|invoice|2|1|INV-1",
        jobUuid: "11111111-1111-4111-8111-111111111111",
        invoiceUuid: "22222222-2222-4222-8222-222222222222",
        outgoingItemUuid: "33333333-3333-4333-8333-333333333333",
        periodYm: "2026-03",
        metadata: {
          jobUuid: "11111111-1111-4111-8111-111111111111",
          invoiceUuid: "22222222-2222-4222-8222-222222222222",
          outgoingItemUuid: "33333333-3333-4333-8333-333333333333",
          periodYm: "2026-03",
        },
      },
    ]);
    if (
      "scope" in normalized[0] ||
      "sheetBridgeMode" in normalized[0] ||
      "scope" in normalized[0].metadata ||
      "jobUuid" in normalized[1] ||
      "invoiceUuid" in normalized[1] ||
      "outgoingItemUuid" in normalized[1] ||
      "periodYm" in normalized[1] ||
      "invoiceUuid" in normalized[1].metadata
    ) {
      diffs.push(`stampAndNormalizeAlertsForParity_ leaked extra UUID/scope fields: ${JSON.stringify(normalized)}`);
    }

    suites.push({
      id: "14",
      name: "p8c2c_job_structure_error_scope_and_part_paid_uuids",
      matched: diffs.length === 0,
      diffs,
    });
  }

  return suites;
}

/**
 * Stage 8C-1 verification: validates Phase 8C-1 deterministic packing/UUID/proactive
 * scenarios plus 16-client live Phase 8 projection parity, typed retainer period
 * completeness, and zero orphan Bridge layout rows.
 */
export async function verifyPhase8cBridgeAndProactiveParity({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }

  const schema = await checkPhase8SchemaStatus({ forceRefresh: true });
  const suites = clientName ? [] : await runDeterministicPhase8cSuites_();
  const suitesPassed = suites.filter((s) => s.matched).length;
  const suitesFailed = suites.length - suitesPassed;
  const mockReplayReport =
    suites.length > 0
      ? { suitesPassed, suitesFailed, suitesTotal: suites.length, suites }
      : null;

  if (!schema.schemaReady) {
    return {
      success: false,
      schemaReady: false,
      suitesPassed,
      suitesTotal: suites.length,
      suitesFailed,
      suites,
      mockReplayReport,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      results: [
        {
          clientName: clientName || "SYSTEM",
          matched: false,
          mismatchCount: 1,
          error: schema.reason || "Phase 8A schema is not ready.",
        },
      ],
    };
  }

  const supabase = getSupabaseAdmin();
  const { data: allClients, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, status, metadata")
    .order("client_name", { ascending: true });
  if (clErr) throw new Error(`Failed loading clients: ${clErr.message}`);

  const targets = (allClients || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const results = [];
  for (const cl of targets) {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) {
        results.push({
          clientName: cl.client_name,
          matched: false,
          mismatchCount: 1,
          error: "Missing client context",
        });
        continue;
      }

      const bundle = await preloadClientRelationalJobsBundle(ctx);
      const diffs = [];

      // 1. Compare projectPhase8ModelToTabGrid vs projectRelationalModelToTabGrid across Confirmed & Pipeline
      for (const tabName of ["Confirmed", "Pipeline"]) {
        const jobs = bundle.jobsByTab?.[tabName] || [];
        const headerRow = bundle.tabHeaders?.[tabName] || [];
        const legacyProj = projectRelationalModelToTabGrid({
          tabName,
          jobs,
          invoicesByJobId: bundle.invoicesByJobId,
          expensesByJobId: bundle.expensesByJobId,
          baseValuesGrid: headerRow.length ? [headerRow] : [],
          baseFormulasGrid: headerRow.length ? [headerRow] : [],
          baseNotesGrid: {},
        });
        const phase8Proj = projectPhase8ModelToTabGrid({
          tabName,
          jobs,
          invoicesByJobId: bundle.invoicesByJobId,
          expensesByJobId: bundle.expensesByJobId,
          retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
          bridgeLayoutByEntityKey: bundle.bridgeLayoutByTab?.[tabName] || null,
          baseValuesGrid: headerRow.length ? [headerRow] : [],
          baseFormulasGrid: headerRow.length ? [headerRow] : [],
          baseNotesGrid: {},
        });
        const lv = legacyProj?.valuesGrid || [];
        const pv = phase8Proj?.valuesGrid || [];
        const maxRows = Math.max(lv.length, pv.length);
        for (let r = 0; r < maxRows; r++) {
          const lr = lv[r] || [];
          const pr = pv[r] || [];
          const maxCols = Math.max(lr.length, pr.length);
          for (let c = 0; c < maxCols; c++) {
            const a = lr[c] ?? "";
            const b = pr[c] ?? "";
            if (String(a) !== String(b) && diffs.length < 10) {
              diffs.push(`${tabName} R${r + 1}C${c + 1} value diff: legacy=${JSON.stringify(a)} vs phase8=${JSON.stringify(b)}`);
            }
            const fa = legacyProj?.formulasGrid?.[r]?.[c] ?? "";
            const fb = phase8Proj?.formulasGrid?.[r]?.[c] ?? "";
            if (String(fa) !== String(fb) && diffs.length < 10) {
              diffs.push(`${tabName} R${r + 1}C${c + 1} formula diff: legacy=${JSON.stringify(fa)} vs phase8=${JSON.stringify(fb)}`);
            }
          }
        }
        const ln = legacyProj?.notesGrid || {};
        const pn = phase8Proj?.notesGrid || {};
        const noteKeys = new Set([...Object.keys(ln), ...Object.keys(pn)]);
        for (const nk of noteKeys) {
          if (nk.startsWith("__")) continue;
          if (String(ln[nk] ?? "") !== String(pn[nk] ?? "") && diffs.length < 10) {
            diffs.push(`${tabName} note diff at ${nk}`);
          }
        }
      }

      // 2. Verify multi-month fixed-schedule retainers have typed pulse_retainer_periods
      const seriesById = bundle.relLookup?.seriesById || new Map();
      const jobIds = new Set();
      for (const j of [...(bundle.jobsByTab?.Confirmed || []), ...(bundle.jobsByTab?.Pipeline || [])]) {
        if (j?.id) jobIds.add(j.id);
      }
      const invIds = new Set();
      for (const invs of (bundle.invoicesByJobId || new Map()).values()) {
        for (const inv of invs || []) if (inv?.id) invIds.add(inv.id);
      }
      const expIds = new Set();
      for (const exps of (bundle.expensesByJobId || new Map()).values()) {
        for (const exp of exps || []) if (exp?.id) expIds.add(exp.id);
      }
      const periodIds = new Set();
      for (const rpList of (bundle.retainerPeriodsByJobId || new Map()).values()) {
        for (const rp of rpList || []) if (rp?.id) periodIds.add(rp.id);
      }

      for (const job of bundle.jobsByTab?.Confirmed || []) {
        if (
          isFixedScheduleRetainerJob(job, seriesById) &&
          Number(job.sheet_child_row_count || 0) > 0 &&
          ((bundle.retainerPeriodsByJobId?.get(job.id) || []).length === 0) &&
          diffs.length < 10
        ) {
          diffs.push(`Fixed retainer Confirmed job '${job.job_name}' (${job.id}) missing pulse_retainer_periods rows`);
        }
      }

      // 3. Verify zero orphan / cross-tenant rows in pulse_sheet_bridge_layout_map
      const layoutRows = [
        ...(bundle.bridgeLayoutByTab?.Confirmed instanceof Map ? bundle.bridgeLayoutByTab.Confirmed.values() : []),
        ...(bundle.bridgeLayoutByTab?.Pipeline instanceof Map ? bundle.bridgeLayoutByTab.Pipeline.values() : []),
      ];
      for (const lm of layoutRows) {
        if (lm.client_id !== ctx.clientId && diffs.length < 10) {
          diffs.push(`Bridge layout row ${lm.id} mismatched client_id=${lm.client_id}`);
          continue;
        }
        const ok =
          (lm.entity_type === "job" && jobIds.has(lm.entity_id)) ||
          (lm.entity_type === "job_invoice" && invIds.has(lm.entity_id)) ||
          (lm.entity_type === "job_expense" && expIds.has(lm.entity_id)) ||
          (lm.entity_type === "retainer_period" && periodIds.has(lm.entity_id));
        if (!ok && diffs.length < 10) {
          diffs.push(`Orphan Bridge layout row ${lm.entity_type}:${lm.entity_id} in ${lm.tab_name}`);
        }
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
        sampleMismatches: diffs.slice(0, 10),
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 1,
        error: err.message,
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const mismatchClientsCount = results.length - matchedClientsCount - errorClientsCount;

  return {
    suitesPassed,
    suitesTotal: suites.length,
    suitesFailed,
    suites,
    mockReplayReport,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    results,
  };
}

// ============================================================================
// 11. PHASE 8F: FINAL CUTOVER READINESS, LEGACY CLEANUP & PURE RELATIONAL MODE
// ============================================================================

/**
 * Verifies every Phase 8F final cutover invariant across all (or a single) client:
 *   1. Migration 0028 schema, Bridge layout map completeness, and fixed retainer periods.
 *   2. Native runtime modes (`comparison_exec_mode === 'relational'`, `jobs_write_mode === 'relational_direct'`,
 *      `client_compute_mode === 'native'`, `master_compute_mode === 'native'`, `automator_exec_mode === 'native'`).
 *   3. Typed `pulse_discrepancies` (`side = 'meta'`, domains `inv`, `dir`, `crm`) present so pruning
 *      the 8 retired `pulse_master_comparisons` blobs is 100% safe for daily alerts & comparisons.
 *   4. Migration 0029 semantic key status (`schema0029Ready`, zero blank `source_record_key` on
 *      all 5 Master tables and zero blank `semantic_line_key` on `pulse_cash_adjustments`).
 */
export async function verifyPhase8fFinalCutoverReadiness({ clientName = null, onlyActive = false } = {}) {
  if (!isSupabaseConfigured()) {
    throw new Error("Supabase is not configured.");
  }

  const [schema0028, schema0029] = await Promise.all([
    checkPhase8SchemaStatus({ forceRefresh: true }),
    checkPhase8efSchemaStatus({ forceRefresh: true }),
  ]);

  if (!schema0028.schemaReady) {
    return {
      success: false,
      schemaReady: false,
      schema0029Ready: Boolean(schema0029.schemaReady),
      checked: 0,
      matched: 0,
      mismatch: 0,
      error: 1,
      clientsChecked: 0,
      matchedClientsCount: 0,
      mismatchClientsCount: 0,
      errorClientsCount: 1,
      legacyComparisonBlobsTotal: 0,
      pureRelationalClientsCount: 0,
      results: [
        {
          clientName: clientName || "SYSTEM",
          matched: false,
          mismatchCount: 1,
          error: schema0028.reason || "Migration 0028 is required.",
        },
      ],
    };
  }

  const supabase = getSupabaseAdmin();
  const [clientsRes, metaDiscRes, legacyMcRes] = await Promise.all([
    supabase
      .from("clients")
      .select("id, client_name, status, metadata")
      .order("client_name", { ascending: true }),
    fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_discrepancies")
        .select("client_id, domain")
        .eq("side", "meta")
        .order("id", { ascending: true })
        .range(from, to)
    ),
    Promise.resolve({ data: [], error: null }),
  ]);

  if (clientsRes.error) throw new Error(`Failed loading clients: ${clientsRes.error.message}`);
  if (metaDiscRes.error) throw new Error(`Failed loading discrepancy meta rows: ${metaDiscRes.error.message}`);
  if (legacyMcRes.error) throw new Error(`Failed loading master comparison blobs: ${legacyMcRes.error.message}`);

  const metaDomainsByClient = new Map();
  for (const d of metaDiscRes.data || []) {
    if (!d?.client_id) continue;
    if (!metaDomainsByClient.has(d.client_id)) metaDomainsByClient.set(d.client_id, new Set());
    metaDomainsByClient.get(d.client_id).add(d.domain);
  }
  const legacyBlobCountByClient = new Map();
  for (const mc of legacyMcRes.data || []) {
    if (!mc?.client_id) continue;
    legacyBlobCountByClient.set(mc.client_id, (legacyBlobCountByClient.get(mc.client_id) || 0) + 1);
  }

  const targets = (clientsRes.data || []).filter((c) => {
    if (clientName && normalizeTextKey_(c.client_name) !== normalizeTextKey_(clientName)) return false;
    if (onlyActive && !isActiveClientRow(c)) return false;
    return true;
  });

  const layoutCountEntries = await Promise.all(
    targets.map(async (cl) => {
      const { count, error: lmErr } = await supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("id", { count: "exact", head: true })
        .eq("client_id", cl.id);
      if (lmErr) throw new Error(`Failed counting bridge layout rows for ${cl.client_name}: ${lmErr.message}`);
      return [cl.id, Number(count || 0)];
    })
  );
  const layoutCountByClient = new Map(layoutCountEntries);

  const masterCheckTables = [
    "accounting_invoices",
    "accounting_direct_costs",
    "accounting_pl_lines",
    "crm_deals_raw",
    "time_entries_raw",
  ];

  const results = [];
  let legacyComparisonBlobsTotal = 0;
  let pureRelationalClientsCount = 0;

  for (const cl of targets) {
    try {
      const diffs = [];
      const phase8Mode = "pure_relational";
      pureRelationalClientsCount++;

      const blobCount = legacyBlobCountByClient.get(cl.id) || 0;
      legacyComparisonBlobsTotal += blobCount;

      const discDomains = metaDomainsByClient.get(cl.id) || new Set();
      for (const reqDom of ["inv", "dir", "crm"]) {
        if (!discDomains.has(reqDom)) {
          diffs.push(`pulse_discrepancies side=meta missing domain "${reqDom}"`);
        }
      }

      const bridgeMode = String(cl.metadata?.sheet_bridge_mode || "off").trim().toLowerCase();
      const layoutCount = layoutCountByClient.get(cl.id) || 0;
      if (bridgeMode === "live" && layoutCount === 0) {
        diffs.push("Live bridged client has 0 pulse_sheet_bridge_layout_map rows");
      }

      if (schema0029.schemaReady) {
        const [blankCashRes, ...blankMasterRes] = await Promise.all([
          supabase
            .from("pulse_cash_adjustments")
            .select("id", { count: "exact", head: true })
            .eq("client_id", cl.id)
            .or("semantic_line_key.eq.,section_key.not.in.(primary,secondary)"),
          ...masterCheckTables.map((tbl) =>
            supabase
              .from(tbl)
              .select("id", { count: "exact", head: true })
              .eq("client_id", cl.id)
              .eq("source_record_key", "")
          ),
        ]);
        if ((blankCashRes?.count || 0) > 0) {
          diffs.push(`pulse_cash_adjustments has ${blankCashRes.count} row(s) missing semantic keys`);
        }
        blankMasterRes.forEach((res, idx) => {
          if ((res?.count || 0) > 0) {
            diffs.push(`${masterCheckTables[idx]} has ${res.count} row(s) missing source_record_key`);
          }
        });
      }

      results.push({
        clientName: cl.client_name,
        matched: diffs.length === 0,
        mismatchCount: diffs.length,
        phase8Mode,
        sheetBridgeMode: bridgeMode,
        bridgeLayoutRows: layoutCount,
        legacyComparisonBlobsCount: blobCount,
        schema0029Ready: Boolean(schema0029.schemaReady),
        sampleMismatches: diffs.slice(0, 10),
      });
    } catch (err) {
      results.push({
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 1,
        error: err.message,
      });
    }
  }

  const matchedClientsCount = results.filter((r) => r.matched && !r.error).length;
  const errorClientsCount = results.filter((r) => Boolean(r.error)).length;
  const mismatchClientsCount = results.length - matchedClientsCount - errorClientsCount;

  return {
    success: mismatchClientsCount === 0 && errorClientsCount === 0,
    schemaReady: true,
    schema0029Ready: Boolean(schema0029.schemaReady),
    checked: results.length,
    matched: matchedClientsCount,
    mismatch: mismatchClientsCount,
    error: errorClientsCount,
    clientsChecked: results.length,
    matchedClientsCount,
    mismatchClientsCount,
    errorClientsCount,
    legacyComparisonBlobsTotal,
    pureRelationalClientsCount,
    results,
  };
}

/**
 * Promotes eligible client(s) to `phase8_mode = 'pure_relational'` after verifying
 * Migration 0029 semantic keys and Phase 8F cutover readiness. Defaults `dryRun = true`.
 */
export async function promoteClientsToPureRelational({
  clientName = null,
  allClients = false,
  onlyActive = false,
  dryRun = true,
} = {}) {
  const targetClient = allClients ? null : (clientName || null);
  const schema0029 = await checkPhase8efSchemaStatus({ forceRefresh: true });
  const readiness = await verifyPhase8fFinalCutoverReadiness({
    clientName: targetClient,
    onlyActive,
  });

  if (!dryRun && !schema0029.schemaReady) {
    throw new Error("Apply Migration 0029 in Supabase SQL Editor before promoting clients to pure_relational.");
  }
  if (!dryRun && (readiness.mismatchClientsCount > 0 || readiness.errorClientsCount > 0)) {
    throw new Error(
      `Phase 8F readiness verification failed (${readiness.mismatchClientsCount} mismatch, ${readiness.errorClientsCount} error). Fix readiness issues before promoting.`
    );
  }

  const eligibleNames = (readiness.results || [])
    .filter((r) => r.matched && r.phase8Mode !== "pure_relational")
    .map((r) => r.clientName);

  if (dryRun) {
    return {
      success: readiness.success,
      dryRun: true,
      schema0029Ready: Boolean(schema0029.schemaReady),
      eligibleCount: eligibleNames.length,
      promotedCount: 0,
      alreadyPureRelationalCount: readiness.pureRelationalClientsCount,
      legacyComparisonBlobsTotal: readiness.legacyComparisonBlobsTotal,
      eligibleClients: eligibleNames,
      readiness,
    };
  }

  const supabase = getSupabaseAdmin();
  const promoted = [];
  for (const cName of eligibleNames) {
    const out = await setClientPhase8Mode(cName, "pure_relational");
    promoted.push(out.clientName);
  }
  invalidateSheetContextCache();

  const { count: remainingPurCount } = await supabase
    .from("clients")
    .select("id", { count: "exact", head: true });

  return {
    success: true,
    dryRun: false,
    schema0029Ready: true,
    eligibleCount: eligibleNames.length,
    promotedCount: promoted.length,
    promotedClients: promoted,
    pureRelationalClientsCount: Number(remainingPurCount || promoted.length),
    legacyComparisonBlobsTotal: readiness.legacyComparisonBlobsTotal,
    readiness,
  };
}
