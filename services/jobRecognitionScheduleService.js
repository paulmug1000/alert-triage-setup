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
  evaluateClosedMonthDateChangeImpact,
  parseJobDateToYmdParts,
  parseLegacySplitStrToScheduleRows,
  reconcileScheduleForJobMutation,
  VALID_DC_PHASING_MODES,
  VALID_RECOGNITION_MODES,
} from "../utils/jobRecognitionScheduleEngine.js";
import { escapeIlikeExact, parseVariableRetainerTag, sanitizeSpreadsheetTerms } from "../utils/helpers.js";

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
    "id, client_id, client_name, tab_type, job_type, customer_name, job_name, project_code, start_date, end_date, no_end_date, revenue, direct_costs, uneven_split, field_notes, extra_fields";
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

async function replacePersistedScheduleRows_(supabase, clientId, clientName, jobId, rows, status, jobRow, nextModes, jobPatch = null) {
  if (status?.schedulesTableReady) {
    const payload = toDbSchedulePayloadRows_(clientId, clientName, jobId, rows).filter((r) => YM_RE.test(r.period_ym));
    if (typeof supabase.rpc === "function") {
      const rpcRes = await supabase.rpc("replace_job_recognition_schedules_tx", {
        p_client_id: clientId,
        p_job_id: jobId,
        p_rows: payload,
        p_job_patch: jobPatch || null,
      });
      if (!rpcRes?.error) {
        return { jobUpdatedInRpc: Boolean(jobPatch) };
      }
      const msg = String(rpcRes.error?.message || "");
      const code = String(rpcRes.error?.code || "");
      const missingRpc =
        code === "PGRST202" ||
        code === "42883" ||
        /schema cache|could not find the function|does not exist/i.test(msg);
      if (!missingRpc && !isMissingJobRecognitionSchedulesSchemaError(rpcRes.error)) {
        throw new Error(`Failed replacing job recognition schedule atomically: ${msg}`);
      }
    }
    const { data: prevRows } = await supabase
      .from("pulse_job_recognition_schedules")
      .select("client_id, client_name, job_id, period_ym, revenue_mode, revenue_amount, milestone_pct, milestone_label, direct_cost_mode, direct_cost_amount, locked_at, locked_by, notes")
      .eq("client_id", clientId)
      .eq("job_id", jobId);
    const { error: delErr } = await supabase
      .from("pulse_job_recognition_schedules")
      .delete()
      .eq("client_id", clientId)
      .eq("job_id", jobId);
    if (delErr && !isMissingJobRecognitionSchedulesSchemaError(delErr)) {
      throw new Error(`Failed replacing job recognition schedule: ${delErr.message}`);
    }
    if (payload.length > 0) {
      const { error: insErr } = await supabase.from("pulse_job_recognition_schedules").insert(payload);
      if (insErr && !isMissingJobRecognitionSchedulesSchemaError(insErr)) {
        if (Array.isArray(prevRows) && prevRows.length > 0) {
          const { error: rbErr } = await supabase.from("pulse_job_recognition_schedules").insert(prevRows);
          if (rbErr) console.warn("[jobRecognitionScheduleService] Rollback insert warning:", rbErr.message);
        }
        throw new Error(`Failed inserting job recognition schedule: ${insErr.message}`);
      }
    }
    return { jobUpdatedInRpc: false, prevRows: Array.isArray(prevRows) ? prevRows : [] };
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
  return { jobUpdatedInRpc: false, prevRows: null };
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
 * @param {boolean} [params.skipClosedMonthLockForNewJob]
 * @param {boolean} [params.skipRecalcAndBridge]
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
  skipClosedMonthLockForNewJob = false,
  skipRecalcAndBridge = false,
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
  const effectiveReconciledThroughYm = skipClosedMonthLockForNewJob ? "" : reconciledThroughYm;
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

  const fb = !status.schedulesTableReady ? extractFallbackJobRecognitionSchedule(jobRow) : null;
  const prevRecMode = String(
    (status.jobsModeColsReady ? jobRow.recognition_mode : fb?.recognitionMode) ||
      (/^\[split\]/i.test(String(jobRow.uneven_split || "").trim()) ? "custom_schedule" : "straight_line")
  )
    .trim()
    .toLowerCase();
  const prevDcMode = String(
    (status.jobsModeColsReady ? jobRow.direct_cost_phasing_mode : fb?.directCostPhasingMode) || "follow_revenue"
  )
    .trim()
    .toLowerCase();
  const hasClosedDeliveryMonths = Boolean(
    effectiveReconciledThroughYm && months.some((m) => m?.periodYm && m.periodYm <= effectiveReconciledThroughYm)
  );
  const priorBaselineCompiled =
    hasClosedDeliveryMonths && !allowUnlock
      ? compileJobRecognitionSchedule({
          months,
          scheduleRows: existingRows,
          totalRevenue: Number(jobRow.revenue) || 0,
          totalDirectCosts: Number(jobRow.direct_costs) || 0,
          recognitionMode: prevRecMode,
          directCostPhasingMode: prevDcMode,
          reconciledThroughYm: effectiveReconciledThroughYm,
          spreadMethod,
        })
      : null;
  const priorBaselineByYm = new Map(
    (priorBaselineCompiled?.months || []).map((m) => [m.periodYm, m])
  );

  let nextRows = [];
  if (isClear) {
    if (!allowUnlock && hasClosedDeliveryMonths) {
      const pinnedClosed = [];
      for (const m of months) {
        const ym = m?.periodYm || "";
        if (!ym || ym > effectiveReconciledThroughYm) continue;
        const prev = existingByYm.get(ym);
        const base = priorBaselineByYm.get(ym);
        pinnedClosed.push({
          periodYm: ym,
          revenueMode: "closed_pin",
          revenueAmount: Number(prev?.revenue_amount ?? prev?.revenueAmount ?? base?.revenueAmount ?? 0),
          milestonePct: 0,
          milestoneLabel: String(prev?.milestone_label ?? prev?.milestoneLabel ?? ""),
          directCostMode: "closed_pin",
          directCostAmount: Number(prev?.direct_cost_amount ?? prev?.directCostAmount ?? base?.directCostAmount ?? 0),
          lockedAt: prev?.locked_at ?? prev?.lockedAt ?? new Date().toISOString(),
          lockedBy: String(prev?.locked_by ?? prev?.lockedBy ?? actor),
          notes: String(prev?.notes ?? ""),
        });
      }
      nextRows = pinnedClosed;
      nextRecMode = "custom_schedule";
    } else if (!allowUnlock && hasExistingClosedPins) {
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
    if (hasClosedDeliveryMonths && !allowUnlock) {
      for (const m of months) {
        if (m?.periodYm && m.periodYm <= effectiveReconciledThroughYm) allYms.add(m.periodYm);
      }
    }
    const scheduleOrModeChanged =
      nextRecMode !== prevRecMode || nextDcMode !== prevDcMode || incomingByYm.size > 0;
    for (const ym of [...allYms].sort()) {
      const prev = existingByYm.get(ym);
      const inc = incomingByYm.get(ym);
      const base = priorBaselineByYm.get(ym);
      const isClosed = Boolean(effectiveReconciledThroughYm && ym <= effectiveReconciledThroughYm);
      const prevPinnedRev = (prev?.revenue_mode ?? prev?.revenueMode) === "closed_pin";
      const prevPinnedDc = (prev?.direct_cost_mode ?? prev?.directCostMode) === "closed_pin";

      if (isClosed && !allowUnlock && (prev || scheduleOrModeChanged)) {
        if (prev) {
          const lockedRevAmt = prevPinnedRev
            ? Number(prev?.revenue_amount ?? prev?.revenueAmount ?? 0)
            : Number(base?.revenueAmount ?? prev?.revenue_amount ?? prev?.revenueAmount ?? 0);
          const lockedDcAmt = prevPinnedDc
            ? Number(prev?.direct_cost_amount ?? prev?.directCostAmount ?? 0)
            : Number(base?.directCostAmount ?? prev?.direct_cost_amount ?? prev?.directCostAmount ?? 0);
          nextRows.push({
            periodYm: ym,
            revenueMode: "closed_pin",
            revenueAmount: lockedRevAmt,
            milestonePct: 0,
            milestoneLabel: String(inc?.milestoneLabel ?? prev?.milestone_label ?? ""),
            directCostMode: "closed_pin",
            directCostAmount: lockedDcAmt,
            lockedAt: prev?.locked_at ?? prev?.lockedAt ?? nowIso,
            lockedBy: String(prev?.locked_by ?? prev?.lockedBy ?? actor),
            notes: String(inc?.notes ?? prev?.notes ?? ""),
          });
          continue;
        }
        if (!prev && inc) {
          const incRevAmt = ROUND2(Number(inc.revenueAmount ?? inc.revenue_amount ?? 0));
          const incDcAmt = ROUND2(Number(inc.directCostAmount ?? inc.direct_cost_amount ?? 0));
          const baseRevAmt = ROUND2(Number(base?.revenueAmount ?? 0));
          const baseDcAmt = ROUND2(Number(base?.directCostAmount ?? 0));
          const incMilestonePct = Number(inc.milestonePct ?? inc.milestone_pct ?? 0);
          const incRevMode = String(inc.revenueMode ?? inc.revenue_mode ?? "auto").trim().toLowerCase();
          const incDcMode = String(inc.directCostMode ?? inc.direct_cost_mode ?? "follow_revenue").trim().toLowerCase();
          const isUnchangedBaseline =
            Boolean(base) &&
            Math.abs(incRevAmt - baseRevAmt) <= 0.01 &&
            Math.abs(incDcAmt - baseDcAmt) <= 0.01 &&
            incRevMode !== "paused" &&
            incDcMode !== "paused" &&
            !(incRevMode === "milestone_pct" && Math.abs(incMilestonePct) > 0.0001);
          if (!isUnchangedBaseline) {
            throw new Error(`Month ${ym} is closed. Admin/ClientManager unlock is required to override closed months.`);
          }
          nextRows.push({
            periodYm: ym,
            revenueMode: "closed_pin",
            revenueAmount: Number(base.revenueAmount ?? 0),
            milestonePct: 0,
            milestoneLabel: String(inc?.milestoneLabel ?? inc?.milestone_label ?? ""),
            directCostMode: "closed_pin",
            directCostAmount: Number(base.directCostAmount ?? 0),
            lockedAt: nowIso,
            lockedBy: actor,
            notes: String(inc?.notes ?? "Closed month preserved"),
          });
          continue;
        }
        if (!prev && !inc && base) {
          nextRows.push({
            periodYm: ym,
            revenueMode: "closed_pin",
            revenueAmount: Number(base.revenueAmount ?? 0),
            milestonePct: 0,
            milestoneLabel: "",
            directCostMode: "closed_pin",
            directCostAmount: Number(base.directCostAmount ?? 0),
            lockedAt: nowIso,
            lockedBy: actor,
            notes: "Closed month preserved",
          });
          continue;
        }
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
    reconciledThroughYm: effectiveReconciledThroughYm,
    spreadMethod,
  });
  if (!compiled.isValid) {
    throw new Error(compiled.validationError || "Invalid recognition schedule.");
  }

  const prevExtraObj =
    jobRow.extra_fields && typeof jobRow.extra_fields === "object"
      ? { ...jobRow.extra_fields }
      : null;
  const hadPendingClosedMonthAlert = Boolean(prevExtraObj?._pendingClosedMonthDateAlert);
  if (hadPendingClosedMonthAlert && prevExtraObj) {
    delete prevExtraObj._pendingClosedMonthDateAlert;
  }

  const jobPatch = {
    uneven_split: compiled.compiledSplitTagString,
    ...(hadPendingClosedMonthAlert ? { extra_fields: prevExtraObj } : {}),
    ...(status.jobsModeColsReady
      ? {
          recognition_mode: nextRecMode,
          direct_cost_phasing_mode: nextDcMode,
        }
      : {}),
  };
  const replaceRes = await replacePersistedScheduleRows_(supabase, cid, resolvedName, jobId, nextRows, status, jobRow, {
    recognitionMode: nextRecMode,
    directCostPhasingMode: nextDcMode,
  }, jobPatch);

  if (!replaceRes?.jobUpdatedInRpc) {
    const { error: jobUpdErr } = await supabase
      .from("pulse_jobs")
      .update(jobPatch)
      .eq("client_id", cid)
      .eq("id", jobId);
    if (jobUpdErr) {
      if (status?.schedulesTableReady && Array.isArray(replaceRes?.prevRows)) {
        const { error: rbDelErr } = await supabase.from("pulse_job_recognition_schedules").delete().eq("client_id", cid).eq("job_id", jobId);
        if (rbDelErr) console.warn("[jobRecognitionScheduleService] Rollback delete warning:", rbDelErr.message);
        if (replaceRes.prevRows.length > 0) {
          const { error: rbInsErr } = await supabase.from("pulse_job_recognition_schedules").insert(replaceRes.prevRows);
          if (rbInsErr) console.warn("[jobRecognitionScheduleService] Rollback restore warning:", rbInsErr.message);
        }
      }
      throw new Error(`Failed updating job recognition metadata: ${jobUpdErr.message}`);
    }
  }

  if (hadPendingClosedMonthAlert) {
    const { autoResolveProactivePulseAlertsForJob } = await import("./relationalAlertsService.js");
    await autoResolveProactivePulseAlertsForJob({
      sb: supabase,
      clientId: cid,
      alertType: "closed_month_date_change",
      jobId,
      actionTaken: "Phasing schedule updated",
      sessionUser,
    }).catch(() => {});
  }

  if (!skipRecalcAndBridge) {
    const dirtyDomain = String(jobRow.tab_type || "confirmed").toLowerCase() === "pipeline" ? "pipeline" : "confirmed";
    try {
      await markClientRelationalInputsDirty(cid).catch(() => {});
      await recalculateClientPureRelational({ clientId: cid, clientName: resolvedName, persist: true, dirtyDomains: [dirtyDomain] });
    } finally {
      await invalidatePmaClientCache(sbCtx.clientSheetId || cid, sbCtx.masterSheetId || null, [
        "jobs",
        "views",
        "commissions",
      ]).catch(() => {});
    }

    const tabName = String(jobRow.tab_type || "confirmed").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
    if (String(sbCtx.sheetBridgeMode || "").toLowerCase() !== "off") {
      scheduleOutboundSheetBridgeSync(resolvedName, [tabName]);
    }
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
 * `update_job_fields`, or CRM sync). Defaults to straight-line even spread across
 * all months unless the caller explicitly chose `closedMonthSpreadMode: "lock_closed"`
 * or the job already carries user-locked `closed_pin` rows.
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   clientName?: string,
 *   prevJob: any,
 *   nextJob: any,
 *   tenantKeyInfo?: any,
 *   unlockClosedMonths?: boolean,
 *   closedMonthSpreadMode?: string,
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
  closedMonthSpreadMode = "",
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
  const spreadChoice = String(closedMonthSpreadMode || "").trim().toLowerCase();

  // Explicit "even_all" choice: clear persisted schedule rows and spread evenly across all months
  if (spreadChoice === "even_all") {
    await replacePersistedScheduleRows_(supabase, clientId, clientName, prevJob.id, [], status, nextJob, {
      recognitionMode: "straight_line",
      directCostPhasingMode: "follow_revenue",
    });
    const patch = {
      uneven_split: "",
      ...(status.jobsModeColsReady
        ? {
            recognition_mode: "straight_line",
            direct_cost_phasing_mode: "follow_revenue",
          }
        : {}),
    };
    const { error: uErr } = await supabase
      .from("pulse_jobs")
      .update(patch)
      .eq("client_id", clientId)
      .eq("id", prevJob.id);
    if (uErr && !isMissingJobRecognitionSchedulesSchemaError(uErr)) {
      console.warn("[jobRecognitionScheduleService] even_all job update warning:", uErr.message);
    }
    return { didPinClosedMonths: false, didResetEvenAll: true };
  }

  // If caller explicitly changed the legacy `[Split]` string directly, mirror into schedules
  const prevSplit = String(prevJob.uneven_split || "").trim();
  const nextSplit = String(nextJob.uneven_split || "").trim();
  const splitExplicitlyChanged = prevSplit !== nextSplit && /^\[split\]/i.test(nextSplit);

  if (splitExplicitlyChanged && spreadChoice !== "lock_closed") {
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

  // Only pin closed months when explicitly chosen ("lock_closed") OR when the job already carries closed_pin rows
  const hasExistingClosedPins = existingRows.some(
    (r) =>
      String(r?.revenue_mode ?? r?.revenueMode ?? "") === "closed_pin" ||
      String(r?.direct_cost_mode ?? r?.directCostMode ?? "") === "closed_pin"
  );
  if (spreadChoice !== "lock_closed" && !hasExistingClosedPins) {
    return null;
  }

  const recon = reconcileScheduleForJobMutation({
    prevJob,
    nextJob,
    existingScheduleRows: existingRows,
    reconciledThroughYm,
    spreadMethod,
    unlockClosedMonths: allowUnlock,
    evenOpenMonths: spreadChoice === "lock_closed",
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

/**
 * Inspects an interactive Portal/PMA job save for closed-month date impact.
 * Returns `null` when no closed month would change under the default even spread.
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   prevJob: any,
 *   nextJobDraft: any,
 *   tenantKeyInfo?: any,
 * }} params
 */
export async function inspectPortalJobClosedMonthDateChange({
  supabase,
  clientId,
  prevJob,
  nextJobDraft,
  tenantKeyInfo = null,
}) {
  if (!supabase || !clientId || !prevJob?.id || !nextJobDraft) return null;
  if (parseVariableRetainerTag(prevJob.uneven_split) || parseVariableRetainerTag(nextJobDraft.uneven_split)) {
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
  if (!reconciledThroughYm) return null;

  const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");
  const pendingMeta = prevJob?.extra_fields?._pendingClosedMonthDateAlert;
  const baselineSnapshot =
    Array.isArray(pendingMeta?.closedPinsSnapshot) && pendingMeta.closedPinsSnapshot.length > 0
      ? pendingMeta.closedPinsSnapshot
      : null;

  return evaluateClosedMonthDateChangeImpact({
    prevJob: baselineSnapshot
      ? {
          ...prevJob,
          start_date: pendingMeta.prevStartDate || prevJob.start_date,
          end_date: pendingMeta.prevEndDate || prevJob.end_date,
          revenue: pendingMeta.prevRevenue !== undefined ? pendingMeta.prevRevenue : prevJob.revenue,
          direct_costs: pendingMeta.prevDirectCosts !== undefined ? pendingMeta.prevDirectCosts : prevJob.direct_costs,
        }
      : prevJob,
    nextJob: nextJobDraft,
    existingScheduleRows: baselineSnapshot ? [] : existingRows,
    reconciledThroughYm,
    spreadMethod,
    baselineClosedPinsSnapshot: baselineSnapshot,
  });
}

/**
 * Applies the user's explicit closed-month spread choice (`"even_all"` or
 * `"lock_closed"`) to a saved Confirmed Project, clears any pending automation
 * alert metadata, and resolves any open `closed_month_date_change` alert.
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   clientName?: string,
 *   savedJob: any,
 *   mode: string,
 *   impact?: any,
 *   sessionUser?: any,
 * }} params
 */
export async function applyClosedMonthSpreadChoiceToSavedJob({
  supabase,
  clientId,
  clientName = "",
  savedJob,
  mode,
  impact = null,
  sessionUser = null,
}) {
  if (!supabase || !clientId || !savedJob?.id) return null;
  const cleanMode = String(mode || "").trim().toLowerCase();
  if (cleanMode !== "even_all" && cleanMode !== "lock_closed") return null;

  const status = await checkJobRecognitionSchedulesSchemaStatus({ supabase }).catch(() => ({
    schemaReady: false,
    schedulesTableReady: false,
    jobsModeColsReady: false,
  }));

  const nextExtra =
    savedJob.extra_fields && typeof savedJob.extra_fields === "object"
      ? { ...savedJob.extra_fields }
      : {};
  delete nextExtra._pendingClosedMonthDateAlert;

  let recognitionMode = "straight_line";
  let directCostPhasingMode = "follow_revenue";
  let compiledSplitTagString = "";

  if (cleanMode === "lock_closed" && impact?.lockClosed?.canLockClosed) {
    recognitionMode = "custom_schedule";
    directCostPhasingMode = "custom_schedule";
    compiledSplitTagString = String(impact.lockClosed.compiledSplitTagString || "");
    await replacePersistedScheduleRows_(
      supabase,
      clientId,
      clientName,
      savedJob.id,
      impact.lockClosed.scheduleRows || [],
      status,
      savedJob,
      { recognitionMode, directCostPhasingMode }
    );
  } else {
    await replacePersistedScheduleRows_(
      supabase,
      clientId,
      clientName,
      savedJob.id,
      [],
      status,
      savedJob,
      { recognitionMode, directCostPhasingMode }
    );
  }

  const jobPatch = {
    uneven_split: compiledSplitTagString,
    extra_fields: nextExtra,
    ...(status.jobsModeColsReady
      ? {
          recognition_mode: recognitionMode,
          direct_cost_phasing_mode: directCostPhasingMode,
        }
      : {}),
  };
  const { error: updErr } = await supabase
    .from("pulse_jobs")
    .update(jobPatch)
    .eq("client_id", clientId)
    .eq("id", savedJob.id);
  if (updErr) {
    throw new Error(`Failed updating job recognition choice: ${updErr.message}`);
  }

  const { autoResolveProactivePulseAlertsForJob } = await import("./relationalAlertsService.js");
  await autoResolveProactivePulseAlertsForJob({
    sb: supabase,
    clientId,
    alertType: "closed_month_date_change",
    jobId: savedJob.id,
    actionTaken:
      cleanMode === "lock_closed"
        ? "Locked closed months and spread remainder"
        : "Kept even spread across all months",
    sessionUser,
  }).catch(() => {});

  return {
    recognitionMode,
    directCostPhasingMode,
    compiledSplitTagString,
  };
}

/**
 * Handles Confirmed Project mutations made by Automation (`relationalAutomatorRepo.commit()`).
 * When dates change across closed months:
 *   1. Immediately applies even spread across all months in the background.
 *   2. Persists the original pre-change closed-month snapshot on `extra_fields._pendingClosedMonthDateAlert`
 *      (preserving an earlier snapshot if an unactioned alert already exists).
 *   3. Immediately upserts an actionable `closed_month_date_change` alert in `pulse_alerts`.
 *
 * @param {{
 *   supabase: any,
 *   clientId: string,
 *   clientName?: string,
 *   prevJob: any,
 *   nextJob: any,
 *   tenantKeyInfo?: any,
 * }} params
 */
export async function handleAutomationClosedMonthDateMutation({
  supabase,
  clientId,
  clientName = "",
  prevJob,
  nextJob,
  tenantKeyInfo = null,
}) {
  if (!supabase || !clientId || !prevJob?.id || !nextJob) return null;
  if (
    String(prevJob.tab_type || "").toLowerCase() !== "confirmed" ||
    String(nextJob.tab_type || "").toLowerCase() !== "confirmed" ||
    String(nextJob.job_type ?? prevJob.job_type ?? "").toLowerCase() !== "project"
  ) {
    return null;
  }
  if (parseVariableRetainerTag(nextJob.uneven_split) || parseVariableRetainerTag(prevJob.uneven_split)) {
    return null;
  }

  const prevStart = parseJobDateToYmdParts(prevJob.start_date)?.ymd || "";
  const prevEnd = parseJobDateToYmdParts(prevJob.end_date)?.ymd || "";
  const nextStart = parseJobDateToYmdParts(nextJob.start_date)?.ymd || "";
  const nextEnd = parseJobDateToYmdParts(nextJob.end_date)?.ymd || "";
  const datesChanged = Boolean(prevStart && prevEnd && nextStart && nextEnd && (prevStart !== nextStart || prevEnd !== nextEnd));

  if (!datesChanged) {
    return reconcileJobRecognitionScheduleOnJobMutation({
      supabase,
      clientId,
      clientName,
      prevJob,
      nextJob,
      tenantKeyInfo,
      unlockClosedMonths: false,
      sessionUser: { email: "crm_automator", isAdmin: false, role: "Standard" },
    });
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

  const existingPending = prevJob?.extra_fields?._pendingClosedMonthDateAlert;
  const hasExistingSnapshot = Boolean(
    existingPending &&
      typeof existingPending === "object" &&
      Array.isArray(existingPending.closedPinsSnapshot) &&
      existingPending.closedPinsSnapshot.length > 0
  );

  const impact = evaluateClosedMonthDateChangeImpact({
    prevJob: hasExistingSnapshot
      ? {
          ...prevJob,
          start_date: existingPending.prevStartDate || prevJob.start_date,
          end_date: existingPending.prevEndDate || prevJob.end_date,
          revenue: existingPending.prevRevenue !== undefined ? existingPending.prevRevenue : prevJob.revenue,
          direct_costs: existingPending.prevDirectCosts !== undefined ? existingPending.prevDirectCosts : prevJob.direct_costs,
        }
      : prevJob,
    nextJob,
    existingScheduleRows: hasExistingSnapshot ? [] : existingRows,
    reconciledThroughYm: hasExistingSnapshot
      ? String(existingPending.reconciledThroughYm || reconciledThroughYm || "")
      : reconciledThroughYm,
    spreadMethod,
    baselineClosedPinsSnapshot: hasExistingSnapshot ? existingPending.closedPinsSnapshot : null,
  });

  if (!impact) {
    return reconcileJobRecognitionScheduleOnJobMutation({
      supabase,
      clientId,
      clientName,
      prevJob,
      nextJob,
      tenantKeyInfo: tki,
      unlockClosedMonths: false,
      sessionUser: { email: "crm_automator", isAdmin: false, role: "Standard" },
    });
  }

  // 1. Apply even spread across all months in the background immediately
  await replacePersistedScheduleRows_(
    supabase,
    clientId,
    clientName,
    nextJob.id,
    [],
    status,
    nextJob,
    { recognitionMode: "straight_line", directCostPhasingMode: "follow_revenue" }
  );

  // 2. Persist pending closed-month snapshot (preserving original baseline across repeated tweaks)
  const pendingMeta = {
    detectedAt: new Date().toISOString(),
    source: "automation",
    reconciledThroughYm: hasExistingSnapshot
      ? String(existingPending.reconciledThroughYm || impact.reconciledThroughYm)
      : impact.reconciledThroughYm,
    prevStartDate: hasExistingSnapshot
      ? String(existingPending.prevStartDate || impact.prevStartDate)
      : impact.prevStartDate,
    prevEndDate: hasExistingSnapshot
      ? String(existingPending.prevEndDate || impact.prevEndDate)
      : impact.prevEndDate,
    appliedStartDate: impact.nextStartDate,
    appliedEndDate: impact.nextEndDate,
    prevRevenue: hasExistingSnapshot
      ? Number(existingPending.prevRevenue ?? prevJob.revenue ?? 0)
      : ROUND2(Number(prevJob.revenue) || 0),
    prevDirectCosts: hasExistingSnapshot
      ? Number(existingPending.prevDirectCosts ?? prevJob.direct_costs ?? 0)
      : ROUND2(Number(prevJob.direct_costs) || 0),
    closedPinsSnapshot: hasExistingSnapshot
      ? existingPending.closedPinsSnapshot
      : impact.closedPinsSnapshot,
  };

  const nextExtra = {
    ...(nextJob.extra_fields && typeof nextJob.extra_fields === "object" ? nextJob.extra_fields : {}),
    _pendingClosedMonthDateAlert: pendingMeta,
  };
  const jobPatch = {
    uneven_split: "",
    extra_fields: nextExtra,
    ...(status.jobsModeColsReady
      ? {
          recognition_mode: "straight_line",
          direct_cost_phasing_mode: "follow_revenue",
        }
      : {}),
  };
  const { error: jobErr } = await supabase
    .from("pulse_jobs")
    .update(jobPatch)
    .eq("client_id", clientId)
    .eq("id", nextJob.id);
  if (jobErr) {
    console.warn("[jobRecognitionScheduleService] automation even-spread update warning:", jobErr.message);
  }

  // Keep in-memory commit object consistent for downstream bridge/recalc projection
  nextJob.uneven_split = "";
  nextJob.extra_fields = nextExtra;
  if (status.jobsModeColsReady) {
    nextJob.recognition_mode = "straight_line";
    nextJob.direct_cost_phasing_mode = "follow_revenue";
  }

  // 3. Immediately upsert actionable `closed_month_date_change` alert in `pulse_alerts`
  const [{ buildClosedMonthDateChangeAlertItem }, { upsertImmediateProactivePulseAlert }] = await Promise.all([
    import("./proactiveAdvisoryAndActionChecks.js"),
    import("./relationalAlertsService.js"),
  ]);
  const alertItem = buildClosedMonthDateChangeAlertItem({
    clientId,
    clientName,
    jobRow: nextJob,
    pendingMeta,
    impact,
  });
  if (alertItem) {
    await upsertImmediateProactivePulseAlert({
      sb: supabase,
      clientId,
      clientName,
      alert: alertItem,
    }).catch((err) => {
      console.warn("[jobRecognitionScheduleService] immediate alert upsert warning:", err?.message || err);
    });
  }

  return {
    didApplyBackgroundEvenSpread: true,
    didRaiseAlert: Boolean(alertItem),
    impact,
    pendingMeta,
  };
}

/**
 * Resolves a `closed_month_date_change` alert via `/api/triage`.
 * Accepts `mode: "even_all" | "lock_closed"` and enforces full tenant & mutation security.
 *
 * @param {any} req
 * @param {any} res
 * @param {any} sheets
 */
export async function handleResolveClosedMonthDateChange(req, res, sheets) {
  const sessionUser = req.sessionUser || null;
  const isSysAdmin = Boolean(sessionUser?.isAdmin || sessionUser?.role === "Admin");
  const body = req.body || {};
  const {
    clientId: reqClientId = "",
    clientName = "",
    jobId: reqJobId = "",
    projectCode = "",
    mode = "",
    alertType = "closed_month_date_change",
    alertKey = "",
    rowIndex = null,
    sessionId = "",
  } = body;

  try {
    if (!sessionUser) {
      return res.status(401).json({ success: false, error: "Authentication required." });
    }
    const {
      isReadOnlySession,
      isUserAuthorizedForClient,
      verifyUserAuthorizedForSheet,
      getCanonicalAcSheetId,
    } = await import("./userPermissions.js");
    const { unwrapSheetId } = await import("./sheetTokenService.js");

    if (!req.isSystemAuthorized && isReadOnlySession(sessionUser)) {
      return res.status(403).json({ success: false, error: "Read-only session cannot modify project recognition." });
    }
    const cleanMode = String(mode || "").trim().toLowerCase();
    if (cleanMode !== "even_all" && cleanMode !== "lock_closed") {
      return res.status(400).json({ success: false, error: "Please choose a valid spread mode." });
    }

    if (!req.isSystemAuthorized && !sessionUser.isAdmin && clientName && !isUserAuthorizedForClient(sessionUser, clientName)) {
      return res.status(403).json({ success: false, error: "Forbidden: Access denied to this workspace." });
    }

    const supabase = getSupabaseAdmin();
    if (!supabase) {
      return res.status(500).json({ success: false, error: "Database is not configured." });
    }

    const reqClientSheetId = String(body.clientSheetId || "").trim();
    const reqMasterSheetId = String(body.masterSheetId || "").trim();
    const sbCtx = await resolveSupabaseSheetContext({
      clientId: String(reqClientId || "").trim(),
      clientName: String(clientName || "").trim(),
      ...(reqClientSheetId ? { spreadsheetId: reqClientSheetId } : {}),
    });
    if (!sbCtx?.clientId) {
      return res.status(404).json({ success: false, error: "Workspace not found." });
    }

    if (!req.isSystemAuthorized) {
      if (!sessionUser.isAdmin && !isUserAuthorizedForClient(sessionUser, sbCtx.clientName)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this workspace." });
      }
      const idsToVerify = [...new Set([reqClientSheetId, reqMasterSheetId, sbCtx.clientSheetId].filter(Boolean))];
      for (const sid of idsToVerify) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, sbCtx.clientName, sheets);
        if (!auth?.authorized) {
          return res.status(auth?.status || 403).json({
            success: false,
            error: isSysAdmin
              ? (auth?.error || "Forbidden")
              : sanitizeSpreadsheetTerms(auth?.error || "Forbidden: Access denied to this workspace."),
          });
        }
      }
      if (reqClientSheetId) {
        const rawCId = unwrapSheetId(reqClientSheetId);
        const validClientIds = new Set(
          [sbCtx.clientSheetId, sbCtx.normalizedKey ? `sb-client-${sbCtx.normalizedKey}` : ""].filter(Boolean)
        );
        if (rawCId && validClientIds.size > 0 && !validClientIds.has(rawCId)) {
          return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
        }
      }
      if (reqMasterSheetId) {
        const rawMId = unwrapSheetId(reqMasterSheetId);
        const validMasterIds = new Set(
          [sbCtx.masterSheetId, sbCtx.normalizedKey ? `sb-master-${sbCtx.normalizedKey}` : ""].filter(Boolean)
        );
        if (rawMId && validMasterIds.size > 0 && !validMasterIds.has(rawMId)) {
          return res.status(403).json({ success: false, error: "Forbidden: Client reference mismatch." });
        }
      }
    }

    const status = await checkJobRecognitionSchedulesSchemaStatus({ supabase }).catch(() => ({
      schemaReady: false,
      schedulesTableReady: false,
      jobsModeColsReady: false,
    }));

    let jobRow = null;
    if (reqJobId) {
      jobRow = await readJobRow_(supabase, sbCtx.clientId, String(reqJobId).trim(), status);
    }
    if (!jobRow && projectCode) {
      const code = String(projectCode).trim();
      const { data: matchRows, error: mErr } = await supabase
        .from("pulse_jobs")
        .select(
          status.jobsModeColsReady
            ? "id, client_id, client_name, tab_type, job_type, customer_name, job_name, project_code, start_date, end_date, no_end_date, revenue, direct_costs, uneven_split, field_notes, extra_fields, recognition_mode, direct_cost_phasing_mode"
            : "id, client_id, client_name, tab_type, job_type, customer_name, job_name, project_code, start_date, end_date, no_end_date, revenue, direct_costs, uneven_split, field_notes, extra_fields"
        )
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .ilike("project_code", escapeIlikeExact(code))
        .limit(2);
      if (mErr) throw new Error(mErr.message);
      if (Array.isArray(matchRows) && matchRows.length > 0) jobRow = matchRows[0];
    }
    if (!jobRow?.id) {
      return res.status(404).json({ success: false, error: "Project not found." });
    }

    const pendingMeta = jobRow?.extra_fields?._pendingClosedMonthDateAlert || null;
    let impact = null;
    if (cleanMode === "lock_closed") {
      if (!pendingMeta || !Array.isArray(pendingMeta.closedPinsSnapshot) || pendingMeta.closedPinsSnapshot.length === 0) {
        return res.status(400).json({
          success: false,
          error: "No pre-change closed-month snapshot is available for this project.",
        });
      }
      const [reconciledThroughYm, tki] = await Promise.all([
        resolveClientReconciledThroughYm(supabase, sbCtx.clientId),
        loadTenantKeyInfo(sbCtx.clientId, { supabase }).catch(() => null),
      ]);
      const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");
      impact = evaluateClosedMonthDateChangeImpact({
        prevJob: {
          ...jobRow,
          start_date: pendingMeta.prevStartDate || jobRow.start_date,
          end_date: pendingMeta.prevEndDate || jobRow.end_date,
          revenue: pendingMeta.prevRevenue !== undefined ? pendingMeta.prevRevenue : jobRow.revenue,
          direct_costs: pendingMeta.prevDirectCosts !== undefined ? pendingMeta.prevDirectCosts : jobRow.direct_costs,
          uneven_split: "",
        },
        nextJob: jobRow,
        existingScheduleRows: [],
        reconciledThroughYm: String(pendingMeta.reconciledThroughYm || reconciledThroughYm || ""),
        spreadMethod,
        baselineClosedPinsSnapshot: pendingMeta.closedPinsSnapshot,
        lockedBy: String(sessionUser.email || "user"),
      });
      if (!impact?.lockClosed?.canLockClosed) {
        return res.status(400).json({
          success: false,
          error:
            impact?.lockClosed?.disabledReason ||
            "Cannot lock closed months because no open months remain in the new date range.",
        });
      }
    }

    await applyClosedMonthSpreadChoiceToSavedJob({
      supabase,
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      savedJob: jobRow,
      mode: cleanMode,
      impact,
      sessionUser,
    });

    const resolutionText =
      cleanMode === "lock_closed"
        ? `Locked closed months and spread remainder across open months for ${jobRow.customer_name || ""} — ${jobRow.job_name || ""}`
        : `Kept even spread across all months (including closed) for ${jobRow.customer_name || ""} — ${jobRow.job_name || ""}`;

    const acId = getCanonicalAcSheetId();
    const { resolveSingleProactiveAlertInMemoryAndCache } = await import("./alertState.js");
    if (alertKey) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        acId,
        clientName: sbCtx.clientName,
        alertType: alertType || "closed_month_date_change",
        alertKey,
        rowIndex,
        resolution: resolutionText,
        sessionId,
        sessionUser,
        isSystemAuthorized: Boolean(req.isSystemAuthorized),
      }).catch(() => {});
    }

    await markClientRelationalInputsDirty(sbCtx.clientId).catch(() => {});
    await recalculateClientPureRelational({
      clientId: sbCtx.clientId,
      clientName: sbCtx.clientName,
      persist: true,
      dirtyDomains: ["confirmed"],
    });
    await invalidatePmaClientCache(sbCtx.clientSheetId || sbCtx.clientId, sbCtx.masterSheetId || null, [
      "jobs",
      "views",
      "commissions",
    ]).catch(() => {});

    if (String(sbCtx.sheetBridgeMode || "").toLowerCase() !== "off") {
      scheduleOutboundSheetBridgeSync(sbCtx.clientName, ["Confirmed"]);
    }

    const { logPmaActivity } = await import("./pmaLogger.js");
    await logPmaActivity(sheets, {
      automationCommanderSheetId: acId,
      clientName: sbCtx.clientName,
      category: "Jobs",
      action:
        cleanMode === "lock_closed"
          ? "Closed months locked after date change"
          : "Even spread confirmed after date change",
      summary: `${resolutionText} (${sbCtx.clientName}) by ${sessionUser.email || "user"}`,
      details: { jobId: jobRow.id, mode: cleanMode, userEmail: sessionUser.email || "" },
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      resolved: true,
      mode: cleanMode,
      message:
        cleanMode === "lock_closed"
          ? "Closed months locked and remainder spread evenly across remaining open months."
          : "Even spread across all months confirmed.",
    });
  } catch (err) {
    console.error(`resolve_closed_month_date_change error for "${clientName || reqClientId}":`, err);
    const errMsg = err?.message || "Failed to apply closed-month spread option.";
    return res.status(500).json({
      success: false,
      error: isSysAdmin ? errMsg : sanitizeSpreadsheetTerms(errMsg),
    });
  }
}
