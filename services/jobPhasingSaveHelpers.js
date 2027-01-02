// @ts-check
/**
 * ============================================================================
 * JOB PHASING SAVE & CLOSED-MONTH VALIDATION HELPERS
 * (`services/jobPhasingSaveHelpers.js`)
 * ============================================================================
 * Extracted from `services/jobRecognitionScheduleService.js` to keep both
 * `relationalPortalJobsService.js` and `jobRecognitionScheduleService.js`
 * cleanly modular. Server-only (`AGENTS.md` Rule 15).
 * ============================================================================
 */

import {
  buildJobDeliveryMonthsList,
  compileJobRecognitionSchedule,
} from "../utils/jobRecognitionScheduleEngine.js";
import { inspectPortalJobClosedMonthDateChange } from "./jobRecognitionScheduleService.js";

if (typeof window !== "undefined") {
  throw new Error(
    "SECURITY VIOLATION: services/jobPhasingSaveHelpers.js must never run in browser code."
  );
}

/**
 * Validates and pre-compiles an incoming `phasingSchedule` draft submitted
 * alongside a `save-job` payload before `pulse_jobs` is written.
 */
export function prepareIncomingPhasingScheduleForJobSave({
  incomingPhasingSchedule,
  workingJob,
  sourceJob,
  isEffectiveNewTarget,
  tenantKeyInfo,
  parseMoneyFn,
}) {
  if (!incomingPhasingSchedule) return { ok: true, splitStrPatch: undefined };
  if (Array.isArray(incomingPhasingSchedule.rows) && incomingPhasingSchedule.rows.length > 240) {
    return { ok: false, statusCode: 400, error: "Schedule exceeds maximum of 240 months." };
  }
  const unevenSplitEnabled = String(tenantKeyInfo?.uneven_split || "Yes").trim().toLowerCase() === "yes";
  const incMode = String(incomingPhasingSchedule.mode || "save").trim().toLowerCase();
  const incRecMode = String(incomingPhasingSchedule.recognitionMode || "straight_line").trim();
  const incDcMode = String(incomingPhasingSchedule.directCostPhasingMode || "follow_revenue").trim();
  const hasExistingSplitOnSource = Boolean(
    !isEffectiveNewTarget &&
      sourceJob &&
      (/^\[split\]/i.test(String(sourceJob.uneven_split || "").trim()) ||
        (sourceJob.recognition_mode && sourceJob.recognition_mode !== "straight_line"))
  );
  if (incMode !== "clear" && !unevenSplitEnabled && incRecMode !== "straight_line" && !hasExistingSplitOnSource) {
    return { ok: false, statusCode: 400, error: "Custom revenue splits are disabled for this workspace." };
  }
  if (incMode === "clear") {
    return { ok: true, splitStrPatch: "" };
  }
  if (incRecMode !== "straight_line" || incDcMode !== "follow_revenue") {
    const draftMonths = buildJobDeliveryMonthsList(workingJob.startDate, workingJob.endDate, {
      noEndDate: Boolean(workingJob.noEndDate),
    });
    const preCompiled = compileJobRecognitionSchedule({
      months: draftMonths,
      scheduleRows: Array.isArray(incomingPhasingSchedule.rows) ? incomingPhasingSchedule.rows.slice(0, 240) : [],
      totalRevenue: parseMoneyFn(workingJob.revenue) || 0,
      totalDirectCosts: parseMoneyFn(workingJob.directCosts) || 0,
      recognitionMode: incRecMode,
      directCostPhasingMode: incDcMode,
      reconciledThroughYm: "",
      spreadMethod: String(tenantKeyInfo?.revenue_spread_method || "EvenByMonth"),
    });
    if (!preCompiled.isValid) {
      return { ok: false, statusCode: 400, error: preCompiled.validationError || "Invalid phasing schedule." };
    }
    return { ok: true, splitStrPatch: preCompiled.compiledSplitTagString };
  }
  return { ok: true, splitStrPatch: undefined };
}

