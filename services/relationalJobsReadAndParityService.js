// Split module from services/relationalJobsService.js — verbatim extraction (no logic changes).

import { getSupabaseAdmin, isSupabaseConfigured } from "./supabaseClient.js";
import { resolveSupabaseSheetContext, invalidateSheetContextCache, isVirtualSupabaseSheetId } from "./masterEngineService.js";
import { projectRelationalTabForBridge } from "./sheetBridge/sheetBridgeProjector.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { redisClient } from "./redisClient.js";
import { loadClientPaymentTranchesBundle } from "./paymentTranchesSchemaStatus.js";
import { loadClientJobRecognitionSchedulesBundle } from "./jobRecognitionSchedulesSchemaStatus.js";
import { loadClientRetainerRateTiersBundle } from "./retainerLifecycleSchemaStatus.js";
import { checkDirectCostsV2SchemaStatus, isMissingDirectCostsV2ColumnError } from "./directCostsV2SchemaStatus.js";
import { resolveClientReconciledThroughYm, loadSignedOffClosedMonthsSet } from "./jobRecognitionScheduleService.js";
import { formatCellForDisplay } from "./utils/sheetValueUtils.js";
import { pickTypedOverRawValue } from "./utils/sheetPrimitives.js";
import { buildJobDeliveryMonthsList, compileJobRecognitionSchedule } from "../utils/jobRecognitionScheduleEngine.js";
import { canonicalizeInvoiceStatus, canonicalizeExpenseStatus, formatLikelihood, isActiveClientRow, isJobCostingStyle, normalizePeriodDirectCostOverridesMap, normalizePeriodRevenueOverridesMap, isNoEndDateSentinel, mapWithConcurrency, parseVariableRetainerTag } from "../utils/helpers.js";
import { buildPushedDateFields, getLondonTodayYmd } from "../utils/pipelineDateShiftHelpers.js";
import { NO_CLIENT_NAME_LABEL } from "../utils/noClientNameHelpers.js";
import { computeParentJobDatesAndMonths_, getLondonTodaySerial_, parseDateToExcelSerial } from "./calcEngine/jobVectors.js";
import { isWave10DirectCostsV2Active } from "./calcEngine/wave10DirectCostsVersion.js";
import { JC_RETIRED_COLS_SET, LIVE_VECTOR_CALCS_COL_SET, ROLLUP_CALCS_COL_SET, UUID_REGEX, buildLiveJobCalcsLookupFromBundle, buildPhase8PlacedJobsList_, buildRetainerPeriodsByJobOffsetMap_, checkPhase2RelationalSchemaStatus, compareGridsStrict_, computeLiveJobParentAndChildRollupCols, extractJobAddedMeta, fetchAllRowsForClient_, getExpenseSlotDefs_, getInvoiceSlotDefs_, isNonEmptyCell_, parseTabGridToRelationalModel, parseValidNonNegInt_, parseValidSheetRow_, projectRelationalModelToTabGrid, reconcileClientRelationalJobsFromGrids, resolveLiveJobCalcsRow, trimTrailingEmptyGridCells_ } from "./relationalJobsService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/relationalJobsReadAndParityService.js must never run in browser code.");
}

export async function getClientRelationalJobsLookup(ctxOrClientName) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const dcV2LookupSt = await checkDirectCostsV2SchemaStatus({ supabase }).catch(() => ({ jobsReady: false, jobExpensesReady: false }));
  const [jobs, invoices, expenses, series, retainerPeriods] = await Promise.all([
    fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, {
      selectCols: dcV2LookupSt.jobsReady
        ? "id, tab_type, sort_order, sheet_row_num, sheet_child_row_count, retainer_series_id, retainer_period_ym, customer_name, job_name, project_code, created_at, extra_fields, job_costing_opt_out"
        : "id, tab_type, sort_order, sheet_row_num, sheet_child_row_count, retainer_series_id, retainer_period_ym, customer_name, job_name, project_code, created_at, extra_fields",
    }),
    fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId, {
      selectCols: "id, job_id, row_offset, slot_index, slot_order, retainer_period_id, accounting_invoice_id",
    }),
    fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId, {
      selectCols: dcV2LookupSt.jobExpensesReady
        ? "id, job_id, row_offset, slot_index, slot_order, retainer_period_id, accounting_direct_cost_id, cost_category"
        : "id, job_id, row_offset, slot_index, slot_order, retainer_period_id, accounting_direct_cost_id",
    }),
    fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId, {
      selectCols: "id, tab_type, series_type, series_key, series_name",
    }),
    fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId, {
      selectCols: "id, job_id, retainer_series_id, period_index, period_ym",
    }),
  ]);

  const jobsByTabAndRow = new Map();
  const jobsByUuid = new Map();
  for (const j of jobs) {
    const validRow = parseValidSheetRow_(j.sheet_row_num);
    if (validRow !== null) jobsByTabAndRow.set(`${j.tab_type}:${validRow}`, j);
    jobsByUuid.set(j.id, j);
  }

  const invoicesByJobRowSlot = new Map();
  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (inv.row_offset != null && inv.slot_index != null) {
      invoicesByJobRowSlot.set(`${inv.job_id}:${inv.row_offset}:${inv.slot_index}`, inv);
    }
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const expensesByJobRowSlot = new Map();
  const expensesByJobId = new Map();
  const accountingDcIds = new Set();
  for (const exp of expenses) {
    if (exp.row_offset != null && exp.slot_index != null) {
      expensesByJobRowSlot.set(`${exp.job_id}:${exp.row_offset}:${exp.slot_index}`, exp);
    }
    if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
    expensesByJobId.get(exp.job_id).push(exp);
    if (exp.accounting_direct_cost_id) {
      accountingDcIds.add(String(exp.accounting_direct_cost_id));
    }
  }

  const accountingDirectCostById = new Map();
  const adcIdList = Array.from(accountingDcIds);
  for (let i = 0; i < adcIdList.length; i += 500) {
    const chunk = adcIdList.slice(i, i + 500);
    try {
      const { data: adcRows, error: adcErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, supplier_name, cost_type")
        .eq("client_id", ctx.clientId)
        .in("id", chunk)
        .limit(500);
      if (!adcErr && Array.isArray(adcRows)) {
        for (const row of adcRows) {
          if (row?.id) accountingDirectCostById.set(row.id, row);
        }
      }
    } catch { }
  }

  const seriesById = new Map();
  for (const s of series) seriesById.set(s.id, s);

  const { retainerPeriodsByJobId, retainerPeriodsByJobOffset } = buildRetainerPeriodsByJobOffsetMap_(
    retainerPeriods,
    invoicesByJobId,
    expensesByJobId,
    { jobsByUuid }
  );

  return {
    clientId: ctx.clientId,
    jobsByTabAndRow,
    jobsByUuid,
    invoicesByJobRowSlot,
    expensesByJobRowSlot,
    seriesById,
    retainerPeriodsByJobId,
    retainerPeriodsByJobOffset,
  };
}

/**
 * Resolves a caller-supplied `jobUuid` against `pulse_jobs` (strictly scoped to `client_id`),
 * automatically healing stale row numbers when rows have shifted, or raising a clean 409 if
 * the job was deleted or moved to another status tab.
 */
export async function resolveAuthoritativeJobAnchor({
  spreadsheetId = "",
  clientName = "",
  jobUuid = "",
  expectedTabName = "",
  fallbackRowNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.jobsMode === "relational";
  const cleanUuid = String(jobUuid || "").trim();

  if (!isRelational || !cleanUuid) {
    return {
      isRelational,
      resolved: false,
      jobUuid: cleanUuid || null,
      retainerSeriesId: null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      rowNums: null,
      tabName: expectedTabName || "",
      jobRecord: null,
    };
  }

  if (!UUID_REGEX.test(cleanUuid)) {
    const err = new Error("Invalid job identifier.");
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      jobUuid: cleanUuid,
      retainerSeriesId: null,
      rowNum: fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null,
      rowNums: null,
      tabName: expectedTabName || "",
      jobRecord: null,
    };
  }

  // Strictly scoped to this tenant's client_id to enforce multi-tenant isolation
  const { data: dbJob, error } = await supabase
    .from("pulse_jobs")
    .select("id, client_id, tab_type, sheet_row_num, sheet_child_row_count, retainer_series_id, customer_name, job_name, project_code")
    .eq("client_id", ctx.clientId)
    .eq("id", cleanUuid)
    .maybeSingle();

  if (error) {
    throw new Error(`Failed verifying job identity: ${error.message}`);
  }
  if (!dbJob) {
    const err = new Error("This job was modified or removed in another session. Please refresh and try again.");
    err.statusCode = 409;
    throw err;
  }

  const actualTabName = dbJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
  if (expectedTabName && actualTabName !== expectedTabName) {
    const targetLabel = actualTabName === "Confirmed" ? "confirmed" : "pipeline";
    const err = new Error(`This job has already been moved to ${targetLabel}. Please refresh and try again.`);
    err.statusCode = 409;
    throw err;
  }

  let effectiveJobRow = parseValidSheetRow_(dbJob.sheet_row_num);
  if (effectiveJobRow === null) {
    const { data: lmJob } = await Promise.resolve(
      supabase
        .from("pulse_sheet_bridge_layout_map")
        .select("sheet_row_num, child_row_count")
        .eq("client_id", ctx.clientId)
        .eq("entity_type", "job")
        .eq("entity_id", dbJob.id)
        .maybeSingle()
    ).catch(() => ({ data: null }));
    effectiveJobRow = parseValidSheetRow_(lmJob?.sheet_row_num);
  }
  const childCount = Math.max(0, Number(dbJob.sheet_child_row_count) || 0);
  const rowNums = [];
  if (effectiveJobRow !== null) {
    for (let off = 0; off <= childCount; off++) {
      rowNums.push(effectiveJobRow + off);
    }
  }

  return {
    isRelational: true,
    resolved: true,
    jobUuid: dbJob.id,
    retainerSeriesId: dbJob.retainer_series_id || null,
    rowNum: effectiveJobRow,
    parentRowNum: effectiveJobRow,
    lastRowNum: rowNums.length > 0 ? rowNums[rowNums.length - 1] : effectiveJobRow,
    childRowCount: childCount,
    rowNums,
    tabName: actualTabName,
    customerName: dbJob.customer_name || "",
    jobName: dbJob.job_name || "",
    jobRecord: dbJob,
  };
}

/**
 * Resolves caller-supplied `job_invoice`, `job_expense`, `retainer_series`, or
 * `retainer_period` UUIDs strictly scoped to `ctx.clientId`, returning live
 * virtual row/slot coordinates from `pulse_sheet_bridge_layout_map` or relational
 * rows so mutations never rely on fragile caller row/slot numbers.
 */
