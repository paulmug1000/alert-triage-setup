// Split module from services/triageSweepService.js — verbatim extraction (no logic changes).

import { createHash } from "crypto";
import { withRetry } from "./sheetsClient.js";
import { buildAlertFingerprint, buildAlertFingerprintLegacy, ensureAlertMemoryTab, readAlertMemory, queryAlertMemoryTargeted, appendAlertMemoryRow, appendAlertMemoryRowsBatch, updateAlertMemoryRow, getHandledFingerprintHashes_, findPreviousIgnoreReason, findSupersededIgnoredMemoryRows } from "./alertMemory.js";
import { buildCrmLegacyCompatFingerprints, findCrmCompatibleIgnoredMemoryMatches } from "./alertFingerprint.js";
import { checkRetainerInvoices_, checkCreditAdjustedRetainerInvoices_, checkCRMWipe_, checkCrmSyncBlocked_, checkCrmIllegalDataCorrections_, checkCrmOverrides_, checkRevenueMismatch_, checkDirectCostsMismatch_, checkPipelineConfirmedOverlap_, checkRetainerShrinkBlocked_, checkRetainerScheduleAnomalies_, checkSheetBridgeRetainerEdits_, checkDuplicateConfirmedJobs_, checkUninvoicedNewJobs_, checkUninvoicedRevenue_, checkDeletedInvoices_, checkJobStructureErrors_, checkDeletedExpenses_, checkUnreceivedExpenses_, checkAutoLogErrors_, checkAutoLogInfiniteLoops_, checkStaleUnreconGapExpenses_, checkRetroactiveOutgoingsChanges_, checkQuarantinedPLCategories_, checkPartPaidBalances_, checkSalaryForecastInActualMonth_, checkExternalSheetSyncErrors_, checkAccountingCrossCheckDrift_, checkUnallocatedCreditNotes_, checkUnlinkedCommissionPayees_, checkPayableCommissionsOnClientPayment_, checkStaleCashReconCarryovers_, checkUnconfiguredInitialTaxPlaceholders_, checkSubZeroCashDips_, checkTaxPotShortfalls_, checkPendingYeJournals_, checkFixedDepreciationActuals_, checkClosedMonthDateChanges_, isAutoLogTimestampNewer_, parseAutoLogTimestampMs_, deduplicateProactiveJobAlerts_ } from "./proactiveChecks.js";
import { checkAllGASLocks } from "./sharedHelpers.js";
import { redisClient, ensureRedisConnected } from "./redisClient.js";
import { logFlagSweepRun, logBuildOptionsRun } from "./systemLogs.js";
import { recordSweepRunTelemetry } from "./systemHealthWatchdog.js";
import { isPlaceholderInvoice, isPlaceholderExpense, hasActiveCrmIntegration, DEFAULT_STALE_PUSH_DAYS, parseStalePushDays, DEFAULT_POST_MONTH_END_ALERT_DAYS, parsePostMonthEndAlertDays, isCreditNoteAlert, isRetiredAlertType } from "../utils/helpers.js";
import { safeCompareSecret } from "./authService.js";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "./supabaseClient.js";
import { getGlobalExecutionControls } from "./globalExecutionControlsService.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";
import { resolveSupabaseSheetContext, isVirtualSupabaseSheetId, yieldIfInteractiveTrafficActive_ } from "./masterEngineService.js";
import { ensureFreshMasterComparisons } from "./masterSyncEngine.js";
import { preloadClientRelationalProactiveBundle, isInvoicePlaceholderActiveFromBundle, isExpensePlaceholderActiveFromBundle, runRelationalProactiveChecksForClient } from "./relationalProactiveService.js";
import { ALERT_TYPE_MANIFEST, createProactiveSweepSubjectMatcher } from "./relationalAlertsIdentityService.js";
import { preloadClientRelationalJobsBundle, buildRelationalFormattedTabRowsFromBundle } from "./relationalJobsService.js";
import { setTriageRefreshStatus, readAutoUpdatesClientRows_, AUTOLOG_TYPE_PATTERNS, isValidFrequency, readRecentAutoLogEntries_, evaluateAutomationStatus_, isMissingItemAlertForPipelineCheck_, hasPipelineOrEmptyMissingOptions_ } from "./triageShared.js";
import { handleAnalyzeAlert } from "./triageAnalyzerService.js";
import { handleAnalyzeNoActionFlag, NO_ACTION_ANALYSIS_VERSION } from "./triageNoActionService.js";
import { ensureSweepScheduleTab, readSweepSchedule_, isCategoryDue_, markCategoryChecked_ } from "./systemConfig.js";
import { clearSweepRunProgress_, dispatchAsyncChainStep, evaluateProactiveAcceptedSituationChange_, flushAsyncChainDispatch_, getBaseUrlFromReq, handleStorePrecomputed, invokeInProcessHandler_, readCRMCompAlerts, readDirCompAlerts, readInvCompAlerts, readSweepRunProgress_, resolveInLambdaSweepLimits, resolveSweepChunkSize, resolveSweepPriorProgress_, selectEligibleStaleAutoLogAlerts_, writeSweepRunProgress_ } from "./triageSweepService.js";

if (typeof window !== "undefined") {
  throw new Error("SECURITY VIOLATION: services/triageFlagSweepRunnerService.js must never run in browser code.");
}

const FAST_PROACTIVE_TYPES_SET = new Set([
  "autolog_error",
  "infinite_loop",
  "crm_sync_blocked",
  "crm_data_auto_corrected",
  "crm_override_conflict",
  "crm_override_superseded",
  "crm_override_stale",
]);

export function getStandardProactiveSweepTypes() {
  return Object.values(ALERT_TYPE_MANIFEST)
    .filter((entry) => entry.category === "proactive" && !FAST_PROACTIVE_TYPES_SET.has(entry.alertType))
    .map((entry) => entry.alertType);
}

export async function isInvoicePlaceholderStillActive_(line, clientSheetId, sharedData, sheets) {
  if (!line || !clientSheetId) return true;

  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Invoice\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientName = cMatch[2].trim().toLowerCase();
    const rawJobName = cMatch[3].trim().toLowerCase();
    const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1 || slotNum > 3) return true;

    let confirmedRows = sharedData?.confirmedData || [];
    if (!confirmedRows || confirmedRows.length < 2) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedRows = resp.data.values || [];
        if (sharedData) sharedData.confirmedData = confirmedRows;
      } catch (e) {
        return true;
      }
    }
    if (confirmedRows.length < 2) return true;

    const jobMatchesRow_ = (r) => {
      if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
      const cellJob = String(r[1] || "").trim().toLowerCase();
      return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
    };

    let targetRow = null;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (jobMatchesRow_(r)) {
        targetRow = r;
      }
    }
    if (!targetRow) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (jobMatchesRow_(r)) {
          targetRow = r;
          break;
        }
      }
    }
    if (!targetRow) return false; // Job gone from Confirmed -> resolved!

    const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let colInvNo = findHeaderIdx([`inv ${slotNum} no`, `inv. ${slotNum} no`, `inv ${slotNum} ref`, `inv. ${slotNum} ref`, `invoice ${slotNum} no`, `invoice ${slotNum} ref`]);
    let colAmt = findHeaderIdx([`inv ${slotNum} amt`, `inv. ${slotNum} amt`, `inv ${slotNum} amount`, `invoice ${slotNum} amt`, `invoice ${slotNum} amount`]);
    let colStat = findHeaderIdx([`inv ${slotNum} status`, `inv. ${slotNum} status`, `invoice ${slotNum} status`]);

    const defaultCols = {
      1: { amt: 41, ref: 42, stat: 45 },
      2: { amt: 48, ref: 49, stat: 52 },
      3: { amt: 55, ref: 56, stat: 59 },
    }[slotNum];

    if (colInvNo === -1 && defaultCols) colInvNo = defaultCols.ref;
    if (colAmt === -1 && defaultCols) colAmt = defaultCols.amt;
    if (colStat === -1 && defaultCols) colStat = defaultCols.stat;

    const currentRef = colInvNo !== -1 ? String(targetRow[colInvNo] || "").trim() : "";
    const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
    const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

    if (currentRef && !isPlaceholderInvoice(currentRef)) return false; // Real invoice matched -> resolved!
    if (currentStatus === "paid" || currentStatus === "sent") return false; // Marked sent or paid -> resolved!
    if (!currentRef && (!currentAmt || currentAmt === "0" || currentAmt === "£0.00")) return false; // Placeholder removed -> resolved!

    return true; // Still active placeholder
  }

  return true;
}