/**
 * Evaluates both an incoming `phasingSchedule` draft and any interactive
 * closed-month date-change choice prior to persisting a Portal job save.
 */
export async function evaluatePortalJobPhasingAndClosedMonths({
  supabase,
  clientId,
  workingJob,
  sourceJob,
  isNewJobFlag,
  isSheetChange,
  isEffectiveNewTarget,
  isTargetConfirmed,
  isRetainer,
  existingAeTag,
  incomingAeTag,
  requestedClosedMonthMode,
  tenantKeyInfo,
  parseMoneyFn,
  noEndDateSentinel,
}) {
  const incomingPhasingSchedule =
    !isRetainer && workingJob?.phasingSchedule && typeof workingJob.phasingSchedule === "object" && !Array.isArray(workingJob.phasingSchedule)
      ? workingJob.phasingSchedule
      : null;

  if (incomingPhasingSchedule) {
    const prep = prepareIncomingPhasingScheduleForJobSave({
      incomingPhasingSchedule,
      workingJob,
      sourceJob,
      isEffectiveNewTarget,
      tenantKeyInfo,
      parseMoneyFn,
    });
    if (!prep.ok) {
      return { earlyReturn: { handled: true, statusCode: prep.statusCode || 400, success: false, error: prep.error } };
    }
    return {
      incomingPhasingSchedule,
      pendingClosedMonthChoice: null,
      splitStrPatch: prep.splitStrPatch,
    };
  }

  if (
    !isNewJobFlag &&
    !isSheetChange &&
    sourceJob?.id &&
    isTargetConfirmed &&
    !isRetainer &&
    String(sourceJob.job_type || workingJob.projectRetainer || "").trim().toLowerCase() === "project" &&
    !existingAeTag &&
    !incomingAeTag
  ) {
    const nextDraft = {
      ...sourceJob,
      tab_type: "confirmed",
      job_type: "Project",
      start_date: workingJob.startDate !== undefined ? workingJob.startDate : sourceJob.start_date,
      end_date: workingJob.noEndDate ? noEndDateSentinel : (workingJob.endDate !== undefined ? workingJob.endDate : sourceJob.end_date),
      revenue: workingJob.revenue !== undefined ? parseMoneyFn(workingJob.revenue) : sourceJob.revenue,
      direct_costs: workingJob.directCosts !== undefined ? parseMoneyFn(workingJob.directCosts) : sourceJob.direct_costs,
      uneven_split: workingJob.splitStr !== undefined ? workingJob.splitStr : sourceJob.uneven_split,
    };
    const closedMonthImpact = await inspectPortalJobClosedMonthDateChange({
      supabase,
      clientId,
      prevJob: sourceJob,
      nextJobDraft: nextDraft,
      tenantKeyInfo,
    });
    if (closedMonthImpact) {
      if (requestedClosedMonthMode !== "even_all" && requestedClosedMonthMode !== "lock_closed") {
        return {
          earlyReturn: {
            handled: true,
            statusCode: 409,
            success: false,
            requiresClosedMonthChoice: true,
            closedMonthImpact,
            error: "This date change affects closed months. Choose how revenue and direct costs should be spread.",
          },
        };
      }
      if (requestedClosedMonthMode === "lock_closed" && !closedMonthImpact.lockClosed?.canLockClosed) {
        return {
          earlyReturn: {
            handled: true,
            statusCode: 400,
            success: false,
            error:
              closedMonthImpact.lockClosed?.disabledReason ||
              "Cannot lock closed months because no open months remain in the new date range.",
          },
        };
      }
      return {
        incomingPhasingSchedule: null,
        pendingClosedMonthChoice: { mode: requestedClosedMonthMode, impact: closedMonthImpact },
        splitStrPatch:
          requestedClosedMonthMode === "even_all" ? "" : closedMonthImpact.lockClosed.compiledSplitTagString,
      };
    }
  }

  return { incomingPhasingSchedule: null, pendingClosedMonthChoice: null, splitStrPatch: undefined };
}