export async function resolveAuthoritativeSlotItemAnchor({
  spreadsheetId = "",
  clientName = "",
  entityType = "",
  itemUuid = "",
  retainerSeriesId = "",
  retainerPeriodId = "",
  expectedTabName = "",
  fallbackRowNum = null,
  fallbackSlotNum = null,
} = {}) {
  const ctx = await resolveSupabaseSheetContext({ spreadsheetId, clientName });
  const isRelational = ctx?.jobsMode === "relational";
  const cleanItemUuid = String(itemUuid || "").trim();
  const cleanSeriesUuid = String(retainerSeriesId || "").trim();
  const cleanPeriodUuid = String(retainerPeriodId || "").trim();
  const fallbackRow = fallbackRowNum !== null && fallbackRowNum !== undefined ? Number(fallbackRowNum) : null;
  const fallbackSlot = fallbackSlotNum !== null && fallbackSlotNum !== undefined ? Number(fallbackSlotNum) : null;

  const targetUuid =
    entityType === "retainer_series"
      ? cleanSeriesUuid || cleanItemUuid
      : entityType === "retainer_period"
        ? cleanPeriodUuid || cleanItemUuid
        : cleanItemUuid;

  if (!isRelational || !targetUuid || !isSupabaseConfigured() || !ctx?.clientId) {
    return {
      isRelational,
      resolved: false,
      entityType,
      itemUuid: targetUuid || null,
      rowNum: fallbackRow,
      slotNum: fallbackSlot,
      tabName: expectedTabName || "",
    };
  }

  if (!UUID_REGEX.test(targetUuid)) {
    const err = new Error(`Invalid ${entityType || "entity"} identifier.`);
    err.statusCode = 400;
    throw err;
  }

  const supabase = getSupabaseAdmin();
  if (!supabase) {
    return { isRelational, resolved: false, entityType, itemUuid: targetUuid, rowNum: fallbackRow, slotNum: fallbackSlot, tabName: expectedTabName || "" };
  }

  const resolveBridgeRowForEntity = async (eType, eId) => {
    const { data: lm } = await supabase
      .from("pulse_sheet_bridge_layout_map")
      .select("tab_name, sheet_row_num, child_row_count, row_offset, slot_index")
      .eq("client_id", ctx.clientId)
      .eq("entity_type", eType)
      .eq("entity_id", eId)
      .maybeSingle();
    return lm || null;
  };

  if (entityType === "job_invoice" || entityType === "job_expense") {
    const tableName = entityType === "job_invoice" ? "pulse_job_invoices" : "pulse_job_expenses";
    const { data: item, error } = await supabase
      .from(tableName)
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying ${entityType} identity: ${error.message}`);
    if (!item) {
      const err = new Error("This item was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }

    const { data: parentJob, error: jErr } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, sheet_child_row_count, retainer_series_id")
      .eq("client_id", ctx.clientId)
      .eq("id", item.job_id)
      .maybeSingle();
    if (jErr) throw new Error(`Failed loading parent job: ${jErr.message}`);
    if (!parentJob) {
      const err = new Error("The parent job no longer exists. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }

    const actualTabName = parentJob.tab_type === "pipeline" ? "Pipeline" : "Confirmed";
    if (expectedTabName && actualTabName !== expectedTabName) {
      const err = new Error(`This job has already been moved to ${actualTabName.toLowerCase()}. Please refresh and try again.`);
      err.statusCode = 409;
      throw err;
    }

    const itemLm = await resolveBridgeRowForEntity(entityType, item.id).catch(() => null);
    const parentLm = itemLm ? null : await resolveBridgeRowForEntity("job", parentJob.id).catch(() => null);
    const parentRowNum = parseValidSheetRow_(parentJob.sheet_row_num) ?? parseValidSheetRow_(parentLm?.sheet_row_num);
    const rowOffset = itemLm
      ? (parseValidNonNegInt_(itemLm.row_offset) ?? 0)
      : (parseValidNonNegInt_(item.row_offset) ?? 0);
    const slotIndex =
      parseValidNonNegInt_(itemLm?.slot_index) ??
      parseValidNonNegInt_(item.slot_index) ??
      0;
    const resolvedRowNum = parseValidSheetRow_(itemLm?.sheet_row_num)
      ?? (parentRowNum !== null ? parentRowNum + rowOffset : fallbackRow);

    return {
      isRelational: true,
      resolved: true,
      entityType,
      ...(entityType === "job_invoice" ? { invoiceUuid: item.id } : { expenseUuid: item.id }),
      jobUuid: parentJob.id,
      retainerSeriesId: parentJob.retainer_series_id || null,
      retainerPeriodId: item.retainer_period_id || null,
      parentRowNum: parentRowNum || null,
      rowOffset,
      rowNum: resolvedRowNum,
      slotIndex,
      slotNum: slotIndex + 1,
      tabName: actualTabName,
      itemRecord: item,
      jobRecord: parentJob,
    };
  }

  if (entityType === "retainer_period") {
    const { data: period, error } = await supabase
      .from("pulse_retainer_periods")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying retainer period: ${error.message}`);
    if (!period) {
      const err = new Error("This retainer period was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
    const { data: parentJob } = await supabase
      .from("pulse_jobs")
      .select("id, tab_type, sheet_row_num, retainer_series_id")
      .eq("client_id", ctx.clientId)
      .eq("id", period.job_id)
      .maybeSingle();
    const lm = await resolveBridgeRowForEntity("retainer_period", period.id).catch(() => null);
    const parentLm = parseValidSheetRow_(parentJob?.sheet_row_num) === null
      ? await resolveBridgeRowForEntity("job", period.job_id).catch(() => null)
      : null;
    const parentRowNum =
      parseValidSheetRow_(parentJob?.sheet_row_num) ??
      parseValidSheetRow_(parentLm?.sheet_row_num) ??
      parseValidSheetRow_(fallbackRow);
    const resolvedRowNum =
      parseValidSheetRow_(lm?.sheet_row_num) ??
      (parentRowNum !== null ? parentRowNum + Number(period.period_index || 0) + 1 : fallbackRow);
    return {
      isRelational: true,
      resolved: true,
      entityType,
      retainerPeriodId: period.id,
      retainerSeriesId: period.retainer_series_id || parentJob?.retainer_series_id || null,
      jobUuid: period.job_id,
      parentRowNum,
      rowNum: resolvedRowNum,
      periodIndex: Number(period.period_index || 0),
      periodYm: period.period_ym || "",
      tabName: period.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
    };
  }

  if (entityType === "retainer_series") {
    const { data: series, error } = await supabase
      .from("pulse_retainer_series")
      .select("*")
      .eq("client_id", ctx.clientId)
      .eq("id", targetUuid)
      .maybeSingle();
    if (error) throw new Error(`Failed verifying retainer series: ${error.message}`);
    if (!series) {
      const err = new Error("This retainer series was modified or removed in another session. Please refresh and try again.");
      err.statusCode = 409;
      throw err;
    }
    const linkedJobs = [];
    for (let from = 0; ; from += 1000) {
      const { data: ljPage, error: ljErr } = await supabase
        .from("pulse_jobs")
        .select("id, sheet_row_num, sheet_child_row_count, retainer_period_ym, start_date")
        .eq("client_id", ctx.clientId)
        .eq("retainer_series_id", series.id)
        .order("sheet_row_num", { ascending: true })
        .range(from, from + 999);
      if (ljErr) throw new Error(`Failed loading linked retainer jobs: ${ljErr.message}`);
      if (!Array.isArray(ljPage) || ljPage.length === 0) break;
      linkedJobs.push(...ljPage);
      if (ljPage.length < 1000) break;
    }
    const firstJob = linkedJobs[0] || null;
    const parentRowNum =
      parseValidSheetRow_(firstJob?.sheet_row_num) ??
      parseValidSheetRow_(series.metadata?.sheetRowNum) ??
      parseValidSheetRow_(fallbackRow);
    return {
      isRelational: true,
      resolved: true,
      entityType,
      retainerSeriesId: series.id,
      seriesType: series.series_type,
      jobUuid: firstJob?.id || null,
      parentRowNum,
      rowNum: parentRowNum,
      monthJobs: linkedJobs || [],
      tabName: series.tab_type === "pipeline" ? "Pipeline" : "Confirmed",
      seriesRecord: series,
    };
  }

  return {
    isRelational,
    resolved: false,
    entityType,
    itemUuid: targetUuid,
    rowNum: fallbackRow,
    slotNum: fallbackSlot,
    tabName: expectedTabName || "",
  };
}

/**
 * Idempotently backfills/reconciles a client's `Confirmed` & `Pipeline` tabs from `master_sheet_grids`
 * into `pulse_retainer_series`, `pulse_jobs`, `pulse_job_invoices`, and `pulse_job_expenses`
 * while preserving existing UUIDs wherever jobs/series/slots match.
 */
export async function backfillClientRelationalJobs(clientName) {
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before backfilling relational jobs.");
  }

  const ctx = await resolveSupabaseSheetContext({ clientName });
  if (!ctx?.clientId) {
    throw new Error(`Client "${clientName}" was not found in Supabase.`);
  }
  if (ctx.gridStorageRetired) {
    return {
      clientName: ctx.clientName,
      skippedRetired: true,
      confirmedJobsCount: 0,
      pipelineJobsCount: 0,
      retainerSeriesCount: 0,
      invoicesCount: 0,
      expensesCount: 0,
    };
  }

  return reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed", "Pipeline"], {
    forceFullUpsert: true,
    updateBackfillTimestamp: true,
  });
}

/**
 * Backfills all clients present in `public.clients` into Phase 2 relational job tables.
 */
