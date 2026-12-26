// @ts-check
/**
 * ============================================================================
 * PER-JOB RECOGNITION SCHEDULE & CLOSED-MONTH LOCK SERVICE
 * (`services/jobRecognitionScheduleService.js`)
 * ============================================================================
 * Server-only orchestration service for reading, saving, clearing, and
 * auto-pinning closed-month recognition schedules (`pulse_job_recognition_schedules`).
 *
 * Pre-migration safe via `jobRecognitionSchedulesSchemaStatus.js` JSONB fallbacks.
 * Keeps `pulse_jobs.uneven_split` (`[Split],...`) synchronized so legacy
 * consumers, commissions, and the Google Sheet Bridge stay 100% consistent.
 *
 * Strictly server-only (`AGENTS.md` Rules 13, 15, 17). Zero `sheetsClient` imports.
 * ============================================================================
 */

import { getSupabaseAdmin } from "./supabaseClient.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { markClientRelationalInputsDirty, recalculateClientPureRelational } from "./calcEngine/pureRelationalCalcEngine.js";
import { scheduleOutboundSheetBridgeSync } from "./clientSheetBridgeService.js";
import {
  buildFallbackJobRecognitionSchedulePatch,
  checkJobRecognitionSchedulesSchemaStatus,
  extractFallbackJobRecognitionSchedule,
  isMissingJobRecognitionSchedulesSchemaError,
} from "./jobRecognitionSchedulesSchemaStatus.js";
import {
  buildJobDeliveryMonthsList,
  compileJobRecognitionSchedule,
  parseLegacySplitStrToScheduleRows,
  reconcileScheduleForJobMutation,
  VALID_DC_PHASING_MODES,
  VALID_RECOGNITION_MODES,
} from "../utils/jobRecognitionScheduleEngine.js";
import { parseVariableRetainerTag } from "../utils/helpers.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/jobRecognitionScheduleService.js must never run in browser code."
  );
}

const YM_RE = /^\d{4}-\d{2}$/;
const ROUND4 = (n) => Math.round((Number(n) || 0) * 10000) / 10000;
const ROUND2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

function canUnlockClosedMonths_(sessionUser) {
  return Boolean(
    sessionUser &&
      !sessionUser.isReadOnly &&
      (sessionUser.isAdmin || sessionUser.role === "Admin" || sessionUser.role === "ClientManager")
  );
}

/**
 * Resolves the latest closed/reconciled `YYYY-MM` month for a client.
 * Returns `""` when no `"Actual"` or completed recon month exists (CRITICAL:
 * never defaults to `prevMonth` so brand-new tenants & test fixtures do not
 * get false closed-month locks).
 *
 * @param {any} supabase
 * @param {string} clientId
 * @returns {Promise<string>}
 */
export async function resolveClientReconciledThroughYm(supabase, clientId) {
  if (!supabase || !clientId) return "";
  try {
    const { data: dagRow } = await supabase
      .from("pulse_calc_dag_states")
      .select("reconciled_through_ym")
      .eq("client_id", clientId)
      .eq("scenario_id", "base")
      .maybeSingle();
    const ym = String(dagRow?.reconciled_through_ym || "").trim();
    if (YM_RE.test(ym)) return ym;
  } catch {
    // ignore missing table/column in older harnesses
  }

  try {
    const { data: reconRows } = await supabase
      .from("bank_recon_periods")
      .select("month_key, is_complete")
      .eq("client_id", clientId)
      .eq("is_complete", true)
      .order("month_key", { ascending: false })
      .limit(1);
    const mk = String(reconRows?.[0]?.month_key || "").trim();
    if (/^\d{4}$/.test(mk)) {
      return `20${mk.slice(0, 2)}-${mk.slice(2, 4)}`;
    }
  } catch {
    // ignore
  }

  return "";
}

/**
 * Loads signed-off period `YYYY-MM` values from `pulse_cross_check_signoffs`.
 * @param {any} supabase
 * @param {string} clientId
 * @returns {Promise<string[]>}
 */