export async function isExpensePlaceholderStillActive_(line, clientSheetId, sharedData, sheets) {
  if (!line || !clientSheetId) return true;

  // 1. Confirmed tab check:
  if (line.includes("[Confirmed]")) {
    const cMatch = line.match(/\[Confirmed\]\s*(?:Stale Expense\s*[-–]\s*)?(?:Row\s*(\d+),\s*)?([^|]+)\|\s*(.+?),\s*Slot\s*(\d+)/i);
    if (!cMatch) return true;
    const rowNum = cMatch[1] ? parseInt(cMatch[1], 10) : 0;
    const clientName = cMatch[2].trim().toLowerCase();
    const rawJobName = cMatch[3].trim().toLowerCase();
    const jobName = rawJobName.replace(/\s*\((?:project|retainer)\)\s*$/i, "").trim();
    const slotNum = parseInt(cMatch[4], 10);
    if (!slotNum || slotNum < 1) return true;

    let confirmedRows = sharedData?.confirmedData || [];
    if (!confirmedRows || confirmedRows.length < 2) {
      try {
        const resp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "UNFORMATTED_VALUE"
        }));
        confirmedRows = resp.data.values || [];
        if (sharedData) sharedData.confirmedData = confirmedRows;
      } catch (e) {
        return true;
      }
    }
    if (confirmedRows.length < 2) return true;

    const jobMatchesRow_ = (r) => {
      if (String(r[0] || "").trim().toLowerCase() !== clientName) return false;
      const cellJob = String(r[1] || "").trim().toLowerCase();
      return cellJob === jobName || cellJob === rawJobName || (jobName && cellJob.includes(jobName)) || (rawJobName && cellJob.includes(rawJobName));
    };

    const rowBelongsToJob_ = (idx) => {
      const r = confirmedRows[idx] || [];
      if (jobMatchesRow_(r)) return true;
      for (let up = idx - 1; up >= 1; up--) {
        const upR = confirmedRows[up] || [];
        if (String(upR[0] || "").trim() || String(upR[1] || "").trim()) {
          return jobMatchesRow_(upR);
        }
      }
      return false;
    };

    let targetRowIdx = -1;
    let matchedChildDirectly = false;
    if (rowNum > 0 && rowNum <= confirmedRows.length) {
      const r = confirmedRows[rowNum - 1] || [];
      if (jobMatchesRow_(r)) {
        targetRowIdx = rowNum - 1;
      } else if (!String(r[0] || "").trim() && !String(r[1] || "").trim() && rowBelongsToJob_(rowNum - 1)) {
        targetRowIdx = rowNum - 1;
        matchedChildDirectly = true;
      }
    }
    if (targetRowIdx === -1) {
      for (let i = 1; i < confirmedRows.length; i++) {
        const r = confirmedRows[i] || [];
        if (jobMatchesRow_(r)) {
          targetRowIdx = i;
          break;
        }
      }
    }
    if (targetRowIdx === -1) return false; // Job gone from Confirmed -> resolved!

    const wrapOff = Math.floor((slotNum - 1) / 3);
    const effectiveRowIdx = !matchedChildDirectly && wrapOff > 0 && targetRowIdx + wrapOff < confirmedRows.length
      ? targetRowIdx + wrapOff
      : targetRowIdx;
    const effectiveSlotNum = wrapOff > 0 ? ((slotNum - 1) % 3) + 1 : slotNum;
    const targetRow = confirmedRows[effectiveRowIdx] || [];

    const headers = (confirmedRows[0] || []).map(h => String(h || "").toLowerCase().trim());
    const findHeaderIdx = (patterns) => {
      for (const pat of patterns) {
        const idx = headers.indexOf(pat.toLowerCase().trim());
        if (idx !== -1) return idx;
      }
      return -1;
    };

    let colAppId = findHeaderIdx([`dir inv ${effectiveSlotNum} app id`, `dir inv. ${effectiveSlotNum} app id`, `direct inv ${effectiveSlotNum} app id`]);
    let colAmt = findHeaderIdx([`direct inv ${effectiveSlotNum} amt`, `direct inv ${effectiveSlotNum} amount`, `dir inv ${effectiveSlotNum} amt`]);
    let colStat = findHeaderIdx([`dir inv ${effectiveSlotNum} status`, `direct inv ${effectiveSlotNum} status`]);

    const defaultExpCols = {
      1: { amt: 76, stat: 80, ref: 81 },
      2: { amt: 83, stat: 87, ref: 88 },
      3: { amt: 90, stat: 94, ref: 95 },
    }[effectiveSlotNum];
    if (colAppId === -1 && defaultExpCols) colAppId = defaultExpCols.ref;
    if (colAmt === -1 && defaultExpCols) colAmt = defaultExpCols.amt;
    if (colStat === -1 && defaultExpCols) colStat = defaultExpCols.stat;

    const currentId = colAppId !== -1 ? String(targetRow[colAppId] || "").trim() : "";
    const currentAmt = colAmt !== -1 ? String(targetRow[colAmt] || "").trim() : "";
    const currentStatus = colStat !== -1 ? String(targetRow[colStat] || "").trim().toLowerCase() : "";

    if (currentId && !isPlaceholderExpense(currentId)) return false; // Real expense received -> resolved!
    if (currentStatus === "received" || currentStatus === "paid") return false; // Marked received/paid -> resolved!
    if (!currentId && (!currentAmt || currentAmt === "0")) return false; // Placeholder removed -> resolved!

    return true; // Still active placeholder
  }

  // 2. Outgoings tab check:
  if (line.includes("[Outgoings]")) {
    const oMatch = line.match(/\[Outgoings\]\s*(?:(?:([A-Za-z]{3}\s*\d{2,4})\s*[-–]\s*)?(.+?)(?:\s*\((?:Row\s*)?(\d+)\))?:\s*(?:£[0-9.,]+\s*[-–]\s*)?Updated stale placeholder date|(?:Row\s*(\d+),\s*)?([^:]+):\s*Updated stale Placeholder\/Gap date)/i);
    if (!oMatch) return true;
    const monthLabel = (oMatch[1] || "").trim();
    const contractor = (oMatch[2] || oMatch[5] || "").trim().toLowerCase();
    const rowNum = parseInt(oMatch[3] || oMatch[4] || "0", 10);
    if (!contractor) return true;

    // Ignore initial blank-date backfills (e.g. "Rec: ->5-Dec-26, Pay: ->28-Dec-26" with no previous date before "->")
    const hasPriorRec = /Rec:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    const hasPriorPay = /Pay:\s*[\d\-A-Za-z]+\s*->/i.test(line);
    if ((/Rec:\s*->/i.test(line) || /Pay:\s*->/i.test(line)) && !hasPriorRec && !hasPriorPay) {
      return false;
    }

    const normMonthKey = (mStr) => {
      const m = String(mStr || "").trim().match(/^([A-Za-z]{3})[\s\-]*(\d{2,4})$/);
      if (!m) return String(mStr || "").replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
      return `${m[1].toLowerCase()}${m[2].slice(-2)}`;
    };

    try {
      const rescanContractorRow_ = async () => {
        const outResp = await withRetry(() => sheets.spreadsheets.values.get({
          spreadsheetId: clientSheetId, range: "Outgoings!A1:A300"
        }));
        const outRows = outResp.data.values || [];
        for (let i = 0; i < outRows.length; i++) {
          if (String(outRows[i]?.[0] || "").trim().toLowerCase() === contractor) {
            return i + 1;
          }
        }
        return 0;
      };

      let actualRowNum = rowNum;
      if (!actualRowNum) {
        actualRowNum = await rescanContractorRow_();
      }
      if (!actualRowNum) return false; // Contractor no longer in Outgoings -> resolved!

      let noteResp = await withRetry(() => sheets.spreadsheets.get({
        spreadsheetId: clientSheetId,
        ranges: ["Outgoings!A1:AZ1", `Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
        fields: "sheets(data(rowData(values(note,formattedValue))))",
      }));
      let gridData = noteResp?.data?.sheets?.[0]?.data || [];
      let headerCells = gridData[0]?.rowData?.[0]?.values || [];
      let rowCells = gridData[1]?.rowData?.[0]?.values || [];

      if (rowNum > 0) {
        const rowContractor = String(rowCells?.[0]?.formattedValue || "").trim().toLowerCase();
        if (rowContractor !== contractor) {
          actualRowNum = await rescanContractorRow_();
          if (!actualRowNum) return false;
          noteResp = await withRetry(() => sheets.spreadsheets.get({
            spreadsheetId: clientSheetId,
            ranges: ["Outgoings!A1:AZ1", `Outgoings!A${actualRowNum}:AZ${actualRowNum}`],
            fields: "sheets(data(rowData(values(note,formattedValue))))",
          }));
          gridData = noteResp?.data?.sheets?.[0]?.data || [];
          headerCells = gridData[0]?.rowData?.[0]?.values || [];
          rowCells = gridData[1]?.rowData?.[0]?.values || [];
        }
      }

      let targetColIdx = -1;
      if (monthLabel) {
        const targetKey = normMonthKey(monthLabel);
        for (let c = 0; c < headerCells.length; c++) {
          const hVal = String(headerCells[c]?.formattedValue || "").trim();
          if (hVal && normMonthKey(hVal) === targetKey) {
            targetColIdx = c;
            break;
          }
        }
      }

      const cellsToInspect = targetColIdx !== -1 ? [rowCells[targetColIdx] || {}] : rowCells;
      let hasUnresolved = false;
      for (const cell of cellsToInspect) {
        const valNum = parseFloat(String(cell?.formattedValue || "").replace(/[^0-9.-]/g, ""));
        if (isNaN(valNum) || Math.abs(valNum) < 0.001) continue;
        const note = String(cell?.note || "");
        if (note.includes("PLACE-EXP") || note.includes("MANUAL-EXP") || note.includes("MANUAL-ENTRY") || note.includes("UNRECON-GAP") || note.includes("PLACE-GAP") || note.includes("MANUAL-GAP")) {
          const rawBlocks = note.split(/(?=\{App ID:)/i);
          for (const blk of rawBlocks) {
            if (blk.includes("PLACE-EXP") || blk.includes("MANUAL-EXP") || blk.includes("MANUAL-ENTRY") || blk.includes("UNRECON-GAP") || blk.includes("PLACE-GAP") || blk.includes("MANUAL-GAP")) {
              const statusMatch = blk.match(/\{Status:\s*(.*?)\}/i);
              const st = statusMatch ? statusMatch[1].trim().toLowerCase() : "";
              if (st !== "paid" && st !== "complete") {
                hasUnresolved = true;
                break;
              }
            }
          }
          if (hasUnresolved) break;
        }
      }
      return hasUnresolved; // If no unresolved placeholders in the target month cell, it is resolved!
    } catch (e) {
      return true;
    }
  }

  return true;
}

export async function handleRunFlagSweep(req, res, sheets) {
  const { secret: sweepSecret, automationCommanderSheetId: acIdSweep, startIdx = 0 } = req.body;
  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingSweepSecret = String(
    sweepSecret || req.headers?.authorization?.replace(/^Bearer\s+/i, "") || req.headers?.["x-cron-secret"] || ""
  ).trim();
  if (!expectedCronSecret || !incomingSweepSecret || !safeCompareSecret(incomingSweepSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }
  if (!acIdSweep) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.alertSweepsEnabled) {
    if (req.body?.chain) {
      await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
    }
    console.log("run_flag_sweep: Skipping because global Alert sweeps toggle is off.");
    return res.status(200).json({
      success: true,
      skipped: true,
      pausedByGlobalControl: true,
      clientsChecked: 0,
      flagsRaised: 0,
      errors: 0,
      alertsDelayed: 0,
      alertsWoken: 0,
      elapsedSeconds: "0.0",
      raisedDetail: [],
      hasMore: false,
      nextIdx: startIdx,
    });
  }

  const sweepStart = Date.now();
  const lambdaStartMs = Number(req.body?._lambdaStartMs) || sweepStart;
  const {
    sweepBudgetMs: IN_LAMBDA_SWEEP_BUDGET_MS,
    buildHandoffBudgetMs: IN_LAMBDA_BUILD_HANDOFF_BUDGET_MS,
    fallbackInProcessMaxMs: IN_LAMBDA_FALLBACK_MAX_MS,
    maxRssBytes: IN_LAMBDA_MAX_RSS_BYTES,
  } = resolveInLambdaSweepLimits();
  let clientsChecked = 0, flagsRaised = 0, errors = 0;
  let alertsDelayed = 0, alertsWoken = 0;
  let raisedDetail = [];
  let sweepErrorDetails = Array.isArray(req.body?.priorErrorDetails) ? [...req.body.priorErrorDetails].slice(0, 15) : [];
  let priorErrors = Number(req.body?.priorErrors) || 0;
  let priorClientsChecked = Number(req.body?.priorClientsChecked) || 0;
  let activeLiveClientCount = 0;
  let categoriesRunStr = "";
  const sweepShared = req._sweepShared || {
    clientRows: null,
    activeLiveClientCount: 0,
    schedule: null,
    scheduleEnsured: false,
    freqRows: undefined,
    memoryEnsured: false,
    memoryRows: null,
  };
  try {
    if (!sweepShared.clientRows) {
      const readRes = await readAutoUpdatesClientRows_(sheets, acIdSweep);
      sweepShared.clientRows = readRes.clientRows;
      sweepShared.activeLiveClientCount = readRes.clientRows.filter(c => !c.setupMode).length;
    }
    const targetClientId = String(req.body?.targetClientId || "").trim();
    const targetClientName = String(req.body?.targetClientName || "").trim();
    const isSingleClientSweep = Boolean(targetClientId || targetClientName);
    const allClientRows = sweepShared.clientRows;
    const clientRows = isSingleClientSweep
      ? allClientRows.filter((c) => {
          if (targetClientId && c.clientId && String(c.clientId).trim() === targetClientId) return true;
          if (targetClientName && String(c.clientName || "").trim().toLowerCase() === targetClientName.toLowerCase()) return true;
          return false;
        })
      : allClientRows;
    activeLiveClientCount = isSingleClientSweep ? clientRows.filter(c => !c.setupMode).length : sweepShared.activeLiveClientCount;

    const hasExplicitPriorChecked =
      req.body?.priorClientsChecked !== undefined &&
      req.body?.priorClientsChecked !== null &&
      req.body?.priorClientsChecked !== "";
    const cachedProgress =
      Number(startIdx) > 0 && !hasExplicitPriorChecked
        ? await readSweepRunProgress_(acIdSweep)
        : null;
    const resolvedPrior = resolveSweepPriorProgress_({
      reqBody: req.body,
      startIdx,
      clientRows,
      cachedProgress,
    });
    priorClientsChecked = resolvedPrior.priorClientsChecked;
    priorErrors = resolvedPrior.priorErrors;
    sweepErrorDetails = [...resolvedPrior.priorErrorDetails];
    if (resolvedPrior.source === "redis" || resolvedPrior.source === "inferred_slice") {
      console.log(`ℹ️ [run_flag_sweep] Continuation batch startIdx=${startIdx} omitted priorClientsChecked; recovered priorClientsChecked=${priorClientsChecked} via ${resolvedPrior.source}.`);
    }

    if (!sweepShared.scheduleEnsured) {
      await ensureSweepScheduleTab(sheets, acIdSweep);
      sweepShared.scheduleEnsured = true;
    }
    if (!sweepShared.schedule) {
      sweepShared.schedule = await readSweepSchedule_(sheets, acIdSweep);
    }
    const schedule = sweepShared.schedule;
    const isForced = req.body.forceProactive === true || req.body.forceAll === true;
    const actionableDue = isForced || req.body.actionableDue === true || isCategoryDue_(schedule.actionable);
    const infoDue = isForced || req.body.infoDue === true || isCategoryDue_(schedule.info);
    const proactiveDue = isForced || req.body.proactiveDue === true || isCategoryDue_(schedule.proactive);
    categoriesRunStr = [actionableDue ? "act" : "", infoDue ? "info" : "", proactiveDue ? "pro" : ""].filter(Boolean).join(",");
    console.log(`run_flag_sweep: actionableDue=${actionableDue}, infoDue=${infoDue}, proactiveDue=${proactiveDue}`);

    const defaultChunkSize = resolveSweepChunkSize({
      forceProactive: Boolean(req.body.forceProactive),
      forceAll: Boolean(req.body.forceAll),
    });
    const CHUNK_SIZE = Number(req.body.chunkSize) || defaultChunkSize;
    const clientChunk = clientRows.slice(startIdx, startIdx + CHUNK_SIZE);
    const hasMore = startIdx + CHUNK_SIZE < clientRows.length;
    const nextIdx = startIdx + CHUNK_SIZE;

    console.log(`run_flag_sweep: processing clients ${startIdx + 1} to ${Math.min(startIdx + CHUNK_SIZE, clientRows.length)} of ${clientRows.length}`);

    if (sweepShared.freqRows === undefined) {
      const supaControlPlaneSweep = await isSupabaseControlPlaneActive().catch(() => false);
      let loadedFreqRows = null;
      if (!supaControlPlaneSweep && sheets && acIdSweep) {
        const freqResponse = await sheets.spreadsheets.values.get({
          spreadsheetId: acIdSweep,
          range: "AutoUpdates!O2:Q1000",
        });
        loadedFreqRows = freqResponse.data.values || [];
      }
      sweepShared.freqRows = loadedFreqRows;
    }
    const freqRows = sweepShared.freqRows;

    const sweepItems = [];

    for (let chunkClientIdx = 0; chunkClientIdx < clientChunk.length; chunkClientIdx++) {
      const client = clientChunk[chunkClientIdx];
      if (!isSingleClientSweep) {
        await yieldIfInteractiveTrafficActive_();
      }
      if (client.setupMode) {
        console.log(`  ⏭️ Skipping ${client.clientName} during automated flag sweep (client is in setup mode).`);
        continue;
      }
      if (req.body?.chain) {
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning ${client.clientName} (${startIdx + chunkClientIdx + 1}/${clientRows.length})...`,
          updatedAt: Date.now(),
        }).catch(() => { });
      }
      let relProactiveBundle = null;
      let batchData = {};
      try {
        const freqRow = Array.isArray(freqRows)
          ? (freqRows[client.rowIndex] || [])
          : [client.invFreq, client.crmFreq, client.expFreq];
        let hasInvoice = isValidFrequency(freqRow[0]);
        let hasCRM = isValidFrequency(freqRow[1]);
        let hasExpense = isValidFrequency(freqRow[2]);

        // If client is on the Supabase engine (Stage 2), evaluate sync_schedules and run due native sequences
        let sbCtx = null;
        let clientTki = null;
        try {
          sbCtx = await resolveSupabaseSheetContext({
            clientName: client.clientName,
            spreadsheetId: client.masterSheetId,
          });
          if (sbCtx && sbCtx.masterMode === "supabase") {
            const supaCtx = sbCtx;
            const sb = getSupabaseAdmin();
            const [{ data: sched }, tki] = sb
              ? await Promise.all([
                sb.from("sync_schedules").select("*").eq("client_name", supaCtx.clientName).maybeSingle(),
                loadTenantKeyInfo(supaCtx.clientId, { supabase: sb }).catch(() => null),
              ])
              : [{ data: null }, null];
            clientTki = tki;

            const rawAccTool = String(tki?.accounting_tool ?? "").trim();
            if (rawAccTool && rawAccTool.toLowerCase() !== "none") {
              client.accountingTool = rawAccTool;
            }

            // tenant_key_info.automation_config.frequencies is the canonical source of truth edited in PMA Client Settings -> Main -> Automation frequencies
            const tkiFreqs = tki?.automation_config?.frequencies;
            const effectiveInvFreq = tkiFreqs ? String(tkiFreqs.invoices ?? "").trim() : String(sched?.inv_freq ?? "").trim();
            const effectiveCrmFreq = tkiFreqs ? String(tkiFreqs.crm ?? "").trim() : String(sched?.crm_freq ?? "").trim();
            const effectiveExpFreq = tkiFreqs ? String(tkiFreqs.expenses ?? "").trim() : String(sched?.exp_freq ?? "").trim();

            if (
              sb &&
              sched &&
              (String(sched.inv_freq ?? "").trim() !== effectiveInvFreq ||
                String(sched.crm_freq ?? "").trim() !== effectiveCrmFreq ||
                String(sched.exp_freq ?? "").trim() !== effectiveExpFreq)
            ) {
              const { error: schedSyncErr } = await sb
                .from("sync_schedules")
                .update({
                  inv_freq: effectiveInvFreq,
                  crm_freq: effectiveCrmFreq,
                  exp_freq: effectiveExpFreq,
                  updated_at: new Date().toISOString(),
                })
                .eq("client_name", supaCtx.clientName);
              if (schedSyncErr) {
                console.warn(`[triageFlagSweepRunnerService] sync_schedules frequency mirror warning (${supaCtx.clientName}): ${schedSyncErr.message}`);
              }
            }

            hasInvoice = isValidFrequency(effectiveInvFreq);
            hasCRM = isValidFrequency(effectiveCrmFreq);
            hasExpense = isValidFrequency(effectiveExpFreq);

            if (sched?.last_inv_run) client.invAutoLastRunMs = new Date(sched.last_inv_run).getTime();
            if (sched?.last_crm_run) client.crmAutoLastRunMs = new Date(sched.last_crm_run).getTime();
            if (sched?.last_exp_run) client.expAutoLastRunMs = new Date(sched.last_exp_run).getTime();

            if (actionableDue && (hasInvoice || hasCRM || hasExpense)) {
              await ensureFreshMasterComparisons(sheets, { clientName: supaCtx.clientName });
            }
          }
        } catch (syncErr) {
          console.warn(`  ⚠️ Native Supabase sync warning for ${client.clientName}: ${syncErr.message}`);
        }

        const isPhase7aRelSweep = Boolean(
          sbCtx?.clientId &&
          sbCtx.masterMode === "supabase" &&
          sbCtx.comparisonExecMode === "relational"
        );
        const isPhase7cRelSweep = Boolean(
          sbCtx?.clientId &&
          sbCtx.masterMode === "supabase" &&
          sbCtx.clientMode === "supabase" &&
          sbCtx.jobsMode === "relational" &&
          sbCtx.inputsMode === "relational" &&
          sbCtx.proactiveExecMode === "relational"
        );

        relProactiveBundle = null;
        batchData = {};
        let masterBatchSuccess = false;
        if (isPhase7cRelSweep) {
          console.log(`  ⚡ Preloading Phase 7C relational proactive bundle for ${client.clientName}...`);
          try {
            relProactiveBundle = await preloadClientRelationalProactiveBundle(sbCtx, {
              includeMasterMeta: true,
              includeJobs: Boolean(proactiveDue || infoDue),
              includeInputs: Boolean(proactiveDue || infoDue),
              includeFinancials: Boolean(proactiveDue),
              includeInvoices: Boolean(proactiveDue),
              includePl: Boolean(proactiveDue),
            });
            batchData = {
              ...(relProactiveBundle.masterMeta || {}),
              invComp: [],
              dirComp: [],
              invFromApp: [],
              invFormatRule: "",
            };
            masterBatchSuccess = true;
          } catch (relLoadErr) {
            console.error(`  ❌ Phase 7C preload failed for ${client.clientName}: ${relLoadErr.message}`);
            client._sweepFetchFailed = true;
            errors++;
            sweepErrorDetails.push({
              clientName: client.clientName,
              step: "phase7c_relational_preload",
              error: String(relLoadErr.message || "Relational preload failed").slice(0, 200),
            });
            continue;
          }
        } else {
          console.log(`  📦 Batch fetching static data for ${client.clientName}...`);
          try {
            const batchResp = await sheets.spreadsheets.values.batchGet({
              spreadsheetId: client.masterSheetId,
              ranges: [
                "DataChgAlert!B4:I4",
                "KeyInfo!Q8:Q9",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvComp!A5:BD1000" : "DataChgAlert!A1",
                (hasExpense && actionableDue && !isPhase7aRelSweep) ? "DirComp!A5:AV1000" : "DataChgAlert!A1",
                (actionableDue || infoDue || proactiveDue) ? "AutoLog!A2:D200" : "DataChgAlert!A1",
                "KeyInfo!B15",
                "KeyInfo!D8",
                (hasExpense && actionableDue) ? "KeyInfo!AT4:AT22" : "DataChgAlert!A1",
                (hasExpense && actionableDue) ? "KeyInfo!AT24:AT40" : "DataChgAlert!A1",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvFromApp!A1:S5000" : "DataChgAlert!A1",
                (hasInvoice && actionableDue && !isPhase7aRelSweep) ? "InvAppList!F1" : "DataChgAlert!A1",
                (actionableDue && (hasInvoice || hasExpense)) ? "KeyInfo!B2" : "DataChgAlert!A1",
                ((actionableDue || infoDue || proactiveDue) && (client.masterMode === "supabase" || isVirtualSupabaseSheetId(client.masterSheetId))) ? "GasScriptProps!A1:B100" : "DataChgAlert!A1",
                proactiveDue ? "KeyInfo!F18" : "DataChgAlert!A1",
                proactiveDue ? "KeyInfo!Q4" : "DataChgAlert!A1",
              ]
            });
            const ranges = batchResp.data.valueRanges || [];
            batchData.gasLocks = ranges[0]?.values || [];
            batchData.crmTool = String(ranges[1]?.values?.[0]?.[0] || "").trim();
            batchData.crmMode = String(ranges[1]?.values?.[1]?.[0] || "").trim();
            batchData.invComp = isPhase7aRelSweep ? [] : (ranges[2]?.values || []);
            batchData.dirComp = isPhase7aRelSweep ? [] : (ranges[3]?.values || []);
            batchData.autoLog = ranges[4]?.values || [];
            const revFocus = String(ranges[5]?.values?.[0]?.[0] || "Revenue").trim();
            const rawDcMode = String(ranges[6]?.values?.[0]?.[0] || "Contractors").trim();
            batchData.trackerStartRaw = (actionableDue && (hasInvoice || hasExpense))
              ? (ranges[11]?.values?.[0]?.[0] ?? "")
              : undefined;
            batchData.expenseCategoryConfig = {
              directCostsMode: revFocus.toLowerCase() === "income" ? "Pass-through" : (rawDcMode === "Pass-through" ? "Pass-through" : "Contractors"),
              contractorsList: (ranges[7]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
              passThroughList: (ranges[8]?.values || []).map(r => String(r?.[0] || "").trim()).filter(Boolean),
              trackerStartRaw: batchData.trackerStartRaw,
            };
            batchData.invFromApp = isPhase7aRelSweep ? [] : (ranges[9]?.values || []);
            batchData.invFormatRule = isPhase7aRelSweep ? "" : String(ranges[10]?.values?.[0]?.[0] || "").trim();
            batchData.gasScriptProps = (client.masterMode === "supabase" || isVirtualSupabaseSheetId(client.masterSheetId)) ? (ranges[12]?.values || []) : [];
            batchData.retainerDurationMode = proactiveDue ? (String(ranges[13]?.values?.[0]?.[0] || "Raw date rounding").trim() || "Raw date rounding") : "Raw date rounding";
            batchData.accountingTool = proactiveDue ? String(ranges[14]?.values?.[0]?.[0] || "").trim() : "";
            masterBatchSuccess = true;
          } catch (e) {
            console.error(`  ❌ Batch fetch failed for ${client.clientName}: ${e.message}`);
            client._sweepFetchFailed = true;
            errors++;
            sweepErrorDetails.push({
              clientName: client.clientName,
              step: "master_batch_get",
              error: String(e.message || "Batch fetch failed").slice(0, 200),
            });
            continue;
          }
        }

        client._sbCtx = sbCtx;
        client._relProactiveBundle = relProactiveBundle;
        const hasActiveCrm = hasActiveCrmIntegration(batchData.crmTool);
        client._hasActiveCrm = hasActiveCrm;
        hasCRM = hasCRM && hasActiveCrm;

        const gasLocks = await checkAllGASLocks(sheets, client.masterSheetId, batchData.gasLocks);

        const invLock = gasLocks.invoice;
        const expLock = gasLocks.expense;
        const crmLock = gasLocks.crm;
        const runInvSweep = Boolean(hasInvoice && actionableDue && !invLock.locked);
        const runExpSweep = Boolean(hasExpense && actionableDue && !expLock.locked);
        console.log(`\n🔍 DIRCOMP GATES FOR ${client.clientName}: hasExpense=${hasExpense}, actionableDue=${actionableDue}, expLock=${gasLocks.expense?.locked}`);
        if (runExpSweep) {
          console.log(`  -> Passing to readDirCompAlerts for ${client.clientName}`);
        }
        const runCrmSweep = Boolean(hasCRM && actionableDue && !crmLock.locked);
        const crmScopeLower = String(batchData.crmMode || "Pipeline").trim().toLowerCase();
        const includeConfirmedCrm = crmScopeLower === "pipeandconf" || crmScopeLower === "confirmed";

        const [invAlertsRaw, expAlertsRaw, crmPipeAlertsRaw, crmConfAlertsRaw] = await Promise.all([
          runInvSweep
            ? readInvCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.invComp,
              isPhase7aRelSweep ? null : batchData.invFromApp,
              isPhase7aRelSweep ? null : batchData.invFormatRule,
              batchData.trackerStartRaw
            ).catch(e => {
              console.error(`  ❌ InvComp read failed (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({ clientName: client.clientName, step: "inv_comp_read", error: String(e.message || "InvComp read failed").slice(0, 200) });
              return null;
            })
            : Promise.resolve(null),
          runExpSweep
            ? readDirCompAlerts(
              sheets,
              client.masterSheetId,
              isPhase7aRelSweep ? null : batchData.dirComp,
              batchData.expenseCategoryConfig
            ).catch(e => {
              console.error(`  ❌ DirComp read failed (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({ clientName: client.clientName, step: "dir_comp_read", error: String(e.message || "DirComp read failed").slice(0, 200) });
              return null;
            })
            : Promise.resolve(null),
          runCrmSweep
            ? readCRMCompAlerts(sheets, client.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], client.masterSheetId)
              .catch(e => {
                console.error(`  ❌ CRMComp Pipeline read failed (${client.clientName}): ${e.message}`);
                errors++;
                sweepErrorDetails.push({ clientName: client.clientName, step: "crm_pipe_read", error: String(e.message || "CRMComp Pipeline read failed").slice(0, 200) });
                return null;
              })
            : Promise.resolve(null),
          runCrmSweep && includeConfirmedCrm
            ? readCRMCompAlerts(sheets, client.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], client.masterSheetId)
              .catch(e => {
                console.error(`  ❌ CRMComp Confirmed read failed (${client.clientName}): ${e.message}`);
                errors++;
                sweepErrorDetails.push({ clientName: client.clientName, step: "crm_conf_read", error: String(e.message || "CRMComp Confirmed read failed").slice(0, 200) });
                return null;
              })
            : Promise.resolve(null),
        ]);

        if (Array.isArray(invAlertsRaw)) {
          invAlertsRaw.forEach(a => {
            a.clientName = client.clientName;
            a.clientId = client.clientSheetId;
            a.masterSheetId = client.masterSheetId;
            a.flagType = "invoiceDashboardDiscr";
            if (client.accountingTool && !a.accountingTool) a.accountingTool = client.accountingTool;
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
          sweepItems.push({
            clientName: client.clientName, alertType: "invoiceDashboardDiscr",
            alerts: invAlertsRaw,
            autoUpdatesRow: client.sheetRowNum,
            category: "discrepancy",
          });
        }

        if (Array.isArray(expAlertsRaw)) {
          expAlertsRaw.forEach(a => {
            a.clientName = client.clientName;
            a.clientId = client.clientSheetId;
            a.masterSheetId = client.masterSheetId;
            a.flagType = a.flagType || "contractorsDashboardDiscr";
            if (client.accountingTool && !a.accountingTool) a.accountingTool = client.accountingTool;
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
          const contractorAlerts = expAlertsRaw.filter(a => a.flagType !== "passThroughDashboardDiscr");
          const passThroughAlerts = expAlertsRaw.filter(a => a.flagType === "passThroughDashboardDiscr");
          sweepItems.push({
            clientName: client.clientName, alertType: "contractorsDashboardDiscr",
            alerts: contractorAlerts,
            autoUpdatesRow: client.sheetRowNum,
            category: "discrepancy",
          });
          sweepItems.push({
            clientName: client.clientName, alertType: "passThroughDashboardDiscr",
            alerts: passThroughAlerts,
            autoUpdatesRow: client.sheetRowNum,
            category: "discrepancy",
          });
        }

        if (runCrmSweep) {
          for (const [mode, dashKey, appKey, crmAlerts] of [
            ["Pipeline", "crmPipeDashDiscr", "crmPipeAppDiscr", crmPipeAlertsRaw],
            ["Confirmed", "crmConfDashDiscr", "crmConfAppDiscr", crmConfAlertsRaw],
          ]) {
            if (mode === "Confirmed" && !includeConfirmedCrm) {
              sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
              sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: [], autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
              continue;
            }
            if (!Array.isArray(crmAlerts)) continue;
            const safeCrmAlerts = crmAlerts;
            safeCrmAlerts.forEach(a => {
              a.clientName = client.clientName;
              a.clientId = client.clientSheetId;
              a.masterSheetId = client.masterSheetId;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            const dashAlerts = safeCrmAlerts.filter(a => (a.flagType || a.alertType) === dashKey);
            const appAlerts = safeCrmAlerts.filter(a => (a.flagType || a.alertType) === appKey);
            sweepItems.push({ clientName: client.clientName, alertType: dashKey, alerts: dashAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
            sweepItems.push({ clientName: client.clientName, alertType: appKey, alerts: appAlerts, autoUpdatesRow: client.sheetRowNum, category: "discrepancy" });
          }
        }

        if (infoDue) {
          const logEntries = await readRecentAutoLogEntries_(sheets, client.masterSheetId, 200, batchData.autoLog);
          let clientInvPushDays = batchData.staleInvoicePushDays;
          let clientExpPushDays = batchData.staleExpensePushDays;
          if ((clientInvPushDays === undefined || clientExpPushDays === undefined) && sbCtx?.clientId) {
            const infoTki = clientTki || await loadTenantKeyInfo(sbCtx.clientId).catch(() => null);
            clientInvPushDays = parseStalePushDays(infoTki?.automation_config?.invoices?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
            clientExpPushDays = parseStalePushDays(infoTki?.automation_config?.expenses?.stalePushDays, DEFAULT_STALE_PUSH_DAYS);
            if (batchData.postMonthEndAlertDays === undefined) {
              batchData.postMonthEndAlertDays = parsePostMonthEndAlertDays(
                infoTki?.automation_config?.postMonthEndAlertDays,
                DEFAULT_POST_MONTH_END_ALERT_DAYS
              );
            }
          }
          clientInvPushDays = parseStalePushDays(clientInvPushDays, DEFAULT_STALE_PUSH_DAYS);
          clientExpPushDays = parseStalePushDays(clientExpPushDays, DEFAULT_STALE_PUSH_DAYS);

          for (const [autoLogType, patterns] of Object.entries(AUTOLOG_TYPE_PATTERNS)) {
            const matchedAlerts = [];
            const activeStaleEntries = [];
            const isTimestampFreeType = autoLogType === "expenseUnreconGaps" || autoLogType === "invoiceStaleUnsentChanges";
            for (const entry of logEntries) {
              const lines = (entry.details || "").split(/\n+/);
              const ts = entry.timestamp ? (entry.timestamp instanceof Date ? entry.timestamp.toISOString() : String(entry.timestamp).trim()) : "";
              for (const line of lines) {
                if (!patterns.some(p => line.includes(p))) continue;
                if (autoLogType === "crmCopiedConfChecked") {
                  if (line.includes("Skipped Copy: Job with Project Code") || line.includes("already exists in Confirmed")) continue;
                }
                if (autoLogType === "expenseUnreconGaps") {
                  const isActive = relProactiveBundle
                    ? isExpensePlaceholderActiveFromBundle(line, relProactiveBundle)
                    : await isExpensePlaceholderStillActive_(line, client.clientSheetId, null, sheets);
                  if (!isActive) continue; // Skip: underlying expense already resolved in sheet
                }
                if (autoLogType === "invoiceStaleUnsentChanges") {
                  const isActive = relProactiveBundle
                    ? isInvoicePlaceholderActiveFromBundle(line, relProactiveBundle)
                    : await isInvoicePlaceholderStillActive_(line, client.clientSheetId, null, sheets);
                  if (!isActive) continue; // Skip: underlying invoice already resolved in sheet
                }
                if (isTimestampFreeType) {
                  activeStaleEntries.push({ line, ts, tsMs: parseAutoLogTimestampMs_(ts) });
                  continue;
                }
                const legacyFingerprintInput = `${client.clientName}|${autoLogType}|${line}`;
                const fingerprintInput = `${client.clientName}|${autoLogType}|${ts}|${line}`;
                const fp = createHash("sha256").update(fingerprintInput).digest("hex").substring(0, 16);
                matchedAlerts.push({
                  clientName: client.clientName,
                  alertType: autoLogType,
                  summary: line,
                  timestamp: ts,
                  _fingerprint: fp,
                  _legacyFingerprint: createHash("sha256").update(legacyFingerprintInput).digest("hex").substring(0, 16),
                });
              }
            }
            if (isTimestampFreeType) {
              if (activeStaleEntries.length > 0) {
                if (!sweepShared.memoryRows && acIdSweep) {
                  sweepShared.memoryRows = isSingleClientSweep && clientRows.length === 1 && clientRows[0]?.clientName
                    ? await queryAlertMemoryTargeted(sheets, acIdSweep, { clientName: clientRows[0].clientName, rawLegacyOnly: true })
                    : await readAlertMemory(sheets, acIdSweep, { bypassCache: true, rawLegacyOnly: true });
                }
                const delayDays = autoLogType === "invoiceStaleUnsentChanges" ? clientInvPushDays : clientExpPushDays;
                const selectedAlerts = selectEligibleStaleAutoLogAlerts_({
                  clientName: client.clientName,
                  autoLogType,
                  activeEntries: activeStaleEntries,
                  delayDays,
                  existingMemoryRows: sweepShared.memoryRows || [],
                  nowMs: Date.now(),
                });
                matchedAlerts.push(...selectedAlerts);
              }
              sweepItems.push({ clientName: client.clientName, alertType: autoLogType, alerts: matchedAlerts, autoUpdatesRow: client.sheetRowNum, category: "info" });
            } else if (matchedAlerts.length > 0) {
              sweepItems.push({ clientName: client.clientName, alertType: autoLogType, alerts: matchedAlerts, autoUpdatesRow: client.sheetRowNum, category: "info" });
            }
          }
        }

        if ((actionableDue || infoDue || proactiveDue) && masterBatchSuccess) {
          const autoLogSharedData = {
            autoLogData: batchData.autoLog || [],
            gasScriptProps: batchData.gasScriptProps || [],
            scriptProperties: batchData.scriptProperties || undefined,
            crmMode: batchData.crmMode || "",
            gasLocks,
          };
          const [autoLogErrAlerts, infiniteLoopAlerts, crmSyncBlockedAlerts, crmCorrectionAlerts, crmOverrideAlerts] = await Promise.all([
            checkAutoLogErrors_(client.clientName, client.masterSheetId, autoLogSharedData),
            checkAutoLogInfiniteLoops_(client.clientName, client.masterSheetId, autoLogSharedData),
            hasCRM ? checkCrmSyncBlocked_(client.clientName, client.masterSheetId, autoLogSharedData) : Promise.resolve([]),
            hasCRM ? checkCrmIllegalDataCorrections_(client.clientName, client.masterSheetId, autoLogSharedData) : Promise.resolve([]),
            hasCRM ? checkCrmOverrides_(client.clientName, client.masterSheetId, { clientId: client.clientId, crmTool: client.crmTool || "" }) : Promise.resolve({ conflict: [], superseded: [], stale: [] }),
          ]);
          const fastProactiveByType = {
            autolog_error: autoLogErrAlerts || [],
            infinite_loop: infiniteLoopAlerts || [],
            crm_sync_blocked: crmSyncBlockedAlerts || [],
            crm_data_auto_corrected: crmCorrectionAlerts || [],
            crm_override_conflict: crmOverrideAlerts?.conflict || [],
            crm_override_superseded: crmOverrideAlerts?.superseded || [],
            crm_override_stale: crmOverrideAlerts?.stale || [],
          };
          for (const [fastType, fastAlerts] of Object.entries(fastProactiveByType)) {
            fastAlerts.forEach(a => {
              const fpInput = a.alertKey;
              a._fingerprint = createHash("sha256").update(fpInput).digest("hex").substring(0, 16);
              if (a.legacyAlertKey) {
                a._legacyFingerprint = createHash("sha256").update(a.legacyAlertKey).digest("hex").substring(0, 16);
              }
              a.summary = a.heading || a.detail || a.alertType;
            });
            sweepItems.push({
              clientName: client.clientName,
              alertType: fastType,
              alerts: fastAlerts,
              autoUpdatesRow: client.sheetRowNum,
              category: "proactive",
            });
          }
        }

        if (proactiveDue) {
          let activeProAlerts = [];
          let fetchSuccess = false;
          let failedProactiveTypes = new Set();

          if (isPhase7cRelSweep && relProactiveBundle) {
            console.log(`  ⚡ Running Phase 7C relational proactive checks for ${client.clientName}...`);
            try {
              const relProRes = await runRelationalProactiveChecksForClient(sbCtx, {
                hasCRM,
                hasInvoice,
                hasExpense,
                gasLocks,
                bundle: relProactiveBundle,
                sheets,
              });
              activeProAlerts = relProRes.standardAlerts || [];
              if (relProRes.sharedData?._failedProactiveTypes instanceof Set) {
                failedProactiveTypes = relProRes.sharedData._failedProactiveTypes;
              }
              fetchSuccess = true;
            } catch (relProErr) {
              console.error(`  ❌ Phase 7C proactive checks failed (${client.clientName}): ${relProErr.message}`);
              errors++;
              sweepErrorDetails.push({
                clientName: client.clientName,
                step: "phase7c_proactive_checks",
                error: String(relProErr.message || "Phase 7C proactive checks failed").slice(0, 200),
              });
            }
          } else {
            console.log(`  🔍 Running proactive checks for ${client.clientName}...`);
            let sharedData = {
              confirmedData: null,
              pipelineData: null,
              autoLogData: batchData.autoLog || null,
              gasLocks,
              retainerDurationMode: batchData.retainerDurationMode || "Raw date rounding",
              postMonthEndAlertDays: parsePostMonthEndAlertDays(
                batchData.postMonthEndAlertDays,
                DEFAULT_POST_MONTH_END_ALERT_DAYS
              ),
              accountingTool: batchData.accountingTool || "",
              _phase8Meta: sbCtx
                ? {
                  clientMode: sbCtx.clientMode,
                  sheetBridgeMode: sbCtx.sheetBridgeMode,
                  phase8Mode: sbCtx.phase8Mode,
                }
                : null,
              _failedProactiveTypes: failedProactiveTypes,
            };

            try {
              const clientBatchResp = await withRetry(() => sheets.spreadsheets.values.batchGet({
                spreadsheetId: client.clientSheetId,
                ranges: [
                  "Confirmed!A1:CR5000",
                  "Pipeline!A1:DD5000"
                ],
                valueRenderOption: "UNFORMATTED_VALUE"
              }));
              sharedData.confirmedData = clientBatchResp.data.valueRanges[0]?.values || [];
              sharedData.pipelineData = clientBatchResp.data.valueRanges[1]?.values || [];
              fetchSuccess = true;
            } catch (e) {
              console.error(`  ❌ Failed to fetch Confirmed/Pipeline for proactive checks (${client.clientName}): ${e.message}`);
              errors++;
              sweepErrorDetails.push({
                clientName: client.clientName,
                step: "proactive_batch_get",
                error: String(e.message || "Client tabs fetch failed").slice(0, 200),
              });
            }

            if (fetchSuccess) {
              const proChecks = [
                checkRetainerInvoices_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets),
                hasCRM ? checkCRMWipe_(client.clientName, client.masterSheetId, sharedData) : Promise.resolve([]),
                checkRevenueMismatch_(client.clientName, client.clientSheetId, sharedData),
                checkDirectCostsMismatch_(client.clientName, client.clientSheetId, sharedData),
                checkPipelineConfirmedOverlap_(client.clientName, client.clientSheetId, sharedData),
                checkRetainerShrinkBlocked_(client.clientName, client.masterSheetId, sharedData),
                checkRetainerScheduleAnomalies_(client.clientName, client.masterSheetId, sharedData),
                checkCreditAdjustedRetainerInvoices_(client.clientName, client.masterSheetId, sharedData),
                checkSheetBridgeRetainerEdits_(client.clientName, client.masterSheetId, sharedData),
                checkDuplicateConfirmedJobs_(client.clientName, client.masterSheetId, sharedData),
                checkUninvoicedNewJobs_(client.clientName, client.clientSheetId, sharedData),
                checkUninvoicedRevenue_(client.clientName, client.clientSheetId, sharedData),
                hasInvoice ? checkDeletedInvoices_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkJobStructureErrors_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkDeletedExpenses_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkUnreceivedExpenses_(client.clientName, client.clientSheetId, sharedData),
                hasExpense ? checkStaleUnreconGapExpenses_(client.clientName, client.clientSheetId, sharedData, sheets) : Promise.resolve([]),
                checkRetroactiveOutgoingsChanges_(client.clientName, client.masterSheetId, sharedData),
                checkQuarantinedPLCategories_(client.clientName, client.masterSheetId, sharedData, sheets),
                (hasInvoice || hasExpense) ? checkPartPaidBalances_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkSalaryForecastInActualMonth_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets),
                checkExternalSheetSyncErrors_(sbCtx?.clientId || null, client.clientName, client.clientSheetId, client.masterSheetId, { sharedData }),
                checkAccountingCrossCheckDrift_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                hasInvoice ? checkUnallocatedCreditNotes_(client.clientName, client.clientSheetId, client.masterSheetId, sharedData, sheets) : Promise.resolve([]),
                checkUnlinkedCommissionPayees_(sbCtx?.clientId || null, client.clientName, { sharedData }),
                checkPayableCommissionsOnClientPayment_(sbCtx?.clientId || null, client.clientName, { sharedData }),
                checkStaleCashReconCarryovers_(sbCtx?.clientId || null, client.clientName, { sharedData }),
                checkUnconfiguredInitialTaxPlaceholders_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                checkSubZeroCashDips_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                checkTaxPotShortfalls_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                checkPendingYeJournals_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                checkFixedDepreciationActuals_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData }),
                checkClosedMonthDateChanges_({ clientId: sbCtx?.clientId || null, clientName: client.clientName, sharedData })
              ];

              const proResults = await Promise.all(proChecks);
              const proAlerts = proResults.flat();

              // Precedence rules: "uninvoiced_revenue" takes precedence over "uninvoiced_new_job" and under-invoiced "revenue_mismatch" for the same job
              activeProAlerts = deduplicateProactiveJobAlerts_(proAlerts);

              if (sbCtx?.proactiveExecMode === "shadow") {
                try {
                  const shadowRes = await runRelationalProactiveChecksForClient(sbCtx, {
                    hasCRM,
                    hasInvoice,
                    hasExpense,
                    gasLocks,
                    sheets,
                  });
                  const sCount = (shadowRes.standardAlerts || []).length;
                  if (sCount !== activeProAlerts.length) {
                    console.warn(`  ⚠️ [Phase 7C Shadow] ${client.clientName}: legacy=${activeProAlerts.length} vs relational=${sCount}`);
                  }
                } catch (shadowErr) {
                  console.warn(`  ⚠️ [Phase 7C Shadow] ${client.clientName} check skipped:`, shadowErr?.message);
                }
              }
            }
          }

          if (fetchSuccess) {
            const proactiveTypes = getStandardProactiveSweepTypes();

            const groupedProactive = {};
            proactiveTypes.forEach(t => groupedProactive[t] = []);

            activeProAlerts.forEach(a => {
              const fpInput = a.alertKey;
              a._fingerprint = createHash("sha256").update(fpInput).digest("hex").substring(0, 16);
              if (a.legacyAlertKey) {
                a._legacyFingerprint = createHash("sha256").update(a.legacyAlertKey).digest("hex").substring(0, 16);
              }
              a.summary = a.heading || a.detail || a.alertType;
              if (groupedProactive[a.alertType]) groupedProactive[a.alertType].push(a);
            });

            proactiveTypes.forEach(type => {
              if (failedProactiveTypes.has(type)) {
                console.log(`  ⏭ Skipping proactive reconciliation for ${client.clientName}/${type} due to transient load error.`);
                return;
              }
              sweepItems.push({
                clientName: client.clientName,
                alertType: type,
                alerts: groupedProactive[type],
                autoUpdatesRow: client.sheetRowNum,
                category: "proactive"
              });
            });

            if (activeProAlerts.length > 0) {
              console.log(`  ✓ Proactive checks found ${activeProAlerts.length} alerts for ${client.clientName}`);
            }
          } else {
            console.log(`  ⏭ Skipping proactive checks for ${client.clientName} due to fetch failure to prevent false auto-resolves.`);
          }
        }

        clientsChecked++;
      } catch (clientErr) {
        errors++;
        client._sweepFetchFailed = true;
        sweepErrorDetails.push({
          clientName: client.clientName,
          step: "client_sweep",
          error: String(clientErr.message || "Sweep error").slice(0, 200),
        });
        console.error(`  run_flag_sweep: error for ${client.clientName}: ${clientErr.message}`);
      } finally {
        relProactiveBundle = null;
        batchData = null;
      }

      if (client.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client.masterSheetId)) {
        await new Promise(r => setTimeout(r, 1200));
      }
    }

    if (sweepItems.length > 0) {
      if (!sweepShared.memoryEnsured) {
        await ensureAlertMemoryTab(sheets, acIdSweep);
        sweepShared.memoryEnsured = true;
      }
      if (!sweepShared.memoryRows) {
        sweepShared.memoryRows = isSingleClientSweep && clientRows.length === 1 && clientRows[0]?.clientName
          ? await queryAlertMemoryTargeted(sheets, acIdSweep, { clientName: clientRows[0].clientName, rawLegacyOnly: true })
          : await readAlertMemory(sheets, acIdSweep, { bypassCache: true, rawLegacyOnly: true });
      }
      const memoryRows = sweepShared.memoryRows;
      const handledHashes = getHandledFingerprintHashes_(memoryRows);
      const existingHashes = new Set(memoryRows.map(r => r.fingerprintHash).filter(Boolean));
      console.log(`  run_flag_sweep: ${sweepItems.length} fingerprint items to resolve, ${handledHashes.size} handled hashes, ${existingHashes.size} existing hashes`);

      const clientMetaMap = new Map(clientChunk.map(c => [c.clientName, c]));

      // Auto-resolve any legacy/cached CRM discrepancy rows for clients without active CRM integration
      for (const client of clientChunk) {
        if (!isSingleClientSweep) {
          await yieldIfInteractiveTrafficActive_();
        }
        if (!client._sweepFetchFailed && !client._hasActiveCrm && !client.setupMode) {
          const clientCrmDiscrepancyRows = memoryRows.filter(r =>
            r.clientName === client.clientName &&
            (r.alertType.startsWith("crm") || r.alertType === "crm") &&
            (r.status === "cached" || r.status === "pending_automation")
          );
          for (const crmRow of clientCrmDiscrepancyRows) {
            try {
              let updatedSnapshot = crmRow.dataSnapshot;
              try {
                const snap = JSON.parse(crmRow.dataSnapshot || "{}");
                snap.autoResolvedReason = `Client ${client.clientName} has no active CRM integration`;
                snap.resolvedAt = new Date().toISOString();
                updatedSnapshot = JSON.stringify(snap);
              } catch (e) { }
              await updateAlertMemoryRow(sheets, acIdSweep, crmRow.rowIndex, {
                ...crmRow,
                status: "auto_resolved",
                lastRechecked: new Date().toISOString(),
                dataSnapshot: updatedSnapshot
              }, { skipPulseAlertsMirror: true });
              crmRow.status = "auto_resolved";
              console.log(`  🩹 AUTO-RESOLVED inactive CRM alert for ${client.clientName}: ${crmRow.fingerprintHash}`);
            } catch (e) {
              console.log(`  ⚠️ Failed to auto-resolve inactive CRM alert: ${e.message}`);
            }
          }
        }
      }

      // 2b. Auto-resolve skipped-duplicate crmCopiedConfChecked rows and retired alert types
      const invalidCrmRows = memoryRows.filter(r =>
        (r.status === "cached" || r.status === "pending_automation") && (
          isRetiredAlertType(r.alertType) ||
          (r.alertType === "crmCopiedConfChecked" &&
            (String(r.alertSummary || "").includes("Skipped Copy: Job with Project Code") ||
              String(r.alertSummary || "").includes("already exists in Confirmed")))
        )
      );
      for (const invRow of invalidCrmRows) {
        try {
          await updateAlertMemoryRow(sheets, acIdSweep, invRow.rowIndex, {
            ...invRow,
            status: "auto_resolved",
            lastRechecked: new Date().toISOString()
          }, { skipPulseAlertsMirror: true });
          invRow.status = "auto_resolved";
          console.log(`  🩹 AUTO-RESOLVED skipped duplicate crmCopiedConfChecked row for ${invRow.clientName}: ${invRow.fingerprintHash}`);
        } catch (e) {
          console.log(`  ⚠️ Failed to auto-resolve invalid crmCopiedConfChecked row: ${e.message}`);
        }
      }

      let proactiveSubjMatcher = createProactiveSweepSubjectMatcher();
      if (sweepItems.some(it => it.category === "proactive") || memoryRows.some(r => r.alertType === "uninvoiced_new_job" || r.alertType === "uninvoiced_revenue")) {
        try {
          const sbPro = getSupabaseAdmin();
          if (sbPro) proactiveSubjMatcher = await (await import("./relationalAlertsService.js")).loadProactiveSweepSubjectMatcher({ sb: sbPro, clientChunk, resolveClientContext: (cl) => resolveSupabaseSheetContext({ clientName: cl.clientName, spreadsheetId: cl.clientSheetId, masterSheetId: cl.masterSheetId }) });
        } catch (_) { }
      }

      // Auto-resolve any legacy/cached "uninvoiced_new_job" rows superseded by "uninvoiced_revenue" for the same job
      const revenueJobKeys = new Set();
      memoryRows.forEach(r => {
        if (r.alertType === "uninvoiced_revenue" && (r.status === "cached" || r.status === "task" || r.status === "accepted" || r.status === "pending_automation")) {
          try {
            const snap = JSON.parse(r.dataSnapshot || "{}");
            const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
            if (jobKey) revenueJobKeys.add(`${r.clientName}:::${jobKey}`);
            const subj = proactiveSubjMatcher.normalizeJobSubject(proactiveSubjMatcher.getMemoryRowSubject(r, snap));
            if (subj) revenueJobKeys.add(`${r.clientName}:::subj:${subj}`);
          } catch (e) { }
        }
      });
      sweepItems.forEach(item => {
        if (item.alertType === "uninvoiced_revenue") {
          (item.alerts || []).forEach(a => {
            const jobKey = a.stableJobKey || a.metadata?.stableJobKey;
            if (jobKey) revenueJobKeys.add(`${item.clientName}:::${jobKey}`);
            const subj = proactiveSubjMatcher.normalizeJobSubject(proactiveSubjMatcher.getAlertSubject(item.clientName, "uninvoiced_revenue", a));
            if (subj) revenueJobKeys.add(`${item.clientName}:::subj:${subj}`);
          });
        }
      });

      if (revenueJobKeys.size > 0) {
        const supersededNewJobRows = memoryRows.filter(r =>
          r.alertType === "uninvoiced_new_job" &&
          (r.status === "cached" || r.status === "pending_automation") &&
          (() => {
            try {
              const snap = JSON.parse(r.dataSnapshot || "{}");
              const jobKey = snap.stableJobKey || snap.metadata?.stableJobKey;
              if (jobKey && revenueJobKeys.has(`${r.clientName}:::${jobKey}`)) return true;
              const subj = proactiveSubjMatcher.normalizeJobSubject(proactiveSubjMatcher.getMemoryRowSubject(r, snap));
              return Boolean(subj && revenueJobKeys.has(`${r.clientName}:::subj:${subj}`));
            } catch (e) { return false; }
          })()
        );
        for (const sRow of supersededNewJobRows) {
          try {
            let updatedSnapshot = sRow.dataSnapshot;
            try {
              const snap = JSON.parse(sRow.dataSnapshot || "{}");
              snap.autoResolvedReason = "Superseded by completed job uninvoiced revenue alert";
              updatedSnapshot = JSON.stringify(snap);
            } catch (e) { }
            await updateAlertMemoryRow(sheets, acIdSweep, sRow.rowIndex, {
              ...sRow,
              status: "auto_resolved",
              lastRechecked: new Date().toISOString(),
              dataSnapshot: updatedSnapshot
            }, { skipPulseAlertsMirror: true });
            sRow.status = "auto_resolved";
            console.log(`  Auto-resolved superseded uninvoiced_new_job row for ${sRow.clientName} (Row ${sRow.rowIndex}) in favour of uninvoiced_revenue`);
          } catch (e) {
            console.log(`  Failed to auto-resolve superseded uninvoiced_new_job row: ${e.message}`);
          }
        }
      }

      const allExpenseFreshHashesByClient = new Map();
      const allCrmFreshHashesByClient = new Map();
      for (const item of sweepItems) {
        if (item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") {
          if (!allExpenseFreshHashesByClient.has(item.clientName)) {
            allExpenseFreshHashesByClient.set(item.clientName, new Set());
          }
          const s = allExpenseFreshHashesByClient.get(item.clientName);
          (item.alerts || []).forEach(a => {
            if (a._fingerprint) s.add(a._fingerprint);
            if (a._legacyFingerprint) s.add(a._legacyFingerprint);
          });
        } else if (
          item.alertType === "crmPipeAppDiscr" ||
          item.alertType === "crmConfAppDiscr" ||
          item.alertType === "crmPipeDashDiscr" ||
          item.alertType === "crmConfDashDiscr"
        ) {
          if (!allCrmFreshHashesByClient.has(item.clientName)) {
            allCrmFreshHashesByClient.set(item.clientName, new Set());
          }
          const s = allCrmFreshHashesByClient.get(item.clientName);
          (item.alerts || []).forEach(a => {
            if (a._fingerprint) s.add(a._fingerprint);
            if (a._legacyFingerprint) s.add(a._legacyFingerprint);
          });
        }
      }

      const proactiveLegacyDatesMatch_ = (a, snap) => {
        const aEnd = a?.endDate || a?.metadata?.endDate;
        const sEnd = snap?.endDate || snap?.metadata?.endDate;
        if (aEnd && sEnd && String(aEnd).trim() !== String(sEnd).trim()) return false;
        const aStart = a?.startDate || a?.metadata?.startDate;
        const sStart = snap?.startDate || snap?.metadata?.startDate;
        if (aStart && sStart && String(aStart).trim() !== String(sStart).trim()) return false;
        const aExp = a?.expectedByDate || a?.metadata?.expectedByDate;
        const sExp = snap?.expectedByDate || snap?.metadata?.expectedByDate;
        if (aExp && sExp && String(aExp).trim() !== String(sExp).trim()) return false;
        const aEntity = a?.appId || a?.invoiceNo || a?.entityKey || a?.metadata?.appId || a?.metadata?.invoiceNo || a?.metadata?.entityKey;
        const sEntity = snap?.appId || snap?.invoiceNo || snap?.entityKey || snap?.metadata?.appId || snap?.metadata?.invoiceNo || snap?.metadata?.entityKey;
        if (aEntity && sEntity && String(aEntity).trim().toLowerCase() !== String(sEntity).trim().toLowerCase()) return false;
        return true;
      };

      let lastSweepHeartbeatMs = Date.now();
      for (const item of sweepItems) {
        if (req.body?.chain && Date.now() - lastSweepHeartbeatMs > 20000) {
          lastSweepHeartbeatMs = Date.now();
          await setTriageRefreshStatus({
            status: "running",
            step: "sweep",
            progress: `Reconciling alerts (${item.clientName})...`,
            updatedAt: lastSweepHeartbeatMs,
          }).catch(() => { });
        }
        if (item.category === "discrepancy" || item.category === "proactive" || item.alertType === "expenseUnreconGaps" || item.alertType === "invoiceStaleUnsentChanges") {
          const freshHashes = new Set();
          const parsedSnapCache = new Map();
          const clientProactiveMemRows =
            item.category === "proactive"
              ? memoryRows.filter((r) => r.clientName === item.clientName && r.alertType === item.alertType)
              : [];
          const currentItemProactiveSubjs = item.category === "proactive" ? proactiveSubjMatcher.collectAlertSubjectsSet(item.clientName, item.alertType, item.alerts) : null;
          (item.alerts || []).forEach(a => {
            if (a._fingerprint) freshHashes.add(a._fingerprint);
            if (a._legacyFingerprint) freshHashes.add(a._legacyFingerprint);
            if (Array.isArray(a._matchedLegacyFingerprints)) {
              a._matchedLegacyFingerprints.forEach(h => freshHashes.add(h));
            }
            if (item.category === "proactive") {
              const aSubj = proactiveSubjMatcher.getAlertSubject(item.clientName, item.alertType, a);
              clientProactiveMemRows.forEach(r => {
                try {
                  let snap = parsedSnapCache.get(r.fingerprintHash);
                  if (!snap) { snap = JSON.parse(r.dataSnapshot || "{}"); parsedSnapCache.set(r.fingerprintHash, snap); }
                  const rSubj = proactiveSubjMatcher.getMemoryRowSubject(r, snap);
                  if (aSubj && rSubj === aSubj) { freshHashes.add(r.fingerprintHash); return; }
                  if (rSubj && currentItemProactiveSubjs?.has(rSubj)) return;
                  const snapKey = snap.alertKey || "";
                  const snapLegacy = snap.legacyAlertKey || "";
                  if (
                    (a.alertKey && (snapLegacy === a.alertKey || snapKey === a.alertKey)) ||
                    (a.legacyAlertKey && (snapLegacy === a.legacyAlertKey || snapKey === a.legacyAlertKey) && proactiveLegacyDatesMatch_(a, snap)) ||
                    ((item.alertType === "autolog_error" || item.alertType === "infinite_loop") && a.alertKey && snapKey.startsWith(a.alertKey + "|"))
                  ) {
                    freshHashes.add(r.fingerprintHash);
                  }
                } catch (e) { }
              });
            }
          });
          const clientExpHashes = allExpenseFreshHashesByClient.get(item.clientName);
          const clientCrmHashes = allCrmFreshHashesByClient.get(item.clientName);
          const staleRows = memoryRows.filter(r => {
            if (r.clientName !== item.clientName) return false;
            const isEligibleStatus = (
              r.status === "cached" ||
              r.status === "pending_automation" ||
              r.status === "task" ||
              (item.category === "discrepancy" && r.status === "accepted" && !String(r.ignoreReason || "").trim())
            );
            if (!isEligibleStatus) return false;
            if (r.alertType === item.alertType) {
              return !freshHashes.has(r.fingerprintHash);
            }
            if ((item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") && (r.alertType === "expenseDashboardDiscr" || r.alertType === "expense")) {
              return !(clientExpHashes && clientExpHashes.has(r.fingerprintHash));
            }
            if (item.alertType === "invoiceDashboardDiscr" && r.alertType === "invoice") {
              return !freshHashes.has(r.fingerprintHash);
            }
            if ((item.alertType === "crmPipeAppDiscr" || item.alertType === "crmConfAppDiscr") && r.alertType === "crm") {
              return !(clientCrmHashes && clientCrmHashes.has(r.fingerprintHash));
            }
            return false;
          });

          for (const stale of staleRows) {
            try {
              let updatedSnapshot = stale.dataSnapshot;
              let wasTask = false;
              if (stale.status === "task") {
                wasTask = true;
                try {
                  const snap = JSON.parse(stale.dataSnapshot || "{}");
                  snap.resolvedAt = new Date().toISOString();
                  snap.autoResolvedReason = "Underlying alert condition no longer detected";
                  updatedSnapshot = JSON.stringify(snap);
                } catch (e) { }
              } else if (stale.status === "accepted") {
                try {
                  const snap = JSON.parse(stale.dataSnapshot || "{}");
                  snap.wasAccepted = true;
                  if (!snap.actionedAt) snap.actionedAt = stale.lastSeen || new Date().toISOString();
                  updatedSnapshot = JSON.stringify(snap);
                } catch (e) { }
              }

              const newStatus = stale.status === "task" ? "task_resolved" : "auto_resolved";

              await updateAlertMemoryRow(sheets, acIdSweep, stale.rowIndex, {
                ...stale,
                status: newStatus,
                lastRechecked: new Date().toISOString(),
                dataSnapshot: updatedSnapshot,
                ...(stale.status === "accepted" ? { preserveLastSeen: true } : {}),
              }, { skipPulseAlertsMirror: true });
              console.log(`  🩹 AUTO-RESOLVED stale ${item.alertType} ${stale.status} for ${item.clientName}: ${stale.fingerprintHash} -> ${newStatus}`);
              stale.status = newStatus;

              if (wasTask) {
                await redisClient.del("triage_tasks_cache").catch(() => { });
              }
            } catch (e) {
              console.log(`  ⚠️ Failed to auto-resolve stale alert: ${e.message}`);
            }
          }

          const clientMeta = clientMetaMap.get(item.clientName);
          const pendingAutoRows = memoryRows.filter(r =>
            r.clientName === item.clientName &&
            (r.alertType === item.alertType || ((item.alertType === "contractorsDashboardDiscr" || item.alertType === "passThroughDashboardDiscr") && (r.alertType === "expenseDashboardDiscr" || r.alertType === "expense"))) &&
            r.status === "pending_automation" &&
            freshHashes.has(r.fingerprintHash)
          );

          for (const pRow of pendingAutoRows) {
            let snap = {};
            try { snap = JSON.parse(pRow.dataSnapshot || "{}"); } catch (e) { }
            const firstSeen = pRow.firstSeen ? new Date(pRow.firstSeen).getTime() : null;
            const detectedAt = snap.detectedAt ? new Date(snap.detectedAt).getTime() : (firstSeen || Date.now());
            const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, detectedAt, firstSeen);

            if (newStatus === "cached") {
              try {
                await updateAlertMemoryRow(sheets, acIdSweep, pRow.rowIndex, {
                  ...pRow,
                  alertType: item.alertType,
                  status: "cached",
                  lastRechecked: new Date().toISOString(),
                  preserveHandledStatus: true,
                }, { skipPulseAlertsMirror: true });
                console.log(`  ⏰ Woke up pending_automation alert for ${item.clientName}: ${pRow.fingerprintHash}`);
                pRow.status = "cached";
                pRow.alertType = item.alertType;
                alertsWoken++;
                raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "woken" });
              } catch (e) {
                console.log(`  ⚠️ Failed to wake up alert: ${e.message}`);
              }
            }
          }
        }

        if (!item.alerts || item.alerts.length === 0) continue;

        const currentItemFingerprints = new Set((item.alerts || []).map(a => a._fingerprint).filter(Boolean));
        const currentItemAlertKeys = new Set((item.alerts || []).map(a => a.alertKey).filter(Boolean));
        const currentItemProactiveSubjs = item.category === "proactive" ? proactiveSubjMatcher.collectAlertSubjectsSet(item.clientName, item.alertType, item.alerts) : null;
        const claimedMemoryRowIndices = new Set();
        const getMemoryClaimKey = (r) => r?.fingerprintHash || (r?.rowIndex != null ? `row:${r.rowIndex}` : null);
        const stagedNewAlerts = [];
        const withItemAlertContext_ = (a) => ({
          ...a,
          clientName: item.clientName,
          flagType: a?.flagType || item.alertType,
          alertType: a?.alertType || item.alertType,
        });
        const findStaleIgnoredForAlert_ = (targetAlert) => {
          const ctxAlert = withItemAlertContext_(targetAlert);
          const excludeFps = new Set(currentItemFingerprints);
          if (targetAlert?._fingerprint) excludeFps.add(targetAlert._fingerprint);
          if (targetAlert?._legacyFingerprint) excludeFps.add(targetAlert._legacyFingerprint);
          for (const h of targetAlert?._matchedLegacyFingerprints || []) if (h) excludeFps.add(h);
          for (const h of buildCrmLegacyCompatFingerprints(ctxAlert)) excludeFps.add(h);
          return findSupersededIgnoredMemoryRows(memoryRows, ctxAlert, { excludeFingerprints: excludeFps });
        };
        const supersedeMatchingIgnoredRows_ = async (targetAlert, tsIso, precomputed = null) => {
          try {
            const supersededIgnoredRows = precomputed ?? findStaleIgnoredForAlert_(targetAlert);
            for (const supRow of supersededIgnoredRows) {
              try {
                await updateAlertMemoryRow(sheets, acIdSweep, supRow.rowIndex, {
                  ...supRow,
                  status: "superseded",
                  lastRechecked: tsIso,
                  preserveLastSeen: true,
                }, { skipPulseAlertsMirror: true });
                supRow.status = "superseded";
                const supClaimKey = getMemoryClaimKey(supRow);
                if (supClaimKey) claimedMemoryRowIndices.add(supClaimKey);
                console.log(`  🧹 SUPERSEDED ignored row ${supRow.rowIndex} (${supRow.fingerprintHash}) for ${item.clientName} in favour of ${targetAlert._fingerprint}`);
              } catch (supErr) {
                console.log(`  ⚠️ Failed to supersede ignored row ${supRow.fingerprintHash}: ${supErr.message}`);
              }
            }
          } catch (supLookupErr) {
            console.log(`  ⚠️ Superseded ignore lookup warning for ${item.clientName}/${item.alertType}: ${supLookupErr.message}`);
          }
        };

        for (const alert of item.alerts) {
          if (req.body?.chain && Date.now() - lastSweepHeartbeatMs > 20000) {
            lastSweepHeartbeatMs = Date.now();
            await setTriageRefreshStatus({
              status: "running",
              step: "sweep",
              progress: `Reconciling alerts (${item.clientName})...`,
              updatedAt: lastSweepHeartbeatMs,
            }).catch(() => { });
          }
          try {
            let summary = alert.summary;
            if (typeof summary === "object" && summary !== null) {
              summary = summary.summary;
            }
            if (!summary && (item.alertType.startsWith("crmPipe") || item.alertType.startsWith("crmConf"))) {
              const crmArr = alert.data?.crmData || [];
              const shtArr = alert.data?.sheetData || [];
              const client = crmArr[0] || shtArr[1] || "";
              const job = crmArr[1] || shtArr[2] || "";
              const code = crmArr[2] || shtArr[0] || "";
              const jobDesc = [client, job, code].filter(Boolean).join(" - ");
              summary = `CRM ${item.alertType} ${jobDesc}`.trim();
            }
            summary = summary || `${item.alertType} - ${item.clientName} (row ${alert.rowNumber})`;

            // Priority candidate match: find all matching rows across modern hash, legacy hash, and snapshot alertKey
            const parsedSnapCache = new Map();
            const getSnap = (row) => {
              if (!parsedSnapCache.has(row)) {
                let s = {};
                try { s = JSON.parse(row.dataSnapshot || "{}"); } catch (e) { }
                parsedSnapCache.set(row, s);
              }
              return parsedSnapCache.get(row);
            };
            const alertProactiveSubj = item.category === "proactive" ? proactiveSubjMatcher.getAlertSubject(item.clientName, item.alertType, alert) : "";
            const candidateMatches = memoryRows.filter(r => {
              if (r.clientName !== item.clientName) return false;
              const claimKey = getMemoryClaimKey(r);
              if (claimKey && claimedMemoryRowIndices.has(claimKey)) return false;
              if (r.fingerprintHash === alert._fingerprint) return true;
              if (r.fingerprintHash && currentItemFingerprints.has(r.fingerprintHash)) return false;
              if (alert._legacyFingerprint && r.fingerprintHash === alert._legacyFingerprint) {
                if (item.category === "proactive" && !proactiveLegacyDatesMatch_(alert, getSnap(r))) return false;
                return true;
              }
              if (Array.isArray(alert._matchedLegacyFingerprints) && alert._matchedLegacyFingerprints.includes(r.fingerprintHash)) {
                return true;
              }
              if (item.category === "proactive" && r.alertType === item.alertType) {
                if (item.alertType === "sub_zero_cash_dip") return true;
                const snap = getSnap(r);
                const rSubj = proactiveSubjMatcher.getMemoryRowSubject(r, snap);
                if (alertProactiveSubj && rSubj === alertProactiveSubj) return true;
                if (rSubj && currentItemProactiveSubjs?.has(rSubj) && rSubj !== alertProactiveSubj) return false;
                const snapKey = snap.alertKey || "";
                const snapLegacy = snap.legacyAlertKey || "";
                if (snapKey && currentItemAlertKeys.has(snapKey) && snapKey !== alert.alertKey) return false;
                if (alert.alertKey && (snapKey === alert.alertKey || snapLegacy === alert.alertKey)) return true;
                if (alert.legacyAlertKey && (snapKey === alert.legacyAlertKey || snapLegacy === alert.legacyAlertKey)) {
                  return proactiveLegacyDatesMatch_(alert, snap);
                }
                if ((item.alertType === "autolog_error" || item.alertType === "infinite_loop") && alert.alertKey && snapKey.startsWith(alert.alertKey + "|")) return true;
              }
              return false;
            });

            if (item.alertType.startsWith("crm")) {
              const crmCompat = findCrmCompatibleIgnoredMemoryMatches({ alertWithContext: withItemAlertContext_(alert), itemAlertType: item.alertType, clientName: item.clientName, memoryRows, claimedKeys: claimedMemoryRowIndices, currentItemFingerprints, getClaimKey: getMemoryClaimKey, getSnap, findStaleIgnored: () => findStaleIgnoredForAlert_(alert) });
              for (const cr of crmCompat) if (!candidateMatches.includes(cr)) candidateMatches.push(cr);
            }
            // Priority: Handled (accepted/ignored/task) > Active (cached/pending_automation) > Inactive (auto_resolved/superseded/task_resolved),
            // then exact fingerprint/alertKey match > fallback legacy match.
            // Tie-break: if both are active ("cached"), prefer the row that already has cachedOptionsJSON and earliest firstSeen
            const isExactMemoryMatch = (r) => {
              if (r.fingerprintHash === alert._fingerprint) return true;
              if (item.category === "proactive") {
                const snap = getSnap(r);
                if ((alert.alertKey && snap.alertKey === alert.alertKey) || (alertProactiveSubj && proactiveSubjMatcher.getMemoryRowSubject(r, snap) === alertProactiveSubj)) return true;
              }
              return false;
            };
            const statusPriority = (s) => {
              if (s === "accepted" || s === "ignored" || s === "task") return 3;
              if (s === "cached" || s === "pending_automation") return 2;
              return 1;
            };
            candidateMatches.sort((a, b) => {
              const pd = statusPriority(b.status) - statusPriority(a.status);
              if (pd !== 0) return pd;
              const exactDiff = (isExactMemoryMatch(b) ? 1 : 0) - (isExactMemoryMatch(a) ? 1 : 0);
              if (exactDiff !== 0) return exactDiff;
              if (a.status === "cached" && b.status === "cached") {
                const aHasOpts = a.cachedOptionsJSON ? 1 : 0;
                const bHasOpts = b.cachedOptionsJSON ? 1 : 0;
                if (bHasOpts !== aHasOpts) return bHasOpts - aHasOpts;
                const aFirst = a.firstSeen ? new Date(a.firstSeen).getTime() : Infinity;
                const bFirst = b.firstSeen ? new Date(b.firstSeen).getTime() : Infinity;
                if (Number.isFinite(aFirst) && Number.isFinite(bFirst) && aFirst !== bFirst) {
                  return aFirst - bFirst;
                }
              }
              if (item.alertType === "sub_zero_cash_dip") {
                const aSeen = a.lastSeen ? Date.parse(String(a.lastSeen)) : 0;
                const bSeen = b.lastSeen ? Date.parse(String(b.lastSeen)) : 0;
                if (Number.isFinite(aSeen) && Number.isFinite(bSeen) && aSeen !== bSeen) {
                  return bSeen - aSeen;
                }
              }
              return (b.rowIndex || 0) - (a.rowIndex || 0);
            });

            let exRow = candidateMatches[0] || null;
            const exClaimKey = getMemoryClaimKey(exRow);
            if (exClaimKey) claimedMemoryRowIndices.add(exClaimKey);
            const detectedAtIso = new Date().toISOString();

            // If there are duplicate rows and the winning row is handled or active, suppress any duplicate cached/pending rows so they don't appear in PMA or revive
            if (candidateMatches.length > 1 && exRow && (exRow.status === "accepted" || exRow.status === "ignored" || exRow.status === "task" || exRow.status === "cached" || exRow.status === "pending_automation")) {
              for (const dup of candidateMatches.slice(1)) {
                const dupClaimKey = getMemoryClaimKey(dup);
                if (dupClaimKey) claimedMemoryRowIndices.add(dupClaimKey);
                if (dup.status === "cached" || dup.status === "pending_automation") {
                  try {
                    await updateAlertMemoryRow(sheets, acIdSweep, dup.rowIndex, {
                      ...dup,
                      status: "superseded",
                      lastRechecked: detectedAtIso
                    }, { skipPulseAlertsMirror: true });
                    dup.status = "superseded";
                    console.log(`  🧹 SUPPRESSED duplicate cached row ${dup.rowIndex} for ${item.clientName} (authoritative row is ${exRow.rowIndex} ${exRow.status})`);
                  } catch (e) { }
                }
              }
            }

            const { _fingerprint, _legacyFingerprint, _matchedLegacyFingerprints, ...alertForSnapshot } = alert;
            alertForSnapshot.detectedAt = detectedAtIso;
            if (item.category === "discrepancy") {
              alertForSnapshot.flagType = item.alertType;
              alertForSnapshot.alertType = item.alertType;
            }

            if (exRow) {
              // Case 1: Auto-resolved Task that returned
              if (exRow.status === "task_resolved") {
                let snap = {};
                try { snap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                if (snap.autoResolvedReason) {
                  delete snap.resolvedAt;
                  delete snap.autoResolvedReason;
                  const furtherNotes = Array.isArray(snap.furtherNotes) ? snap.furtherNotes : [];
                  furtherNotes.push({
                    timestamp: detectedAtIso,
                    text: "[Auto-reopened] Underlying alert condition detected again.",
                    system: true,
                  });
                  snap.furtherNotes = furtherNotes;
                  snap.detectedAt = detectedAtIso;

                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    status: "task",
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(snap)
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = "task";
                  exRow.fingerprintHash = alert._fingerprint;
                  await redisClient.del("triage_tasks_cache").catch(() => { });
                  flagsRaised++;
                  console.log(`  🔄 REVIVED auto-resolved task for ${item.clientName}: ${summary}`);
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "task_reopened" });
                  continue;
                } else {
                  // Only write when migrating a changed fingerprint hash; never bump lastSeen on routine sweeps.
                  if (alert._fingerprint && exRow.fingerprintHash !== alert._fingerprint) {
                    let mergedSnap = {};
                    try { mergedSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                    if (!mergedSnap.actionedAt && !mergedSnap.resolvedAt && exRow.lastSeen) {
                      mergedSnap.resolvedAt = exRow.lastSeen;
                    }
                    // Preserve manually resolved task status & metadata (taskKey, resolvedAt, taskNotes, etc.)
                    await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                      ...exRow,
                      _previousFingerprintHash: exRow.fingerprintHash,
                      fingerprintHash: alert._fingerprint,
                      status: "task_resolved",
                      lastRechecked: detectedAtIso,
                      dataSnapshot: JSON.stringify(mergedSnap),
                      preserveLastSeen: true,
                    }, { skipPulseAlertsMirror: true });
                    exRow.fingerprintHash = alert._fingerprint;
                    exRow.dataSnapshot = JSON.stringify(mergedSnap);
                    exRow.lastRechecked = detectedAtIso;
                  }
                  continue;
                }
              }

              // Case 2: Auto-resolved regular alert that returned (never revive alerts that have an ignore reason)
              if ((exRow.status === "auto_resolved" || exRow.status === "superseded") && !exRow.ignoreReason) {
                const clientMeta = clientMetaMap.get(item.clientName);
                const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);
                let prevSnapForNotes = {};
                try { prevSnapForNotes = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
                const revivedSnapshot = { ...alertForSnapshot };
                if (Array.isArray(prevSnapForNotes.furtherNotes) && prevSnapForNotes.furtherNotes.length > 0) {
                  revivedSnapshot.furtherNotes = prevSnapForNotes.furtherNotes;
                }
                if (prevSnapForNotes.taskNote && !/^Snoozed\s*\(/i.test(String(prevSnapForNotes.taskNote))) {
                  revivedSnapshot.taskNote = prevSnapForNotes.taskNote;
                }

                await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                  ...exRow,
                  _previousFingerprintHash: exRow.fingerprintHash,
                  fingerprintHash: alert._fingerprint,
                  status: newStatus,
                  alertSummary: summary,
                  lastRechecked: detectedAtIso,
                  dataSnapshot: JSON.stringify(revivedSnapshot)
                }, { skipPulseAlertsMirror: true });
                exRow.status = newStatus;
                exRow.fingerprintHash = alert._fingerprint;

                if (newStatus === "pending_automation") {
                  alertsDelayed++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "delayed" });
                } else {
                  flagsRaised++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "revived" });
                }
                console.log(`  🔄 REVIVED auto-resolved alert for ${item.clientName} (${item.alertType}): ${alert._fingerprint} -> ${newStatus}`);
                continue;
              }

              // Case 3: Previously ignored or accepted (including any alert that has an ignore reason)
              if (exRow.status === "ignored" || exRow.status === "accepted" || exRow.ignoreReason) {
                let oldSnap = {};
                try { oldSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }

                // Determine whether the underlying situation has genuinely changed since acknowledgment:
                let situationChanged = false;
                let revivalChanges = [];
                const isLegacyMatch = exRow.fingerprintHash !== alert._fingerprint && exRow.fingerprintHash === alert._legacyFingerprint;

                // 1. autolog_error: newer timestamp or higher occurrence count (or unverified legacy snapshot)
                if (item.alertType === "autolog_error") {
                  if (isLegacyMatch && !oldSnap.timestamp && !oldSnap.occurrenceCount) {
                    situationChanged = true;
                  } else {
                    const hasNewTimestamp = isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp);
                    const hasMoreOccurrences = alert.occurrenceCount && oldSnap.occurrenceCount && Number(alert.occurrenceCount) > Number(oldSnap.occurrenceCount);
                    if (hasNewTimestamp || hasMoreOccurrences) situationChanged = true;
                  }
                }
                // 2. infinite_loop: newer oscillation timestamp or higher count (or unverified legacy snapshot)
                else if (item.alertType === "infinite_loop") {
                  if (isLegacyMatch && !oldSnap.timestamp && !oldSnap.occurrenceCount) {
                    situationChanged = true;
                  } else {
                    if (isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp)) situationChanged = true;
                    if (alert.occurrenceCount && oldSnap.occurrenceCount && Number(alert.occurrenceCount) > Number(oldSnap.occurrenceCount)) situationChanged = true;
                  }
                }
                // 3. Informational alerts: new AutoLog entry timestamp (or unverified legacy snapshot)
                else if (item.category === "info") {
                  if (isLegacyMatch && !oldSnap.timestamp) {
                    situationChanged = true;
                  } else {
                    if (isAutoLogTimestampNewer_(alert.timestamp, oldSnap.timestamp)) situationChanged = true;
                  }
                }
                // 4. Proactive state alerts: key figures changed compared to handled snapshot (both accepted and ignored)
                else if (item.category === "proactive" && (exRow.status === "accepted" || exRow.status === "ignored")) {
                  const evalRes = evaluateProactiveAcceptedSituationChange_(alert, oldSnap, { isLegacyMatch });
                  situationChanged = evalRes.situationChanged;
                  revivalChanges = evalRes.changes;
                }

                // 5. Ignored alerts with an expired reviewAfterDate resurface automatically
                const reviewAfterYmd = String(oldSnap?.reviewAfterDate || "").trim().slice(0, 10);
                const todayYmd = String(detectedAtIso || "").slice(0, 10);
                let revivedByReviewDate = false;
                if (
                  !situationChanged &&
                  (exRow.status === "ignored" || exRow.ignoreReason) &&
                  /^\d{4}-\d{2}-\d{2}$/.test(reviewAfterYmd) &&
                  /^\d{4}-\d{2}-\d{2}$/.test(todayYmd) &&
                  reviewAfterYmd <= todayYmd
                ) {
                  situationChanged = true;
                  revivedByReviewDate = true;
                  revivalChanges = [`ignore review date reached (${reviewAfterYmd})`];
                }

                if (situationChanged) {
                  const clientMeta = clientMetaMap.get(item.clientName);
                  const newStatus = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);
                  const prevIgnore = await findPreviousIgnoreReason(memoryRows, withItemAlertContext_(alert));
                  const ignoreChangeReason = revivedByReviewDate
                    ? `ignore review date reached (${reviewAfterYmd})`
                    : (revivalChanges.length > 0 ? revivalChanges.join("; ") : "underlying data updated");
                  alertForSnapshot.previousIgnoreReason = prevIgnore
                    ? { ...prevIgnore, ...(revivedByReviewDate ? { changeReason: ignoreChangeReason } : {}) }
                    : (exRow.ignoreReason ? { ignoreReason: exRow.ignoreReason, changeReason: ignoreChangeReason } : null);
                  if (revivedByReviewDate) {
                    delete alertForSnapshot.reviewAfterDate;
                  }
                  if (item.category === "proactive" && exRow.status === "accepted") {
                    const prevAckAt = oldSnap.actionedAt || oldSnap.resolvedAt || exRow.lastSeen || "";
                    const prevAckBy = oldSnap.actionedByName || oldSnap.actionedByEmail || "";
                    const rawReason = revivalChanges.length > 0 ? revivalChanges.join("; ") : "Underlying figures changed";
                    const changeReason = rawReason.charAt(0).toUpperCase() + rawReason.slice(1);
                    alertForSnapshot.previousAckInfo = {
                      acknowledgedAt: prevAckAt,
                      acknowledgedBy: prevAckBy,
                      changeReason,
                    };
                  }
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    status: newStatus,
                    ignoreReason: "",
                    alertSummary: summary,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(alertForSnapshot)
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = newStatus;
                  exRow.ignoreReason = "";
                  exRow.fingerprintHash = alert._fingerprint;
                  flagsRaised++;
                  raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "revived" });
                  console.log(`  🔄 REVIVED accepted alert for ${item.clientName} (${item.alertType}) due to changed or unverified situation: ${alert._fingerprint} -> ${newStatus}`);
                  continue;
                }

                if (exRow.fingerprintHash !== alert._fingerprint) {
                  let mergedSnap = { ...alertForSnapshot };
                  try {
                    const existingSnap = JSON.parse(exRow.dataSnapshot || "{}");
                    mergedSnap = {
                      ...existingSnap,
                      ...alertForSnapshot,
                      ...(existingSnap.detectedAt ? { detectedAt: existingSnap.detectedAt } : {}),
                      ...(existingSnap.actionedAt ? { actionedAt: existingSnap.actionedAt } : {}),
                      ...(existingSnap.resolvedAt ? { resolvedAt: existingSnap.resolvedAt } : {}),
                      ...(existingSnap.actionedByEmail ? { actionedByEmail: existingSnap.actionedByEmail } : {}),
                      ...(existingSnap.actionedByName ? { actionedByName: existingSnap.actionedByName } : {}),
                      ...(existingSnap.actionKind ? { actionKind: existingSnap.actionKind } : {}),
                      ...(existingSnap.actionTaken ? { actionTaken: existingSnap.actionTaken } : {}),
                      ...(existingSnap.ignoredAt ? { ignoredAt: existingSnap.ignoredAt } : {}),
                      ...(existingSnap.ignoredByEmail ? { ignoredByEmail: existingSnap.ignoredByEmail } : {}),
                      ...(existingSnap.ignoredByName ? { ignoredByName: existingSnap.ignoredByName } : {}),
                      ...(existingSnap.reviewAfterDate ? { reviewAfterDate: existingSnap.reviewAfterDate } : {}),
                      ...(Array.isArray(existingSnap.furtherNotes) && existingSnap.furtherNotes.length > 0 ? { furtherNotes: existingSnap.furtherNotes } : {}),
                      ...(existingSnap.taskNote ? { taskNote: existingSnap.taskNote } : {}),
                    };
                    if (item.alertType === "sub_zero_cash_dip") {
                      for (const baseKey of ["worstBalance", "dipsEvenWithPipeline", "firstDipYm"]) {
                        if (existingSnap[baseKey] !== undefined) {
                          mergedSnap[baseKey] = existingSnap[baseKey];
                        }
                      }
                      if (existingSnap.metadata && typeof existingSnap.metadata === "object") {
                        mergedSnap.metadata = {
                          ...(mergedSnap.metadata && typeof mergedSnap.metadata === "object" ? mergedSnap.metadata : {}),
                          ...(existingSnap.metadata.worstBalance !== undefined ? { worstBalance: existingSnap.metadata.worstBalance } : {}),
                          ...(existingSnap.metadata.dipsEvenWithPipeline !== undefined ? { dipsEvenWithPipeline: existingSnap.metadata.dipsEvenWithPipeline } : {}),
                          ...(existingSnap.metadata.firstDipYm !== undefined ? { firstDipYm: existingSnap.metadata.firstDipYm } : {}),
                        };
                      }
                    }
                    if (exRow.status === "accepted" && !mergedSnap.actionedAt && !mergedSnap.resolvedAt && exRow.lastSeen) {
                      mergedSnap.actionedAt = exRow.lastSeen;
                    }
                    if (exRow.status === "ignored" && !mergedSnap.ignoredAt && exRow.lastSeen) {
                      mergedSnap.ignoredAt = exRow.lastSeen;
                    }
                  } catch (e) { }
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    fingerprintHash: alert._fingerprint,
                    lastRechecked: detectedAtIso,
                    dataSnapshot: JSON.stringify(mergedSnap),
                    preserveLastSeen: true,
                  }, { skipPulseAlertsMirror: true });
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.dataSnapshot = JSON.stringify(mergedSnap);
                  console.log(`  🏷️ Migrated ${exRow.status} alert hash for ${item.clientName}: ${alert._fingerprint}`);
                }
                continue;
              }

              // Case 4: Already active (cached, task/snoozed, pending_automation)
              let oldSnap = {};
              try { oldSnap = JSON.parse(exRow.dataSnapshot || "{}"); } catch (e) { }
              const preservedDetectedAt = oldSnap.detectedAt || detectedAtIso;
              const snapshotToSave = { ...alertForSnapshot, detectedAt: preservedDetectedAt };
              if (oldSnap._pipelineChecked) snapshotToSave._pipelineChecked = true;
              if (Array.isArray(oldSnap.furtherNotes) && oldSnap.furtherNotes.length > 0) {
                snapshotToSave.furtherNotes = oldSnap.furtherNotes;
              }
              if (oldSnap.taskNote && !/^Snoozed\s*\(/i.test(String(oldSnap.taskNote))) {
                snapshotToSave.taskNote = oldSnap.taskNote;
              }
              if (oldSnap.previousAckInfo && !snapshotToSave.previousAckInfo) {
                snapshotToSave.previousAckInfo = oldSnap.previousAckInfo;
              }
              if (oldSnap.previousIgnoreReason && !snapshotToSave.previousIgnoreReason) {
                snapshotToSave.previousIgnoreReason = oldSnap.previousIgnoreReason;
              }
              let staleIgnoredForActive = [];
              if (item.category === "discrepancy") {
                staleIgnoredForActive = findStaleIgnoredForAlert_(alert);
                if (staleIgnoredForActive.length > 0 && !snapshotToSave.previousIgnoreReason) {
                  const recoveredIgnore = await findPreviousIgnoreReason(memoryRows, withItemAlertContext_(alert));
                  if (recoveredIgnore) {
                    snapshotToSave.previousIgnoreReason = recoveredIgnore;
                  }
                }
              }

              // Check if a snoozed alert ("task") has reached its snooze expiry time (or has no snooze date)
              let nextStatus = exRow.status;
              let preserveHandled = true;
              if (exRow.status === "task") {
                const snoozeMs = oldSnap.snoozedUntil ? Date.parse(oldSnap.snoozedUntil) : NaN;
                const isExpiredSnooze = !oldSnap.snoozedUntil || (Number.isFinite(snoozeMs) && snoozeMs <= Date.now());
                if (isExpiredSnooze) {
                  nextStatus = "cached";
                  preserveHandled = false;
                  const notesArr = Array.isArray(snapshotToSave.furtherNotes) ? [...snapshotToSave.furtherNotes] : [];
                  notesArr.push({
                    timestamp: detectedAtIso,
                    text: "Snooze expired — returned to active alerts.",
                    system: true,
                  });
                  snapshotToSave.furtherNotes = notesArr;
                }
              }

              let newSnapshotStr;
              if (exRow.status === "task" && nextStatus === "task") {
                newSnapshotStr = JSON.stringify({ ...oldSnap, ...snapshotToSave });
              } else {
                newSnapshotStr = JSON.stringify(snapshotToSave);
              }

              const hashNeedsMigration = exRow.fingerprintHash !== alert._fingerprint;
              const typeNeedsMigration = exRow.alertType !== item.alertType;
              const statusNeedsWake = nextStatus !== exRow.status;
              const isStaleSummaryChanged =
                (item.alertType === "invoiceStaleUnsentChanges" || item.alertType === "expenseUnreconGaps") &&
                exRow.alertSummary !== summary;
              if (statusNeedsWake || exRow.dataSnapshot !== newSnapshotStr || exRow.alertSummary !== summary || hashNeedsMigration || typeNeedsMigration) {
                try {
                  await updateAlertMemoryRow(sheets, acIdSweep, exRow.rowIndex, {
                    ...exRow,
                    _previousFingerprintHash: exRow.fingerprintHash,
                    alertType: item.alertType,
                    fingerprintHash: alert._fingerprint,
                    alertSummary: summary,
                    status: nextStatus,
                    ...(isStaleSummaryChanged ? { cachedOptionsJSON: "" } : {}),
                    dataSnapshot: newSnapshotStr,
                    lastRechecked: detectedAtIso,
                    preserveHandledStatus: preserveHandled,
                  }, { skipPulseAlertsMirror: true });
                  exRow.status = nextStatus;
                  exRow.alertType = item.alertType;
                  exRow.fingerprintHash = alert._fingerprint;
                  exRow.alertSummary = summary;
                  if (isStaleSummaryChanged) exRow.cachedOptionsJSON = "";
                  exRow.dataSnapshot = newSnapshotStr;
                  if (statusNeedsWake) {
                    alertsWoken++;
                    await redisClient.del("triage_tasks_cache").catch(() => { });
                    raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "snooze_expired" });
                    console.log(`  ⏰ Snooze expired — woke alert for ${item.clientName}: ${exRow.fingerprintHash}`);
                  } else {
                    console.log(`  🔄 Updated active alert for ${item.clientName}: ${exRow.fingerprintHash}`);
                  }
                } catch (e) {
                  console.log(`  ⚠️ Failed to update snapshot: ${e.message}`);
                }
              }
              if (staleIgnoredForActive.length > 0) {
                await supersedeMatchingIgnoredRows_(alert, detectedAtIso, staleIgnoredForActive);
              }
              continue;
            }

            // Case 5: Brand new alert — stage for batched insert within this item while preserving intra-batch dedup
            const clientMeta = clientMetaMap.get(item.clientName);
            const status = evaluateAutomationStatus_(item.alertType, item.category, clientMeta, new Date(detectedAtIso).getTime(), null);

            const prevIgnore = await findPreviousIgnoreReason(memoryRows, withItemAlertContext_(alert));
            if (prevIgnore) {
              alertForSnapshot.previousIgnoreReason = prevIgnore;
            }

            const newRow = {
              fingerprintHash: alert._fingerprint,
              alertType: item.alertType,
              clientName: item.clientName,
              alertSummary: summary,
              cachedOptionsJSON: "",
              status: status,
              category: item.category || "discrepancy",
              dataSnapshot: JSON.stringify(alertForSnapshot),
            };
            // Reserve fingerprint in memoryRows & claimedMemoryRowIndices immediately for intra-item dedup
            memoryRows.push(newRow);
            const stagedClaimKey = getMemoryClaimKey(newRow);
            if (stagedClaimKey) claimedMemoryRowIndices.add(stagedClaimKey);
            stagedNewAlerts.push({ alert, status, newRow, detectedAtIso });
          } catch (memErr) {
            console.log(`  ⚠️ Could not process AlertMemory row for ${item.clientName}/${item.alertType}: ${memErr.message}`);
          }
        }

        if (stagedNewAlerts.length > 0) {
          let persistedRows = [];
          try {
            persistedRows = stagedNewAlerts.length === 1
              ? [await appendAlertMemoryRow(sheets, acIdSweep, stagedNewAlerts[0].newRow, { skipPulseAlertsMirror: true })]
              : await appendAlertMemoryRowsBatch(
                sheets,
                acIdSweep,
                stagedNewAlerts.map((s) => s.newRow),
                { skipPulseAlertsMirror: true }
              );
          } catch (batchErr) {
            console.log(`  ⚠️ Could not batch append AlertMemory rows for ${item.clientName}/${item.alertType}: ${batchErr.message}`);
            for (const staged of stagedNewAlerts) {
              try {
                const one = await appendAlertMemoryRow(sheets, acIdSweep, staged.newRow, { skipPulseAlertsMirror: true });
                if (one) persistedRows.push(one);
              } catch (oneErr) {
                console.log(`  ⚠️ Could not process AlertMemory row for ${item.clientName}/${item.alertType}: ${oneErr.message}`);
              }
            }
          }

          const persistedByHash = new Map();
          for (const pr of persistedRows) {
            if (pr?.fingerprintHash) persistedByHash.set(pr.fingerprintHash, pr);
          }

          for (const staged of stagedNewAlerts) {
            const { alert, status, newRow, detectedAtIso } = staged;
            const appendedRow = persistedByHash.get(alert._fingerprint) || null;
            if (!appendedRow) {
              // Remove placeholder staged entry if persistence failed
              const idx = memoryRows.indexOf(newRow);
              if (idx !== -1) memoryRows.splice(idx, 1);
              continue;
            }
            const idx = memoryRows.indexOf(newRow);
            if (idx !== -1) memoryRows[idx] = appendedRow;
            const appendedClaimKey = getMemoryClaimKey(appendedRow);
            if (appendedClaimKey) claimedMemoryRowIndices.add(appendedClaimKey);

            if (appendedRow?.status && appendedRow.status !== status && (appendedRow.status === "accepted" || appendedRow.status === "ignored" || appendedRow.status === "task")) {
              console.log(`  🛡️ Skipped raising ${item.clientName} / ${item.alertType} (${alert._fingerprint}) — already handled (${appendedRow.status})`);
              continue;
            }

            // Transition any superseded ignored rows for the exact same entity to "superseded"
            // so stale ignored Draft rows do not linger alongside the newly raised alert.
            await supersedeMatchingIgnoredRows_(alert, detectedAtIso);

            flagsRaised++;
            if (status === "pending_automation") {
              console.log(`  💤 Alert ${alert._fingerprint} is pending automation run`);
              alertsDelayed++;
              raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "delayed" });
            } else {
              raisedDetail.push({ clientName: item.clientName, flagKey: item.alertType, status: "raised" });
            }
            console.log(`  ✅ NEW alert for ${item.clientName} / ${item.alertType}: ${alert._fingerprint}`);
          }
        }
      }

      // Parallel shadow/relational reconciliation into public.pulse_alerts (pre-0061 safe, non-throwing)
      try {
        const sbAlerts = getSupabaseAdmin();
        if (sbAlerts) {
          const [{ checkPulseAlertsSchemaStatus }, { getClientAlertsExecMode, reconcileClientPulseAlerts }] = await Promise.all([
            import("./pulseAlertsSchemaStatus.js"),
            import("./relationalAlertsService.js"),
          ]);
          const alertsSchema = await checkPulseAlertsSchemaStatus(sbAlerts);
          if (alertsSchema.alertsTableReady) {
            const itemsByClient = new Map();
            for (const swItem of sweepItems) {
              const cn = String(swItem?.clientName || "").trim();
              if (!cn) continue;
              if (!itemsByClient.has(cn)) itemsByClient.set(cn, []);
              itemsByClient.get(cn).push(swItem);
            }
            for (const cl of clientChunk) {
              if (!isSingleClientSweep) {
                await yieldIfInteractiveTrafficActive_();
              }
              if (!cl || cl._sweepFetchFailed || cl.setupMode) continue;
              const clItems = itemsByClient.get(cl.clientName) || [];
              if (clItems.length === 0 && cl._hasActiveCrm) continue;
              const sbCtxCl = cl._sbCtx || await resolveSupabaseSheetContext({
                clientName: cl.clientName,
                spreadsheetId: cl.masterSheetId,
              }).catch(() => null);
              if (!sbCtxCl?.clientId) continue;
              const mode = getClientAlertsExecMode(sbCtxCl);
              if (mode === "legacy") continue;
              try {
                const targetClName = sbCtxCl.clientName || cl.clientName;
                const legacyCachedFingerprints = new Set();
                const legacyPendingFingerprints = new Set();
                for (const mRow of memoryRows || []) {
                  if (
                    mRow &&
                    (mRow.clientName === targetClName || mRow.clientName === cl.clientName) &&
                    mRow.fingerprintHash
                  ) {
                    const fpClean = String(mRow.fingerprintHash).trim();
                    if (mRow.status === "cached") {
                      legacyCachedFingerprints.add(fpClean);
                    } else if (mRow.status === "pending_automation") {
                      legacyPendingFingerprints.add(fpClean);
                    }
                  }
                }
                await reconcileClientPulseAlerts(sbAlerts, {
                  clientId: sbCtxCl.clientId,
                  clientName: targetClName,
                  sweepItems: clItems,
                  hasActiveCrm: Boolean(cl._hasActiveCrm),
                  clientMeta: clientMetaMap.get(cl.clientName) || null,
                  legacyCachedFingerprints,
                  legacyPendingFingerprints,
                  includeUncappedAdditions: clItems.some((it) => it?.alertType === "salary_forecast_in_actual_month"),
                  preloadedBundle: cl._relProactiveBundle || null,
                });
              } catch (clShadowErr) {
                console.warn(`  ⚠️ [pulse_alerts shadow reconcile: ${cl.clientName}] warning:`, clShadowErr?.message || clShadowErr);
                await import("./alertsParityWatchdogService.js")
                  .then(({ notifyShadowAlertsRuntimeError }) =>
                    notifyShadowAlertsRuntimeError({
                      clientName: sbCtxCl.clientName || cl.clientName,
                      source: "triage_sweep_reconcile",
                      errorMessage: clShadowErr?.message || String(clShadowErr),
                    })
                  )
                  .catch(() => {});
              }
            }
          }
        }
      } catch (shadowAlertErr) {
        console.warn("  ⚠️ [pulse_alerts shadow reconcile] warning:", shadowAlertErr?.message || shadowAlertErr);
      }
    }

    const cumulativeErrors = priorErrors + errors;
    const cumulativeChecked = priorClientsChecked + clientsChecked;

    if (isSingleClientSweep) {
      console.log(`run_flag_sweep: single-client refresh complete for ${targetClientName || targetClientId} (${clientsChecked} checked, ${flagsRaised} flags raised, ${errors} errors)`);
    } else if (hasMore) {
      await writeSweepRunProgress_(acIdSweep, {
        startedAt: sweepStart,
        nextIdx,
        clientsChecked: cumulativeChecked,
        errors: cumulativeErrors,
        errorDetails: sweepErrorDetails.slice(0, 15),
      });
    } else {
      try {
        if (!isForced && cumulativeErrors === 0) {
          if (actionableDue) await markCategoryChecked_(sheets, acIdSweep, "actionable", schedule);
          if (infoDue) await markCategoryChecked_(sheets, acIdSweep, "info", schedule);
          if (proactiveDue) await markCategoryChecked_(sheets, acIdSweep, "proactive", schedule);
        } else if (!isForced && cumulativeErrors > 0) {
          console.warn(`  ⚠️ Skipping SweepSchedule timestamp advance because ${cumulativeErrors} client error(s) occurred.`);
        }
      } catch (scheduleErr) {
        console.log(`  ⚠️ Could not update SweepSchedule: ${scheduleErr.message}`);
      }
      await clearSweepRunProgress_(acIdSweep);
      await recordSweepRunTelemetry({
        startedAt: sweepStart,
        completedFullSweep: true,
        clientsChecked: cumulativeChecked,
        expectedClients: activeLiveClientCount,
        errorsCount: cumulativeErrors,
        errorDetails: sweepErrorDetails,
        categoriesRun: categoriesRunStr,
      });
      try {
        await ensureRedisConnected(400).catch(() => { });
        const burnInLastIso = redisClient?.isOpen
          ? await redisClient.get("pulse:cron:alerts_burnin_last").catch(() => null)
          : null;
        const burnInRecent =
          burnInLastIso &&
          Number.isFinite(Date.parse(burnInLastIso)) &&
          Date.now() - Date.parse(burnInLastIso) < 25 * 60 * 1000;
        if (burnInRecent && flagsRaised === 0) {
          console.log("  ⏭️ [post-sweep alerts parity] skipping redundant burn-in (ran <25m ago and 0 flags raised).");
        } else {
          const { collectAndPersistAlertsBurnInTelemetry } = await import("./alertsParityWatchdogService.js");
          const burnInRes = /** @type {any} */ (
            await collectAndPersistAlertsBurnInTelemetry({ triggerSource: "post_sweep" })
          );
          if (redisClient?.isOpen && !burnInRes?.skipped) {
            await redisClient.set("pulse:cron:alerts_burnin_last", new Date().toISOString(), { EX: 1800 }).catch(() => { });
          }
        }
      } catch (apErr) {
        console.warn("  ⚠️ [post-sweep alerts parity] warning:", apErr?.message || apErr);
      }
    }

    const elapsedS = Math.round((Date.now() - sweepStart) / 1000);
    console.log(`run_flag_sweep chunk complete in ${elapsedS}s: ${clientsChecked} clients checked, ${flagsRaised} flags raised, ${errors} errors, delayed: ${alertsDelayed}, woken: ${alertsWoken}, hasMore: ${hasMore}`);
    await logFlagSweepRun(sheets, acIdSweep, { clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds: elapsedS, raisedDetail, isContinuation: startIdx > 0, categoriesRun: categoriesRunStr });

    if (req.body?.chain) {
      const effectiveBaseUrl = getBaseUrlFromReq(req);
      const effectiveBypass = String(
        req.body?.bypassToken || req.headers["x-vercel-protection-bypass"] || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
      ).trim();

      if (hasMore) {
        const nextBatchNum = Math.floor(nextIdx / CHUNK_SIZE) + 1;
        await setTriageRefreshStatus({
          status: "running",
          step: "sweep",
          progress: `Scanning clients (batch ${nextBatchNum})...`,
          updatedAt: Date.now(),
        }).catch(() => { });

        const lambdaElapsedMs = Date.now() - lambdaStartMs;
        const nextSweepPayload = {
          action: "run_flag_sweep",
          secret: incomingSweepSecret,
          automationCommanderSheetId: acIdSweep,
          startIdx: nextIdx,
          chunkSize: CHUNK_SIZE,
          forceProactive: Boolean(req.body?.forceProactive),
          forceAll: Boolean(req.body?.forceAll),
          actionableDue,
          infoDue,
          proactiveDue,
          chain: true,
          bypassToken: effectiveBypass,
          priorErrors: cumulativeErrors,
          priorClientsChecked: cumulativeChecked,
          priorErrorDetails: sweepErrorDetails.slice(0, 15),
        };

        const currentRssBytes = process.memoryUsage().rss;
        const currentRssMb = Math.round(currentRssBytes / (1024 * 1024));
        if (lambdaElapsedMs < IN_LAMBDA_SWEEP_BUDGET_MS && currentRssBytes < IN_LAMBDA_MAX_RSS_BYTES) {
          console.log(`🔗 [Triage Chain] Sweep chunk finished (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Continuing batch ${nextBatchNum} at index ${nextIdx} in-process...`);
          const nextRes = await invokeInProcessHandler_(handleRunFlagSweep, sheets, {
            ...nextSweepPayload,
            _lambdaStartMs: lambdaStartMs,
          }, sweepShared);
          if (!nextRes.data?.success) {
            return res.status(nextRes.statusCode || 500).json(nextRes.data || { success: false, error: `Sweep continuation failed at index ${nextIdx}` });
          }
        } else {
          console.log(`🔗 [Triage Chain] Sweep chunk finished (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Chaining via HTTP to batch ${nextBatchNum} at index ${nextIdx}...`);
          const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, nextSweepPayload, effectiveBypass);
          const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
          if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
            if (dispatchOutcome.status === 508 && lambdaElapsedMs < IN_LAMBDA_FALLBACK_MAX_MS) {
              console.warn(`⚠️ [Triage Chain] Batch ${nextBatchNum} hit HTTP 508 hop limit (${Math.round(lambdaElapsedMs / 1000)}s elapsed); continuing in-process...`);
              const nextRes = await invokeInProcessHandler_(handleRunFlagSweep, sheets, {
                ...nextSweepPayload,
                _lambdaStartMs: lambdaStartMs,
              }, sweepShared);
              if (!nextRes.data?.success) {
                return res.status(nextRes.statusCode || 500).json(nextRes.data || { success: false, error: `Sweep continuation failed at index ${nextIdx}` });
              }
            } else {
              const msg = `Failed to dispatch sweep batch ${nextBatchNum} (HTTP ${dispatchOutcome.status || "network"}): ${dispatchOutcome.error || "Unknown error"}`;
              await setTriageRefreshStatus({
                status: "error",
                error: msg,
                completedAt: Date.now(),
                updatedAt: Date.now(),
              }, 300).catch(() => { });
              return res.status(502).json({ success: false, error: msg });
            }
          }
        }
      } else {
        const lambdaElapsedMs = Date.now() - lambdaStartMs;
        const currentRssBytes = process.memoryUsage().rss;
        const currentRssMb = Math.round(currentRssBytes / (1024 * 1024));
        if (lambdaElapsedMs < IN_LAMBDA_BUILD_HANDOFF_BUDGET_MS && currentRssBytes < IN_LAMBDA_MAX_RSS_BYTES) {
          console.log(`🔗 [Triage Chain] Sweep complete across all clients (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Running Step 2 (build cached alert options) in-process...`);
          await setTriageRefreshStatus({
            status: "running",
            step: "build",
            progress: "Generating options (batch 1)...",
            updatedAt: Date.now(),
          }).catch(() => { });

          const remainingBuildMs = Math.max(45000, 210000 - lambdaElapsedMs);
          const buildRes = await invokeInProcessHandler_(handleBuildCachedAlertOptions, sheets, {
            action: "build_cached_alert_options",
            secret: incomingSweepSecret,
            automationCommanderSheetId: acIdSweep,
            chain: true,
            buildBatch: 1,
            bypassToken: effectiveBypass,
            maxDurationMs: remainingBuildMs,
          });
          if (!buildRes.data?.success) {
            console.error(`❌ [Triage Chain] In-process build_cached_alert_options failed: ${buildRes.data?.error || "unknown error"}`);
          }
        } else {
          console.log(`🔗 [Triage Chain] Sweep complete across all clients (${Math.round(lambdaElapsedMs / 1000)}s elapsed, rss=${currentRssMb}MB). Chaining to Step 2 (build cached alert options)...`);
          await setTriageRefreshStatus({
            status: "running",
            step: "build",
            progress: "Generating options (batch 1)...",
            updatedAt: Date.now(),
          }).catch(() => { });

          const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, {
            action: "build_cached_alert_options",
            secret: incomingSweepSecret,
            automationCommanderSheetId: acIdSweep,
            chain: true,
            buildBatch: 1,
            bypassToken: effectiveBypass,
          }, effectiveBypass);
          const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
          if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
            let buildRecovered = false;
            if (dispatchOutcome.status === 508 && lambdaElapsedMs < IN_LAMBDA_FALLBACK_MAX_MS) {
              console.warn(`⚠️ [Triage Chain] build_cached_alert_options hit HTTP 508 (${Math.round(lambdaElapsedMs / 1000)}s elapsed); running Step 2 in-process...`);
              const buildRes = await invokeInProcessHandler_(handleBuildCachedAlertOptions, sheets, {
                action: "build_cached_alert_options",
                secret: incomingSweepSecret,
                automationCommanderSheetId: acIdSweep,
                chain: true,
                buildBatch: 1,
                bypassToken: effectiveBypass,
                maxDurationMs: Math.max(30000, IN_LAMBDA_FALLBACK_MAX_MS - lambdaElapsedMs),
              }).catch(() => null);
              buildRecovered = Boolean(buildRes?.data?.success);
            }
            if (!buildRecovered) {
              console.warn(`⚠️ [Triage Chain] HTTP dispatch for build_cached_alert_options failed (${dispatchOutcome.status}); running store_precomputed in-process as fallback...`);
              await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
                action: "store_precomputed",
                secret: incomingSweepSecret,
                automationCommanderSheetId: acIdSweep,
                chain: true,
                computedAt: new Date().toISOString(),
              }).catch((storeErr) => {
                console.error("❌ [Triage Chain] Fallback store_precomputed failed:", storeErr.message);
              });
            }
          }
        }
      }
    }

    return res.status(200).json({ success: true, clientsChecked, flagsRaised, errors, alertsDelayed, alertsWoken, elapsedSeconds: elapsedS, raisedDetail, errorDetails: sweepErrorDetails.slice(0, 15), hasMore, nextIdx });
  } catch (err) {
    console.error("❌ run_flag_sweep error:", err);
    if (req.body?.chain) {
      console.error(`❌ [Triage Chain] Sweep chunk failed at index ${startIdx}:`, err.message);
      await setTriageRefreshStatus({
        status: "error",
        error: `Sweep failed at index ${startIdx}: ${err.message}`,
        completedAt: Date.now(),
        updatedAt: Date.now(),
      }, 300).catch(() => { });
    }
    const elapsedS = Math.round((Date.now() - sweepStart) / 1000);
    await clearSweepRunProgress_(acIdSweep);
    await recordSweepRunTelemetry({
      startedAt: sweepStart,
      completedFullSweep: false,
      clientsChecked: priorClientsChecked + (clientsChecked || 0),
      expectedClients: activeLiveClientCount,
      errorsCount: priorErrors + (errors || 0) + 1,
      errorDetails: [
        ...sweepErrorDetails,
        { clientName: `Batch ${startIdx}`, step: "sweep_fatal", error: String(err.message || "Sweep failed").slice(0, 200) },
      ].slice(0, 15),
      categoriesRun: categoriesRunStr || "",
    });
    await logFlagSweepRun(sheets, acIdSweep, { clientsChecked: clientsChecked || 0, flagsRaised: flagsRaised || 0, errors: (errors || 0) + 1, alertsDelayed: alertsDelayed || 0, alertsWoken: alertsWoken || 0, elapsedSeconds: elapsedS, raisedDetail: raisedDetail || [], isContinuation: startIdx > 0, categoriesRun: categoriesRunStr || "" }).catch(() => { });
    return res.status(500).json({ success: false, error: err.message });
  }
}