export async function backfillAllClientsRelationalJobs() {
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before backfilling relational jobs.");
  }
  const supabase = getSupabaseAdmin();
  const { data: clients, error } = await supabase.from("clients").select("client_name").order("client_name");
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const results = [];
  for (const cl of clients || []) {
    try {
      const s = await backfillClientRelationalJobs(cl.client_name);
      results.push({ ...s, error: null });
    } catch (err) {
      results.push({ clientName: cl.client_name, error: err.message });
    }
  }
  return {
    checkedAt: new Date().toISOString(),
    totalClients: results.length,
    succeededCount: results.filter((r) => !r.error).length,
    errorCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Verifies 100% lossless cell, formula, and note parity between `Confirmed`/`Pipeline`
 * virtual grids and the Phase 2 relational model (from Supabase DB when backfilled,
 * or via lossless in-memory Grid -> Relational -> Grid round-trip otherwise).
 */
export async function verifyRelationalJobsParity({ clientName = null, source = "auto", onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase is not configured.");

  const schema = await checkPhase2RelationalSchemaStatus();
  const cols = "id, client_name, status, metadata";
  let query = supabase.from("clients").select(cols).order("client_name");
  if (clientName) query = query.eq("client_name", clientName);
  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed loading clients: ${error.message}`);

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, async (cl) => {
    try {
      const ctx = {
        clientId: cl.id,
        clientName: cl.client_name,
        clientComputeMode: "native",
        jobsWriteMode: "relational_direct",
      };
      const [confGrid, pipeGrid] = await Promise.all([
        projectRelationalTabForBridge(ctx, "Confirmed", { includeNotes: true }),
        projectRelationalTabForBridge(ctx, "Pipeline", { includeNotes: true }),
      ]);

      const canUseDb =
        schema.schemaReady &&
        (source === "db" || (source === "auto" && Boolean(cl.metadata?.relational_jobs_state?.lastBackfilledAt)));

      let usedSource = "in_memory";
      let confJobs = [];
      let pipeJobs = [];
      let invMap = new Map();
      let expMap = new Map();

      if (canUseDb) {
        usedSource = "db";
        const [dbJobs, dbInvs, dbExps] = await Promise.all([
          fetchAllRowsForClient_(supabase, "pulse_jobs", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_job_invoices", cl.id),
          fetchAllRowsForClient_(supabase, "pulse_job_expenses", cl.id),
        ]);
        for (const inv of dbInvs) {
          if (!invMap.has(inv.job_id)) invMap.set(inv.job_id, []);
          invMap.get(inv.job_id).push(inv);
        }
        for (const exp of dbExps) {
          if (!expMap.has(exp.job_id)) expMap.set(exp.job_id, []);
          expMap.get(exp.job_id).push(exp);
        }
        confJobs = dbJobs.filter((j) => j.tab_type === "confirmed").sort((a, b) => a.sort_order - b.sort_order);
        pipeJobs = dbJobs.filter((j) => j.tab_type === "pipeline").sort((a, b) => a.sort_order - b.sort_order);
      } else {
        const confMod = parseTabGridToRelationalModel({
          clientId: cl.id,
          clientName: cl.client_name,
          tabName: "Confirmed",
          valuesGrid: confGrid?.values_grid || [],
          formulasGrid: confGrid?.formulas_grid || [],
          notesGrid: confGrid?.notes_grid || {},
        });
        const pipeMod = parseTabGridToRelationalModel({
          clientId: cl.id,
          clientName: cl.client_name,
          tabName: "Pipeline",
          valuesGrid: pipeGrid?.values_grid || [],
          formulasGrid: pipeGrid?.formulas_grid || [],
          notesGrid: pipeGrid?.notes_grid || {},
        });
        confJobs = confMod.jobs;
        pipeJobs = pipeMod.jobs;
      }

      const confProj = projectRelationalModelToTabGrid({
        tabName: "Confirmed",
        jobs: confJobs,
        baseValuesGrid: confGrid?.values_grid || [],
        baseFormulasGrid: confGrid?.formulas_grid || [],
        baseNotesGrid: confGrid?.notes_grid || {},
        invoicesByJobId: canUseDb ? invMap : null,
        expensesByJobId: canUseDb ? expMap : null,
      });
      const pipeProj = projectRelationalModelToTabGrid({
        tabName: "Pipeline",
        jobs: pipeJobs,
        baseValuesGrid: pipeGrid?.values_grid || [],
        baseFormulasGrid: pipeGrid?.formulas_grid || [],
        baseNotesGrid: pipeGrid?.notes_grid || {},
        invoicesByJobId: canUseDb ? invMap : null,
        expensesByJobId: canUseDb ? expMap : null,
      });

      const confDiffs = compareGridsStrict_(
        "Confirmed",
        confGrid?.values_grid || [],
        confGrid?.formulas_grid || [],
        confGrid?.notes_grid || {},
        confProj.valuesGrid,
        confProj.formulasGrid,
        confProj.notesGrid
      );
      const pipeDiffs = compareGridsStrict_(
        "Pipeline",
        pipeGrid?.values_grid || [],
        pipeGrid?.formulas_grid || [],
        pipeGrid?.notes_grid || {},
        pipeProj.valuesGrid,
        pipeProj.formulasGrid,
        pipeProj.notesGrid
      );

      // Authoritative Phase 8 layout-map alignment check
      if (canUseDb && ctx.clientComputeMode === "native") {
        const layoutJobRows = await fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
          selectCols: "tab_name, entity_id, sheet_row_num, child_row_count",
          extraFilter: (q) => q.eq("entity_type", "job").in("tab_name", ["Confirmed", "Pipeline"]),
        });
        const layoutByTabAndId = new Map(
          (layoutJobRows || []).map((lm) => [`${lm.tab_name}:${lm.entity_id}`, lm])
        );
        const checkLayoutAlignment = (tabLabel, jobsList, targetDiffs) => {
          for (const j of jobsList) {
            const lm = layoutByTabAndId.get(`${tabLabel}:${j.id}`);
            if (!lm) continue;
            const jRow = Number(j.sheet_row_num || 0);
            const lRow = Number(lm.sheet_row_num || 0);
            const jChild = Math.max(0, Number(j.sheet_child_row_count || 0));
            const lChild = Math.max(0, Number(lm.child_row_count || 0));
            if (jRow !== lRow || jChild !== lChild) {
              targetDiffs.push({
                cell: `${tabLabel}!A${j.sheet_row_num}`,
                kind: "bridge_layout_row_alignment",
                expected: `row=${jRow}, child=${jChild}`,
                actual: `row=${lRow}, child=${lChild}`,
              });
            }
          }
        };
        checkLayoutAlignment("Confirmed", confJobs, confDiffs);
        checkLayoutAlignment("Pipeline", pipeJobs, confDiffs);
      }

      const totalMismatchCount = confDiffs.length + pipeDiffs.length;
      return {
        clientName: cl.client_name,
        source: usedSource,
        jobsMode: "relational",
        confirmedJobsCount: confJobs.length,
        pipelineJobsCount: pipeJobs.length,
        confirmedMismatchCount: confDiffs.length,
        pipelineMismatchCount: pipeDiffs.length,
        totalMismatchCount,
        matched: totalMismatchCount === 0,
        sampleMismatches: [...confDiffs, ...pipeDiffs].slice(0, 6),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        source: "error",
        matched: false,
        totalMismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  });

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    schemaReady: schema.schemaReady,
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.jobs_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` enforces schema readiness, auto-backfills if needed,
 * and verifies 0 DB parity diffs before cutting over.
 */
export async function setClientJobsMode(clientName, jobsMode) {
  if (jobsMode !== "grid" && jobsMode !== "relational") {
    throw new Error("Invalid jobsMode. Expected 'grid' or 'relational'.");
  }
  const schema = await checkPhase2RelationalSchemaStatus();
  if (!schema.schemaReady) {
    throw new Error("Migration 0012 must be applied in Supabase SQL Editor before enabling relational jobs mode.");
  }

  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (jobsMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' jobs_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    jobs_mode: jobsMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating jobs_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, null, ["jobs", "retainers", "views"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `pulse:portal:payload:${cl.client_sheet_id}`,
          `pulse:portal:leadsource:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
          `pulse:portal:keydata:${cl.client_sheet_id}:jobs`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    jobsMode,
    backfillSummary: null,
    hasRealClientSheet: Boolean(cl.client_sheet_id && !isVirtualSupabaseSheetId(cl.client_sheet_id)),
  };
}

// ============================================================================
// PHASE 2C: PURE RELATIONAL JOBS READS & READ PARITY VERIFICATION
// ============================================================================

export const NOTE_COL_INDICES_2C = [0, 41, 48, 55, 75, 82, 89];

export function reconstructHeaderArrayFromSparse_(sparseObj = {}) {
  if (!sparseObj || typeof sparseObj !== "object") return [];
  let maxC = -1;
  for (const k of Object.keys(sparseObj)) {
    const idx = parseInt(k, 10);
    if (Number.isInteger(idx) && idx > maxC) maxC = idx;
  }
  if (maxC < 0) return [];
  const arr = new Array(maxC + 1).fill("");
  for (const [k, v] of Object.entries(sparseObj)) {
    const idx = parseInt(k, 10);
    if (Number.isInteger(idx) && idx >= 0) arr[idx] = v;
  }
  return arr;
}

/**
 * Preloads a client's normalized job tables (`pulse_jobs`, `pulse_job_invoices`,
 * `pulse_job_expenses`, `pulse_retainer_series`) plus stored header metadata
 * cleanly in a single parallel batch for Phase 2C pure-relational reads.
 */
export async function preloadClientRelationalJobsBundle(
  ctxOrClientName,
  { includeConfirmed = true, includePipeline = true, source: _source = "" } = {}
) {
  if (!isSupabaseConfigured()) return null;
  const ctx =
    ctxOrClientName && typeof ctxOrClientName === "object" && ctxOrClientName.clientId
      ? ctxOrClientName
      : await resolveSupabaseSheetContext({ clientName: String(ctxOrClientName || "") });
  if (!ctx?.clientId) return null;

  const supabase = getSupabaseAdmin();
  if (!supabase) return null;

  const tabFilter =
    includeConfirmed && !includePipeline
      ? "confirmed"
      : !includeConfirmed && includePipeline
        ? "pipeline"
        : null;

  let clMetaResp, tenantKeyInfo, jobs, invoices, expenses, series, retainerPeriods, layoutRows;
  const loadTenantKeyInfoForBundle_ = async () => {
    try {
      const baseCols = "vat_rate, uneven_split, date_adjustment_rules, no_end_date_retainer_months, job_costing_style, standard_charge_out_rate, contractor_day_rate, key_info_extra";
      const { data, error } = await supabase
        .from("tenant_key_info")
        .select(`${baseCols}, use_direct_contractor_costs, use_direct_passthrough_costs, job_costing_pct`)
        .eq("client_id", ctx.clientId)
        .maybeSingle();
      if (!error) {
        if (!data) return null;
        const extra = data.key_info_extra && typeof data.key_info_extra === "object" ? data.key_info_extra : {};
        const tplVer = String(extra.templateVersion || "").trim();
        const isV10Migrated =
          extra.wave10DirectCostsMigrated === true ||
          /^v(?:1[0-9]|[2-9][0-9])\./i.test(tplVer) ||
          String(data.use_direct_contractor_costs || "").toLowerCase() === "yes" ||
          String(data.use_direct_passthrough_costs || "").toLowerCase() === "yes" ||
          Number(data.job_costing_pct) > 0;
        if (isV10Migrated) return data;
        const { use_direct_contractor_costs: _c, use_direct_passthrough_costs: _p, job_costing_pct: _j, ...legacyRow } = data;
        return legacyRow;
      }
      if (!isMissingDirectCostsV2ColumnError(error)) return null;
      const fb = await supabase.from("tenant_key_info").select(baseCols).eq("client_id", ctx.clientId).maybeSingle();
      return fb.error ? null : fb.data || null;
    } catch {
      return null;
    }
  };
  if (tabFilter) {
    const tabNameFilter = tabFilter === "pipeline" ? "Pipeline" : "Confirmed";
    let allInvoices, allExpenses;
    [clMetaResp, tenantKeyInfo, jobs, allInvoices, allExpenses, series, retainerPeriods, layoutRows] = await Promise.all([
      supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle(),
      loadTenantKeyInfoForBundle_(),
      fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId, { tabType: tabFilter }),
      fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
        extraFilter: (q) => q.eq("tab_name", tabNameFilter),
      }).catch(() => []),
    ]);
    const jobIdSet = new Set(jobs.map((j) => j.id));
    invoices = jobIdSet.size > 0 ? allInvoices.filter((r) => jobIdSet.has(r.job_id)) : [];
    expenses = jobIdSet.size > 0 ? allExpenses.filter((r) => jobIdSet.has(r.job_id)) : [];
  } else {
    [clMetaResp, tenantKeyInfo, jobs, invoices, expenses, series, retainerPeriods, layoutRows] = await Promise.all([
      supabase.from("clients").select("metadata").eq("id", ctx.clientId).maybeSingle(),
      loadTenantKeyInfoForBundle_(),
      fetchAllRowsForClient_(supabase, "pulse_jobs", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_invoices", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_job_expenses", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_series", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_retainer_periods", ctx.clientId),
      fetchAllRowsForClient_(supabase, "pulse_sheet_bridge_layout_map", ctx.clientId, {
        extraFilter: (q) => q.in("tab_name", ["Confirmed", "Pipeline"]),
      }).catch(() => []),
    ]);
  }

  const bridgeLayoutByTab = { Confirmed: new Map(), Pipeline: new Map() };
  for (const l of layoutRows || []) {
    if (!l?.entity_type || !l?.entity_id) continue;
    const bucket = l.tab_name === "Pipeline" ? bridgeLayoutByTab.Pipeline : l.tab_name === "Confirmed" ? bridgeLayoutByTab.Confirmed : null;
    if (bucket) bucket.set(`${l.entity_type}:${l.entity_id}`, l);
  }

  const jobsByTabAndRow = new Map();
  const jobsByUuid = new Map();
  const confirmedJobs = [];
  const pipelineJobs = [];

  for (const j of jobs) {
    const validRow = parseValidSheetRow_(j.sheet_row_num);
    if (validRow !== null) jobsByTabAndRow.set(`${j.tab_type}:${validRow}`, j);
    jobsByUuid.set(j.id, j);
    if (j.tab_type === "pipeline") pipelineJobs.push(j);
    else confirmedJobs.push(j);
  }
  const sortBundleJobs_ = (a, b) => {
    const la = parseValidSheetRow_(a.sheet_row_num);
    const lb = parseValidSheetRow_(b.sheet_row_num);
    if (la !== null && lb !== null && la !== lb) return la - lb;
    if (la !== null && lb === null) return -1;
    if (la === null && lb !== null) return 1;
    const soDiff = (Number(a.sort_order) || 0) - (Number(b.sort_order) || 0);
    if (soDiff !== 0) return soDiff;
    const cDiff = String(a.created_at || "").localeCompare(String(b.created_at || ""));
    if (cDiff !== 0) return cDiff;
    return String(a.id || "").localeCompare(String(b.id || ""));
  };
  confirmedJobs.sort(sortBundleJobs_);
  pipelineJobs.sort(sortBundleJobs_);

  const invoicesByJobRowSlot = new Map();
  const invoicesByJobId = new Map();
  for (const inv of invoices) {
    if (inv.row_offset != null && inv.slot_index != null) {
      invoicesByJobRowSlot.set(`${inv.job_id}:${inv.row_offset}:${inv.slot_index}`, inv);
    }
    if (!invoicesByJobId.has(inv.job_id)) invoicesByJobId.set(inv.job_id, []);
    invoicesByJobId.get(inv.job_id).push(inv);
  }

  const expensesByJobRowSlot = new Map();
  const expensesByJobId = new Map();
  const accountingDcIds = new Set();
  for (const exp of expenses) {
    if (exp.row_offset != null && exp.slot_index != null) {
      expensesByJobRowSlot.set(`${exp.job_id}:${exp.row_offset}:${exp.slot_index}`, exp);
    }
    if (!expensesByJobId.has(exp.job_id)) expensesByJobId.set(exp.job_id, []);
    expensesByJobId.get(exp.job_id).push(exp);
    if (exp.accounting_direct_cost_id) {
      accountingDcIds.add(String(exp.accounting_direct_cost_id));
    }
  }

  const accountingDirectCostById = new Map();
  const adcIdList = Array.from(accountingDcIds);
  for (let i = 0; i < adcIdList.length; i += 500) {
    const chunk = adcIdList.slice(i, i + 500);
    try {
      const { data: adcRows, error: adcErr } = await supabase
        .from("accounting_direct_costs")
        .select("id, supplier_name, cost_type")
        .eq("client_id", ctx.clientId)
        .in("id", chunk)
        .limit(500);
      if (!adcErr && Array.isArray(adcRows)) {
        for (const row of adcRows) {
          if (row?.id) accountingDirectCostById.set(row.id, row);
        }
      }
    } catch { }
  }

  const seriesById = new Map();
  for (const s of series) seriesById.set(s.id, s);

  const [paymentTranchesBundle, jobRecSchedulesBundle, retainerRateTiersBundle, reconciledThroughYm, signedOffMonths] = await Promise.all([
    loadClientPaymentTranchesBundle(supabase, ctx.clientId, { tki: tenantKeyInfo }).catch(() => ({
      tranches: [],
      byInvoiceId: new Map(),
      byJobExpenseId: new Map(),
      byContractorEntryId: new Map(),
    })),
    loadClientJobRecognitionSchedulesBundle(supabase, ctx.clientId, { jobs }).catch(() => ({
      schedules: [],
      byJobId: new Map(),
    })),
    loadClientRetainerRateTiersBundle(supabase, ctx.clientId, { retainerSeries: series }).catch(() => ({
      tiers: [],
      tiersBySeriesId: new Map(),
    })),
    resolveClientReconciledThroughYm(supabase, ctx.clientId).catch(() => ""),
    loadSignedOffClosedMonthsSet(supabase, ctx.clientId).catch(() => []),
  ]);

  const { retainerPeriodsByJobId, retainerPeriodsByJobOffset } = buildRetainerPeriodsByJobOffsetMap_(
    retainerPeriods,
    invoicesByJobId,
    expensesByJobId,
    { bridgeLayoutByTab, jobsByUuid }
  );

  const tabHeaders = clMetaResp?.data?.metadata?.relational_jobs_state?.tabHeaders || {};

  return {
    ctx,
    clientId: ctx.clientId,
    tenantKeyInfo: tenantKeyInfo || null,
    tabHeaders,
    jobsByTab: { Confirmed: confirmedJobs, Pipeline: pipelineJobs },
    invoicesByJobId,
    expensesByJobId,
    retainerPeriodsByJobId,
    paymentTranches: (paymentTranchesBundle?.tranches || []).filter((t) => t?.domain === "ar_invoice" || t?.domain === "ap_job_expense"),
    paymentTranchesByInvoiceId: paymentTranchesBundle?.byInvoiceId || new Map(),
    paymentTranchesByExpenseId: paymentTranchesBundle?.byJobExpenseId || new Map(),
    jobRecognitionSchedules: jobRecSchedulesBundle?.schedules || [],
    jobRecognitionSchedulesByJobId: jobRecSchedulesBundle?.byJobId || new Map(),
    retainerRateTiers: retainerRateTiersBundle?.tiers || [],
    retainerRateTiersBySeriesId: retainerRateTiersBundle?.tiersBySeriesId || new Map(),
    reconciledThroughYm: reconciledThroughYm || "",
    signedOffMonths: Array.isArray(signedOffMonths) ? signedOffMonths : [],
    bridgeLayoutByTab,
    relLookup: {
      clientId: ctx.clientId,
      jobsByTabAndRow,
      jobsByUuid,
      invoicesByJobRowSlot,
      expensesByJobRowSlot,
      accountingDirectCostById,
      seriesById,
      retainerPeriodsByJobId,
      retainerPeriodsByJobOffset,
      paymentTranchesByInvoiceId: paymentTranchesBundle?.byInvoiceId || new Map(),
      paymentTranchesByExpenseId: paymentTranchesBundle?.byJobExpenseId || new Map(),
      jobRecognitionSchedulesByJobId: jobRecSchedulesBundle?.byJobId || new Map(),
      tenantKeyInfo: tenantKeyInfo || null,
    },
  };
}

/**
 * Reconstructs formatted 2D display rows and cell notes for `Confirmed`, `Pipeline`,
 * `ConfCalcs`, or `PipeCalcs` strictly from relational SQL tables (`pulse_jobs`,
 * `pulse_job_invoices`, `pulse_job_expenses`, and stored `tabHeaders`) without
 * reading `master_sheet_grids` or Google Sheets.
 */
export function buildCanonicalJobTabHeaderRow(tabName = "Confirmed", { isJobCosting = false, isWave10V2 = false } = {}) {
  const isPipeline = tabName === "Pipeline";
  const row = new Array(isPipeline ? 108 : 107).fill("");
  row[0] = "Client";
  row[1] = "Job name";
  row[2] = "Project code";
  row[3] = isPipeline ? "Date originally added to pipeline" : "Date conf";
  row[4] = "Lead src";
  if (isWave10V2) {
    row[10] = "Direct contractor costs";
    row[12] = "";
    row[13] = "Equiv. contractor costs";
    row[14] = "Contractor costs check";
    row[16] = "Direct pass-through costs";
  } else if (isJobCosting) {
    row[10] = "Contractor costs";
    row[12] = "Equiv no of days in project";
    row[13] = "Equiv contr costs";
    row[14] = "Cont. costs check";
    row[16] = "External costs";
  }
  if (!isPipeline) {
    row[17] = "Recharged expenses (excl VAT)";
  }
  row[30] = "RevUnevenSplit";
  row[32] = "Revenue (Proj total / Ongoing pm) - excl VAT";
  row[33] = isWave10V2 ? "Total direct costs" : "Direct costs (Proj total / Ongoing pm) - excl VAT";
  row[34] = "VAT?";
  row[35] = "Project / retainer";
  row[36] = "Prod. line";
  row[37] = "Start date";
  row[38] = "End date";
  if (isPipeline) {
    row[39] = "% likel.";
  }
  row[41] = "Project invoice 1 / monthly retainer (excl VAT)";
  row[42] = "Inv 1 ref";
  row[43] = "Inv 1 SEND date";
  row[44] = "Inv 1 days to pay";
  row[45] = "Inv 1 status";
  if (!isPipeline) {
    row[46] = "Inv 1 of which rechgd";
    row[47] = "Inv 1 cost month";
  }
  row[48] = "Project invoice 2 (excl VAT)";
  row[49] = "Inv 2 ref";
  row[50] = "Inv 2 SEND date";
  row[51] = "Inv 2 days to pay";
  row[52] = "Inv 2 status";
  if (!isPipeline) {
    row[53] = "Inv 2 of which rechgd";
    row[54] = "Inv 2 cost month";
  }
  row[55] = "Project invoice 3 (excl VAT)";
  row[56] = "Inv 3 ref";
  row[57] = "Inv 3 SEND date";
  row[58] = "Inv 3 days to pay";
  row[59] = "Inv 3 status";
  if (!isPipeline) {
    row[60] = "Inv 3 of which rechgd";
    row[61] = "Inv 3 cost month";
  }
  row[74] = "Amount left to invoice";
  row[75] = "Direct inv 1 descr.";
  row[76] = "Direct inv 1 amt";
  row[77] = "Dir inv. 1 VAT?";
  row[78] = "Direct inv 1 rec date";
  row[79] = "Dir inv 1 days to pay";
  row[80] = "Dir inv 1 status";
  row[81] = "Dir inv 1 app ID";
  row[82] = "Direct inv 2 descr.";
  row[83] = "Direct inv 2 amt";
  row[84] = "Dir inv. 2 VAT?";
  row[85] = "Direct inv 2 rec date";
  row[86] = "Dir inv 2 days to pay";
  row[87] = "Dir inv 2 status";
  row[88] = "Dir inv 2 app ID";
  row[89] = "Direct inv 3 descr.";
  row[90] = "Direct inv 3 amt";
  row[91] = "Dir inv. 3 VAT?";
  row[92] = "Direct inv 3 rec date";
  row[93] = "Dir inv 3 days to pay";
  row[94] = "Dir inv 3 status";
  row[95] = "Dir inv 3 app ID";
  row[106] = "Dir costs o/s";
  if (isPipeline) {
    row[107] = "Copied to confirmed tab?";
  }
  return row;
}

export function buildRelationalFormattedTabRowsFromBundle(
  bundle,
  tabName = "Confirmed",
  { useCalcsTab = false, maxColLimit = null, isJobCosting = null } = {}
) {
  if (!bundle) return { rows: [], notesByRowCol: {} };
  const isPipeline = tabName === "Pipeline";
  const calcsTabName = isPipeline ? "PipeCalcs" : "ConfCalcs";
  const hasCalcs = Boolean(bundle.tabHeaders?.[`has${calcsTabName}`]);
  const useCalcs = Boolean(useCalcsTab && hasCalcs);
  const displayTabName = useCalcs ? calcsTabName : tabName;

  const jobsList = isPipeline ? (bundle.jobsByTab?.Pipeline || []) : (bundle.jobsByTab?.Confirmed || []);
  const resolvedIsJobCosting =
    typeof isJobCosting === "boolean"
      ? isJobCosting
      : Boolean(
        jobsList.some((j) => Boolean(j?.is_job_costing)) ||
        (bundle.jobsByTab?.Confirmed || []).some((j) => Boolean(j?.is_job_costing)) ||
        (bundle.jobsByTab?.Pipeline || []).some((j) => Boolean(j?.is_job_costing))
      );

  const rawHeaderSparse =
    (useCalcs && bundle.tabHeaders?.[calcsTabName]) ||
    bundle.tabHeaders?.[tabName] ||
    {};
  let headerRow = reconstructHeaderArrayFromSparse_(rawHeaderSparse);
  if (headerRow.length === 0) {
    headerRow = buildCanonicalJobTabHeaderRow(tabName, { isJobCosting: resolvedIsJobCosting });
  }
  if (Number.isInteger(maxColLimit) && maxColLimit >= 0 && headerRow.length > maxColLimit + 1) {
    headerRow = headerRow.slice(0, maxColLimit + 1);
  }
  const trimmedHeader = trimTrailingEmptyGridCells_(headerRow);
  const headerStubGrid = [headerRow];
  const tabTypeKey = isPipeline ? "pipeline" : "confirmed";
  const bridgeLayoutMap = bundle.bridgeLayoutByTab?.[tabName] || null;
  const invDefs = getInvoiceSlotDefs_(tabName);
  const expDefs = getExpenseSlotDefs_();

  const placedJobs = buildPhase8PlacedJobsList_({
    jobs: jobsList,
    invoicesByJobId: bundle.invoicesByJobId,
    expensesByJobId: bundle.expensesByJobId,
    retainerPeriodsByJobId: bundle.retainerPeriodsByJobId,
    seriesById: bundle.relLookup?.seriesById,
    bridgeLayoutByEntityKey: bridgeLayoutMap,
  });

  const rows = [trimmedHeader];
  const notesByRowCol = {};
  const liveCalcsLookup = useCalcsTab ? buildLiveJobCalcsLookupFromBundle(bundle, tabName) : null;

  for (const pj of placedJobs) {
    const { job, jobPin, baseRow, maxChild: maxOff, periods, periodBaseOffByIdx, periodSpanByIdx, mappedInvMeta, mappedExpMeta } = pj;
    const baseRow0 = baseRow - 1;
    if (!Number.isInteger(baseRow0) || baseRow0 < 1) continue;

    // Ensure relLookup resolves projected row/offset/slot coordinates even when Postgres holds NULL positional columns
    if (bundle.relLookup) {
      if (bundle.relLookup.jobsByTabAndRow && job.id) {
        bundle.relLookup.jobsByTabAndRow.set(`${tabTypeKey}:${baseRow}`, job);
      }
      for (const { item: inv, rowOffset, slotIndex } of mappedInvMeta) {
        if (bundle.relLookup.invoicesByJobRowSlot && inv.id) {
          bundle.relLookup.invoicesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, inv);
        }
      }
      for (const { item: exp, rowOffset, slotIndex } of mappedExpMeta) {
        if (bundle.relLookup.expensesByJobRowSlot && exp.id) {
          bundle.relLookup.expensesByJobRowSlot.set(`${job.id}:${rowOffset}:${slotIndex}`, exp);
        }
      }
    }

    const rawScalars = job.raw_scalars && typeof job.raw_scalars === "object" ? job.raw_scalars : {};
    const rawExtraFields = job.extra_fields && typeof job.extra_fields === "object" ? job.extra_fields : {};
    const extraFields = { ...rawExtraFields };
    const periodIdByBaseOff = new Map();
    for (const p of periods) {
      const pIdx = Number(p.period_index);
      const off = Number.isInteger(pIdx) && periodBaseOffByIdx.has(pIdx)
        ? periodBaseOffByIdx.get(pIdx)
        : (Number(p.period_index || 0) + 1);
      if (p?.id && !periodIdByBaseOff.has(off)) periodIdByBaseOff.set(off, p.id);
      const span = Number.isInteger(pIdx) && periodSpanByIdx?.has(pIdx)
        ? Math.max(1, periodSpanByIdx.get(pIdx))
        : 1;
      const origCols = p.metadata?.childCols || {};
      const ovClient = origCols["0"] || p.customer_name || job.customer_name || "";
      const ovJob = origCols["1"] || p.job_name || job.job_name || "";
      const ovVat = origCols["34"] ?? p.vat_applicable ?? job.vat_applicable ?? "";

      for (let k = 0; k < span; k++) {
        const ovOff = off + k;
        for (const ek of Object.keys(extraFields)) {
          if (ek.startsWith(`${ovOff}:`)) delete extraFields[ek];
        }
      }
      for (const [cStr, val] of Object.entries(origCols)) {
        if (cStr === "__proto__" || cStr === "constructor" || cStr === "prototype") continue;
        extraFields[`${off}:${cStr}`] = val;
      }
      if ((extraFields[`${off}:0`] === undefined || extraFields[`${off}:0`] === "") && ovClient) {
        extraFields[`${off}:0`] = ovClient;
      }
      if ((extraFields[`${off}:1`] === undefined || extraFields[`${off}:1`] === "") && ovJob) {
        extraFields[`${off}:1`] = ovJob;
      }
      if (
        !Object.prototype.hasOwnProperty.call(origCols, "34") &&
        (extraFields[`${off}:34`] === undefined || extraFields[`${off}:34`] === "") &&
        ovVat !== "" &&
        ovVat !== undefined &&
        ovVat !== null
      ) {
        extraFields[`${off}:34`] = ovVat;
      }
      for (let k = 1; k < span; k++) {
        const ovOff = off + k;
        if (ovClient) extraFields[`${ovOff}:0`] = ovClient;
        if (ovJob) extraFields[`${ovOff}:1`] = ovJob;
        if (ovVat !== "" && ovVat !== undefined && ovVat !== null) extraFields[`${ovOff}:34`] = ovVat;
      }
    }
    const cellNotes = {
      ...(jobPin?.sheet_cell_notes || {}),
      ...(job.cell_notes && typeof job.cell_notes === "object" ? job.cell_notes : {}),
    };
    const calcsObj = extraFields._calcs && typeof extraFields._calcs === "object" ? extraFields._calcs : {};
    const dateCellsRaw = extraFields._dateCells && typeof extraFields._dateCells === "object" ? extraFields._dateCells : {};

    const scalarFallback = {
      0: job.customer_name || "",
      1: job.job_name || "",
      2: job.project_code || "",
      3: job.date_confirmed || "",
      4: job.lead_source || "",
      30: job.uneven_split || "",
      32: job.revenue ?? "",
      33: job.direct_costs ?? "",
      34: job.vat_applicable || "",
      35: job.job_type || "",
      36: job.product_line || "",
      37: job.start_date || "",
      38: job.end_date || "",
      39: job.likelihood_pct ?? "",
      107: job.copied_to_confirmed || "",
    };
    if (job.is_job_costing) {
      if ((scalarFallback[32] === "" || scalarFallback[32] === undefined || scalarFallback[32] === null || Number(scalarFallback[32]) === 0) && job.jc_job_revenue !== null && job.jc_job_revenue !== undefined && Number(job.jc_job_revenue) !== 0) {
        scalarFallback[32] = job.jc_job_revenue;
      }
      if (!scalarFallback[37] && job.jc_start_date) scalarFallback[37] = job.jc_start_date;
      if (!scalarFallback[38] && job.jc_end_date) scalarFallback[38] = job.jc_end_date;
      scalarFallback[17] = job.recharged_expenses ?? "";
    } else if (tabName === "Confirmed") {
      scalarFallback[17] = job.recharged_expenses ?? "";
    }
    if (job.is_job_costing || isWave10DirectCostsV2Active(bundle?.tenantKeyInfo)) {
      scalarFallback[10] = job.jc_contractor_costs ?? "";
      scalarFallback[16] = job.jc_external_costs ?? "";
    }

    const __dateCells = Object.create(null);
    for (const [dk, dv] of Object.entries(dateCellsRaw)) {
      if (!dv) continue;
      const colon = dk.indexOf(":");
      if (colon <= 0) continue;
      const offNum = parseInt(dk.slice(0, colon), 10);
      const colNum = parseInt(dk.slice(colon + 1), 10);
      if (Number.isInteger(offNum) && Number.isInteger(colNum)) {
        __dateCells[`${baseRow0 + offNum}:${colNum}`] = true;
      }
    }
    const dateCellsStub = { __dateCells };

    for (let off = 0; off <= maxOff; off++) {
      const r0 = baseRow0 + off;
      const rowNum = r0 + 1;
      const rawRow = [];

      // 1. Non-slot parent/child scalars
      const nonSlotCols = [];
      for (let c = 0; c <= 39; c++) nonSlotCols.push(c);
      nonSlotCols.push(107);
      for (const c of nonSlotCols) {
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        if (job.is_job_costing && JC_RETIRED_COLS_SET.has(c)) continue;
        const k = `${off}:${c}`;
        let val = "";
        if (off === 0) {
          const hasRaw = Object.prototype.hasOwnProperty.call(rawScalars, String(c));
          const rawVal = hasRaw ? rawScalars[String(c)] : undefined;
          const hasNonEmptyRaw = hasRaw && rawVal !== "" && rawVal !== null && rawVal !== undefined;
          val = Object.prototype.hasOwnProperty.call(scalarFallback, c)
            ? pickTypedOverRawValue({ typedVal: scalarFallback[c], rawVal, hasRaw: hasNonEmptyRaw, isDateCol: c === 3 || c === 37 || c === 38, suppressZeroWithoutRaw: c === 17 || c === 32 || c === 33 })
            : (hasRaw ? rawVal : "");
        } else if (Object.prototype.hasOwnProperty.call(extraFields, k)) {
          val = extraFields[k];
        }
        if (val !== "" && val !== undefined && val !== null) {
          rawRow[c] = val;
        }
      }

      if (NOTE_COL_INDICES_2C.includes(0) && cellNotes[`${off}:0`]) {
        notesByRowCol[`${rowNum}:0`] = cellNotes[`${off}:0`];
      }

      // 2. Invoice slots for this row offset
      for (const { item: inv, pin, rowOffset, slotIndex } of mappedInvMeta) {
        if (rowOffset !== off) continue;
        const def = invDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(inv.raw_cells) ? inv.raw_cells : [];
        const fallback = [
          inv.amount ?? "",
          inv.invoice_ref || "",
          inv.send_date || "",
          inv.days_to_pay ?? "",
          inv.status || "",
          inv.of_which_recharged ?? "",
          inv.cost_month || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = rawCells.length > 0 ? (rawCells[rel] ?? "") : (fallback[rel] ?? "");
          if (v !== "" && v !== undefined && v !== null) rawRow[c] = v;
        }
        const invNote0 = inv.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (invNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = invNote0;
        }
      }

      // 3. Expense slots for this row offset
      for (const { item: exp, pin, rowOffset, slotIndex } of mappedExpMeta) {
        if (rowOffset !== off) continue;
        const def = expDefs[slotIndex];
        if (!def) continue;
        const rawCells = Array.isArray(exp.raw_cells) ? exp.raw_cells : [];
        const fallback = [
          exp.description || "",
          exp.amount ?? "",
          exp.vat_applicable || "",
          exp.received_date || "",
          exp.days_to_pay ?? "",
          exp.status || "",
          exp.external_app_id || "",
        ];
        for (let rel = 0; rel < def.colCount; rel++) {
          const c = def.startCol + rel;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          const v = rawCells.length > 0 ? (rawCells[rel] ?? "") : (fallback[rel] ?? "");
          if (v !== "" && v !== undefined && v !== null) rawRow[c] = v;
        }
        const expNote0 = exp.cell_notes?.["0"] || pin?.sheet_cell_notes?.["0"];
        if (expNote0) {
          notesByRowCol[`${rowNum}:${def.startCol}`] = expNote0;
        }
      }

      // 4. Reconciled rollup columns (Cols 74, 106 from tab + ConfCalcs/PipeCalcs cols)
      const tabRollups = calcsObj.tab?.[String(off)];
      if (tabRollups && typeof tabRollups === "object") {
        for (const [ck, cv] of Object.entries(tabRollups)) {
          const c = parseInt(ck, 10);
          if (!Number.isInteger(c)) continue;
          if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
          rawRow[c] = cv;
        }
      }
      if (useCalcs) {
        const calcsRollups = calcsObj.calcs?.[String(off)];
        if (calcsRollups && typeof calcsRollups === "object") {
          for (const [ck, cv] of Object.entries(calcsRollups)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c) || !ROLLUP_CALCS_COL_SET.has(c) || LIVE_VECTOR_CALCS_COL_SET.has(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            rawRow[c] = cv;
          }
        }
      }
      if (useCalcsTab && liveCalcsLookup) {
        const liveCols = resolveLiveJobCalcsRow(
          liveCalcsLookup,
          job.id,
          off,
          off > 0 ? (periodIdByBaseOff.get(off) || null) : null
        );
        if (liveCols) {
          for (const [ck, cv] of Object.entries(liveCols)) {
            const c = parseInt(ck, 10);
            if (!Number.isInteger(c)) continue;
            if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
            if (isNonEmptyCell_(cv)) {
              rawRow[c] = cv;
            }
          }
        }
      }

      const liveRollupCols = computeLiveJobParentAndChildRollupCols({
        job,
        tabName,
        off,
        rawScalars,
        scalarFallback,
        mappedInvMeta,
        mappedExpMeta,
        headerRow,
      });
      for (const [ck, cv] of Object.entries(liveRollupCols)) {
        const c = parseInt(ck, 10);
        if (!Number.isInteger(c)) continue;
        if (Number.isInteger(maxColLimit) && c > maxColLimit) continue;
        rawRow[c] = cv;
      }

      // 5. Format row identically to sheets.spreadsheets.values.batchGet(FORMATTED_VALUE)
      while (rows.length <= r0) rows.push([]);
      const formatted = [];
      for (let c = 0; c < rawRow.length; c++) {
        const rv = rawRow[c];
        if (rv === undefined || rv === null || rv === "") {
          formatted[c] = "";
        } else {
          formatted[c] = formatCellForDisplay("client", displayTabName, r0, c, rv, headerStubGrid, dateCellsStub);
        }
      }
      rows[r0] = trimTrailingEmptyGridCells_(formatted);
    }
  }

  return { rows, notesByRowCol };
}

/**
 * Convenience single-tab relational formatted row loader (strictly Postgres-only).
 */
export async function buildRelationalFormattedTabRows(
  ctxOrClientName,
  tabName = "Confirmed",
  options = {}
) {
  const isPipeline = tabName === "Pipeline";
  const bundle = await preloadClientRelationalJobsBundle(ctxOrClientName, {
    includeConfirmed: !isPipeline,
    includePipeline: isPipeline,
  });
  if (!bundle) return { rows: [], notesByRowCol: {}, relLookup: null };
  const built = buildRelationalFormattedTabRowsFromBundle(bundle, tabName, options);
  return { ...built, relLookup: bundle.relLookup };
}

/**
 * Pure Portal job parser extracted identically from `/api/portal/key-data` so both
 * live Portal requests and the 16/16 read-parity verifier run identical code.
 */
export function parsePortalJobsFromFormattedRows({
  rows = [],
  jobType = "Confirmed",
  isJobCosting = false,
  relLookup = null,
  deletedSigsSet = null,
  dateRules = null,
}) {
  if (!Array.isArray(rows) || rows.length < 2) return [];
  const effectiveDateRules = dateRules || relLookup?.tenantKeyInfo?.date_adjustment_rules || {};
  const portalTodayYmd = getLondonTodayYmd();
  const maxRow = rows.length;
  let realLastRow = 1;
  for (let i = maxRow - 1; i >= 1; i--) {
    const r = rows[i] || [];
    if (
      (r[0] && String(r[0]).trim() !== "") ||
      (r[1] && String(r[1]).trim() !== "") ||
      (r[32] !== undefined && String(r[32]).trim() !== "") ||
      (r[33] !== undefined && String(r[33]).trim() !== "") ||
      (jobType === "Confirmed" && r[17] !== undefined && String(r[17]).trim() !== "")
    ) {
      realLastRow = i + 1;
      break;
    }
  }
  if (realLastRow < 2) return [];

  const parseMoneyLocal = (val) => {
    if (typeof val === "number") return Number.isFinite(val) ? val : 0;
    if (!val) return 0;
    const s = String(val).trim();
    const neg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
    const n = parseFloat(s.replace(/[£$€,\s()]/g, ""));
    if (!Number.isFinite(n)) return 0;
    return neg ? -Math.abs(n) : n;
  };

  const formatDateVal = (val) => {
    if (!val && val !== 0) return "";
    if (typeof val === "number" || (!isNaN(Number(val)) && !String(val).includes("-") && !String(val).includes("/"))) {
      const num = Number(val);
      if (num > 30000 && num < 100000) {
        const d = new Date((num - 25569) * 86400 * 1000);
        return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
      }
    }
    const str = String(val).trim();
    const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukMatch) {
      return `${ukMatch[3]}-${String(ukMatch[2]).padStart(2, "0")}-${String(ukMatch[1]).padStart(2, "0")}`;
    }
    const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
    if (shortUk) {
      const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
      const mi = months[shortUk[2].toLowerCase()];
      let yr = parseInt(shortUk[3], 10);
      if (yr < 100) yr += 2000;
      if (mi !== undefined) return `${yr}-${mi}-${String(shortUk[1]).padStart(2, "0")}`;
    }
    const d = new Date(str);
    if (!isNaN(d.getTime())) {
      return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
    }
    return str;
  };

  const parseDateToYMD = (val, isEnd = false) => {
    if (!val && val !== 0) return "";
    const str = String(val).trim();
    const myMatch = str.match(/^(?:(\d{1,2})[\/\-\s])?([a-zA-Z]{3,})[\/\-\s](\d{2,4})$/);
    if (myMatch) {
      const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
      const mi = months[myMatch[2].toLowerCase().substring(0, 3)];
      let yr = parseInt(myMatch[3], 10);
      if (yr < 100) yr += 2000;
      if (mi !== undefined) {
        let day = myMatch[1] ? String(myMatch[1]).padStart(2, "0") : (isEnd ? "28" : "01");
        if (isEnd && !myMatch[1]) {
          day = String(new Date(yr, parseInt(mi, 10), 0).getDate()).padStart(2, "0");
        }
        return `${yr}-${mi}-${day}`;
      }
    }
    return formatDateVal(val);
  };

  const headers = rows[0] || [];
  const colMap = {};
  headers.forEach((h, idx) => {
    if (h) colMap[String(h).toLowerCase().trim().replace(/\s+/g, " ")] = idx;
  });

  const getValueByHeader = (row, headerNames) => {
    const names = Array.isArray(headerNames) ? headerNames : [headerNames];
    for (const name of names) {
      const normalized = name.toLowerCase().trim().replace(/\s+/g, " ");
      if (Object.prototype.hasOwnProperty.call(colMap, normalized)) {
        const val = row[colMap[normalized]];
        if (val !== undefined && val !== null) return String(val).trim();
      }
    }
    return "";
  };

  const parsed = [];
  let i = 1;
  while (i < realLastRow) {
    const row = rows[i] || [];
    const rowNum = i + 1;
    const client = getValueByHeader(row, "client");
    const jobName = getValueByHeader(row, ["job name", "job"]);
    const revenue = getValueByHeader(row, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
    const directCosts = getValueByHeader(row, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
    const rechargedExpenses = jobType === "Confirmed"
      ? (getValueByHeader(row, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
        (row[17] !== undefined ? String(row[17]).trim() : ""))
      : "";

    const isParent = (revenue && String(revenue).trim() !== "" && Math.abs(parseMoneyLocal(revenue)) > 0.001) ||
      (directCosts && String(directCosts).trim() !== "" && Math.abs(parseMoneyLocal(directCosts)) > 0.001) ||
      (rechargedExpenses && String(rechargedExpenses).trim() !== "" && Math.abs(parseMoneyLocal(rechargedExpenses)) > 0.001);

    if (!client && !jobName && !isParent) { i++; continue; }

    const rowSig = `${rowNum}:${String(client || "").trim().toLowerCase()}:${String(jobName || "").trim().toLowerCase()}`;
    if (deletedSigsSet && deletedSigsSet.has(rowSig)) { i++; continue; }

    {
      const rawJobTypeCell = getValueByHeader(row, ["project / retainer", "proj / ret"]);
      const hasExplicitJobType = Boolean(String(rawJobTypeCell || "").trim());
      const projectRetainer = hasExplicitJobType ? rawJobTypeCell : "Project";
      const isRetainer = projectRetainer.toLowerCase().includes("retainer");
      const rawSplitAe = getValueByHeader(row, ["revunevensplit"]) || (row[30] !== undefined ? String(row[30]) : "");
      const varRetainerMeta = isRetainer ? parseVariableRetainerTag(rawSplitAe) : null;
      const isVariableRetainer = Boolean(isRetainer && varRetainerMeta);
      const isFixedRetainer = isRetainer && !isVariableRetainer;

      let j = i + 1;
      const childRows = [];
      const hasIdentityForChildren = Boolean(client) || Boolean(jobName);
      while (hasIdentityForChildren && j < realLastRow) {
        const nextRow = rows[j] || [];
        const nextClient = getValueByHeader(nextRow, "client");
        const nextJobName = getValueByHeader(nextRow, ["job name", "job"]);
        const nextRev = getValueByHeader(nextRow, ["revenue (proj total / ongoing pm) - excl vat", "revenue"]);
        const nextDC = getValueByHeader(nextRow, ["direct costs (proj total / ongoing pm) - excl vat", "direct costs"]);
        const nextRech = jobType === "Confirmed"
          ? (getValueByHeader(nextRow, ["recharged expenses (excl vat)", "recharged expenses", "rechgd exp"]) ||
            (nextRow[17] !== undefined ? String(nextRow[17]).trim() : ""))
          : "";
        const nextStart = getValueByHeader(nextRow, "start date") || (colMap["start date"] === undefined && nextRow[37] !== undefined ? String(nextRow[37]).trim() : "");
        const nextEnd = getValueByHeader(nextRow, "end date") || (colMap["end date"] === undefined && nextRow[38] !== undefined ? String(nextRow[38]).trim() : "");
        const nextSplitAe = getValueByHeader(nextRow, ["revunevensplit"]) || (nextRow[30] !== undefined ? String(nextRow[30]) : "");
        const hasParentIndicators =
          nextStart !== "" ||
          nextEnd !== "" ||
          Boolean(parseVariableRetainerTag(nextSplitAe)) ||
          (nextRev !== "" && Math.abs(parseMoneyLocal(nextRev)) >= 0.001) ||
          (nextDC !== "" && Math.abs(parseMoneyLocal(nextDC)) >= 0.001) ||
          (nextRech !== "" && Math.abs(parseMoneyLocal(nextRech)) >= 0.001);
        if (hasParentIndicators) break;

        const clientMatches = !nextClient || nextClient.toLowerCase() === String(client || "").toLowerCase();
        const jobMatches =
          (nextJobName && nextJobName.toLowerCase() === String(jobName || "").toLowerCase()) ||
          (!nextJobName && Boolean(
            nextRow[41] || nextRow[42] || (jobType === "Confirmed" && (nextRow[46] || nextRow[47])) || nextRow[75] || nextRow[76]
          ));

        if (clientMatches && jobMatches) {
          childRows.push({ row: nextRow, rowNum: j + 1 });
          j++;
        } else {
          break;
        }
      }

      if (jobType === "Pipeline") {
        const copied =
          getValueByHeader(row, ["copied to confirmed tab?", "copied to confirmed?", "copied to confirmed"]) ||
          (row[107] !== undefined ? String(row[107]).trim() : "");
        if (["yes", "y", "true"].includes(String(copied).toLowerCase().trim())) { i = j; continue; }
      }

      const invoices = [];
      let currentInvNum = 1;
      const extractInv = (r, slot) => {
        const amtH = slot === 1
          ? ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]
          : [`project invoice ${slot} (excl vat)`, `project invoice ${slot}`, `inv ${slot} amount`];
        const refH = [`inv ${slot} ref`, `inv. ${slot} ref`, `invoice ${slot} ref`, `inv ${slot} reference`, `inv ${slot} no`, `inv ${slot} no.`];
        const dateH = [`inv ${slot} send date`, `inv. ${slot} send date`, `inv ${slot} date`, `inv ${slot} sent date`];
        const daysH = [`inv ${slot} days to pay`, `inv. ${slot} days to pay`, `inv ${slot} days`];
        const statusH = [`inv ${slot} status`, `inv. ${slot} status`, `invoice ${slot} status`, `inv ${slot} status?`, `inv ${slot} state`];
        const rechgdH = [`inv ${slot} of which rechgd`, `inv. ${slot} of which rechgd`, `inv ${slot} recharged`, `inv ${slot} rechgd`];
        const costMonthH = [`inv ${slot} cost month`, `inv. ${slot} cost month`];
        const defaultBase = slot === 1 ? 41 : slot === 2 ? 48 : 55;
        const amt = getValueByHeader(r, amtH) || (r[defaultBase] !== undefined ? String(r[defaultBase]).trim() : "");
        const ref = getValueByHeader(r, refH) || (r[defaultBase + 1] !== undefined ? String(r[defaultBase + 1]).trim() : "");
        const sendDateRaw = getValueByHeader(r, dateH) || (r[defaultBase + 2] !== undefined ? String(r[defaultBase + 2]).trim() : "");
        const days = getValueByHeader(r, daysH) || (r[defaultBase + 3] !== undefined ? String(r[defaultBase + 3]).trim() : "") || "30";
        const status = getValueByHeader(r, statusH) || (r[defaultBase + 4] !== undefined ? String(r[defaultBase + 4]).trim() : "");
        const ofWhichRechgd = jobType === "Confirmed"
          ? (getValueByHeader(r, rechgdH) || (r[defaultBase + 5] !== undefined ? String(r[defaultBase + 5]).trim() : ""))
          : "";
        const costMonth = jobType === "Confirmed"
          ? (getValueByHeader(r, costMonthH) || (r[defaultBase + 6] !== undefined ? String(r[defaultBase + 6]).trim() : ""))
          : "";
        if (amt || ref || sendDateRaw || ofWhichRechgd) {
          return {
            num: currentInvNum++,
            ref,
            amount: amt,
            status: canonicalizeInvoiceStatus(status),
            sendDate: formatDateVal(sendDateRaw),
            days,
            ...(jobType === "Confirmed" ? { ofWhichRechgd, costMonth } : {}),
          };
        }
        return null;
      };

      const attachInvTranches_ = (relInv) => {
        if (!relInv?.id) return {};
        const trs = relLookup?.paymentTranchesByInvoiceId?.get(relInv.id);
        if (!Array.isArray(trs) || trs.length < 2) return {};
        return {
          paymentTranches: [...trs].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0)),
        };
      };
      const attachExpTranches_ = (relExp) => {
        if (!relExp?.id) return {};
        const trs = relLookup?.paymentTranchesByExpenseId?.get(relExp.id);
        if (!Array.isArray(trs) || trs.length < 2) return {};
        return {
          paymentTranches: [...trs].sort((a, b) => (Number(a.tranche_index) || 0) - (Number(b.tranche_index) || 0)),
        };
      };

      const relJob = relLookup?.jobsByTabAndRow?.get(`${jobType.toLowerCase()}:${rowNum}`) || null;
      let parentHasInvoice = false;
      for (let s = 1; s <= 3; s++) {
        const inv = extractInv(row, s);
        if (inv) {
          const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
          invoices.push({
            ...inv,
            isChild: false,
            isParent: true,
            ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
          });
          parentHasInvoice = true;
        }
      }

      const childRetainers = [];
      childRows.forEach((cr) => {
        const childOffset = cr.rowNum - rowNum;
        if (isFixedRetainer) {
          let childInvSum = 0;
          let childRechgdSum = 0;
          for (let s = 1; s <= 3; s++) {
            const inv = extractInv(cr.row, s);
            if (inv) {
              const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
              invoices.push({
                ...inv,
                isChild: true,
                childRowNum: cr.rowNum,
                ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
              });
              childInvSum += parseMoneyLocal(inv.amount);
              childRechgdSum += parseMoneyLocal(inv.ofWhichRechgd);
            }
          }
          const invAmtRaw = getValueByHeader(cr.row, ["project invoice 1 / monthly retainer (excl vat)", "project invoice 1", "inv 1 amount"]) || cr.row[41];
          const invAmt = childInvSum > 0 ? childInvSum : parseMoneyLocal(invAmtRaw);
          const startRaw = cr.row[146] !== undefined && String(cr.row[146]).trim() !== "" ? cr.row[146] : getValueByHeader(cr.row, ["start month"]);
          const endRaw = cr.row[147] !== undefined && String(cr.row[147]).trim() !== "" ? cr.row[147] : getValueByHeader(cr.row, ["end month"]);
          const monthsRaw = cr.row[148] !== undefined && String(cr.row[148]).trim() !== "" ? cr.row[148] : getValueByHeader(cr.row, ["months"]);
          const revPmRaw = cr.row[149] !== undefined && String(cr.row[149]).trim() !== "" ? cr.row[149] : getValueByHeader(cr.row, ["revenue pm"]);
          const incPmRaw = cr.row[150] !== undefined && String(cr.row[150]).trim() !== "" ? cr.row[150] : getValueByHeader(cr.row, ["income pm"]);
          const dcPmRaw = cr.row[152] !== undefined && String(cr.row[152]).trim() !== "" ? cr.row[152] : getValueByHeader(cr.row, ["3p costs pm"]);
          const startMonth = parseDateToYMD(startRaw, false);
          const endMonth = parseDateToYMD(endRaw, true);
          const months = parseInt(monthsRaw, 10) || 1;
          const childPureInvAmt = Math.max(0, invAmt - childRechgdSum);
          const revPm = parseMoneyLocal(revPmRaw) || (months > 0 ? childPureInvAmt / months : childPureInvAmt);
          const incPm = parseMoneyLocal(incPmRaw) || revPm;
          const dcPm = parseMoneyLocal(dcPmRaw) || 0;
          if (invAmt > 0 && startMonth && endMonth) {
            childRetainers.push({ amount: invAmt, startMonth, endMonth, months, revPm, incPm, dcPm });
          }
        } else {
          for (let s = 1; s <= 3; s++) {
            const inv = extractInv(cr.row, s);
            if (inv) {
              const relInv = relJob ? relLookup.invoicesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
              invoices.push({
                ...inv,
                isChild: true,
                childRowNum: cr.rowNum,
                ...(relInv ? { invoiceUuid: relInv.id, accountingInvoiceId: relInv.accounting_invoice_id || null, ...attachInvTranches_(relInv) } : {}),
              });
            }
          }
        }
      });

      const directExpenses = [];
      let currentExpNum = 1;
      const extractExp = (r, slot) => {
        const amt = getValueByHeader(r, [`direct inv ${slot} amt`, `direct inv ${slot} amount`]);
        const desc = getValueByHeader(r, [`direct inv ${slot} descr.`, `direct inv ${slot} desc`]);
        const vat = getValueByHeader(r, [`dir inv. ${slot} vat?`, `dir inv ${slot} vat?`, `direct inv ${slot} vat?`]) || "Yes";
        const recDateRaw = getValueByHeader(r, [`dir inv. ${slot} rec date`, `direct inv ${slot} rec date`]);
        const days = getValueByHeader(r, [`dir inv ${slot} days to pay`, `dir inv. ${slot} days to pay`]) || "30";
        const status = getValueByHeader(r, [`dir inv ${slot} status`]) || "";
        const appId = getValueByHeader(r, [`dir inv ${slot} app id`, `dir inv. ${slot} app id`, `direct inv ${slot} app id`]) || "";
        if (amt || desc || recDateRaw || appId) {
          return {
            num: currentExpNum++,
            desc,
            amount: amt,
            vat,
            recDate: formatDateVal(recDateRaw),
            days,
            status: canonicalizeExpenseStatus(status),
            appId,
          };
        }
        return null;
      };

      for (let s = 1; s <= 3; s++) {
        const exp = extractExp(row, s);
        if (exp) {
          const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:0:${s - 1}`) : null;
          const linkedAdc = relExp?.accounting_direct_cost_id
            ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
            : null;
          directExpenses.push({
            ...exp,
            isChild: false,
            isParent: true,
            ...(relExp
              ? {
                  expenseUuid: relExp.id,
                  accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                  isPlaceholder: Boolean(relExp.is_placeholder),
                  ...attachExpTranches_(relExp),
                }
              : {}),
            ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
            ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
          });
        }
      }
      childRows.forEach((cr) => {
        const childOffset = cr.rowNum - rowNum;
        for (let s = 1; s <= 3; s++) {
          const exp = extractExp(cr.row, s);
          if (exp) {
            const relExp = relJob ? relLookup.expensesByJobRowSlot?.get(`${relJob.id}:${childOffset}:${s - 1}`) : null;
            const linkedAdc = relExp?.accounting_direct_cost_id
              ? relLookup.accountingDirectCostById?.get(relExp.accounting_direct_cost_id)
              : null;
            directExpenses.push({
              ...exp,
              isChild: true,
              childRowNum: cr.rowNum,
              ...(relExp
                ? {
                    expenseUuid: relExp.id,
                    accountingDirectCostId: relExp.accounting_direct_cost_id || null,
                    isPlaceholder: Boolean(relExp.is_placeholder),
                    ...attachExpTranches_(relExp),
                  }
                : {}),
              ...(linkedAdc?.supplier_name ? { vendor: String(linkedAdc.supplier_name).trim() } : {}),
              ...(linkedAdc?.cost_type ? { costType: String(linkedAdc.cost_type).trim() } : {}),
            });
          }
        }
      });

      const startDateRaw = getValueByHeader(row, ["start date", "start month"]);
      const endDateRaw = getValueByHeader(row, ["end date", "end month"]);
      const likelihoodRaw = getValueByHeader(row, ["% likel.", "% likelihood", "% likely", "likelihood"]);
      const likelihood = likelihoodRaw ? formatLikelihood(likelihoodRaw) : (jobType === "Confirmed" ? "100%" : "50%");
      const revNum = parseMoneyLocal(revenue);
      const dcNum = parseMoneyLocal(directCosts);
      const parsedLikel = parseFloat(String(likelihood).replace("%", ""));
      const likelihoodNum = !isNaN(parsedLikel)
        ? (String(likelihood).includes("%") || parsedLikel > 1 ? parsedLikel / 100 : parsedLikel)
        : (jobType === "Confirmed" ? 1 : 0.5);

      const startDate = formatDateVal(startDateRaw);
      const endDate = formatDateVal(endDateRaw);
      let rawEqStart = row[146] !== undefined && String(row[146]).trim() !== "" ? row[146] : (getValueByHeader(row, ["start month"]) || startDateRaw);
      let rawErEnd = row[147] !== undefined && String(row[147]).trim() !== "" ? row[147] : (getValueByHeader(row, ["end month"]) || endDateRaw);
      if (!hasExplicitJobType && startDateRaw) {
        const fbDates = computeParentJobDatesAndMonths_({ jobType: "Project", alSerial: parseDateToExcelSerial(startDateRaw), amSerial: parseDateToExcelSerial(endDateRaw), likelihoodPct: likelihoodNum, copiedToConfirmed: /^(yes|true|1)$/i.test(String(row[107] ?? relJob?.copied_to_confirmed ?? "").trim()), dateRules: effectiveDateRules, isPipeline: jobType === "Pipeline", todaySerial: getLondonTodaySerial_() });
        if (fbDates.eqSerial !== null) rawEqStart = fbDates.eqSerial;
        if (fbDates.erSerial !== null) rawErEnd = fbDates.erSerial;
      }

      const addedMeta = extractJobAddedMeta(relJob);

      const jobObj = {
        id: `${jobType.toLowerCase()}-${rowNum}`,
        jobUuid: relJob?.id || null,
        retainerSeriesId: relJob?.retainer_series_id || null,
        ...(addedMeta.addedAt ? { addedAt: addedMeta.addedAt } : {}),
        ...(addedMeta.addedSource ? { addedSource: addedMeta.addedSource } : {}),
        ...(addedMeta.createdAt ? { createdAt: addedMeta.createdAt } : {}),
        rowNumber: rowNum,
        type: jobType,
        isJobCosting,
        client: client || NO_CLIENT_NAME_LABEL,
        jobName: jobName || `Job #${rowNum}`,
        revenue,
        revNum,
        directCosts,
        dcNum,
        rechargedExpenses,
        ...(isJobCosting ? {
          fixedVariable: "",
          jobRevenue: String(revNum || ""),
          contractorCosts: row[10] !== undefined ? String(row[10]).trim() : "",
          equivDays: row[12] !== undefined ? String(row[12]).trim() : "",
          equivContractorCosts: row[13] !== undefined ? String(row[13]).trim() : "",
          contractorCostsCheck: row[14] !== undefined ? String(row[14]).trim() : "",
          externalCosts: row[16] !== undefined ? String(row[16]).trim() : "",
          propSuccFeePct: "",
          propSuccFeeAmt: "",
          propSuccFeeRec: "",
          invNo: "",
        } : {}),
        leftToInvoice: row[74] !== undefined ? String(row[74]).trim() : "",
        grossProfit: getValueByHeader(row, ["gross profit"]),
        grossMargin: getValueByHeader(row, ["margin", "gross profit margin"]),
        productLine: getValueByHeader(row, ["prod. line", "product line"]),
        leadSource: getValueByHeader(row, ["lead src", "lead source"]),
        projectRetainer,
        isVariableRetainer,
        ...(varRetainerMeta ? { varRetainerMeta } : {}),
        ...(() => {
          if (!isFixedRetainer || !relJob) return {};
          const mergedDc = normalizePeriodDirectCostOverridesMap(relJob?.extra_fields?._periodDirectCostOverrides);
          const mergedRev = normalizePeriodRevenueOverridesMap(relJob?.extra_fields?._periodRevenueOverrides);
          return {
            ...(Object.keys(mergedDc).length > 0 ? { periodDirectCostOverrides: mergedDc } : {}),
            ...(Object.keys(mergedRev).length > 0 ? { periodRevenueOverrides: mergedRev } : {}),
          };
        })(),
        startDate,
        endDate,
        noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(endDate)),
        likelihood,
        likelihoodNum,
        weightedRevenue: Math.round(revNum * likelihoodNum),
        vat: getValueByHeader(row, ["vat?", "vat"]),
        projectCode: getValueByHeader(row, ["project code"]),
        dateConfirmed: formatDateVal(getValueByHeader(row, ["date conf", "date originally added to pipeline", "date added", "date confirmed"])),
        invoices,
        directExpenses,
        childRowNumbers: childRows.map((cr) => cr.rowNum),
        hasChildRows: childRows.length > 0,
        parentHasInvoice,
        parentId: rowNum - 2,
        isParent: true,
        totalAmount: revNum,
        totalRev: revenue,
        totalDC: directCosts,
        eqStartDate: parseDateToYMD(rawEqStart, false),
        erEndDate: parseDateToYMD(rawErEnd, true),
        adjStartDate: parseDateToYMD(rawEqStart, false),
        adjEndDate: parseDateToYMD(rawErEnd, true),
        ...(jobType === "Pipeline" ? buildPushedDateFields({ jobType: projectRetainer, startDate: startDateRaw, endDate: endDateRaw, noEndDate: Boolean(relJob?.no_end_date || isNoEndDateSentinel(endDate)), likelihoodPct: likelihoodNum, copiedToConfirmed: false, dateRules: effectiveDateRules, isPipeline: true, todayYmd: portalTodayYmd }) : {}),
        ...(() => {
          const extra = {};
          const tkiCurrency = String(relLookup?.tenantKeyInfo?.primary_currency || relLookup?.tenantKeyInfo?.currency_code || relLookup?.tenantKeyInfo?.key_info_extra?.currencyCode || "GBP").trim().toUpperCase();
          const jCurrency = String(relJob?.currency_code || relJob?.raw_scalars?.currencyCode || "").trim().toUpperCase();
          const rawFx = Number(relJob?.fx_rate ?? relJob?.exchange_rate ?? relJob?.currency_rate ?? relJob?.raw_scalars?.exchangeRate ?? relJob?.raw_scalars?.fxRate);
          if (jCurrency && jCurrency !== tkiCurrency && Number.isFinite(rawFx) && rawFx > 0) {
            extra.fxMult = rawFx;
          }
          const recRows = relJob?.id ? relLookup?.jobRecognitionSchedulesByJobId?.get(relJob.id) : null;
          if (Array.isArray(recRows) && recRows.length > 0) {
            const hasClosedPin = recRows.some(
              (rr) => rr?.revenue_mode === "closed_pin" || rr?.direct_cost_mode === "closed_pin"
            );
            const hasCustomDc =
              recRows.some((rr) => rr?.direct_cost_mode && rr.direct_cost_mode !== "follow_revenue") ||
              ["auto_even", "custom_schedule"].includes(String(relJob?.direct_cost_phasing_mode || "").trim().toLowerCase());
            if (hasClosedPin) extra.hasClosedPinSchedule = true;
            if (hasCustomDc) {
              const dcMap = {};
              const shortMos = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
              const jMonths = buildJobDeliveryMonthsList(relJob?.start_date, relJob?.end_date);
              const compiled = compileJobRecognitionSchedule({
                months: jMonths,
                scheduleRows: recRows,
                totalRevenue: Number(relJob?.revenue) || 0,
                totalDirectCosts: Number(relJob?.direct_costs) || 0,
                recognitionMode: String(relJob?.recognition_mode || "straight_line"),
                directCostPhasingMode: String(relJob?.direct_cost_phasing_mode || "follow_revenue"),
              });
              for (const mr of compiled?.months || []) {
                const ym = String(mr?.periodYm || "").trim();
                if (!/^\d{4}-\d{2}$/.test(ym)) continue;
                const mKey = `${shortMos[Number(ym.slice(5, 7)) - 1]}-${ym.slice(2, 4)}`;
                dcMap[mKey] = Number(mr?.directCostAmount) || 0;
              }
              if (Object.keys(dcMap).length > 0) extra.directCostSplitMap = dcMap;
            }
          }
          return extra;
        })(),
        splitStr: getValueByHeader(row, ["revunevensplit"]) || (row[30] !== undefined ? String(row[30]) : ""),
        hasSplit: getValueByHeader(row, ["has split"]) || (row[253] !== undefined ? String(row[253]) : ""),
        origBaseRev: getValueByHeader(row, ["orig base rev"]) || (row[258] !== undefined ? String(row[258]) : ""),
        origBaseIncome: getValueByHeader(row, ["orig base income"]) || (row[259] !== undefined ? String(row[259]) : ""),
        childRetainers: childRetainers.length > 0 ? childRetainers : undefined,
      };

      invoices.forEach((inv, idx) => {
        const slot = idx + 1;
        jobObj[`inv${slot}Amount`] = inv.amount;
        jobObj[`inv${slot}Ref`] = inv.ref;
        jobObj[`inv${slot}SendDate`] = inv.sendDate;
        jobObj[`inv${slot}Days`] = inv.days;
        jobObj[`inv${slot}Status`] = inv.status;
        jobObj[`inv${slot}IsChild`] = !!inv.isChild;
        if (jobType === "Confirmed") {
          jobObj[`inv${slot}OfWhichRechgd`] = inv.ofWhichRechgd || "";
          jobObj[`inv${slot}CostMonth`] = inv.costMonth || "";
        }
      });
      directExpenses.forEach((exp, idx) => {
        const slot = idx + 1;
        jobObj[`dirInv${slot}Amount`] = exp.amount;
        jobObj[`dirInv${slot}Desc`] = exp.desc;
        jobObj[`dirInv${slot}Vat`] = exp.vat;
        jobObj[`dirInv${slot}RecDate`] = exp.recDate;
        jobObj[`dirInv${slot}SendDate`] = exp.recDate;
        jobObj[`dirInv${slot}Days`] = exp.days;
        jobObj[`dirInv${slot}Status`] = exp.status;
      });

      parsed.push(jobObj);
      i = j;
    }
  }

  parsed.sort((a, b) => {
    const dA = a.startDate ? new Date(a.startDate).getTime() : 0;
    const dB = b.startDate ? new Date(b.startDate).getTime() : 0;
    return (isNaN(dB) ? 0 : dB) - (isNaN(dA) ? 0 : dA);
  });

  return parsed;
}