export async function loadSignedOffClosedMonthsSet(supabase, clientId) {
  if (!supabase || !clientId) return [];
  try {
    const { data, error } = await supabase
      .from("pulse_cross_check_signoffs")
      .select("period_ym")
      .eq("client_id", clientId)
      .limit(120);
    if (error) return [];
    const yms = new Set();
    for (const r of data || []) {
      const ym = String(r?.period_ym || "").trim();
      if (YM_RE.test(ym)) yms.add(ym);
    }
    return [...yms].sort();
  } catch {
    return [];
  }
}

async function readJobRow_(supabase, clientId, jobId, status) {
  const baseCols =
    "id, client_id, client_name, tab_type, job_type, customer_name, job_name, start_date, end_date, no_end_date, revenue, direct_costs, uneven_split, field_notes";
  const cols = status?.jobsModeColsReady ? `${baseCols}, recognition_mode, direct_cost_phasing_mode` : baseCols;
  const { data, error } = await supabase
    .from("pulse_jobs")
    .select(cols)
    .eq("client_id", clientId)
    .eq("id", jobId)
    .maybeSingle();
  if (error) {
    if (status?.jobsModeColsReady && isMissingJobRecognitionSchedulesSchemaError(error)) {
      const retry = await supabase
        .from("pulse_jobs")
        .select(baseCols)
        .eq("client_id", clientId)
        .eq("id", jobId)
        .maybeSingle();
      return retry.data || null;
    }
    throw new Error(`Failed loading job for recognition schedule: ${error.message}`);
  }
  return data || null;
}

async function readPersistedScheduleRows_(supabase, clientId, jobId, status, jobRow) {
  if (status?.schedulesTableReady) {
    const { data, error } = await supabase
      .from("pulse_job_recognition_schedules")
      .select(
        "id, period_ym, revenue_mode, revenue_amount, milestone_pct, milestone_label, direct_cost_mode, direct_cost_amount, locked_at, locked_by, notes"
      )
      .eq("client_id", clientId)
      .eq("job_id", jobId)
      .order("period_ym", { ascending: true })
      .limit(240);
    if (!error && Array.isArray(data)) return data;
    if (error && !isMissingJobRecognitionSchedulesSchemaError(error)) {
      throw new Error(`Failed loading job recognition schedule: ${error.message}`);
    }
  }
  const fb = extractFallbackJobRecognitionSchedule(jobRow);
  return fb ? fb.rows : [];
}

function toDbSchedulePayloadRows_(clientId, clientName, jobId, rows) {
  return (Array.isArray(rows) ? rows : []).map((r) => ({
    client_id: clientId,
    client_name: String(clientName || ""),
    job_id: jobId,
    period_ym: String(r.periodYm ?? r.period_ym ?? "").trim(),
    revenue_mode: String(r.revenueMode ?? r.revenue_mode ?? "auto"),
    revenue_amount: ROUND4(Number(r.revenueAmount ?? r.revenue_amount ?? 0) || 0),
    milestone_pct: ROUND4(Number(r.milestonePct ?? r.milestone_pct ?? 0) || 0),
    milestone_label: String(r.milestoneLabel ?? r.milestone_label ?? ""),
    direct_cost_mode: String(r.directCostMode ?? r.direct_cost_mode ?? "follow_revenue"),
    direct_cost_amount: ROUND4(Number(r.directCostAmount ?? r.direct_cost_amount ?? 0) || 0),
    locked_at: r.lockedAt ?? r.locked_at ?? null,
    locked_by: String(r.lockedBy ?? r.locked_by ?? ""),
    notes: String(r.notes ?? ""),
  }));
}