export function isCachedDiscrepancyRowPendingRebuild_(r) {
  if (!r || (r.status !== "cached" && r.status !== "pending_automation") || r.category !== "discrepancy") {
    return false;
  }
  if (Object.prototype.hasOwnProperty.call(AUTOLOG_TYPE_PATTERNS, r.alertType)) {
    return false;
  }
  if (!r.cachedOptionsJSON) return true;

  let parsed = null;
  try {
    parsed = JSON.parse(r.cachedOptionsJSON);
  } catch (e) {
    return true;
  }
  if (!Array.isArray(parsed)) return true;

  if (
    isMissingItemAlertForPipelineCheck_(r) &&
    hasPipelineOrEmptyMissingOptions_(parsed) &&
    !parsed.some((o) => o?.manualOutgoingsReview === true)
  ) {
    return true;
  }
  if (parsed.length > 0 && parsed.every(o => !o || !o.title)) {
    return true;
  }

  let snap = {};
  try {
    snap = JSON.parse(r.dataSnapshot || "{}");
  } catch (_) {
    snap = {};
  }

  const at = String(r.alertType || "");
  const isInv = at === "invoiceDashboardDiscr" || at === "invoice" || at.startsWith("invoice");
  const hasSnapFlags = Array.isArray(snap?.data?.flags);
  const isInvMismatch = isInv && hasSnapFlags && String(snap.data.flags[0] || "").trim() !== "1";
  const isDupInvoice = isInv && Boolean(
    snap?.isDuplicateInvoice ||
    String(snap?.data?.flags?.[4] || "").trim() === "1" ||
    (Array.isArray(snap?.spreadsheetItems) && snap.spreadsheetItems.length > 1)
  );
  const isCreditNote = isInv && (isCreditNoteAlert(snap) || /^credit note\b/i.test(String(r.alertSummary || "").trim()));
  const isCrmMismatch = (at.startsWith("crm") || at === "crm" || snap?.type === "crm") && snap?.subType === "field_mismatch";
  const isExp = at === "contractorsDashboardDiscr" || at === "passThroughDashboardDiscr" || at === "expenseDashboardDiscr" || at === "expense";
  const isExpMismatch = isExp && hasSnapFlags && String(snap.data.flags[0] || "").trim() !== "1";

  if (isInvMismatch && !isDupInvoice && (parsed.length < 2 || parsed.length > 3 || !parsed.some(o => o?.matchType === "ignore"))) {
    return true;
  }
  if (isInvMismatch && !isDupInvoice) {
    const isCachedAmtOption = parsed.some(o =>
      o?.matchType === "existing_job" &&
      Array.isArray(o.recommendedActions) &&
      o.recommendedActions.some(a => /\bwrite\s+[\d.,]+\s+to\s+(?:AP|AW|BD)\d+\b/i.test(String(a)))
    );
    if (isCachedAmtOption && !parsed.some(o => o?.revenueMatchChecked === true)) return true;

    const isCachedVatOption = parsed.some(o =>
      /\bvat\b/i.test(String(o?.title || "")) ||
      (Array.isArray(o?.recommendedActions) && o.recommendedActions.some(a => /\bwrite\s+(?:yes|no)\s+to\s+AI\d+\b/i.test(String(a))))
    );
    if (isCachedVatOption && !parsed.some(o => o?.vatScopeChecked === true)) return true;
  }
  if (isDupInvoice && (
    !parsed.some(o =>
      o?.matchType === "delete" ||
      o?.matchType === "delete_and_update" ||
      o?.rechargedFix === true ||
      String(o?.title || "").includes("Clear invoice") ||
      String(o?.title || "").includes("Clear credit note")
    ) ||
    !parsed.some(o => o?.matchType === "ignore")
  )) {
    return true;
  }
  if (isCrmMismatch && parsed.length !== 2 && parsed.length !== 3) return true;
  if (
    isExpMismatch &&
    !parsed.some((o) => o?.manualOutgoingsReview === true) &&
    (parsed.length === 0 || parsed.length > 2)
  ) return true;

  const isStale = parsed.some(opt => {
    const cachedStartDate = String(opt?.matchingDetails?.unmatchedJobSummary?.startDate ?? "").trim();
    if (/^\d{5}(?:\.\d+)?$/.test(cachedStartDate)) return true;
    const title = String(opt.title || "").toLowerCase();
    if (title.includes("no confident automatic match") || (title.includes("manual investigation") && (title.includes("no confident") || title.includes("automatic match")))) return true;
    if (isInv && opt.title && opt.title.includes("CREATE NEW")) return true;
    if (opt.title && (title.includes("321 - subcontractors") || (title.includes("outgoings vendor") && (/"\s*\d+\s*-/.test(title) || /outgoings vendor "[^"]*[\(\[]/i.test(opt.title))))) return true;
    if (r.alertType === "passThroughDashboardDiscr" && opt.matchType === "category") return true;
    if (opt.matchType === "existing_job" || opt.matchType === "job") {
      if (opt.jobRowsData && opt.jobRowsData.length > 0) {
        const r0 = opt.jobRowsData[0] || {};
        const hasRev = r0.revenue && String(r0.revenue).trim() !== "" && String(r0.revenue).trim() !== "0";
        const hasDates = Boolean(r0.startDate || r0.endDate);
        const hasType = Boolean(r0.projectRetainer);
        if (!hasRev && !hasDates && !hasType) return true;
      }
    }
    if (isCreditNote) {
      const cnText = `${opt.title || ""} ${opt.explanation || ""} ${opt.actionButtonText || ""}`;
      if (/£-\d/.test(cnText) || (!isInvMismatch && /\binvoice\b/i.test(cnText) && !/\bcredit note\b/i.test(cnText))) return true;
    }
    if (isInvMismatch && !isDupInvoice && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || String(opt.actionButtonText).includes("Mark as resolved") || opt.matchType === "info")) return true;
    if (isCrmMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
    if (isExpMismatch && (!opt.actionButtonText || String(opt.actionButtonText).includes("Mark as reviewed") || opt.matchType === "info")) return true;
    return false;
  });

  return isStale;
}

export async function handleBuildCachedAlertOptions(req, res, sheets) {
  const { secret: buildSecret, automationCommanderSheetId: acIdBuild } = req.body;
  const expectedCronSecret = (process.env.CRON_SECRET || "").trim();
  const incomingBuildSecret = String(
    buildSecret || req.headers?.authorization?.replace(/^Bearer\s+/i, "") || req.headers?.["x-cron-secret"] || ""
  ).trim();
  if (!expectedCronSecret || !incomingBuildSecret || !safeCompareSecret(incomingBuildSecret, expectedCronSecret)) {
    return res.status(401).json({ success: false, error: "Unauthorised" });
  }
  if (!acIdBuild) return res.status(400).json({ success: false, error: "Missing automationCommanderSheetId" });

  const execControls = await getGlobalExecutionControls({ bypassCache: true });
  if (!execControls.alertSweepsEnabled) {
    if (req.body?.chain) {
      await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
    }
    console.log("build_cached_alert_options: Skipping because global Alert sweeps toggle is off.");
    return res.status(200).json({
      success: true,
      skipped: true,
      pausedByGlobalControl: true,
      processed: 0,
      built: 0,
      notFound: 0,
      errors: 0,
      elapsedSeconds: "0.0",
      hasMore: false,
    });
  }

  const buildStart = Date.now();
  try {
    await ensureAlertMemoryTab(sheets, acIdBuild);
    const memoryRows = await queryAlertMemoryTargeted(sheets, acIdBuild, {
      statuses: ["cached", "pending_automation"],
    });

    const pending = memoryRows.filter(isCachedDiscrepancyRowPendingRebuild_);
    console.log(`build_cached_alert_options: ${pending.length} rows pending options`);

    const groups = new Map();
    for (const row of pending) {
      const key = `${row.clientName}::${row.alertType}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(row);
    }

    const { clientRows } = await readAutoUpdatesClientRows_(sheets, acIdBuild);
    const clientByName = new Map(clientRows.map(c => [c.clientName, c]));

    let built = 0, notFound = 0, errors = 0;
    let hasMore = false;
    let builtDetail = [];
    const gasLocksByClient = new Map();
    const sharedDataByClient = new Map();
    const TIME_LIMIT_MS = Math.max(30000, Number(req.body?.maxDurationMs) || 150000);
    let lastHeartbeatMs = Date.now();
    let groupIdx = 0;

    for (const [key, rows] of groups.entries()) {
      groupIdx++;
      if (Date.now() - buildStart > TIME_LIMIT_MS) {
        console.log(`  ⏳ Time limit reached (${Math.round((Date.now() - buildStart) / 1000)}s). Exiting cleanly to avoid 300s timeout.`);
        hasMore = true;
        break;
      }

      const [clientName, alertType] = key.split("::");
      if (req.body?.chain && Date.now() - lastHeartbeatMs > 10000) {
        lastHeartbeatMs = Date.now();
        await setTriageRefreshStatus({
          status: "running",
          step: "build",
          progress: `Generating options (${groupIdx}/${groups.size}: ${clientName})...`,
          updatedAt: lastHeartbeatMs,
        }).catch(() => { });
      }
      const client = clientByName.get(clientName);
      if (!client) {
        console.log(`  ⚠️ ${clientName}: not found in current client list - skipping ${rows.length} row(s)`);
        notFound += rows.length;
        continue;
      }

      try {
        let gasLocks = gasLocksByClient.get(clientName);
        if (!gasLocks) {
          gasLocks = await checkAllGASLocks(sheets, client.masterSheetId);
          gasLocksByClient.set(clientName, gasLocks);
        }
        const isInvType = alertType === "invoiceDashboardDiscr" || alertType === "invoice";
        const isExpType = alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || alertType === "expenseDashboardDiscr" || alertType === "expense";
        const isCrmType = ["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr", "crm"].includes(alertType);
        if ((isInvType && gasLocks.invoice?.locked) || (isExpType && gasLocks.expense?.locked) || (isCrmType && gasLocks.crm?.locked)) {
          console.log(`  ⏭ ${clientName}/${alertType}: automation lock active - deferring ${rows.length} row(s) without marking resolved`);
          errors += rows.length;
          continue;
        }

        let sharedData = sharedDataByClient.get(clientName);
        if (!sharedData) {
          console.log(`  📊 Fetching shared sheet data for ${clientName} to prevent 429 errors...`);
          sharedData = {};
          try {
            const optSbCtx = await resolveSupabaseSheetContext({
              clientName,
              spreadsheetId: client.clientSheetId || client.masterSheetId,
            }).catch(() => null);
            if (
              optSbCtx?.clientId &&
              (optSbCtx.phase9CalcMode === "pure_relational" ||
                (optSbCtx.clientMode === "supabase" &&
                  optSbCtx.jobsMode === "relational" &&
                  (optSbCtx.jobsReadMode === "relational" || optSbCtx.proactiveExecMode === "relational")))
            ) {
              const relJobsBundle = await preloadClientRelationalJobsBundle(optSbCtx, {
                includeConfirmed: true,
                includePipeline: true,
              });
              if (optSbCtx.stage1ReadMode === "pure_entity") {
                const { buildTypedJobReadRecordsFromBundle, buildCompatRowArrayFromTypedRecords } = await import("./relationalJobReadService.js");
                sharedData.confirmedDataWide = buildCompatRowArrayFromTypedRecords(
                  buildTypedJobReadRecordsFromBundle(relJobsBundle, "Confirmed", { maxColLimit: 107 })
                );
                sharedData.pipelineData = buildCompatRowArrayFromTypedRecords(
                  buildTypedJobReadRecordsFromBundle(relJobsBundle, "Pipeline", { maxColLimit: 107 })
                );
              } else {
                sharedData.confirmedDataWide = buildRelationalFormattedTabRowsFromBundle(relJobsBundle, "Confirmed")?.rows || [];
                sharedData.pipelineData = buildRelationalFormattedTabRowsFromBundle(relJobsBundle, "Pipeline")?.rows || [];
              }
              sharedData.relLookup = relJobsBundle?.relLookup || null;
              console.log(`  ⚡ Loaded formatted relational job options data for ${clientName}`);
            } else {
              const [confResp, pipeResp] = await Promise.all([
                withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: client.clientSheetId, range: "Confirmed!A1:CR5000", valueRenderOption: "FORMATTED_VALUE" })).catch(() => null),
                withRetry(() => sheets.spreadsheets.values.get({ spreadsheetId: client.clientSheetId, range: "Pipeline!A1:DD5000", valueRenderOption: "FORMATTED_VALUE" })).catch(() => null)
              ]);
              if (confResp) sharedData.confirmedDataWide = confResp.data.values || [];
              if (pipeResp) sharedData.pipelineData = pipeResp.data.values || [];
              console.log(`  ✓ Shared data loaded for ${clientName}`);
            }
          } catch (e) {
            console.log(`  ⚠️ Failed to fetch shared data for ${clientName}: ${e.message}`);
          }
          sharedDataByClient.set(clientName, sharedData);
        }

        /** @type {any[]} */
        let currentAlerts = [];
        if (alertType === "invoiceDashboardDiscr" || alertType === "invoice") {
          currentAlerts = await readInvCompAlerts(sheets, client.masterSheetId);
          currentAlerts.forEach(a => {
            a.clientName = client.clientName;
            a.flagType = "invoiceDashboardDiscr";
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
        } else if (alertType === "contractorsDashboardDiscr" || alertType === "passThroughDashboardDiscr" || alertType === "expenseDashboardDiscr" || alertType === "expense") {
          currentAlerts = await readDirCompAlerts(sheets, client.masterSheetId);
          currentAlerts.forEach(a => {
            a.clientName = client.clientName;
            a.flagType = a.flagType || "contractorsDashboardDiscr";
            a._fingerprint = buildAlertFingerprint(a);
            a._legacyFingerprint = buildAlertFingerprintLegacy(a);
          });
        } else if (["crmPipeDashDiscr", "crmPipeAppDiscr", "crmConfDashDiscr", "crmConfAppDiscr", "crm"].includes(alertType)) {
          if (!isValidFrequency(client.crmFreq)) {
            console.log(`  ⏭ ${clientName} has no CRM auto-update frequency configured - skipping options build for ${alertType}`);
            notFound += rows.length;
            continue;
          }
          if (alertType === "crm") {
            const [pipeAlerts, confAlerts] = await Promise.all([
              readCRMCompAlerts(sheets, client.masterSheetId, "Pipeline", ["crmPipeDashDiscr", "crmPipeAppDiscr"], client.masterSheetId),
              readCRMCompAlerts(sheets, client.masterSheetId, "Confirmed", ["crmConfDashDiscr", "crmConfAppDiscr"], client.masterSheetId),
            ]);
            if (!Array.isArray(pipeAlerts) || !Array.isArray(confAlerts)) {
              console.log(`  ⏭ ${clientName}/${alertType}: CRMComp locked/skipped during options build`);
              continue;
            }
            currentAlerts = [...pipeAlerts, ...confAlerts];
            currentAlerts.forEach(a => {
              a.clientName = client.clientName;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
          } else {
            const mode = alertType.startsWith("crmPipe") ? "Pipeline" : "Confirmed";
            const pairKey = alertType.endsWith("DashDiscr")
              ? [alertType, alertType.replace("DashDiscr", "AppDiscr")]
              : [alertType.replace("AppDiscr", "DashDiscr"), alertType];
            const crmReadRes = await readCRMCompAlerts(sheets, client.masterSheetId, mode, pairKey, client.masterSheetId);
            if (!Array.isArray(crmReadRes)) {
              console.log(`  ⏭ ${clientName}/${alertType}: CRMComp locked/skipped during options build`);
              continue;
            }
            currentAlerts = crmReadRes;
            currentAlerts.forEach(a => {
              a.clientName = client.clientName;
              a._fingerprint = buildAlertFingerprint(a);
              a._legacyFingerprint = buildAlertFingerprintLegacy(a);
            });
            currentAlerts = currentAlerts.filter(a => (a.flagType || a.alertType) === alertType);
          }
        } else {
          console.log(`  ⚠️ Unknown alertType "${alertType}" for ${clientName} - skipping`);
          notFound += rows.length;
          continue;
        }

        for (const row of rows) {
          if (Date.now() - buildStart > TIME_LIMIT_MS) {
            console.log(`  ⏳ Time limit reached inside ${clientName}/${alertType} (${Math.round((Date.now() - buildStart) / 1000)}s). Exiting cleanly to avoid 300s timeout.`);
            hasMore = true;
            break;
          }
          if (req.body?.chain && Date.now() - lastHeartbeatMs > 20000) {
            lastHeartbeatMs = Date.now();
            await setTriageRefreshStatus({
              status: "running",
              step: "build",
              progress: `Generating options (${groupIdx}/${groups.size}: ${clientName})...`,
              updatedAt: lastHeartbeatMs,
            }).catch(() => { });
          }
          const match = currentAlerts.find(a => a._fingerprint === row.fingerprintHash || a._legacyFingerprint === row.fingerprintHash);
          if (!match) {
            console.log(`  ⏭ ${clientName}/${alertType}: fingerprint ${row.fingerprintHash.slice(0, 8)}… no longer found - marking auto_resolved`);
            try {
              await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                ...row, status: "auto_resolved"
              });
            } catch (e) {
              console.log(`  ⚠️ Failed to mark ghost row resolved: ${e.message}`);
            }
            notFound++;
            continue;
          }

          if (row.fingerprintHash !== match._fingerprint) {
            try {
              await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                ...row, _previousFingerprintHash: row.fingerprintHash, fingerprintHash: match._fingerprint, preserveHandledStatus: true
              });
              row.fingerprintHash = match._fingerprint;
            } catch (e) { }
          }

          match.clientId = client.clientSheetId;
          match.masterSheetId = client.masterSheetId;
          match.clientName = client.clientName;
          match.flagType = match.flagType || alertType;
          match.fingerprintHash = row.fingerprintHash;

          try {
            const cronSecret = (buildSecret || process.env.CRON_SECRET || "").trim();
            const invokeRes = await invokeInProcessHandler_(handleAnalyzeAlert, sheets, {
              action: "analyze_alert",
              secret: cronSecret,
              alert: match,
              memoryRow: row,
              automationCommanderSheetId: acIdBuild,
              sharedData,
              forceFresh: true,
            });
            /** @type {any} */
            const analyzeData = invokeRes.data;
            if (analyzeData.success) {
              if (analyzeData.options) {
                let updatedSnapshot = row.dataSnapshot;
                try {
                  const snapObj = JSON.parse(updatedSnapshot || "{}");
                  if (analyzeData.previousIgnoreReason) {
                    snapObj.previousIgnoreReason = analyzeData.previousIgnoreReason;
                  }
                  if (match.flagType) {
                    snapObj.flagType = match.flagType;
                    snapObj.alertType = match.flagType;
                  }
                  if (analyzeData.pipelineChecked) {
                    snapObj._pipelineChecked = true;
                  }
                  updatedSnapshot = JSON.stringify(snapObj);
                } catch (e) { }
                await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
                  ...row,
                  alertType: match.flagType || row.alertType,
                  cachedOptionsJSON: JSON.stringify(analyzeData.options),
                  dataSnapshot: updatedSnapshot,
                  preserveHandledStatus: true,
                });
              }
              built++;
              builtDetail.push({ clientName, flagKey: alertType, fromCache: !!analyzeData.fromCache });
              console.log(`  ✅ ${clientName}/${alertType}: options built`);
            } else {
              errors++;
              console.log(`  ❌ ${clientName}/${alertType}: analyze_alert failed - ${analyzeData.error || "unknown"}`);
            }
          } catch (fetchErr) {
            errors++;
            console.log(`  ❌ ${clientName}/${alertType}: analyze_alert call failed - ${fetchErr.message}`);
          }

          if (client?.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client?.masterSheetId)) {
            await new Promise(r => setTimeout(r, 1200));
          }
        }
      } catch (groupErr) {
        errors += rows.length;
        console.log(`  ❌ ${clientName}/${alertType}: group processing failed - ${groupErr.message}`);
      }
      if (hasMore) break;
    }

    const elapsedS = Math.round((Date.now() - buildStart) / 1000);
    console.log(`build_cached_alert_options complete in ${elapsedS}s: ${built} built, ${notFound} not found, ${errors} errors, hasMore: ${hasMore}`);

    const RICH_INFO_TYPES = ["crmCopiedConfChecked", "crmCopiedConfUnchecked", "crmCopiedConfDelete",
      "retainerInvoicesCreated", "retainerInvoicesDeleted", "invoiceStaleUnsentChanges"];
    const pendingRich = memoryRows.filter(r => {
      if (r.status !== "cached" || !RICH_INFO_TYPES.includes(r.alertType)) return false;
      if (r.alertType === "crmCopiedConfChecked" && (
        String(r.alertSummary || "").includes("Skipped Copy: Job with Project Code") ||
        String(r.alertSummary || "").includes("already exists in Confirmed")
      )) return false;
      if (!r.cachedOptionsJSON) return true;
      try {
        const parsed = JSON.parse(r.cachedOptionsJSON);
        if ((parsed?.analysisVersion || 0) < NO_ACTION_ANALYSIS_VERSION) {
          return true;
        }
        if ((r.alertType === "crmCopiedConfChecked" || r.alertType === "crmCopiedConfUnchecked" || r.alertType === "invoiceStaleUnsentChanges") &&
          Array.isArray(parsed?.results) && parsed.results.length > 0) {
          if (r.alertType === "invoiceStaleUnsentChanges" && parsed.results[0].jobType === undefined) {
            return true;
          }
          if ((r.alertType === "crmCopiedConfChecked" || r.alertType === "crmCopiedConfUnchecked") && parsed.results[0].revenue === undefined) {
            return true;
          }
        }
      } catch (_) {
        return true;
      }
      return false;
    });
    let richAnalyzed = 0, richErrors = 0;
    if (pendingRich.length > 0 && !hasMore) {
      console.log(`build_cached_alert_options: ${pendingRich.length} rich informational row(s) pending analysis`);
      for (const row of pendingRich) {
        if (Date.now() - buildStart > TIME_LIMIT_MS) {
          console.log(`  ⏳ Time limit reached during rich-type analysis - remaining rows will be picked up next run.`);
          hasMore = true;
          break;
        }
        const client = clientByName.get(row.clientName);
        if (!client) { richErrors++; continue; }
        try {
          const cronSecret = (buildSecret || process.env.CRON_SECRET || "").trim();
          const { data: analyzeData } = await invokeInProcessHandler_(handleAnalyzeNoActionFlag, sheets, {
            action: "analyze_noaction_flag",
            secret: cronSecret,
            clientSheetId: client.clientSheetId,
            masterSheetId: client.masterSheetId,
            automationCommanderSheetId: acIdBuild,
            flagType: row.alertType,
            clientName: row.clientName,
            targetLine: row.alertSummary,
          });
          if (analyzeData.success) {
            await updateAlertMemoryRow(sheets, acIdBuild, row.rowIndex, {
              ...row, cachedOptionsJSON: JSON.stringify(analyzeData), preserveHandledStatus: true,
            });
            richAnalyzed++;
            builtDetail.push({ clientName: row.clientName, flagKey: row.alertType, fromCache: false });
            console.log(`  ✅ ${row.clientName}/${row.alertType}: targeted analysis stored`);
          } else {
            richErrors++;
            console.log(`  ❌ ${row.clientName}/${row.alertType}: analyze_noaction_flag failed - ${analyzeData.error || "unknown"}`);
          }
        } catch (richErr) {
          richErrors++;
          console.log(`  ❌ ${row.clientName}/${row.alertType}: analyze_noaction_flag call failed - ${richErr.message}`);
        }
        if (client?.masterMode !== "supabase" && !isVirtualSupabaseSheetId(client?.masterSheetId)) {
          await new Promise(r => setTimeout(r, 1200));
        }
      }
      console.log(`build_cached_alert_options: rich informational analysis - ${richAnalyzed} analyzed, ${richErrors} errors`);
    }

    await logBuildOptionsRun(sheets, acIdBuild, {
      processed: pending.length + pendingRich.length,
      built: built + richAnalyzed,
      notFound,
      errors: errors + richErrors,
      elapsedSeconds: elapsedS,
      builtDetail,
      isContinuation: req.body.isContinuation,
    });

    if (req.body?.chain) {
      const effectiveBaseUrl = getBaseUrlFromReq(req);
      const effectiveBypass = String(
        req.body?.bypassToken || req.headers["x-vercel-protection-bypass"] || process.env.VERCEL_BYPASS_TOKEN || process.env.VERCEL_AUTOMATION_BYPASS_SECRET || ""
      ).trim();

      if (hasMore) {
        const nextBatch = (Number(req.body?.buildBatch) || 1) + 1;
        console.log(`🔗 [Triage Chain] Options batch finished with more pending. Chaining to batch ${nextBatch}...`);
        await setTriageRefreshStatus({
          status: "running",
          step: "build",
          progress: `Generating options (batch ${nextBatch})...`,
          updatedAt: Date.now(),
        }).catch(() => { });

        const stepPromise = dispatchAsyncChainStep(effectiveBaseUrl, {
          action: "build_cached_alert_options",
          secret: incomingBuildSecret,
          automationCommanderSheetId: acIdBuild,
          chain: true,
          isContinuation: true,
          buildBatch: nextBatch,
          bypassToken: effectiveBypass,
        }, effectiveBypass);
        const dispatchOutcome = await flushAsyncChainDispatch_(stepPromise, 1500);
        if (dispatchOutcome.settled && dispatchOutcome.ok === false) {
          console.warn(`⚠️ [Triage Chain] Options batch ${nextBatch} HTTP dispatch failed (${dispatchOutcome.status}); running store_precomputed in-process with partial builds...`);
          await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
            action: "store_precomputed",
            secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
            automationCommanderSheetId: acIdBuild,
            chain: true,
            computedAt: new Date().toISOString(),
          }).catch(storeErr => {
            console.error("❌ [Triage Chain] Fallback store_precomputed failed:", storeErr.message);
          });
        }
      } else {
        console.log(`🔗 [Triage Chain] Options build complete. Running Step 3 (store_precomputed) in-process...`);
        await setTriageRefreshStatus({
          status: "running",
          step: "store",
          progress: "Finalising data...",
          updatedAt: Date.now(),
        }).catch(() => { });

        const storeResult = await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
          action: "store_precomputed",
          secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
          automationCommanderSheetId: acIdBuild,
          chain: true,
          computedAt: new Date().toISOString(),
        });
        if (!storeResult.data?.success) {
          console.error(`❌ [Triage Chain] In-process store_precomputed failed: ${storeResult.data?.error || "unknown error"}`);
        }
      }
    }

    return res.status(200).json({ success: true, processed: pending.length, built, notFound, errors, elapsedSeconds: elapsedS, hasMore, richAnalyzed, richErrors });
  } catch (err) {
    console.error("❌ build_cached_alert_options error:", err);
    if (req.body?.chain) {
      console.warn("⚠️ [Triage Chain] Non-fatal error during build options; running store_precomputed in-process so Redis is updated:", err.message);
      await invokeInProcessHandler_(handleStorePrecomputed, sheets, {
        action: "store_precomputed",
        secret: (buildSecret || process.env.CRON_SECRET || "").trim(),
        automationCommanderSheetId: acIdBuild,
        chain: true,
        computedAt: new Date().toISOString(),
      }).catch(storeErr => {
        console.error("❌ [Triage Chain] In-process store_precomputed fallback failed:", storeErr.message);
      });
    }
    return res.status(500).json({ success: false, error: err.message });
  }
}

/**
 * Fast, debounced single-client alert & proactive check refresh used after
 * interactive edits or when an Admin/ClientManager manually clicks Refresh
 * inside a client view. Preserves `triage_precomputed.computedAt` and skips
 * ecosystem-wide sweep telemetry so Watchdog checks stay accurate.
 */
export async function runSingleClientTriageAndProactiveRefresh({
  clientId = "",
  clientName = "",
  sheets = null,
  triggerSource = "mutation",
  skipIfDebounced = false,
  debounceSecs = 5,
} = {}) {
  const execControls = await getGlobalExecutionControls({ bypassCache: true }).catch(() => ({
    alertSweepsEnabled: true,
  }));
  if (execControls.alertSweepsEnabled === false) {
    return { success: true, skipped: true, pausedByGlobalControl: true };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    clientId: clientId || undefined,
    clientName: clientName || undefined,
  }).catch(() => null);
  const resolvedName = String(sbCtx?.clientName || clientName || "").trim();
  const resolvedId = String(sbCtx?.clientId || clientId || "").trim();
  if (!resolvedName && !resolvedId) {
    return { success: false, skipped: true, error: "Client identifier is required." };
  }

  if (skipIfDebounced && redisClient?.isOpen) {
    const safeKey = (resolvedName || resolvedId).toLowerCase().replace(/[^a-z0-9_-]/g, "_");
    const acquired = await redisClient
      .set(`pulse:single_client_alert_refresh:${safeKey}`, "1", { NX: true, EX: Math.max(1, debounceSecs) })
      .catch(() => "OK");
    if (!acquired) {
      return { success: true, skipped: true, debounced: true, clientName: resolvedName };
    }
  }

  const cronSecret = (process.env.CRON_SECRET || "").trim();
  if (!cronSecret) {
    return { success: false, skipped: true, error: "CRON_SECRET is not configured." };
  }

  const { getCanonicalAcSheetId } = await import("./userPermissions.js");
  const { getSheetsClient } = await import("./sheetsClient.js");
  const { invalidatePrecomputedMemoryCache } = await import("./triageShared.js");
  const effectiveSheets = sheets || (await getSheetsClient().catch(() => null));
  const acId = getCanonicalAcSheetId();

  const sweepRes = await invokeInProcessHandler_(handleRunFlagSweep, effectiveSheets, {
    action: "run_flag_sweep",
    secret: cronSecret,
    automationCommanderSheetId: acId,
    targetClientId: resolvedId,
    targetClientName: resolvedName,
    forceAll: true,
    forceProactive: true,
    actionableDue: true,
    infoDue: true,
    proactiveDue: true,
    chain: false,
  });

  const sweepData = /** @type {any} */ (sweepRes?.data || null);
  if (sweepData?.success && Number(sweepData.flagsRaised || 0) > 0) {
    await invokeInProcessHandler_(handleBuildCachedAlertOptions, effectiveSheets, {
      action: "build_cached_alert_options",
      secret: cronSecret,
      automationCommanderSheetId: acId,
      chain: false,
      batchSize: 15,
    }).catch((err) => {
      console.warn(`[singleClientRefresh] build_cached_alert_options warning (${resolvedName}):`, err?.message || err);
    });
  }

  const storeRes = await invokeInProcessHandler_(handleStorePrecomputed, effectiveSheets, {
    action: "store_precomputed",
    secret: cronSecret,
    automationCommanderSheetId: acId,
    preserveExistingComputedAt: true,
    singleClientName: resolvedName,
    chain: false,
  });
  invalidatePrecomputedMemoryCache();

  return {
    success: Boolean(sweepData?.success !== false && storeRes?.data?.success !== false),
    clientId: resolvedId,
    clientName: resolvedName,
    triggerSource,
    clientsChecked: Number(sweepData?.clientsChecked || 0),
    flagsRaised: Number(sweepData?.flagsRaised || 0),
    errors: Number(sweepData?.errors || 0),
  };
}