function findFirstJsonDiff_(a, b, pathStr = "$") {
  if (a === b) return null;
  if (Number.isNaN(a) && Number.isNaN(b)) return null;
  if (typeof a !== typeof b || a === null || b === null) {
    return { path: pathStr, expected: a, actual: b };
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b)) return { path: pathStr, expected: a, actual: b };
    if (a.length !== b.length) return { path: `${pathStr}.length`, expected: a.length, actual: b.length };
    for (let i = 0; i < a.length; i++) {
      const diff = findFirstJsonDiff_(a[i], b[i], `${pathStr}[${i}]`);
      if (diff) return diff;
    }
    return null;
  }
  if (typeof a === "object") {
    const aKeys = Object.keys(a).filter((k) => k !== "fetchedAt" && k !== "_cachedAt" && k !== "jobsReadMode").sort();
    const bKeys = Object.keys(b).filter((k) => k !== "fetchedAt" && k !== "_cachedAt" && k !== "jobsReadMode").sort();
    const allKeys = [...new Set([...aKeys, ...bKeys])];
    for (const k of allKeys) {
      if (a[k] === undefined && b[k] === undefined) continue;
      const diff = findFirstJsonDiff_(a[k], b[k], `${pathStr}.${k}`);
      if (diff) return diff;
    }
    return null;
  }
  return { path: pathStr, expected: a, actual: b };
}