async function replacePersistedScheduleRows_(supabase, clientId, clientName, jobId, rows, status, jobRow, nextModes) {
  if (status?.schedulesTableReady) {
    const { error: delErr } = await supabase
      .from("pulse_job_recognition_schedules")
      .delete()
      .eq("client_id", clientId)
      .eq("job_id", jobId);
    if (delErr && !isMissingJobRecognitionSchedulesSchemaError(delErr)) {
      throw new Error(`Failed replacing job recognition schedule: ${delErr.message}`);
    }
    const payload = toDbSchedulePayloadRows_(clientId, clientName, jobId, rows).filter((r) => YM_RE.test(r.period_ym));
    if (payload.length > 0) {
      const { error: insErr } = await supabase.from("pulse_job_recognition_schedules").insert(payload);
      if (insErr && !isMissingJobRecognitionSchedulesSchemaError(insErr)) {
        throw new Error(`Failed inserting job recognition schedule: ${insErr.message}`);
      }
    }
    return;
  }
  // Pre-0075 fallback in pulse_jobs.field_notes._recognitionSchedule
  const patch = buildFallbackJobRecognitionSchedulePatch(
    rows.length > 0
      ? {
          recognitionMode: nextModes.recognitionMode,
          directCostPhasingMode: nextModes.directCostPhasingMode,
          rows,
        }
      : null,
    jobRow?.field_notes || {}
  );
  const { error: fbErr } = await supabase
    .from("pulse_jobs")
    .update(patch)
    .eq("client_id", clientId)
    .eq("id", jobId);
  if (fbErr) throw new Error(`Failed saving recognition schedule fallback: ${fbErr.message}`);
}

/**
 * Loads the compiled recognition & direct-cost phasing schedule for a job.
 *
 * @param {{ clientId?: string, clientSheetId?: string, clientName?: string, jobId: string }} params
 */