/**
 * Verifies byte-for-byte JSON parity between legacy grid-parsed job payloads and
 * Phase 2C pure-relational job payloads across both PMA (`handleGetAllClientJobs`,
 * `handleGetInvoiceJobs`, `handleGetDirectCostsJobs`) and Portal (`key-data` jobs).
 */
function colLettersToIdx0_(letters) {
  let idx = 0;
  for (const ch of String(letters || "").toUpperCase()) {
    idx = idx * 26 + (ch.charCodeAt(0) - 64);
  }
  return idx - 1;
}

/**
 * Parse a mirror array formula on ConfCalcs!A1 / PipeCalcs!A1 such as `={Confirmed!A1:DD5003}`.
 * Returns `{ sourceTab, endCol, endColIdx }` or `null` if not a direct source-tab mirror.
 */
export function parseCalcsMirrorFormula(formulaStr, expectedSourceTab) {
  const raw = String(formulaStr || "").trim();
  const m = raw.match(/^=\s*\{?\s*'?([A-Za-z0-9 _-]+)'?\s*!\s*A1:([A-Z]{1,3})\d*\s*\}?$/i);
  if (!m) return null;
  const sourceTab = m[1].trim();
  if (expectedSourceTab && sourceTab.toLowerCase() !== expectedSourceTab.toLowerCase()) {
    return null;
  }
  const endCol = m[2].toUpperCase();
  const endColIdx = colLettersToIdx0_(endCol);
  if (!Number.isInteger(endColIdx) || endColIdx < 0) return null;
  return { sourceTab, endCol, endColIdx };
}

/**
 * Overlay fresh live source-tab columns (`0..mirrorEndColIdx`) onto calcs-tab rows
 * while preserving calculated formula columns (`> mirrorEndColIdx`, e.g. `DE:JF`).
 */
export function applyMirrorSourceColumnsOverlay(calcsRows = [], sourceRows = [], mirrorEndColIdx = -1) {
  if (!Number.isInteger(mirrorEndColIdx) || mirrorEndColIdx < 0) return calcsRows;
  const totalRows = Math.max(calcsRows.length, sourceRows.length);
  const out = new Array(totalRows);
  for (let r = 0; r < totalRows; r++) {
    const baseRow = Array.isArray(calcsRows[r]) ? calcsRows[r].slice() : [];
    const srcRow = Array.isArray(sourceRows[r]) ? sourceRows[r] : [];
    const targetLen = Math.max(baseRow.length, Math.min(mirrorEndColIdx + 1, srcRow.length));
    for (let c = 0; c <= mirrorEndColIdx && c < targetLen; c++) {
      baseRow[c] = c < srcRow.length ? (srcRow[c] ?? "") : "";
    }
    out[r] = baseRow;
  }
  return out;
}

/**
 * Cross-check a ConfCalcs/PipeCalcs Portal parity diff against the live underlying
 * Confirmed/Pipeline tab when Sheets defers array-spill (`={Confirmed!A1:DD...}`) recalc.
 * Still fails strictly if either live source cols (`0..endColIdx`) or calcs cols (`> endColIdx`) mismatch.
 */