export async function getJobRecognitionSchedule({
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId,
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: clientSheetId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Workspace not found.");
  const cid = sbCtx.clientId;
  const status = await checkJobRecognitionSchedulesSchemaStatus({ supabase });

  const [jobRow, tki, reconciledThroughYm, signedOffMonths] = await Promise.all([
    readJobRow_(supabase, cid, jobId, status),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
    resolveClientReconciledThroughYm(supabase, cid),
    loadSignedOffClosedMonthsSet(supabase, cid),
  ]);
  if (!jobRow) throw new Error("Job not found.");

  const persistedRows = await readPersistedScheduleRows_(supabase, cid, jobId, status, jobRow);
  const fb = !status.schedulesTableReady ? extractFallbackJobRecognitionSchedule(jobRow) : null;
  const recognitionMode = String(
    (status.jobsModeColsReady ? jobRow.recognition_mode : fb?.recognitionMode) ||
      (/^\[split\]/i.test(String(jobRow.uneven_split || "").trim()) ? "custom_schedule" : "straight_line")
  );
  const directCostPhasingMode = String(
    (status.jobsModeColsReady ? jobRow.direct_cost_phasing_mode : fb?.directCostPhasingMode) || "follow_revenue"
  );
  const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");
  const unevenSplitEnabled = String(tki?.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const months = buildJobDeliveryMonthsList(jobRow.start_date, jobRow.end_date, {
    noEndDate: Boolean(jobRow.no_end_date),
  });

  const effectiveRows =
    persistedRows.length > 0
      ? persistedRows
      : /^\[split\]/i.test(String(jobRow.uneven_split || "").trim())
        ? parseLegacySplitStrToScheduleRows({
            splitStr: jobRow.uneven_split,
            startDateRaw: jobRow.start_date,
            endDateRaw: jobRow.end_date,
            totalRevenue: Number(jobRow.revenue) || 0,
            totalDirectCosts: Number(jobRow.direct_costs) || 0,
          })
        : [];

  const compiled = compileJobRecognitionSchedule({
    months,
    scheduleRows: effectiveRows,
    totalRevenue: Number(jobRow.revenue) || 0,
    totalDirectCosts: Number(jobRow.direct_costs) || 0,
    recognitionMode,
    directCostPhasingMode,
    reconciledThroughYm,
    spreadMethod,
  });

  return {
    success: true,
    schemaReady: status.schemaReady,
    jobId: jobRow.id,
    recognitionMode,
    directCostPhasingMode,
    reconciledThroughYm,
    signedOffMonths,
    unevenSplitEnabled,
    spreadMethod,
    jobSummary: {
      id: jobRow.id,
      tabType: jobRow.tab_type,
      jobType: jobRow.job_type,
      customerName: jobRow.customer_name || "",
      jobName: jobRow.job_name || "",
      startDate: jobRow.start_date || "",
      endDate: jobRow.end_date || "",
      noEndDate: Boolean(jobRow.no_end_date),
      revenue: ROUND2(Number(jobRow.revenue) || 0),
      directCosts: ROUND2(Number(jobRow.direct_costs) || 0),
      unevenSplit: String(jobRow.uneven_split || ""),
    },
    rows: compiled.months,
    compiled: {
      hasCustomRevenueSplit: compiled.hasCustomRevenueSplit,
      hasCustomDirectCostSplit: compiled.hasCustomDirectCostSplit,
      hasClosedPins: compiled.hasClosedPins,
      closedPinnedRevenueSum: compiled.closedPinnedRevenueSum,
      closedPinnedDirectCostSum: compiled.closedPinnedDirectCostSum,
      openRemainingRevenue: compiled.openRemainingRevenue,
      openRemainingDirectCosts: compiled.openRemainingDirectCosts,
      totalAllocatedRevenue: compiled.totalAllocatedRevenue,
      totalAllocatedDirectCosts: compiled.totalAllocatedDirectCosts,
      isValid: compiled.isValid,
      validationError: compiled.validationError,
      compiledSplitTagString: compiled.compiledSplitTagString,
    },
  };
}

/**
 * Saves or clears a job's revenue & direct-cost phasing schedule with strict
 * closed-month lock RBAC (`unlockClosedMonths` permitted for Admin/ClientManager only).
 *
 * @param {object} params
 * @param {any} params.sessionUser
 * @param {string} [params.clientId]
 * @param {string} [params.clientSheetId]
 * @param {string} [params.clientName]
 * @param {string} params.jobId
 * @param {string} [params.recognitionMode]
 * @param {string} [params.directCostPhasingMode]
 * @param {any[]} [params.rows]
 * @param {boolean} [params.unlockClosedMonths]
 * @param {string} [params.mode]
 */
export async function saveJobRecognitionSchedule({
  sessionUser,
  clientId = "",
  clientSheetId = "",
  clientName = "",
  jobId,
  recognitionMode = "straight_line",
  directCostPhasingMode = "follow_revenue",
  rows = [],
  unlockClosedMonths = false,
  mode = "save",
}) {
  const supabase = getSupabaseAdmin();
  if (!supabase) throw new Error("Database is not configured.");
  const sbCtx = await resolveSupabaseSheetContext({
    clientId,
    spreadsheetId: clientSheetId,
    clientName,
  });
  if (!sbCtx?.clientId) throw new Error("Workspace not found.");
  const cid = sbCtx.clientId;
  const resolvedName = sbCtx.clientName || clientName || "";
  const status = await checkJobRecognitionSchedulesSchemaStatus({ supabase });

  const [jobRow, tki, reconciledThroughYm] = await Promise.all([
    readJobRow_(supabase, cid, jobId, status),
    loadTenantKeyInfo(cid, { supabase }).catch(() => null),
    resolveClientReconciledThroughYm(supabase, cid),
  ]);
  if (!jobRow) throw new Error("Job not found.");
  if (parseVariableRetainerTag(jobRow.uneven_split)) {
    throw new Error("Variable retainer schedules are managed in the retainer timeline.");
  }

  const allowUnlock = Boolean(unlockClosedMonths && canUnlockClosedMonths_(sessionUser));
  const unevenSplitEnabled = String(tki?.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");
  const months = buildJobDeliveryMonthsList(jobRow.start_date, jobRow.end_date, {
    noEndDate: Boolean(jobRow.no_end_date),
  });
  const existingRows = await readPersistedScheduleRows_(supabase, cid, jobId, status, jobRow);

  const actor = String(sessionUser?.email || sessionUser?.name || "user");
  const isClear = String(mode || "save").trim().toLowerCase() === "clear";
  let nextRecMode = isClear
    ? "straight_line"
    : VALID_RECOGNITION_MODES.has(recognitionMode)
      ? recognitionMode
      : "straight_line";
  let nextDcMode = isClear
    ? "follow_revenue"
    : VALID_DC_PHASING_MODES.has(directCostPhasingMode)
      ? directCostPhasingMode
      : "follow_revenue";

  const hasExistingSplit =
    /^\[split\]/i.test(String(jobRow.uneven_split || "").trim()) || existingRows.length > 0;
  if (!isClear && !unevenSplitEnabled && nextRecMode !== "straight_line" && !hasExistingSplit) {
    throw new Error("Custom revenue splits are disabled for this workspace.");
  }

  // Enforce closed-month lock preservation unless Admin/ClientManager explicitly unlocks
  const existingByYm = new Map();
  for (const r of existingRows) {
    const ym = String(r?.period_ym ?? r?.periodYm ?? "").trim();
    if (YM_RE.test(ym)) existingByYm.set(ym, r);
  }
  const hasExistingClosedPins = existingRows.some(
    (r) => (r?.revenue_mode ?? r?.revenueMode) === "closed_pin" || (r?.direct_cost_mode ?? r?.directCostMode) === "closed_pin"
  );

  let nextRows = [];
  if (isClear) {
    if (!allowUnlock && hasExistingClosedPins) {
      nextRows = existingRows.filter(
        (r) => (r?.revenue_mode ?? r?.revenueMode) === "closed_pin" || (r?.direct_cost_mode ?? r?.directCostMode) === "closed_pin"
      );
      nextRecMode = "custom_schedule";
    } else {
      nextRows = [];
    }
  } else {
    const nowIso = new Date().toISOString();
    const incomingByYm = new Map();
    for (const r of Array.isArray(rows) ? rows : []) {
      const ym = String(r?.periodYm ?? r?.period_ym ?? "").trim();
      if (YM_RE.test(ym)) incomingByYm.set(ym, r);
    }
    const allYms = new Set([...incomingByYm.keys(), ...existingByYm.keys()]);
    for (const ym of [...allYms].sort()) {
      const prev = existingByYm.get(ym);
      const inc = incomingByYm.get(ym);
      const isClosed = Boolean(reconciledThroughYm && ym <= reconciledThroughYm);
      const prevPinnedRev = (prev?.revenue_mode ?? prev?.revenueMode) === "closed_pin";
      const prevPinnedDc = (prev?.direct_cost_mode ?? prev?.directCostMode) === "closed_pin";

      if (isClosed && !allowUnlock && (prevPinnedRev || prevPinnedDc)) {
        nextRows.push({
          periodYm: ym,
          revenueMode: prevPinnedRev ? "closed_pin" : String(inc?.revenueMode ?? inc?.revenue_mode ?? "auto"),
          revenueAmount: prevPinnedRev
            ? Number(prev?.revenue_amount ?? prev?.revenueAmount ?? 0)
            : Number(inc?.revenueAmount ?? inc?.revenue_amount ?? 0),
          milestonePct: 0,
          milestoneLabel: String(inc?.milestoneLabel ?? prev?.milestone_label ?? ""),
          directCostMode: prevPinnedDc ? "closed_pin" : String(inc?.directCostMode ?? inc?.direct_cost_mode ?? "follow_revenue"),
          directCostAmount: prevPinnedDc
            ? Number(prev?.direct_cost_amount ?? prev?.directCostAmount ?? 0)
            : Number(inc?.directCostAmount ?? inc?.direct_cost_amount ?? 0),
          lockedAt: prev?.locked_at ?? prev?.lockedAt ?? nowIso,
          lockedBy: String(prev?.locked_by ?? prev?.lockedBy ?? actor),
          notes: String(inc?.notes ?? prev?.notes ?? ""),
        });
        continue;
      }
      if (!inc) continue;
      nextRows.push({
        periodYm: ym,
        revenueMode: String(inc.revenueMode ?? inc.revenue_mode ?? "auto"),
        revenueAmount: Number(inc.revenueAmount ?? inc.revenue_amount ?? 0),
        milestonePct: Number(inc.milestonePct ?? inc.milestone_pct ?? 0),
        milestoneLabel: String(inc.milestoneLabel ?? inc.milestone_label ?? ""),
        directCostMode: String(inc.directCostMode ?? inc.direct_cost_mode ?? (nextDcMode === "auto_even" ? "auto_even" : "follow_revenue")),
        directCostAmount: Number(inc.directCostAmount ?? inc.direct_cost_amount ?? 0),
        lockedAt: (inc.revenueMode ?? inc.revenue_mode) === "closed_pin" ? nowIso : null,
        lockedBy: (inc.revenueMode ?? inc.revenue_mode) === "closed_pin" ? actor : "",
        notes: String(inc.notes ?? ""),
      });
    }
  }

  const compiled = compileJobRecognitionSchedule({
    months,
    scheduleRows: nextRows,
    totalRevenue: Number(jobRow.revenue) || 0,
    totalDirectCosts: Number(jobRow.direct_costs) || 0,
    recognitionMode: nextRecMode,
    directCostPhasingMode: nextDcMode,
    reconciledThroughYm,
    spreadMethod,
  });
  if (!compiled.isValid) {
    throw new Error(compiled.validationError || "Invalid recognition schedule.");
  }

  await replacePersistedScheduleRows_(supabase, cid, resolvedName, jobId, nextRows, status, jobRow, {
    recognitionMode: nextRecMode,
    directCostPhasingMode: nextDcMode,
  });

  const jobPatch = {
    uneven_split: compiled.compiledSplitTagString,
    ...(status.jobsModeColsReady
      ? {
          recognition_mode: nextRecMode,
          direct_cost_phasing_mode: nextDcMode,
        }
      : {}),
  };
  const { error: jobUpdErr } = await supabase
    .from("pulse_jobs")
    .update(jobPatch)
    .eq("client_id", cid)
    .eq("id", jobId);
  if (jobUpdErr) {
    throw new Error(`Failed updating job recognition metadata: ${jobUpdErr.message}`);
  }

  await markClientRelationalInputsDirty(cid).catch(() => {});
  await recalculateClientPureRelational({ clientId: cid, clientName: resolvedName, persist: true });
  await invalidatePmaClientCache(sbCtx.clientSheetId || cid, sbCtx.masterSheetId || null, [
    "jobs",
    "views",
    "commissions",
  ]).catch(() => {});

  const tabName = String(jobRow.tab_type || "confirmed").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
  if (String(sbCtx.sheetBridgeMode || "").toLowerCase() !== "off") {
    scheduleOutboundSheetBridgeSync(resolvedName, [tabName]);
  }

  return {
    success: true,
    schemaReady: status.schemaReady,
    jobId,
    recognitionMode: nextRecMode,
    directCostPhasingMode: nextDcMode,
    reconciledThroughYm,
    rows: compiled.months,
    compiled: {
      hasCustomRevenueSplit: compiled.hasCustomRevenueSplit,
      hasCustomDirectCostSplit: compiled.hasCustomDirectCostSplit,
      hasClosedPins: compiled.hasClosedPins,
      closedPinnedRevenueSum: compiled.closedPinnedRevenueSum,
      closedPinnedDirectCostSum: compiled.closedPinnedDirectCostSum,
      openRemainingRevenue: compiled.openRemainingRevenue,
      openRemainingDirectCosts: compiled.openRemainingDirectCosts,
      totalAllocatedRevenue: compiled.totalAllocatedRevenue,
      totalAllocatedDirectCosts: compiled.totalAllocatedDirectCosts,
      isValid: compiled.isValid,
      validationError: compiled.validationError,
      compiledSplitTagString: compiled.compiledSplitTagString,
    },
  };
}

/**
 * Reconciles a job's recognition schedule immediately after a job edit (`save-job`,
 * `update_job_fields`, or CRM sync). Pins closed historical months automatically
 * unless an authorized Admin/ClientManager explicitly passed `unlockClosedMonths`.
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   clientName?: string,
 *   prevJob: any,
 *   nextJob: any,
 *   tenantKeyInfo?: any,
 *   unlockClosedMonths?: boolean,
 *   sessionUser?: any,
 * }} params
 */
export async function reconcileJobRecognitionScheduleOnJobMutation({
  supabase,
  clientId,
  clientName = "",
  prevJob,
  nextJob,
  tenantKeyInfo = null,
  unlockClosedMonths = false,
  sessionUser = null,
}) {
  if (!supabase || !clientId || !prevJob?.id || !nextJob) return null;
  if (parseVariableRetainerTag(nextJob.uneven_split) || parseVariableRetainerTag(prevJob.uneven_split)) {
    return null;
  }

  const status = await checkJobRecognitionSchedulesSchemaStatus({ supabase }).catch(() => ({
    schemaReady: false,
    schedulesTableReady: false,
    jobsModeColsReady: false,
  }));
  const [reconciledThroughYm, existingRows, tki] = await Promise.all([
    resolveClientReconciledThroughYm(supabase, clientId),
    readPersistedScheduleRows_(supabase, clientId, prevJob.id, status, prevJob).catch(() => []),
    tenantKeyInfo ? Promise.resolve(tenantKeyInfo) : loadTenantKeyInfo(clientId, { supabase }).catch(() => null),
  ]);
  const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");
  const allowUnlock = Boolean(
    unlockClosedMonths && (!sessionUser || canUnlockClosedMonths_(sessionUser))
  );

  // If caller explicitly changed the legacy `[Split]` string directly, mirror into schedules
  const prevSplit = String(prevJob.uneven_split || "").trim();
  const nextSplit = String(nextJob.uneven_split || "").trim();
  const splitExplicitlyChanged = prevSplit !== nextSplit && /^\[split\]/i.test(nextSplit);

  if (splitExplicitlyChanged) {
    const parsedRows = parseLegacySplitStrToScheduleRows({
      splitStr: nextSplit,
      startDateRaw: nextJob.start_date,
      endDateRaw: nextJob.end_date,
      totalRevenue: Number(nextJob.revenue) || 0,
      totalDirectCosts: Number(nextJob.direct_costs) || 0,
    });
    if (parsedRows.length > 0) {
      // Preserve any existing closed_pin locks if not unlocking
      const existingByYm = new Map(existingRows.map((r) => [String(r.period_ym ?? r.periodYm ?? ""), r]));
      const mergedRows = parsedRows.map((r) => {
        const prev = existingByYm.get(r.periodYm);
        if (!allowUnlock && reconciledThroughYm && r.periodYm <= reconciledThroughYm && (prev?.revenue_mode ?? prev?.revenueMode) === "closed_pin") {
          return {
            ...r,
            revenueMode: "closed_pin",
            revenueAmount: Number(prev.revenue_amount ?? prev.revenueAmount ?? r.revenueAmount),
            directCostMode: "closed_pin",
            directCostAmount: Number(prev.direct_cost_amount ?? prev.directCostAmount ?? r.directCostAmount),
            lockedAt: prev.locked_at ?? prev.lockedAt ?? null,
            lockedBy: String(prev.locked_by ?? prev.lockedBy ?? "system_closed_month_lock"),
          };
        }
        return r;
      });
      await replacePersistedScheduleRows_(supabase, clientId, clientName, prevJob.id, mergedRows, status, nextJob, {
        recognitionMode: "custom_schedule",
        directCostPhasingMode: String(nextJob.direct_cost_phasing_mode || prevJob.direct_cost_phasing_mode || "follow_revenue"),
      });
      if (status.jobsModeColsReady) {
        const { error: uErr } = await supabase
          .from("pulse_jobs")
          .update({ recognition_mode: "custom_schedule" })
          .eq("client_id", clientId)
          .eq("id", prevJob.id);
        if (uErr && !isMissingJobRecognitionSchedulesSchemaError(uErr)) {
          console.warn("[jobRecognitionScheduleService] mode update warning:", uErr.message);
        }
      }
      return { didPinClosedMonths: false, didSyncSplit: true };
    }
  }

  // Automatic closed-month pinning when dates or totals change on Confirmed Projects
  const recon = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: existingRows,
    reconciledThroughYm,
    spreadMethod,
    unlockClosedMonths: allowUnlock,
    lockedBy: sessionUser?.email || "system_closed_month_lock",
  });
  if (!recon || !recon.didPinClosedMonths) return null;

  await replacePersistedScheduleRows_(supabase, clientId, clientName, prevJob.id, recon.scheduleRows, status, nextJob, {
    recognitionMode: recon.recognitionMode,
    directCostPhasingMode: recon.directCostPhasingMode,
  });
  const patch = {
    uneven_split: recon.compiledSplitTagString,
    ...(status.jobsModeColsReady
      ? {
          recognition_mode: recon.recognitionMode,
          direct_cost_phasing_mode: recon.directCostPhasingMode,
        }
      : {}),
  };
  const { error: jobErr } = await supabase
    .from("pulse_jobs")
    .update(patch)
    .eq("client_id", clientId)
    .eq("id", prevJob.id);
  if (jobErr) {
    console.warn("[jobRecognitionScheduleService] closed-pin job update warning:", jobErr.message);
  }
  return recon;
}