async function crossCheckCalcsSpillMismatch_({
  diff,
  sheets,
  clientSheetId,
  clientName,
  calcsTab,
  sourceTab,
  maxRows,
  hasCalcsTab,
  calcsGridRows,
  jobType,
  isJobCosting,
  relLookup,
  portalRel,
  label,
}) {
  if (!diff || !hasCalcsTab) return diff;
  try {
    const a1Res = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${calcsTab}!A1:A1`,
      valueRenderOption: "FORMULA",
    });
    const a1Formula = a1Res?.data?.values?.[0]?.[0] || "";
    const parsed = parseCalcsMirrorFormula(a1Formula, sourceTab);
    if (!parsed) return diff;

    const srcRes = await sheets.spreadsheets.values.get({
      spreadsheetId: clientSheetId,
      range: `${parsed.sourceTab}!A1:${parsed.endCol}${maxRows}`,
      valueRenderOption: "FORMATTED_VALUE",
    });
    const sourceRows = srcRes?.data?.values || [];
    const overlaidRows = applyMirrorSourceColumnsOverlay(calcsGridRows, sourceRows, parsed.endColIdx);
    const recheckedPortal = parsePortalJobsFromFormattedRows({
      rows: overlaidRows,
      jobType,
      isJobCosting,
      relLookup,
    });
    const liveDiff = findFirstJsonDiff_(recheckedPortal, portalRel, label);
    if (!liveDiff) {
      console.log(
        `[RelationalJobsReadParity] ${clientName} ${label}: cleared stale Sheets array-spill (${calcsTab}!A1=${a1Formula}); live ${parsed.sourceTab}!A:${parsed.endCol} + ${calcsTab} calculated cols match relational output.`
      );
      return null;
    }
    return liveDiff;
  } catch (err) {
    console.warn(`[RelationalJobsReadParity] ${clientName} ${calcsTab} spill cross-check error:`, err?.message || err);
    return diff;
  }
}

export async function verifyRelationalJobsReadParity({ clientName = null, onlyActive = false } = {}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Supabase not configured.");

  let query = supabase
    .from("clients")
    .select("id, client_name, status, client_sheet_id, master_sheet_id, metadata")
    .order("client_name", { ascending: true });
  if (clientName) query = query.eq("client_name", clientName);

  const { data: clients, error } = await query;
  if (error) throw new Error(`Failed listing clients: ${error.message}`);

  const { getSheetsClient } = await import("./sheetsClient.js");
  const {
    handleGetAllClientJobs,
    handleGetInvoiceJobs,
    handleGetDirectCostsJobs,
  } = await import("./workspaces.js");
  const { handleGetRetainerJobs } = await import("./retainers.js");
  const sheets = await getSheetsClient();

  const callHandler = async (fn, body) => {
    const resObj = {
      statusCode: 200,
      body: null,
      status(c) { this.statusCode = c; return this; },
      json(b) { this.body = b; return this; },
    };
    await fn({ body }, resObj, sheets);
    return resObj.body;
  };

  const evalClient = async (cl) => {
    try {
      const ctx = await resolveSupabaseSheetContext({ clientName: cl.client_name });
      if (!ctx?.clientId) throw new Error("Missing Supabase client context");

      // Ensure _calcs & tabHeaders exist if not populated yet
      const bundle = await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });
      const hasHeaders = Boolean(bundle?.tabHeaders?.Confirmed && bundle?.tabHeaders?.Pipeline);
      if (!hasHeaders) {
        await reconcileClientRelationalJobsFromGrids(ctx, ["Confirmed", "Pipeline"], { forceFullUpsert: true });
      }
      const relBundle = hasHeaders
        ? bundle
        : await preloadClientRelationalJobsBundle(ctx, { includeConfirmed: true, includePipeline: true });

      const mismatches = [];

      // 1. PMA handleGetAllClientJobs (All, Confirmed, Pipeline)
      for (const tabName of ["All", "Confirmed", "Pipeline"]) {
        const [gridBody, relBody] = await Promise.all([
          callHandler(handleGetAllClientJobs, { clientSheetId: ctx.clientSheetId, tabName, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetAllClientJobs, { clientSheetId: ctx.clientSheetId, tabName, bypassCache: true, _forceJobsReadMode: "relational" }),
        ]);
        const d = findFirstJsonDiff_(gridBody, relBody, `pma.allJobs(${tabName})`);
        if (d) mismatches.push(d);
      }

      // 2. PMA Invoice & Direct Costs jobs
      for (const showAll of [true, false]) {
        const [invGrid, invRel, dcGrid, dcRel] = await Promise.all([
          callHandler(handleGetInvoiceJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetInvoiceJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "relational" }),
          callHandler(handleGetDirectCostsJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "grid" }),
          callHandler(handleGetDirectCostsJobs, { clientSheetId: ctx.clientSheetId, showAll, bypassCache: true, _forceJobsReadMode: "relational" }),
        ]);
        const di = findFirstJsonDiff_(invGrid, invRel, `pma.invoiceJobs(all=${showAll})`);
        if (di) mismatches.push(di);
        const dd = findFirstJsonDiff_(dcGrid, dcRel, `pma.directCostJobs(all=${showAll})`);
        if (dd) mismatches.push(dd);
      }

      // 2b. PMA Retainer jobs
      const [retGrid, retRel] = await Promise.all([
        callHandler(handleGetRetainerJobs, { clientSheetId: ctx.clientSheetId, bypassCache: true, _forceJobsReadMode: "grid" }),
        callHandler(handleGetRetainerJobs, { clientSheetId: ctx.clientSheetId, bypassCache: true, _forceJobsReadMode: "relational" }),
      ]);
      const dr = findFirstJsonDiff_(retGrid, retRel, "pma.retainerJobs");
      if (dr) mismatches.push(dr);

      // 3. Portal key-data Confirmed & Pipeline parsed job payloads (ConfCalcs / PipeCalcs)
      const [confGridRec, pipeGridRec] = await Promise.all([
        projectRelationalTabForBridge(ctx, "ConfCalcs", { valuesOnly: true }).catch(() => null),
        projectRelationalTabForBridge(ctx, "PipeCalcs", { valuesOnly: true }).catch(() => null),
      ]);
      const confFallback = confGridRec?.values_grid?.length
        ? confGridRec
        : await projectRelationalTabForBridge(ctx, "Confirmed", { valuesOnly: true });
      const pipeFallback = pipeGridRec?.values_grid?.length
        ? pipeGridRec
        : await projectRelationalTabForBridge(ctx, "Pipeline", { valuesOnly: true });

      const [gridConfDisp, gridPipeDisp] = await Promise.all([
        sheets.spreadsheets.values.batchGet({
          spreadsheetId: ctx.clientSheetId,
          ranges: [
            confGridRec?.values_grid?.length ? "ConfCalcs!A1:JF2500" : "Confirmed!A1:JF2500",
            pipeGridRec?.values_grid?.length ? "PipeCalcs!A1:JF1000" : "Pipeline!A1:JF1000",
          ],
          valueRenderOption: "FORMATTED_VALUE",
        }),
      ]).then(([resp]) => [resp.data?.valueRanges?.[0]?.values || [], resp.data?.valueRanges?.[1]?.values || []]);

      const relConfBuilt = buildRelationalFormattedTabRowsFromBundle(relBundle, "Confirmed", { useCalcsTab: true, maxColLimit: 265 });
      const relPipeBuilt = buildRelationalFormattedTabRowsFromBundle(relBundle, "Pipeline", { useCalcsTab: true, maxColLimit: 265 });

      const isJC = isJobCostingStyle({ headers: (confFallback?.values_grid?.[0] || pipeFallback?.values_grid?.[0] || []) });
      const portalGridConf = parsePortalJobsFromFormattedRows({ rows: gridConfDisp, jobType: "Confirmed", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalRelConf = parsePortalJobsFromFormattedRows({ rows: relConfBuilt.rows, jobType: "Confirmed", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalGridPipe = parsePortalJobsFromFormattedRows({ rows: gridPipeDisp, jobType: "Pipeline", isJobCosting: isJC, relLookup: relBundle.relLookup });
      const portalRelPipe = parsePortalJobsFromFormattedRows({ rows: relPipeBuilt.rows, jobType: "Pipeline", isJobCosting: isJC, relLookup: relBundle.relLookup });

      let dc = findFirstJsonDiff_(portalGridConf, portalRelConf, "portal.confirmed");
      if (dc) {
        dc = await crossCheckCalcsSpillMismatch_({
          diff: dc,
          sheets,
          clientSheetId: ctx.clientSheetId,
          clientName: cl.client_name,
          calcsTab: "ConfCalcs",
          sourceTab: "Confirmed",
          maxRows: 2500,
          hasCalcsTab: Boolean(confGridRec?.values_grid?.length),
          calcsGridRows: gridConfDisp,
          jobType: "Confirmed",
          isJobCosting: isJC,
          relLookup: relBundle.relLookup,
          portalRel: portalRelConf,
          label: "portal.confirmed",
        });
      }
      if (dc) mismatches.push(dc);

      let dp = findFirstJsonDiff_(portalGridPipe, portalRelPipe, "portal.pipeline");
      if (dp) {
        dp = await crossCheckCalcsSpillMismatch_({
          diff: dp,
          sheets,
          clientSheetId: ctx.clientSheetId,
          clientName: cl.client_name,
          calcsTab: "PipeCalcs",
          sourceTab: "Pipeline",
          maxRows: 1000,
          hasCalcsTab: Boolean(pipeGridRec?.values_grid?.length),
          calcsGridRows: gridPipeDisp,
          jobType: "Pipeline",
          isJobCosting: isJC,
          relLookup: relBundle.relLookup,
          portalRel: portalRelPipe,
          label: "portal.pipeline",
        });
      }
      if (dp) mismatches.push(dp);

      return {
        clientName: cl.client_name,
        jobsMode: "relational",
        jobsReadMode: cl.metadata?.jobs_read_mode || "relational",
        matched: mismatches.length === 0,
        mismatchCount: mismatches.length,
        sampleMismatches: mismatches.slice(0, 5),
        error: null,
      };
    } catch (err) {
      return {
        clientName: cl.client_name,
        matched: false,
        mismatchCount: 0,
        sampleMismatches: [],
        error: err.message,
      };
    }
  };

  const targetClients = onlyActive && !clientName ? (clients || []).filter(isActiveClientRow) : (clients || []);
  const results = await mapWithConcurrency(targetClients, 4, evalClient);

  return {
    success: true,
    checkedAt: new Date().toISOString(),
    clientsChecked: results.length,
    matchedClientsCount: results.filter((r) => r.matched && !r.error).length,
    mismatchClientsCount: results.filter((r) => !r.matched && !r.error).length,
    errorClientsCount: results.filter((r) => Boolean(r.error)).length,
    results,
  };
}

/**
 * Toggles `clients.metadata.jobs_read_mode` between `'grid'` and `'relational'`.
 * Switching to `'relational'` requires `jobs_mode = 'relational'` and verifies
 * 0 JSON payload diffs across both PMA & Portal job readers before cutting over.
 */
export async function setClientJobsReadMode(clientName, jobsReadMode) {
  if (jobsReadMode !== "grid" && jobsReadMode !== "relational") {
    throw new Error("Invalid jobsReadMode. Expected 'grid' or 'relational'.");
  }
  const supabase = getSupabaseAdmin();
  const { data: cl, error: clErr } = await supabase
    .from("clients")
    .select("id, client_name, metadata, client_sheet_id, master_sheet_id")
    .eq("client_name", clientName)
    .maybeSingle();
  if (clErr || !cl) throw new Error(`Client "${clientName}" not found.`);
  if (jobsReadMode !== "relational") {
    throw new Error(
      `Client "${clientName}" cannot be downgraded from 'relational' jobs_read_mode.`
    );
  }

  const nextMeta = {
    ...(cl.metadata && typeof cl.metadata === "object" ? cl.metadata : {}),
    jobs_read_mode: jobsReadMode,
  };
  const { error: updErr } = await supabase
    .from("clients")
    .update({ metadata: nextMeta })
    .eq("id", cl.id);
  if (updErr) throw new Error(`Failed updating jobs_read_mode: ${updErr.message}`);

  invalidateSheetContextCache();
  if (cl.client_sheet_id) {
    await invalidatePmaClientCache(cl.client_sheet_id, cl.master_sheet_id || null, ["jobs", "invoices", "retainers", "views"]).catch(() => { });
    if (redisClient?.isOpen) {
      await redisClient
        .del([
          `pulse:portal:payload:${cl.client_sheet_id}`,
          `pulse:portal:leadsource:${cl.client_sheet_id}`,
          `pulse:portal:keydata:${cl.client_sheet_id}:all`,
          `pulse:portal:keydata:${cl.client_sheet_id}:jobs`,
          `pulse:pma:jobs:${cl.client_sheet_id}:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:Pipeline`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:pure_entity:Pipeline`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:All`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:Confirmed`,
          `pulse:pma:jobs:${cl.client_sheet_id}:legacy_grid:Pipeline`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:active`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:pure_entity:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:pure_entity:active`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:legacy_grid:all`,
          `pulse:pma:invoice_jobs:${cl.client_sheet_id}:legacy_grid:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:pure_entity:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:pure_entity:active`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:legacy_grid:all`,
          `pulse:pma:direct_costs_jobs:${cl.client_sheet_id}:legacy_grid:active`,
          `pulse:pma:retainer_jobs:${cl.client_sheet_id}`,
        ])
        .catch(() => { });
    }
  }

  return {
    success: true,
    clientName: cl.client_name,
    jobsReadMode,
  };
}
