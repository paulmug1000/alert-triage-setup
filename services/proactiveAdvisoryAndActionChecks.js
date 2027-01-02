// Split module from services/proactiveChecks.js — verbatim extraction (no logic changes).

import { isPlaceholderInvoice, classifyRevenueMismatchInvoiceSlot, isPlaceholderExpense, toSheetDateFormat, sanitizeSpreadsheetTerms, isNoEndDateSentinel } from "../utils/helpers.js";
import { sanitizeFormulaInput } from "./sheetsClient.js";
import { scheduleWaitUntil_, resolveSingleProactiveAlertInMemoryAndCache } from "./alertState.js";
import { invalidatePmaClientCache } from "./cacheService.js";
import { logPmaActivity } from "./pmaLogger.js";
import { getSupabaseAdmin, fetchAllPagedRows, isSupabaseConfigured } from "./supabaseClient.js";
import { withDeferredClientCommit } from "./deferredCommitAndRecalcCoordinator.js";
import { fetchPaginatedMetricSeriesByScopes } from "./calcEngine/pureRelationalCalcEngine.js";
import { loadTenantConnectorConfig } from "./stage6SchemaStatus.js";
import { checkPhase12Stage2SchemaStatus, extractCreditNoteMetaFromInvoiceRow } from "./phase12SchemaStatus.js";
import { checkCommissionsSchemaStatus } from "./commissionsSchemaStatus.js";
import { checkCashAdjustmentsSchemaStatus } from "./cashAdjustmentsSchemaStatus.js";
import { checkDirectCostsV2SchemaStatus } from "./directCostsV2SchemaStatus.js";
import { resolveComposableCategoryMeta, SENSITIVE_TARGET_ROW_KEYS } from "./cashAdjustmentsCompiler.js";
import { buildClientWeeklyCashflow } from "./weeklyCashflowEngine.js";
import { formatPulseDateDmy, formatPulseMonthYm, resolveOperatingCashAccounts } from "../utils/cashflowHorizonAndBasisHelper.js";
import { detectConsistentActualDepreciationUnderFixedMode, normalizeDepreciationTreatmentConfig, formatYmShortLabel, parseFyStartYm } from "../utils/depreciationTreatmentHelpers.js";
import { extractDirectCostSupplierPayees, normalizeClientCommissionsConfig, normalizePayeeAliasKey, round2, toNum } from "./commissionsScheduleEngine.js";
import { resolveSupabaseSheetContext } from "./masterEngineService.js";
import { updateJobFieldsDirect, removePlaceholderInvoicesFromJobDirect } from "./relationalWorkspaceJobsCoreService.js";
import { computeMatchPlaceholdersAdjustment_, scaleManualPlaceholderInvoicesDirect } from "./utils/manualPlaceholderScaleHelper.js";
import { checkDirectCostsMismatch_, checkDuplicateConfirmedJobs_, checkJobStructureErrors_, checkPipelineConfirmedOverlap_, checkRetainerScheduleAnomalies_, checkRevenueMismatch_, checkSheetBridgeRetainerEdits_, checkUninvoicedNewJobs_, checkUninvoicedRevenue_, checkUnreceivedExpenses_, deduplicateProactiveJobAlerts_, formatAccountingToolName_, parseConfirmedDate_, parseMoney_ } from "./proactiveChecks.js";
import { checkStaleUnreconGapExpenses_ } from "./proactiveOutgoingsAndPartPaidChecks.js";
import { evaluateClosedMonthDateChangeImpact } from "../utils/jobRecognitionScheduleEngine.js";
import { loadTenantKeyInfo } from "./tenantKeyInfoService.js";

function markProactiveCheckFailed_(sharedData, alertType) {
  if (sharedData?._failedProactiveTypes instanceof Set && alertType) {
    sharedData._failedProactiveTypes.add(alertType);
  }
}

/**
 * Proactive check: raises alerts whenever an external Google Sheet cell link
 * failed to sync (missing permissions, renamed tab, invalid/blank/formula error cell).
 * Last synced values on the job remain preserved until resolved.
 */
export async function checkExternalSheetSyncErrors_(clientId, clientName, clientSheetId, masterSheetId, { sharedData = null } = {}) {
  const alerts = [];
  if (!clientId) return alerts;
  try {
    const { getExternalSheetLinkErrorsForClient } = await import("./externalSheetLinksService.js");
    const linkErrors = await getExternalSheetLinkErrorsForClient(clientId);
    for (const err of linkErrors) {
      const lastValNum = Number(err.lastValue) || 0;
      const lastValFmt = `£${lastValNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const jobLabel = [err.customerName, err.jobName].filter(Boolean).join(" — ");
      const sourceLoc = err.sheetName && err.cellRef ? `${err.sheetName}!${err.cellRef}` : err.cellRef || "";
      const detail = `Failed to sync ${err.fieldLabel.toLowerCase()} for ${jobLabel || "job"}${sourceLoc ? ` from external Google Sheet (${sourceLoc})` : ""}: ${err.lastError} Last synced value (${lastValFmt}) has been preserved.`;

      alerts.push({
        alertType: "external_sheet_sync_error",
        alertKey: `external_sheet_sync_error|${clientName}|${err.jobId}|${err.fieldType}`,
        heading: `External Google Sheet sync failed — ${jobLabel || "Job"} (${err.fieldLabel})`,
        detail,
        explanation: detail,
        severity: "warning",
        clientName,
        endClientName: err.customerName || "",
        customerName: err.customerName || "",
        jobName: err.jobName || "",
        tabName: err.tabName,
        rowNum: err.rowNum,
        jobUuid: err.jobId,
        fieldType: err.fieldType,
        fieldLabel: err.fieldLabel,
        externalSheetName: err.sheetName,
        externalCellRef: err.cellRef,
        externalUrl: err.spreadsheetUrl,
        lastError: err.lastError,
        lastValue: lastValNum,
        lastSyncedAt: err.lastSyncedAt,
        lastCheckedAt: err.lastCheckedAt,
        metadata: {
          clientName,
          clientSheetId,
          masterSheetId,
          endClientName: err.customerName || "",
          customerName: err.customerName || "",
          jobName: err.jobName || "",
          tabName: err.tabName,
          rowNum: err.rowNum,
          jobUuid: err.jobId,
          fieldType: err.fieldType,
          fieldLabel: err.fieldLabel,
          externalSheetName: err.sheetName,
          externalCellRef: err.cellRef,
          externalUrl: err.spreadsheetUrl,
          lastError: err.lastError,
          lastValue: lastValNum,
          lastSyncedAt: err.lastSyncedAt,
          lastCheckedAt: err.lastCheckedAt,
        },
      });
    }
  } catch (e) {
    markProactiveCheckFailed_(sharedData, "external_sheet_sync_error");
    console.warn(`Error in checkExternalSheetSyncErrors_ for ${clientName}:`, e?.message || e);
  }
  return alerts;
}

/**
 * Admin-only background safety watchdog: inspects closed historical months
 * from cached Postgres snapshots (`evaluateClientAccountingCrossCheck`) and
 * raises one consolidated alert per `(clientName, periodYm)` ONLY when an
 * item previously signed off by an admin has subsequently drifted beyond
 * £1.00 (`status === "drifted_since_signoff"`) across:
 *   - Invoiced revenue vs accounting P&L
 *   - Unexplained operating profit bridge variance
 *   - Closing bank balance vs Balance Sheet
 *   - Dividends vs Balance Sheet equity movement
 */
export async function checkAccountingCrossCheckDrift_(clientIdOrObj, clientNameArg, { sharedData: optSharedData = null } = {}) {
  const alerts = [];
  const clientId =
    clientIdOrObj && typeof clientIdOrObj === "object"
      ? clientIdOrObj.clientId
      : clientIdOrObj;
  const clientName =
    clientIdOrObj && typeof clientIdOrObj === "object"
      ? (clientIdOrObj.clientName || clientNameArg || "")
      : (clientNameArg || "");
  const sharedData =
    (clientIdOrObj && typeof clientIdOrObj === "object" ? clientIdOrObj.sharedData : null) ||
    optSharedData ||
    null;
  if (!clientId) return alerts;
  try {
    const {
      loadClientCrossCheckSignoffs,
      evaluateClientAccountingCrossCheck,
      CROSS_CHECK_TOLERANCE,
    } = await import("./accountingCrossCheckService.js");
    const signoffs = await loadClientCrossCheckSignoffs(clientId, { clientName });
    if (Array.isArray(signoffs) && signoffs.length === 0) {
      return alerts;
    }
    const evalRes = await evaluateClientAccountingCrossCheck(
      { clientId, clientName },
      { includeYear0: false }
    );
    if (!evalRes || !Array.isArray(evalRes.months) || evalRes.months.length === 0) {
      return alerts;
    }

    const WATCHED_CHECKS = [
      { key: "invoiced_vs_acct_revenue", label: "Invoiced revenue vs accounting P&L" },
      { key: "operating_profit_residual", label: "Operating profit missing from Pulse" },
      { key: "closing_bank_balance", label: "Closing bank balance vs balance sheet" },
      { key: "dividends_and_drawings", label: "Dividends vs balance sheet equity" },
    ];

    const currency = evalRes.currencySymbol || "£";
    const fmt = (v) => {
      const n = Number(v) || 0;
      return `${n < 0 ? "-" : ""}${currency}${Math.abs(n).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    };

    for (const m of evalRes.months) {
      if (!m?.hasPl) continue;
      const issues = [];
      for (const spec of WATCHED_CHECKS) {
        const cell = m.cells?.[spec.key];
        if (!cell) continue;
        if (cell.status !== "drifted_since_signoff") continue;
        const absVar = Math.abs(Number(cell.variance) || 0);
        if (absVar <= CROSS_CHECK_TOLERANCE) continue;
        issues.push({
          key: spec.key,
          label: spec.label,
          pulseAmount: cell.pulseAmount,
          accountingAmount: cell.accountingAmount,
          variance: cell.variance,
          status: cell.status,
          driftFromSignoff: cell.driftFromSignoff || 0,
        });
      }

      if (issues.length === 0) continue;

      const maxAbsVariance = Math.max(...issues.map((i) => Math.abs(Number(i.variance) || 0)));
      const fingerprint = issues
        .map((i) => `${i.key}:${Number(i.variance).toFixed(2)}:${i.status}`)
        .join(",");
      const detailParts = issues.map((i) => {
        const driftedSuffix = i.status === "drifted_since_signoff" ? " (drifted since sign-off)" : "";
        return `${i.label}: ${fmt(i.variance)} variance${driftedSuffix}`;
      });
      const detail = `${detailParts.join("; ")}.`;

      alerts.push({
        alertType: "accounting_cross_check_drift",
        alertKey: `accounting_cross_check_drift|${clientName}|${m.ym}|${fingerprint}`,
        legacyAlertKey: `accounting_cross_check_drift|${clientName}|${m.ym}`,
        severity: "warning",
        heading: `Accounting cross-check discrepancy — ${m.label}`,
        detail,
        clientName,
        periodYm: m.ym,
        monthLabel: m.label,
        issueCount: issues.length,
        maxAbsVariance,
        issues,
        metadata: {
          clientId,
          clientName,
          periodYm: m.ym,
          monthLabel: m.label,
          issueCount: issues.length,
          maxAbsVariance,
          issues,
        },
      });
    }

    // Cumulative 12-month combined Dividends + DLA check (replaces noisy monthly dividend alerts)
    const last12Div = evalRes.periodSummaries?.last12m;
    const divInfo = last12Div?.dividends;
    if (
      last12Div?.bsCount >= 3 &&
      divInfo &&
      divInfo.status === "drifted_since_signoff"
    ) {
      const targetVar = Math.abs(divInfo.combinedVariance) < Math.abs(divInfo.variance)
        ? divInfo.combinedVariance
        : divInfo.variance;
      if (Math.abs(targetVar) > CROSS_CHECK_TOLERANCE) {
        const driftedSuffix = divInfo.status === "drifted_since_signoff" ? " (drifted since sign-off)" : "";
        const fp = `cum_div:${Number(divInfo.variance).toFixed(2)}:${Number(divInfo.combinedVariance).toFixed(2)}:${divInfo.status}`;
        alerts.push({
          alertType: "accounting_cross_check_drift",
          alertKey: `accounting_cross_check_drift|${clientName}|CUMULATIVE_12M|${fp}`,
          legacyAlertKey: `accounting_cross_check_drift|${clientName}|CUMULATIVE_12M`,
          severity: "warning",
          heading: `Accounting cross-check discrepancy — Last 12 months dividends & DLA`,
          detail: `Last 12 months dividends (${fmt(divInfo.variance)} vs equity dividends, ${fmt(divInfo.combinedVariance)} vs equity dividends + DLA)${driftedSuffix}.`,
          clientName,
          periodYm: "CUMULATIVE_12M",
          monthLabel: "Last 12 months",
          issueCount: 1,
          maxAbsVariance: Math.abs(targetVar),
          issues: [{
            key: "dividends_and_drawings",
            label: "Last 12 months dividends & DLA",
            pulseAmount: divInfo.pulseDividends,
            accountingAmount: divInfo.acctCombinedDrawings,
            variance: targetVar,
            status: divInfo.status,
          }],
          metadata: {
            clientId,
            clientName,
            periodYm: "CUMULATIVE_12M",
            monthLabel: "Last 12 months",
            issueCount: 1,
            maxAbsVariance: Math.abs(targetVar),
          },
        });
      }
    }
  } catch (e) {
    markProactiveCheckFailed_(sharedData, "accounting_cross_check_drift");
    console.warn(`Error in checkAccountingCrossCheckDrift_ for ${clientName}:`, e?.message || e);
  }
  return alerts;
}

const REVALIDATABLE_JOB_PROACTIVE_TYPES = new Set([
  "revenue_mismatch",
  "direct_costs_mismatch",
  "uninvoiced_revenue",
  "uninvoiced_new_job",
  "unreceived_expenses",
  "pipeline_confirmed_overlap",
  "job_structure_error",
  "retainer_schedule_anomaly",
  "sheet_bridge_retainer_edit",
  "duplicate_confirmed_job",
  "stale_unrecon_gap",
]);

/**
 * Re-runs the targeted proactive check for a single client job alert after editing
 * in JobDetailModal. Auto-resolves the alert in AlertMemory & caches if fixed, or
 * returns the refreshed alert payload if still active.
 */
export async function handleRevalidateProactiveAlert(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  alertType = "",
  alertKey = "",
  legacyAlertKey = "",
  stableJobKey = "",
  confirmedRow = null,
  rowIndex = null,
  sessionId = "",
  automationCommanderSheetId = "",
  userEmail = "",
  isSysAdmin = false,
}) {
  if (!REVALIDATABLE_JOB_PROACTIVE_TYPES.has(alertType)) {
    return { success: true, resolved: false, skipped: true };
  }
  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || masterSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  if (!sbCtx?.clientId) {
    return { success: true, resolved: false, skipped: true };
  }

  const effClientName = sbCtx.clientName || clientName;
  const effClientSheetId = sbCtx.clientSheetId || clientSheetId;
  const effMasterSheetId = sbCtx.masterSheetId || masterSheetId;

  const { preloadClientRelationalProactiveBundle, buildRelationalSharedDataFromBundle } = await import("./relationalProactiveService.js");
  const bundle = await preloadClientRelationalProactiveBundle(sbCtx, {
    includeMasterMeta: true,
    includeJobs: true,
    includeInputs: alertType === "stale_unrecon_gap",
    includeFinancials: false,
    includeInvoices: alertType === "revenue_mismatch" || alertType === "uninvoiced_revenue" || alertType === "uninvoiced_new_job" || alertType === "retainer_schedule_anomaly" || alertType === "sheet_bridge_retainer_edit" || alertType === "duplicate_confirmed_job",
    includePl: false,
  });
  const sharedData = buildRelationalSharedDataFromBundle(bundle, {});

  let freshAlerts = [];
  if (alertType === "revenue_mismatch") {
    const [rev, uninv] = await Promise.all([
      checkRevenueMismatch_(effClientName, effClientSheetId, sharedData),
      checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData),
    ]);
    freshAlerts = deduplicateProactiveJobAlerts_([...(rev || []), ...(uninv || [])]).filter(
      (a) => a.alertType === "revenue_mismatch"
    );
  } else if (alertType === "uninvoiced_revenue") {
    freshAlerts = await checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "uninvoiced_new_job") {
    const [newJobs, uninv] = await Promise.all([
      checkUninvoicedNewJobs_(effClientName, effClientSheetId, sharedData),
      checkUninvoicedRevenue_(effClientName, effClientSheetId, sharedData),
    ]);
    freshAlerts = deduplicateProactiveJobAlerts_([...(newJobs || []), ...(uninv || [])]).filter(
      (a) => a.alertType === "uninvoiced_new_job"
    );
  } else if (alertType === "direct_costs_mismatch") {
    freshAlerts = await checkDirectCostsMismatch_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "unreceived_expenses") {
    freshAlerts = await checkUnreceivedExpenses_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "pipeline_confirmed_overlap") {
    freshAlerts = await checkPipelineConfirmedOverlap_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "job_structure_error") {
    freshAlerts = await checkJobStructureErrors_(effClientName, effClientSheetId, sharedData);
  } else if (alertType === "stale_unrecon_gap") {
    freshAlerts = await checkStaleUnreconGapExpenses_(effClientName, effClientSheetId, sharedData, sheets);
  } else if (alertType === "retainer_schedule_anomaly") {
    freshAlerts = await checkRetainerScheduleAnomalies_(effClientName, effMasterSheetId, sharedData);
  } else if (alertType === "sheet_bridge_retainer_edit") {
    freshAlerts = await checkSheetBridgeRetainerEdits_(effClientName, effMasterSheetId, sharedData);
  } else if (alertType === "duplicate_confirmed_job") {
    freshAlerts = await checkDuplicateConfirmedJobs_(effClientName, effMasterSheetId, sharedData);
  }

  const cleanStableKey = String(stableJobKey || "").trim();
  const cleanLegacyKey = String(legacyAlertKey || "").trim();
  const cleanAlertKey = String(alertKey || "").trim();
  const parsedRow = parseInt(confirmedRow, 10);

  const activeMatch = (freshAlerts || []).find((a) => {
    if (cleanAlertKey && a.alertKey === cleanAlertKey) return true;
    if (cleanLegacyKey && (a.legacyAlertKey === cleanLegacyKey || a.alertKey?.startsWith(`${cleanLegacyKey}|`))) return true;
    if (cleanStableKey && a.stableJobKey === cleanStableKey) return true;
    if (Number.isInteger(parsedRow) && parsedRow >= 2 && Number(a.confirmedRow) === parsedRow) return true;
    return false;
  });

  if (!activeMatch) {
    if (cleanAlertKey) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        acId: automationCommanderSheetId,
        clientName: effClientName,
        alertType,
        alertKey: cleanAlertKey,
        rowIndex,
        resolution: `Auto-resolved after editing job (${userEmail || "user"})`,
        sessionId,
      }).catch(() => { });
    }
    return {
      success: true,
      resolved: true,
      alertKey: cleanAlertKey,
      message: "Alert automatically cleared after saving job changes.",
    };
  }

  const outMatch = isSysAdmin
    ? activeMatch
    : (() => {
        const scrubAlertObj_ = (obj) => {
          if (!obj || typeof obj !== "object") return obj;
          const copy = { ...obj };
          delete copy.confirmedRow;
          delete copy.rowNum;
          delete copy.cellCoord;
          delete copy.cellRef;
          delete copy.sourceTab;
          delete copy.tabName;
          delete copy.sheetBridgeMode;
          return copy;
        };
        const base = scrubAlertObj_(activeMatch);
        return {
          ...base,
          heading: typeof base.heading === "string" ? sanitizeSpreadsheetTerms(base.heading) : base.heading,
          detail: typeof base.detail === "string" ? sanitizeSpreadsheetTerms(base.detail) : base.detail,
          explanation: typeof base.explanation === "string" ? sanitizeSpreadsheetTerms(base.explanation) : base.explanation,
          metadata: base.metadata ? scrubAlertObj_(base.metadata) : base.metadata,
        };
      })();

  return {
    success: true,
    resolved: false,
    updatedAlert: outMatch,
  };
}

const VALID_QUICK_ADJUST_MODES = {
  revenue_mismatch: new Set([
    "match_invoiced_revenue",
    "match_actual_invoices_remove_placeholders",
    "match_placeholders_to_revenue",
    "custom_revenue",
    "match_period_invoiced_revenue",
    "custom_period_revenue",
    "split_retainer_extra_to_project",
  ]),
  sheet_bridge_retainer_edit: new Set(["split_retainer_extra_to_project"]),
  direct_costs_mismatch: new Set(["match_expenses_budget", "custom_direct_costs"]),
  unreceived_expenses: new Set([
    "match_received_expenses",
    "zero_direct_costs",
    "custom_direct_costs",
    "match_period_received_expenses",
    "zero_period_direct_costs",
    "custom_period_direct_costs",
  ]),
  uninvoiced_new_job: new Set(["push_start_date"]),
};

/**
 * Pure validator & calculator for quick inline adjustments on `revenue_mismatch`,
 * `direct_costs_mismatch`, `unreceived_expenses`, and `uninvoiced_new_job` alerts.
 */
export function computeQuickProactiveJobAdjustment_({
  alertType = "",
  mode = "",
  currentFeeRevenue = 0,
  currentRechargedExpenses = 0,
  currentDirectCosts = 0,
  currentStartDate = "",
  currentEndDate = "",
  liveFeeInvoiced = 0,
  liveRechargedInvoiced = 0,
  liveTotalRealInvoiced = 0,
  liveActualFeeInvoiced = 0,
  liveActualRechargedInvoiced = 0,
  liveActualTotalInvoiced = 0,
  liveManualPlaceholderCount = 0,
  liveManualPlaceholderTotal = 0,
  liveManualPlaceholderRecharged = 0,
  liveTotalExpenses = 0,
  liveTotalRealReceived = 0,
  includeRecharged = false,
  newFeeRevenue,
  newRechargedExpenses,
  newDirectCosts,
  newStartDate,
  today = new Date(),
}) {
  const allowedModes = VALID_QUICK_ADJUST_MODES[alertType];
  if (!allowedModes || !allowedModes.has(mode)) {
    return { valid: false, error: "Unsupported adjustment mode for this alert type." };
  }
  const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

  if (alertType === "revenue_mismatch") {
    let targetFeeRevenue = round2(currentFeeRevenue);
    let targetRechargedExpenses = round2(currentRechargedExpenses);
    if (mode === "match_invoiced_revenue") {
      targetFeeRevenue = Math.max(0, round2(liveFeeInvoiced));
      targetRechargedExpenses = includeRecharged ? Math.max(0, round2(liveRechargedInvoiced)) : targetRechargedExpenses;
    } else if (mode === "match_actual_invoices_remove_placeholders") {
      targetFeeRevenue = Math.max(0, round2(liveActualFeeInvoiced));
      targetRechargedExpenses = includeRecharged ? Math.max(0, round2(liveActualRechargedInvoiced)) : targetRechargedExpenses;
      const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
      const totalInv = round2(liveActualTotalInvoiced);
      const billableDiff = Math.abs(round2(totalInv - billableBudget));
      const rechargedDiff = Math.abs(round2(round2(liveActualRechargedInvoiced) - targetRechargedExpenses));
      return {
        valid: true,
        updates: {
          feeRevenue: targetFeeRevenue,
          rechargedExpenses: targetRechargedExpenses,
        },
        removeManualPlaceholders: true,
        billableBudget,
        totalInvoiced: totalInv,
        feeInvoiced: round2(liveActualFeeInvoiced),
        rechargedInvoiced: round2(liveActualRechargedInvoiced),
        manualPlaceholderCount: 0,
        manualPlaceholderTotal: 0,
        manualPlaceholderFee: 0,
        manualPlaceholderRecharged: 0,
        actualTotalInvoiced: totalInv,
        actualFeeInvoiced: round2(liveActualFeeInvoiced),
        actualRechargedInvoiced: round2(liveActualRechargedInvoiced),
        resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
        diff: billableDiff,
      };
    } else if (mode === "match_placeholders_to_revenue") {
      return computeMatchPlaceholdersAdjustment_({
        currentFeeRevenue, currentRechargedExpenses, liveActualTotalInvoiced, liveActualFeeInvoiced,
        liveActualRechargedInvoiced, liveManualPlaceholderCount, liveManualPlaceholderTotal, liveManualPlaceholderRecharged,
      });
    } else {
      if (newFeeRevenue === undefined || newFeeRevenue === null || String(newFeeRevenue).trim() === "") {
        return { valid: false, error: "Enter a revenue amount." };
      }
      const parsedFee = parseFloat(String(newFeeRevenue).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedFee) || parsedFee < 0 || parsedFee > 1e9) {
        return { valid: false, error: "Revenue must be a valid non-negative amount." };
      }
      targetFeeRevenue = round2(parsedFee);
      if (newRechargedExpenses !== undefined && newRechargedExpenses !== null && String(newRechargedExpenses).trim() !== "") {
        const parsedRech = parseFloat(String(newRechargedExpenses).replace(/[£$€,\s]/g, ""));
        if (!Number.isFinite(parsedRech) || parsedRech < 0 || parsedRech > 1e9) {
          return { valid: false, error: "Recharged expenses must be a valid non-negative amount." };
        }
        targetRechargedExpenses = round2(parsedRech);
      }
    }
    const billableBudget = round2(targetFeeRevenue + targetRechargedExpenses);
    const totalInv = round2(liveTotalRealInvoiced);
    const billableDiff = Math.abs(round2(totalInv - billableBudget));
    const rechargedDiff = Math.abs(round2(round2(liveRechargedInvoiced) - targetRechargedExpenses));
    return {
      valid: true,
      updates: {
        feeRevenue: targetFeeRevenue,
        rechargedExpenses: targetRechargedExpenses,
      },
      billableBudget,
      totalInvoiced: totalInv,
      resolved: billableDiff <= 1.0 && rechargedDiff <= 1.0,
      diff: billableDiff,
    };
  }

  if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    let targetDirectCosts = round2(currentDirectCosts);
    if (mode === "match_expenses_budget") {
      targetDirectCosts = Math.max(0, round2(liveTotalExpenses));
    } else if (mode === "match_received_expenses") {
      targetDirectCosts = Math.max(0, round2(liveTotalRealReceived));
    } else if (mode === "zero_direct_costs") {
      targetDirectCosts = 0;
    } else {
      if (newDirectCosts === undefined || newDirectCosts === null || String(newDirectCosts).trim() === "") {
        return { valid: false, error: "Enter a direct cost budget amount." };
      }
      const parsedDc = parseFloat(String(newDirectCosts).replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedDc) || parsedDc < 0 || parsedDc > 1e9) {
        return { valid: false, error: "Direct cost budget must be a valid non-negative amount." };
      }
      targetDirectCosts = round2(parsedDc);
    }
    const compareTotal = alertType === "unreceived_expenses" ? round2(liveTotalRealReceived) : round2(liveTotalExpenses);
    const diff = alertType === "unreceived_expenses"
      ? round2(targetDirectCosts - compareTotal)
      : Math.abs(round2(compareTotal - targetDirectCosts));
    return {
      valid: true,
      updates: { directCosts: targetDirectCosts },
      directCosts: targetDirectCosts,
      compareTotal,
      diff: Math.max(0, diff),
      resolved: diff <= 1.0,
    };
  }

  if (alertType === "uninvoiced_new_job") {
    const iso = String(newStartDate || "").trim();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) {
      return { valid: false, error: "Select a valid start date." };
    }
    const [yy, mm, dd] = iso.split("-").map(Number);
    const nextStart = new Date(yy, mm - 1, dd);
    if (isNaN(nextStart.getTime())) {
      return { valid: false, error: "Select a valid start date." };
    }
    const curEndParsed = currentEndDate && !isNoEndDateSentinel(currentEndDate) ? parseConfirmedDate_(currentEndDate) : null;
    let targetEndSheet = null;
    if (curEndParsed && curEndParsed < nextStart) {
      const curStartParsed = parseConfirmedDate_(currentStartDate);
      const durationMs = curStartParsed && curEndParsed >= curStartParsed ? (curEndParsed.getTime() - curStartParsed.getTime()) : 0;
      const shiftedEnd = new Date(nextStart.getTime() + durationMs);
      targetEndSheet = toSheetDateFormat(shiftedEnd);
    }
    const todayMid = new Date(today.getFullYear(), today.getMonth(), today.getDate());
    const oneMonthAgo = new Date(todayMid);
    oneMonthAgo.setMonth(oneMonthAgo.getMonth() - 1);
    return {
      valid: true,
      updates: {
        startDateSheet: toSheetDateFormat(nextStart),
        ...(targetEndSheet ? { endDateSheet: targetEndSheet } : {}),
      },
      resolved: nextStart > oneMonthAgo,
    };
  }

  return { valid: false, error: "Unsupported adjustment." };
}

/**
 * Applies a quick inline adjustment to a Confirmed job for `revenue_mismatch`,
 * `direct_costs_mismatch`, `unreceived_expenses`, or `uninvoiced_new_job`.
 */
export async function handleQuickAdjustProactiveJob(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  alertType = "",
  mode = "",
  jobUuid = null,
  confirmedRow = null,
  endClientName = "",
  jobName = "",
  projectCode = "",
  includeRecharged = false,
  newFeeRevenue,
  newRechargedExpenses,
  newDirectCosts,
  newStartDate,
  crmOverride = false,
  crmOverrideNote = "",
  confirmFormulaOverride = false,
  retainerPeriodId = null,
  periodIndex = null,
  rowOffset = null,
  periodYm = "",
  jobInvoiceId = null,
  retainerAmount,
  extraAmount,
  extraJobName = "",
  extraStartDate = "",
  extraEndDate = "",
  extraProductLine = "",
  copyCommission = true,
  isSysAdmin = false,
  canOverrideCrm = false,
  userEmail = "",
  userRole = "",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
}) {
  if (!VALID_QUICK_ADJUST_MODES[alertType]?.has(mode)) {
    return { success: false, statusCode: 400, error: "Invalid quick adjustment request." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }
  return await withDeferredClientCommit(sbCtx, async () => {
  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const effectiveClientName = sbCtx.clientName || clientName || "";

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const JOB_SELECT_COLS =
    "id, tab_type, sheet_row_num, customer_name, job_name, project_code, revenue, direct_costs, recharged_expenses, start_date, end_date, job_type, vat_applicable, product_line, retainer_series_id, is_job_costing, jc_job_revenue, extra_fields";

  let job = null;
  if (jobUuid && UUID_RE.test(String(jobUuid).trim())) {
    const { data: byId } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("id", String(jobUuid).trim())
      .limit(1)
      .maybeSingle();
    if (byId?.id) job = byId;
  }

  const parsedRow = parseInt(confirmedRow, 10);
  if (!job && Number.isInteger(parsedRow) && parsedRow >= 2 && parsedRow <= 50000) {
    const { data: byRow } = await supabase
      .from("pulse_jobs")
      .select(JOB_SELECT_COLS)
      .eq("client_id", sbCtx.clientId)
      .eq("tab_type", "confirmed")
      .eq("sheet_row_num", parsedRow)
      .limit(1)
      .maybeSingle();
    if (byRow?.id) job = byRow;
  }

  if (!job && (endClientName || jobName)) {
    const allConfirmedJobs = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_jobs")
        .select(JOB_SELECT_COLS)
        .eq("client_id", sbCtx.clientId)
        .eq("tab_type", "confirmed")
        .order("sheet_row_num", { ascending: true })
    ).then((r) => r?.data || []).catch(() => []);
    const ecNorm = String(endClientName || "").trim().toLowerCase();
    const jnNorm = String(jobName || "").trim().toLowerCase();
    const pcNorm = String(projectCode || "").trim().toLowerCase();
    job =
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm &&
          (!pcNorm || String(j.project_code || "").trim().toLowerCase() === pcNorm)
      ) ||
      allConfirmedJobs.find(
        (j) =>
          String(j.customer_name || "").trim().toLowerCase() === ecNorm &&
          String(j.job_name || "").trim().toLowerCase() === jnNorm
      ) ||
      null;
  }

  if (!job?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this confirmed job." };
  }

  const isRetainerJob = Boolean(
    job.retainer_series_id || String(job.job_type || "").toLowerCase().includes("retainer")
  );
  if (alertType === "direct_costs_mismatch" && isRetainerJob) {
    return { success: false, statusCode: 400, error: "Quick budget adjustment is not supported for retainers." };
  }
  if (mode === "match_actual_invoices_remove_placeholders" && isRetainerJob) {
    return { success: false, statusCode: 400, error: "Quick placeholder removal is not supported for retainers." };
  }
  if (mode === "match_placeholders_to_revenue" && isRetainerJob) {
    return { success: false, statusCode: 400, error: "Quick placeholder scaling is not supported for retainers." };
  }

  if (mode === "split_retainer_extra_to_project") {
    if (alertType === "sheet_bridge_retainer_edit" && !isSysAdmin) {
      return { success: false, statusCode: 403, error: "Forbidden." };
    }
    const isVariableRetainer = /\bvariable\b/i.test(String(job.job_type || ""));
    if (!isRetainerJob || isVariableRetainer) {
      return { success: false, statusCode: 400, error: "Splitting extra items applies only to fixed-schedule retainers." };
    }

    const { data: jobInvRows } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, job_id, accounting_invoice_id, row_offset, slot_index, amount, invoice_ref, send_date, days_to_pay, status, of_which_recharged, cost_month, raw_cells, custom_formulas, field_formulas")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .gt("row_offset", 0)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));

    const childInvs = Array.isArray(jobInvRows) ? jobInvRows : [];
    let targetInv = null;
    if (jobInvoiceId && UUID_RE.test(String(jobInvoiceId).trim())) {
      targetInv = childInvs.find((i) => i.id === String(jobInvoiceId).trim()) || null;
    }
    if (!targetInv && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))) {
      const targetOff = Number(rowOffset);
      targetInv = childInvs
        .filter((i) => Number(i.row_offset) === targetOff && parseMoney_(i.amount) > 0.005)
        .sort((a, b) => parseMoney_(b.amount) - parseMoney_(a.amount))[0] || null;
    }
    if (!targetInv?.id) {
      return { success: false, statusCode: 404, error: "Could not locate the retainer invoice to split." };
    }

    const parseAmtStrict = (v) => {
      const n = parseFloat(String(v ?? "").replace(/[£$€,\s]/g, ""));
      return Number.isFinite(n) ? Math.round(n * 100) / 100 : NaN;
    };
    const retAmt = parseAmtStrict(retainerAmount);
    const extAmt = parseAmtStrict(extraAmount);
    if (!Number.isFinite(retAmt) || retAmt < 0.01 || !Number.isFinite(extAmt) || extAmt < 0.01) {
      return { success: false, statusCode: 400, error: "Retainer and extra amounts must both be at least £0.01." };
    }
    const rechAmt = Math.max(0, Math.round(parseMoney_(targetInv.of_which_recharged) * 100) / 100);
    const liveInvTotal = Math.round(parseMoney_(targetInv.amount) * 100) / 100;
    const liveInvFee = Math.round((liveInvTotal - rechAmt) * 100) / 100;
    if (Math.abs((retAmt + extAmt) - liveInvFee) > 0.05) {
      return {
        success: false,
        statusCode: 400,
        error: `Split amounts (£${retAmt.toFixed(2)} + £${extAmt.toFixed(2)}) must equal the current invoice fee (£${liveInvFee.toFixed(2)}).`,
      };
    }

    const cleanExtraName = sanitizeFormulaInput(
      String(extraJobName || "").replace(/[\r\n]+/g, " ").trim().slice(0, 160) || "Additional hours"
    );

    const resolveIsoOrShortToDate = (raw) => {
      const s = String(raw || "").trim();
      if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
        const [yy, mm, dd] = s.split("-").map(Number);
        const dt = new Date(yy, mm - 1, dd);
        return isNaN(dt.getTime()) ? null : dt;
      }
      return parseConfirmedDate_(s);
    };
    const invSentDt = targetInv.send_date ? parseConfirmedDate_(targetInv.send_date) : null;
    const fallbackYm = /^\d{4}-\d{2}$/.test(String(periodYm || "").trim())
      ? String(periodYm).trim()
      : (invSentDt ? `${invSentDt.getFullYear()}-${String(invSentDt.getMonth() + 1).padStart(2, "0")}` : null);
    let startDt = resolveIsoOrShortToDate(extraStartDate);
    let endDt = resolveIsoOrShortToDate(extraEndDate);
    if (!startDt && fallbackYm) {
      const [yy, mm] = fallbackYm.split("-").map(Number);
      startDt = new Date(yy, mm - 1, 1);
    }
    if (!endDt && startDt) {
      endDt = new Date(startDt.getFullYear(), startDt.getMonth() + 1, 0);
    }
    if (!startDt || !endDt || isNaN(startDt.getTime()) || isNaN(endDt.getTime()) || endDt < startDt) {
      return { success: false, statusCode: 400, error: "Select a valid month or date range for the extra project." };
    }
    const extraStartSheet = toSheetDateFormat(startDt);
    const extraEndSheet = toSheetDateFormat(endDt);
    const dateConfSheet = targetInv.send_date ? toSheetDateFormat(targetInv.send_date) : extraStartSheet;

    // 1. Update original child retainer invoice amount (clearing amount formula overrides)
    const nextRetTotal = Math.round((retAmt + rechAmt) * 100) / 100;
    const nextRawCells = Array.isArray(targetInv.raw_cells) ? [...targetInv.raw_cells] : [];
    if (nextRawCells.length > 0) nextRawCells[0] = nextRetTotal;
    const nextFieldFormulas =
      targetInv.field_formulas && typeof targetInv.field_formulas === "object" && !Array.isArray(targetInv.field_formulas)
        ? { ...targetInv.field_formulas }
        : {};
    delete nextFieldFormulas.amount;
    const nextCustomFormulas =
      targetInv.custom_formulas && typeof targetInv.custom_formulas === "object" && !Array.isArray(targetInv.custom_formulas)
        ? { ...targetInv.custom_formulas }
        : {};
    for (const fk of Object.keys(nextCustomFormulas)) {
      if (fk === "0" || fk.endsWith(":0")) delete nextCustomFormulas[fk];
    }
    const origSemanticFormulas = targetInv.semantic_formulas || null;
    const nextSemanticFormulas =
      origSemanticFormulas && typeof origSemanticFormulas === "object" && !Array.isArray(origSemanticFormulas)
        ? { ...origSemanticFormulas }
        : {};
    if (nextSemanticFormulas._exact && typeof nextSemanticFormulas._exact === "object" && !Array.isArray(nextSemanticFormulas._exact)) {
      const nextExact = { ...nextSemanticFormulas._exact };
      delete nextExact.amount;
      if (Object.keys(nextExact).length > 0) nextSemanticFormulas._exact = nextExact;
      else delete nextSemanticFormulas._exact;
    }
    const { error: updInvErr } = await supabase
      .from("pulse_job_invoices")
      .update({
        amount: nextRetTotal,
        ...(nextRawCells.length > 0 ? { raw_cells: nextRawCells } : {}),
        field_formulas: nextFieldFormulas,
        custom_formulas: nextCustomFormulas,
        semantic_formulas: nextSemanticFormulas,
      })
      .eq("client_id", sbCtx.clientId)
      .eq("id", targetInv.id);
    if (updInvErr) {
      return { success: false, statusCode: 500, error: "Could not update retainer invoice amount." };
    }

    const { syncJobBridgeLayoutAfterDirectWrite } = await import("./phase8BridgeLayoutService.js");
    await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false });

    // 2. Create the ad-hoc Confirmed project for the extra amount (reusing same invoice ref/status/dates)
    const { createJobFromInvoiceDirect } = await import("./relationalWorkspaceCatalogService.js");
    const createRes = await createJobFromInvoiceDirect({
      clientSheetId: effectiveClientSheetId,
      clientName: effectiveClientName,
      masterSheetId: effectiveMasterSheetId,
      jobName: cleanExtraName,
      projectCode: "",
      revenue: extAmt,
      directCosts: 0,
      vatYesNo: job.vat_applicable || "Yes",
      projectType: "Project",
      startDate: extraStartSheet,
      endDate: extraEndSheet,
      daysToPay: targetInv.days_to_pay !== null && targetInv.days_to_pay !== undefined ? targetInv.days_to_pay : undefined,
      rechargedExpenses: 0,
      invoice: {
        client: job.customer_name || endClientName || "",
        job: cleanExtraName,
        amount: extAmt,
        ofWhichRechgd: 0,
        invoiceNo: targetInv.invoice_ref || "",
        sentDate: targetInv.send_date || extraStartSheet,
        status: targetInv.status || "Sent",
        daysToPay: targetInv.days_to_pay !== null && targetInv.days_to_pay !== undefined ? targetInv.days_to_pay : undefined,
      },
      skipCommit: true,
    });
    const rollbackSplitRetainer_ = async (orphanJobUuid = null) => {
      if (orphanJobUuid) {
        try {
          const { error: delInvErr } = await supabase
            .from("pulse_job_invoices")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("job_id", orphanJobUuid);
          if (delInvErr) console.warn("[proactiveAdvisoryAndActionChecks] rollback invoices delete:", delInvErr.message);
        } catch {}
        try {
          const { error: delMapErr } = await supabase
            .from("pulse_sheet_bridge_layout_map")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("entity_id", orphanJobUuid);
          if (delMapErr) console.warn("[proactiveAdvisoryAndActionChecks] rollback layout map delete:", delMapErr.message);
        } catch {}
        try {
          const { error: delJobErr } = await supabase
            .from("pulse_jobs")
            .delete()
            .eq("client_id", sbCtx.clientId)
            .eq("id", orphanJobUuid);
          if (delJobErr) console.warn("[proactiveAdvisoryAndActionChecks] rollback job delete:", delJobErr.message);
        } catch {}
      }
      const { error: rbInvErr } = await supabase
        .from("pulse_job_invoices")
        .update({
          amount: liveInvTotal,
          raw_cells: targetInv.raw_cells,
          field_formulas: targetInv.field_formulas,
          custom_formulas: targetInv.custom_formulas,
          semantic_formulas: origSemanticFormulas,
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", targetInv.id);
      if (!rbInvErr) {
        await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, { tabName: "Confirmed", jobId: job.id, repackSlots: false }).catch(() => {});
      }
      return rbInvErr;
    };

    if (!createRes?.success || !createRes?.jobUuid) {
      // Best-effort rollback of retainer invoice amount
      const rbInvErr = await rollbackSplitRetainer_(null);
      if (rbInvErr) {
        console.error("[proactiveAdvisoryAndActionChecks] Rollback failed for split retainer invoice:", rbInvErr.message);
        return { success: false, statusCode: 500, error: `Could not create split ad-hoc project (rollback failed: ${rbInvErr.message}).` };
      }
      return { success: false, statusCode: 500, error: "Could not create split ad-hoc project." };
    }

    const newJobId = createRes.jobUuid;
    const cleanProductLine = sanitizeFormulaInput(String(extraProductLine || job.product_line || "").trim().slice(0, 120));
    try {
      const { data: newJobRow } = await supabase
        .from("pulse_jobs")
        .select("raw_scalars")
        .eq("client_id", sbCtx.clientId)
        .eq("id", newJobId)
        .maybeSingle();
      const mergedRawScalars = {
        ...(newJobRow?.raw_scalars && typeof newJobRow.raw_scalars === "object" && !Array.isArray(newJobRow.raw_scalars)
          ? newJobRow.raw_scalars
          : {}),
        3: dateConfSheet,
        ...(cleanProductLine ? { 36: cleanProductLine } : {}),
      };
      const { error: newJobUpdErr } = await supabase
        .from("pulse_jobs")
        .update({
          date_confirmed: dateConfSheet,
          ...(cleanProductLine ? { product_line: cleanProductLine } : {}),
          raw_scalars: mergedRawScalars,
        })
        .eq("client_id", sbCtx.clientId)
        .eq("id", newJobId);
      if (newJobUpdErr) {
        await rollbackSplitRetainer_(newJobId);
        return { success: false, statusCode: 500, error: `Could not update split ad-hoc project metadata: ${newJobUpdErr.message}` };
      }
      if (targetInv.accounting_invoice_id) {
        const { error: newInvLinkErr } = await supabase
          .from("pulse_job_invoices")
          .update({ accounting_invoice_id: targetInv.accounting_invoice_id })
          .eq("client_id", sbCtx.clientId)
          .eq("job_id", newJobId);
        if (newInvLinkErr) {
          await rollbackSplitRetainer_(newJobId);
          return { success: false, statusCode: 500, error: `Could not link accounting invoice on split ad-hoc project: ${newInvLinkErr.message}` };
        }
      }

      const { applyMovedInvoiceSlotMetadataDirect } = await import("./invoiceLineAllocationsSchemaStatus.js");
      const splitBaseToken = String(targetInv.accounting_invoice_id || targetInv.invoice_ref || targetInv.id).trim();
      if (splitBaseToken) {
        await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, job.id, [
          {
            rowOffset: Number(targetInv.row_offset || 0),
            slotIndex: Number(targetInv.slot_index || 0),
            invoiceRef: targetInv.invoice_ref || "",
            accountingInvoiceId: targetInv.accounting_invoice_id || null,
            accountingLineIds: [`${splitBaseToken}:retainer`],
          },
        ]);
        await applyMovedInvoiceSlotMetadataDirect(supabase, sbCtx.clientId, newJobId, [
          {
            rowOffset: 0,
            slotIndex: 0,
            invoiceRef: targetInv.invoice_ref || "",
            accountingInvoiceId: targetInv.accounting_invoice_id || null,
            accountingLineIds: [`${splitBaseToken}:extra_project`],
          },
        ]);
      }
    } catch (splitPostErr) {
      await rollbackSplitRetainer_(newJobId);
      return { success: false, statusCode: 500, error: `Could not finalize split ad-hoc project: ${splitPostErr?.message || splitPostErr}` };
    }

    // 3. Optionally clone percentage-based commissions from the retainer onto the new project
    let copiedCommissionsCount = 0;
    const affectedTabs = ["Confirmed"];
    if (copyCommission) {
      try {
        const commFilters = [`job_id.eq.${job.id}`];
        if (job.retainer_series_id && UUID_RE.test(String(job.retainer_series_id))) {
          commFilters.push(`retainer_series_id.eq.${job.retainer_series_id}`);
        }
        const { data: existingComms } = await fetchAllPagedRows((from, to) =>
          supabase
            .from("pulse_job_commissions")
            .select("id, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, payment_trigger, spread_months, spread_anchor, timing_override_mode, timing_cutoff_day, timing_lag_days")
            .eq("client_id", sbCtx.clientId)
            .or(commFilters.join(","))
            .order("id", { ascending: true })
            .range(from, to)
        );
        const { upsertClientJobCommission } = await import("./commissionsService.js");
        const seenSig = new Set();
        for (const c of existingComms || []) {
          if (!c || c.calc_basis === "fixed_amount") continue;
          const rate = Number(c.rate_pct);
          if (!Number.isFinite(rate) || rate <= 0) continue;
          const sig = `${c.payee_type}|${c.employee_id || ""}|${c.outgoing_item_id || ""}|${c.payee_display_name || ""}|${rate}|${c.calc_basis}`;
          if (seenSig.has(sig)) continue;
          seenSig.add(sig);
          await upsertClientJobCommission({
            clientId: sbCtx.clientId,
            clientName: effectiveClientName,
            userEmail: userEmail || "system",
            supabase,
            payload: {
              jobId: newJobId,
              tabType: "confirmed",
              payeeType: c.payee_type,
              employeeId: c.employee_id || null,
              outgoingItemId: c.outgoing_item_id || null,
              payeeDisplayName: c.payee_display_name || "",
              externalPayeeName: c.payee_type === "external" ? (c.payee_display_name || "") : "",
              calcBasis: c.calc_basis,
              ratePct: rate,
              paymentTrigger: c.payment_trigger,
              spreadMonths: c.spread_months,
              spreadAnchor: c.spread_anchor,
              timingOverrideMode: c.timing_override_mode || "inherit",
              timingCutoffDay: c.timing_cutoff_day,
              timingLagDays: c.timing_lag_days,
            },
          });
          copiedCommissionsCount++;
        }
        if (copiedCommissionsCount > 0) affectedTabs.push("Outgoings");
      } catch (commErr) {
        console.warn(`[split_retainer_extra_to_project] Commission clone warning:`, commErr?.message || commErr);
      }
    }

    // 4. Single atomic projection commit
    const { commitDirectRelationalProjectionToEngine_ } = await import("./masterEngineRecomputeService.js");
    await commitDirectRelationalProjectionToEngine_(sbCtx, affectedTabs, { deferComparisonRecompute: true });

    // 5. Resolve alert & log activity
    if (alertKey) {
      await resolveSingleProactiveAlertInMemoryAndCache({
        sheets,
        acId: undefined,
        clientName: effectiveClientName,
        alertType,
        alertKey,
        resolution: `Split invoice ${targetInv.invoice_ref || ""} into £${retAmt.toFixed(2)} retainer + £${extAmt.toFixed(2)} project "${cleanExtraName}" (${userEmail || "user"})`,
        sessionId,
      }).catch(() => { });
    }
    const summaryMsg = `Split invoice ${targetInv.invoice_ref || ""}: kept £${retAmt.toFixed(2)} on retainer and moved £${extAmt.toFixed(2)} to "${cleanExtraName}"${copiedCommissionsCount > 0 ? ` (${copiedCommissionsCount} commission rule${copiedCommissionsCount === 1 ? "" : "s"} applied)` : ""}.`;
    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "SPLIT_RETAINER_INVOICE",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"}: ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved: true,
      jobUuid: job.id,
      newJobUuid: newJobId,
      alertType,
      retainerAmount: retAmt,
      extraAmount: extAmt,
      extraJobName: cleanExtraName,
      copiedCommissionsCount,
      message: summaryMsg,
    };
  }

  const isPeriodRevMode =
    alertType === "revenue_mismatch" &&
    (mode === "match_period_invoiced_revenue" || mode === "custom_period_revenue");

  if (isPeriodRevMode) {
    if (!isRetainerJob) {
      return { success: false, statusCode: 400, error: "Period-specific fee adjustment applies only to fixed retainers." };
    }
    const { data: periodInvs } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, retainer_period_id, row_offset, invoice_ref, status, amount, of_which_recharged")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);
    let livePeriodFeeTotal = 0;
    for (const inv of periodInvs || []) {
      const inPeriod = retainerPeriodId
        ? inv.retainer_period_id === retainerPeriodId || (!inv.retainer_period_id && targetRowOff !== null && Number(inv.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(inv.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      if (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) continue;
      livePeriodFeeTotal += parseMoney_(inv.amount) - parseMoney_(inv.of_which_recharged);
    }
    livePeriodFeeTotal = Math.max(0, Math.round(livePeriodFeeTotal * 100) / 100);

    let targetPeriodRev = livePeriodFeeTotal;
    if (mode === "custom_period_revenue") {
      const parsedRev = parseFloat(String(newFeeRevenue ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedRev) || parsedRev < 0 || parsedRev > 1e9) {
        return { success: false, statusCode: 400, error: "Revenue must be a valid non-negative amount." };
      }
      targetPeriodRev = Math.round(parsedRev * 100) / 100;
    }

    const { updateFixedRetainerPeriodRevenueDirect } = await import("./relationalRetainersService.js");
    const periodRes = await updateFixedRetainerPeriodRevenueDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodRevenue: targetPeriodRev,
      resetToBase: false,
      allowPlacedPeriod: true,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!periodRes?.handled || !periodRes?.success) {
      const rawErr = periodRes?.error || "Could not update retainer period expected fee.";
      return {
        success: false,
        statusCode: periodRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const diff = Math.abs(Math.round((livePeriodFeeTotal - targetPeriodRev) * 100) / 100);
    const resolved = diff <= 1.0;
    const pLbl = periodRes.periodYm || periodYm || "period";
    const summaryMsg = resolved
      ? `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} — alert resolved.`
      : `Period fee (${pLbl}) set to £${targetPeriodRev.toFixed(2)} (£${diff.toFixed(2)} difference).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "QUICK_ADJUST_PROACTIVE_JOB",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      alertType,
      retainerPeriodId: periodRes.retainerPeriodId,
      periodYm: periodRes.periodYm,
      feeRevenue: targetPeriodRev,
      billableBudget: targetPeriodRev,
      totalInvoiced: livePeriodFeeTotal,
      feeInvoiced: livePeriodFeeTotal,
      diff,
      message: summaryMsg,
    };
  }

  const isPeriodUnrecMode =
    alertType === "unreceived_expenses" &&
    (mode === "match_period_received_expenses" || mode === "zero_period_direct_costs" || mode === "custom_period_direct_costs");

  if (isPeriodUnrecMode) {
    if (!isRetainerJob) {
      return { success: false, statusCode: 400, error: "Period-specific direct cost adjustment applies only to fixed retainers." };
    }
    const { data: periodExps } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, retainer_period_id, row_offset, external_app_id, description, status, amount")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("row_offset", { ascending: true })
        .order("slot_index", { ascending: true })
    ).catch(() => ({ data: [] }));

    const targetRowOff =
      rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);

    let livePeriodRealReceived = 0;
    for (const exp of periodExps || []) {
      const inPeriod = retainerPeriodId
        ? exp.retainer_period_id === retainerPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
        : (targetRowOff !== null && Number(exp.row_offset) === targetRowOff);
      if (!inPeriod) continue;
      if (exp?.amount === "" || exp?.amount === null || exp?.amount === undefined) continue;
      if (!isPlaceholderExpense(exp.external_app_id, exp.description, exp.status)) {
        livePeriodRealReceived += parseMoney_(exp.amount);
      }
    }
    livePeriodRealReceived = Math.round(livePeriodRealReceived * 100) / 100;

    let targetPeriodDc = livePeriodRealReceived;
    if (mode === "zero_period_direct_costs") {
      targetPeriodDc = 0;
    } else if (mode === "custom_period_direct_costs") {
      const parsedDc = parseFloat(String(newDirectCosts ?? "").replace(/[£$€,\s]/g, ""));
      if (!Number.isFinite(parsedDc) || parsedDc < 0 || parsedDc > 1e9) {
        return { success: false, statusCode: 400, error: "Direct cost budget must be a valid non-negative amount." };
      }
      targetPeriodDc = Math.round(parsedDc * 100) / 100;
    }

    const { updateFixedRetainerPeriodDirectCostDirect } = await import("./relationalRetainersService.js");
    const periodRes = await updateFixedRetainerPeriodDirectCostDirect({
      clientId: sbCtx.clientId,
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      retainerSeriesId: job.retainer_series_id || null,
      retainerPeriodId: retainerPeriodId || null,
      periodIndex,
      rowOffset: targetRowOff,
      periodYm: periodYm || "",
      newPeriodDirectCosts: targetPeriodDc,
      resetToBase: false,
      isSysAdmin: Boolean(isSysAdmin),
      userEmail: String(userEmail || ""),
    });
    if (!periodRes?.handled || !periodRes?.success) {
      const rawErr = periodRes?.error || "Could not update retainer period direct cost budget.";
      return {
        success: false,
        statusCode: periodRes?.statusCode || 400,
        error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
      };
    }

    const diff = Math.max(0, Math.round((targetPeriodDc - livePeriodRealReceived) * 100) / 100);
    const resolved = diff <= 1.0;
    const pLbl = periodRes.periodYm || periodYm || "period";
    const summaryMsg = resolved
      ? `Period direct cost budget (${pLbl}) set to £${targetPeriodDc.toFixed(2)} — alert resolved.`
      : `Period direct cost budget (${pLbl}) set to £${targetPeriodDc.toFixed(2)} (£${diff.toFixed(2)} difference).`;

    scheduleWaitUntil_(() =>
      logPmaActivity({
        userEmail: userEmail || "system",
        sessionId,
        alertKey,
        fingerprintHash,
        action: "QUICK_ADJUST_PROACTIVE_JOB",
        clientName: effectiveClientName || "Unknown",
        details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
      }), 25);

    return {
      success: true,
      statusCode: 200,
      resolved,
      jobUuid: job.id,
      alertType,
      retainerPeriodId: periodRes.retainerPeriodId,
      periodYm: periodRes.periodYm,
      directCosts: targetPeriodDc,
      compareTotal: livePeriodRealReceived,
      diff,
      message: summaryMsg,
    };
  }

  let liveTotalRealInvoiced = 0;
  let liveRechargedInvoiced = 0;
  let liveFeeInvoiced = 0;
  let liveActualTotalInvoiced = 0;
  let liveActualRechargedInvoiced = 0;
  let liveActualFeeInvoiced = 0;
  let liveManualPlaceholderCount = 0;
  let liveManualPlaceholderTotal = 0;
  let liveManualPlaceholderRecharged = 0;
  let liveTotalExpenses = 0;
  let liveTotalRealReceived = 0;

  if (alertType === "revenue_mismatch") {
    const { data: jobInvoices } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_invoices")
        .select("id, invoice_ref, status, amount, of_which_recharged")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("slot_order", { ascending: true })
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] }));
    for (const inv of jobInvoices || []) {
      const amt = parseMoney_(inv?.amount);
      const rech = parseMoney_(inv?.of_which_recharged);
      if (
        (inv?.amount === "" || inv?.amount === null || inv?.amount === undefined) &&
        Math.abs(rech) < 0.005
      ) {
        continue;
      }
      liveTotalRealInvoiced += amt;
      liveRechargedInvoiced += rech;
      if (Math.abs(amt) > 0.004 || Math.abs(rech) > 0.004) {
        const cls = classifyRevenueMismatchInvoiceSlot(inv?.invoice_ref, inv?.status);
        if (cls.isManualPlaceholder) {
          liveManualPlaceholderCount++;
          liveManualPlaceholderTotal += amt;
          liveManualPlaceholderRecharged += rech;
        } else if (!cls.isAutoPlaceholder) {
          liveActualTotalInvoiced += amt;
          liveActualRechargedInvoiced += rech;
        }
      }
    }
    liveTotalRealInvoiced = Math.round(liveTotalRealInvoiced * 100) / 100;
    liveRechargedInvoiced = Math.round(liveRechargedInvoiced * 100) / 100;
    liveFeeInvoiced = Math.round((liveTotalRealInvoiced - liveRechargedInvoiced) * 100) / 100;
    liveActualTotalInvoiced = Math.round(liveActualTotalInvoiced * 100) / 100;
    liveActualRechargedInvoiced = Math.round(liveActualRechargedInvoiced * 100) / 100;
    liveActualFeeInvoiced = Math.round((liveActualTotalInvoiced - liveActualRechargedInvoiced) * 100) / 100;
    liveManualPlaceholderTotal = Math.round(liveManualPlaceholderTotal * 100) / 100;
    liveManualPlaceholderRecharged = Math.round(liveManualPlaceholderRecharged * 100) / 100;
  } else if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    const { data: jobExpenses } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_job_expenses")
        .select("id, retainer_period_id, row_offset, external_app_id, description, status, amount")
        .eq("client_id", sbCtx.clientId)
        .eq("job_id", job.id)
        .order("slot_order", { ascending: true })
        .order("id", { ascending: true })
    ).catch(() => ({ data: [] }));
    const targetRowOff =
      isRetainerJob && alertType === "unreceived_expenses" && rowOffset !== null && rowOffset !== undefined && rowOffset !== "" && Number.isInteger(Number(rowOffset))
        ? Number(rowOffset)
        : (isRetainerJob && alertType === "unreceived_expenses" && periodIndex !== null && periodIndex !== undefined && periodIndex !== "" && Number.isInteger(Number(periodIndex))
          ? Number(periodIndex) + 1
          : null);
    for (const exp of jobExpenses || []) {
      if (exp?.amount === "" || exp?.amount === null || exp?.amount === undefined) continue;
      if (isRetainerJob && alertType === "unreceived_expenses" && (retainerPeriodId || targetRowOff !== null)) {
        const inPeriod = retainerPeriodId
          ? exp.retainer_period_id === retainerPeriodId || (!exp.retainer_period_id && targetRowOff !== null && Number(exp.row_offset) === targetRowOff)
          : (targetRowOff !== null && Number(exp.row_offset) === targetRowOff);
        if (!inPeriod) continue;
      }
      const amt = parseMoney_(exp.amount);
      liveTotalExpenses += amt;
      const refVal = String(exp?.external_app_id || "").trim();
      if (!isPlaceholderExpense(refVal, exp?.description, exp?.status)) {
        liveTotalRealReceived += amt;
      }
    }
    liveTotalExpenses = Math.round(liveTotalExpenses * 100) / 100;
    liveTotalRealReceived = Math.round(liveTotalRealReceived * 100) / 100;
  }

  const rawRev = Number(job.revenue) || 0;
  const currentFeeRevenue = Math.round(
    (job.is_job_costing && rawRev === 0 && Number(job.jc_job_revenue) ? Number(job.jc_job_revenue) : rawRev) * 100
  ) / 100;
  const currentRechargedExpenses = Math.round((Number(job.recharged_expenses) || 0) * 100) / 100;
  const currentDirectCosts = Math.round((Number(job.direct_costs) || 0) * 100) / 100;

  const calc = computeQuickProactiveJobAdjustment_({
    alertType,
    mode,
    currentFeeRevenue,
    currentRechargedExpenses,
    currentDirectCosts,
    currentStartDate: job.start_date || "",
    currentEndDate: job.end_date || "",
    liveFeeInvoiced,
    liveRechargedInvoiced,
    liveTotalRealInvoiced,
    liveActualFeeInvoiced,
    liveActualRechargedInvoiced,
    liveActualTotalInvoiced,
    liveManualPlaceholderCount,
    liveManualPlaceholderTotal,
    liveManualPlaceholderRecharged,
    liveTotalExpenses,
    liveTotalRealReceived,
    includeRecharged: Boolean(includeRecharged),
    newFeeRevenue,
    newRechargedExpenses,
    newDirectCosts,
    newStartDate,
  });

  if (!calc.valid) {
    return { success: false, statusCode: 400, error: calc.error || "Invalid adjustment." };
  }

  const parentRow = Number(job.sheet_row_num) || (Number.isInteger(parsedRow) && parsedRow >= 2 ? parsedRow : 2);
  const normalizedUpdates = [];
  const feeChanged = calc.updates.feeRevenue !== undefined && Math.abs(calc.updates.feeRevenue - currentFeeRevenue) >= 0.01;
  const rechChanged = calc.updates.rechargedExpenses !== undefined && Math.abs(calc.updates.rechargedExpenses - currentRechargedExpenses) >= 0.01;
  if (calc.updates.feeRevenue !== undefined && (mode !== "match_actual_invoices_remove_placeholders" || feeChanged)) {
    normalizedUpdates.push({
      cellRef: `AG${parentRow}`,
      value: String(calc.updates.feeRevenue),
      _coord: { colLetters: "AG", rowNum: parentRow, cellRef: `AG${parentRow}` },
    });
  }
  if (rechChanged) {
    normalizedUpdates.push({
      cellRef: `R${parentRow}`,
      value: String(calc.updates.rechargedExpenses),
      _coord: { colLetters: "R", rowNum: parentRow, cellRef: `R${parentRow}` },
    });
  }
  if (calc.updates.directCosts !== undefined) {
    normalizedUpdates.push({
      cellRef: `AH${parentRow}`,
      value: String(calc.updates.directCosts),
      _coord: { colLetters: "AH", rowNum: parentRow, cellRef: `AH${parentRow}` },
    });
  }
  if (/** @type {any} */ (calc.updates).startDateSheet) {
    normalizedUpdates.push({
      cellRef: `AL${parentRow}`,
      value: String(/** @type {any} */ (calc.updates).startDateSheet),
      _coord: { colLetters: "AL", rowNum: parentRow, cellRef: `AL${parentRow}` },
    });
  }
  if (/** @type {any} */ (calc.updates).endDateSheet) {
    normalizedUpdates.push({
      cellRef: `AM${parentRow}`,
      value: String(/** @type {any} */ (calc.updates).endDateSheet),
      _coord: { colLetters: "AM", rowNum: parentRow, cellRef: `AM${parentRow}` },
    });
  }

  if (normalizedUpdates.length > 0) {
    /** @type {any} */
    const updateRes = await updateJobFieldsDirect({
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      rowNum: parentRow,
      jobUuid: job.id,
      normalizedUpdates,
      endClientName: job.customer_name || endClientName,
      jobName: job.job_name || jobName,
      isSysAdmin: Boolean(isSysAdmin),
      canOverrideCrm: Boolean(canOverrideCrm),
      confirmFormulaOverride: Boolean(confirmFormulaOverride),
      crmOverride: Boolean(crmOverride),
      crmOverrideNote: String(crmOverrideNote || ""),
      userEmail: String(userEmail || ""),
      userRole: String(userRole || ""),
    });

    if (!updateRes?.handled) {
      return { success: false, statusCode: 500, error: "Direct job update is unavailable for this client." };
    }

    if (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride || updateRes.success === false) {
      const rawErr = updateRes.error || updateRes.message || "Could not update job.";
      const safeErr = isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr);
      return {
        ...updateRes,
        success: false,
        statusCode: updateRes.statusCode || (updateRes.requiresCrmOverride || updateRes.requiresFormulaOverride ? 409 : 400),
        error: safeErr,
        ...(typeof updateRes.message === "string" ? { message: isSysAdmin ? updateRes.message : sanitizeSpreadsheetTerms(updateRes.message) } : {}),
      };
    }

    if (isRetainerJob && alertType === "unreceived_expenses" && calc.updates.directCosts !== undefined) {
      try {
        const [{ runRebalanceAndNormalizeJobItems }, periodsRes, invsRes, expsRes, tols] = await Promise.all([
          import("./domain/jobItemsDomainService.js"),
          supabase.from("pulse_retainer_periods").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("period_index", { ascending: true }),
          supabase.from("pulse_job_invoices").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
          supabase.from("pulse_job_expenses").select("*").eq("client_id", sbCtx.clientId).eq("job_id", job.id).order("row_offset", { ascending: true }).order("slot_index", { ascending: true }),
          import("./sharedHelpers.js").then(({ getToleranceValues }) =>
            getToleranceValues(null, effectiveMasterSheetId || effectiveClientSheetId, {
              clientName: effectiveClientName,
              clientId: sbCtx.clientId,
            }).catch(() => ({}))
          ),
        ]);
        const updatedJobSnap = { ...job, direct_costs: calc.updates.directCosts };
        const existingExpRows = expsRes?.data || [];
        const rebRes = runRebalanceAndNormalizeJobItems({
          tabName: "Confirmed",
          job: updatedJobSnap,
          retainerPeriods: periodsRes?.data || [],
          seriesRecord: null,
          invoices: invsRes?.data || [],
          expenses: existingExpRows,
          tolerances: tols,
          normalizeKind: "expense",
          clientId: sbCtx.clientId,
          clientName: effectiveClientName,
        });
        const nextExps = rebRes?.expenses || existingExpRows;
        const exIds = new Set(existingExpRows.map((e) => e.id).filter(Boolean));
        const nxIds = new Set(nextExps.map((e) => e.id).filter(Boolean));
        const prevById = new Map(existingExpRows.filter((e) => e?.id).map((e) => [e.id, e]));
        const toUpsert = nextExps.filter((e) => {
          if (!e?.id || !exIds.has(e.id)) return false;
          const prev = prevById.get(e.id);
          return (
            Number(prev?.amount) !== Number(e.amount) ||
            Number(prev?.row_offset) !== Number(e.row_offset) ||
            Number(prev?.slot_index) !== Number(e.slot_index) ||
            String(prev?.vat_applicable || "") !== String(e.vat_applicable || "") ||
            String(prev?.received_date || "") !== String(e.received_date || "") ||
            String(prev?.description || "") !== String(e.description || "")
          );
        });
        const toInsert = nextExps.filter((e) => !e?.id || !exIds.has(e.id));
        const toDelete = existingExpRows.filter((e) => e?.id && !nxIds.has(e.id)).map((e) => e.id);
        if (toUpsert.length > 0) {
          const { error: upErr } = await supabase.from("pulse_job_expenses").upsert(toUpsert, { onConflict: "id" });
          if (upErr) return { success: false, statusCode: 500, error: `Failed updating rebalanced retainer direct costs: ${upErr.message}` };
        }
        if (toInsert.length > 0) {
          const { error: insErr } = await supabase.from("pulse_job_expenses").insert(toInsert);
          if (insErr) return { success: false, statusCode: 500, error: `Failed inserting rebalanced retainer direct costs: ${insErr.message}` };
        }
        if (toDelete.length > 0) {
          const { error: delErr } = await supabase.from("pulse_job_expenses").delete().eq("client_id", sbCtx.clientId).in("id", toDelete);
          if (delErr) return { success: false, statusCode: 500, error: `Failed deleting obsolete rebalanced retainer direct costs: ${delErr.message}` };
        }
        if (toUpsert.length > 0 || toInsert.length > 0 || toDelete.length > 0) {
          const { syncJobBridgeLayoutAfterDirectWrite } = await import("./phase8BridgeLayoutService.js");
          await syncJobBridgeLayoutAfterDirectWrite(supabase, sbCtx, {
            tabName: "Confirmed",
            jobId: job.id,
            repackSlots: false,
          }).catch(() => {});
        }
      } catch (rebErr) {
        console.warn("[handleQuickAdjustProactiveJob] Non-fatal retainer DC rebalance warning:", rebErr?.message || rebErr);
      }
    }
  }

  let remRes = null;
  if (calc.removeManualPlaceholders) {
    remRes = await removePlaceholderInvoicesFromJobDirect({
      clientSheetId: effectiveClientSheetId,
      masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName,
      tabName: "Confirmed",
      jobUuid: job.id,
      rowNum: parentRow,
    });
    if (!remRes?.handled) {
      return { success: false, statusCode: 500, error: "Direct placeholder removal is unavailable for this client." };
    }
    if (remRes.success === false) {
      const rawRemErr = remRes.error || "Could not remove manual placeholders.";
      return {
        success: false,
        statusCode: remRes.statusCode || 400,
        error: isSysAdmin ? rawRemErr : sanitizeSpreadsheetTerms(rawRemErr),
      };
    }
  }

  let scaleRes = null;
  if (calc.scaleManualPlaceholders) {
    scaleRes = await scaleManualPlaceholderInvoicesDirect({
      clientId: sbCtx.clientId, clientSheetId: effectiveClientSheetId, masterSheetId: effectiveMasterSheetId,
      clientName: effectiveClientName, tabName: "Confirmed", jobUuid: job.id, rowNum: parentRow,
    });
    if (!scaleRes?.handled) return { success: false, statusCode: 500, error: "Direct placeholder scaling is unavailable for this client." };
    if (scaleRes.success === false) {
      const rawScaleErr = scaleRes.error || "Could not scale manual placeholders.";
      return { success: false, statusCode: scaleRes.statusCode || 400, error: isSysAdmin ? rawScaleErr : sanitizeSpreadsheetTerms(rawScaleErr) };
    }
  }

  let summaryMsg = "Job updated.";
  let removedPhCount = 0;
  if (alertType === "revenue_mismatch") {
    if (mode === "match_actual_invoices_remove_placeholders") {
      removedPhCount = Math.max(remRes?.removedManualCount || 0, liveManualPlaceholderCount);
      const phPhrase = `${removedPhCount} manual placeholder${removedPhCount === 1 ? "" : "s"}`;
      if (removedPhCount > 0) {
        if (feeChanged || rechChanged) {
          summaryMsg = calc.resolved
            ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} and ${phPhrase} removed — alert resolved.`
            : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} and ${phPhrase} removed (difference £${calc.diff.toFixed(2)}).`;
        } else {
          summaryMsg = calc.resolved
            ? `Removed ${phPhrase} (revenue already matches actual invoices at £${calc.updates.feeRevenue.toFixed(2)}) — alert resolved.`
            : `Removed ${phPhrase} (difference £${calc.diff.toFixed(2)}).`;
        }
      } else if (feeChanged || rechChanged) {
        summaryMsg = calc.resolved
          ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} — alert resolved.`
          : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} (difference £${calc.diff.toFixed(2)}).`;
      } else {
        summaryMsg = calc.resolved
          ? `No manual placeholders remain and revenue matches actual invoices (£${calc.updates.feeRevenue.toFixed(2)}) — alert resolved.`
          : `No manual placeholders remain (difference £${calc.diff.toFixed(2)}).`;
      }
    } else if (mode === "match_placeholders_to_revenue" && scaleRes) {
      const sCount = Number(scaleRes.scaledCount) || 0;
      const phPhrase = `${sCount} manual placeholder${sCount === 1 ? "" : "s"}${sCount > 1 ? " proportionally" : ""}`;
      summaryMsg = scaleRes.resolved
        ? `Reduced ${phPhrase} to £${Number(scaleRes.manualPlaceholderTotal || 0).toFixed(2)} to match revenue (£${Number(scaleRes.billableBudget || 0).toFixed(2)}) — alert resolved.`
        : `Reduced ${phPhrase} to £${Number(scaleRes.manualPlaceholderTotal || 0).toFixed(2)} (difference £${Number(scaleRes.diff || 0).toFixed(2)}).`;
    } else {
      summaryMsg = calc.resolved
        ? `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} — alert resolved.`
        : `Revenue updated to £${calc.updates.feeRevenue.toFixed(2)} (difference £${calc.diff.toFixed(2)}).`;
    }
  } else if (alertType === "direct_costs_mismatch" || alertType === "unreceived_expenses") {
    summaryMsg = calc.resolved
      ? `Direct cost budget updated to £${calc.updates.directCosts.toFixed(2)} — alert resolved.`
      : `Direct cost budget updated to £${calc.updates.directCosts.toFixed(2)} (£${calc.diff.toFixed(2)} difference).`;
  } else if (alertType === "uninvoiced_new_job") {
    summaryMsg = calc.resolved
      ? `Start date updated to ${/** @type {any} */ (calc.updates).startDateSheet} — alert resolved.`
      : `Start date updated to ${/** @type {any} */ (calc.updates).startDateSheet}.`;
  }

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "QUICK_ADJUST_PROACTIVE_JOB",
      clientName: effectiveClientName || "Unknown",
      details: `${job.customer_name || endClientName || "client"} — ${job.job_name || jobName || "job"} (${alertType}): ${summaryMsg}`,
    }), 25);

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["jobs", "retainers", "invoices", "outgoings", "cash", "views", "dashboard"]
  ).catch(() => { });

  return {
    success: true,
    statusCode: 200,
    jobUuid: job.id,
    alertType,
    ...(calc.removeManualPlaceholders ? { removedManualPlaceholderCount: removedPhCount } : {}),
    ...calc,
    ...(scaleRes ? {
      scaledManualPlaceholderCount: scaleRes.scaledCount || 0,
      billableBudget: scaleRes.billableBudget, totalInvoiced: scaleRes.totalInvoiced, feeInvoiced: scaleRes.feeInvoiced,
      rechargedInvoiced: scaleRes.rechargedInvoiced, manualPlaceholderCount: scaleRes.manualPlaceholderCount,
      manualPlaceholderTotal: scaleRes.manualPlaceholderTotal, manualPlaceholderFee: scaleRes.manualPlaceholderFee,
      manualPlaceholderRecharged: scaleRes.manualPlaceholderRecharged, actualTotalInvoiced: scaleRes.actualTotalInvoiced,
      actualFeeInvoiced: scaleRes.actualFeeInvoiced, actualRechargedInvoiced: scaleRes.actualRechargedInvoiced,
      diff: scaleRes.diff, resolved: Boolean(scaleRes.resolved),
    } : { resolved: Boolean(calc.resolved) }),
    message: summaryMsg,
  };
  });
}

const CREDIT_NOTE_EXCLUDED_STATUSES_ = new Set(["VOIDED", "DELETED", "PAID", "DRAFT", "SUBMITTED"]);

function parseCreditNoteMetaJson_(rowOrRawRow) {
  if (rowOrRawRow && typeof rowOrRawRow === "object" && !Array.isArray(rowOrRawRow)) {
    return extractCreditNoteMetaFromInvoiceRow(rowOrRawRow);
  }
  const rawRow = rowOrRawRow;
  if (!Array.isArray(rawRow) || rawRow.length < 20) return null;
  return extractCreditNoteMetaFromInvoiceRow({ raw_row: rawRow });
}

function normalizeCreditNoteRefForMatch_(raw) {
  return String(raw ?? "").replace(/^'/, "").replace(/^#/, "").trim().toLowerCase();
}

function normalizeParentCreditNoteNumber_(rawInvNo, cnMeta) {
  const clean = String(rawInvNo ?? "").replace(/^'/, "").trim();
  if (!clean) return "";
  // Xero Lines-mode expands multi-line credit notes into "<CN_NUMBER>-<lineIndex>" sharing raw_row[19] parent metadata
  if (cnMeta && cnMeta.isCreditNote) {
    return clean.replace(/-\d+$/, "");
  }
  return clean;
}

function collectPlacedInvoiceRefsFromPulse_(sharedData) {
  const refToJobName = new Map();
  const addRef = (rawRef, jobName) => {
    const norm = normalizeCreditNoteRefForMatch_(rawRef);
    if (!norm || refToJobName.has(norm)) return;
    refToJobName.set(norm, String(jobName || "").trim());
  };

  const relBundle = sharedData?.relationalBundle;
  if (relBundle?.invoicesByJobId instanceof Map) {
    const jobsById = new Map();
    const rowJobValues = relBundle.confirmedJobsByRow instanceof Map
      ? Array.from(relBundle.confirmedJobsByRow.values())
      : [];
    for (const j of [...(relBundle.confirmedJobs || []), ...(relBundle.pipelineJobs || []), ...rowJobValues]) {
      if (j?.id && !jobsById.has(j.id)) jobsById.set(j.id, j);
    }
    for (const [jobId, slots] of relBundle.invoicesByJobId.entries()) {
      const job = jobsById.get(jobId);
      const jName = job ? [job.customer_name, job.job_name].filter(Boolean).join(" - ") : "";
      for (const s of slots || []) {
        if (!s || s.is_placeholder) continue;
        addRef(s.invoice_ref, jName);
      }
    }
    return refToJobName;
  }

  const confirmedRows = Array.isArray(sharedData?.confirmedData) ? sharedData.confirmedData : [];
  for (let r = 1; r < confirmedRows.length; r++) {
    const row = confirmedRows[r] || [];
    const jName = [String(row[0] || "").trim(), String(row[1] || "").trim()].filter(Boolean).join(" - ");
    for (const refCol of [42, 49, 56]) {
      const val = String(row[refCol] || "").trim();
      if (val && !isPlaceholderInvoice(val, "")) {
        addRef(val, jName);
      }
    }
  }
  return refToJobName;
}

export async function checkUnallocatedCreditNotes_(
  clientName,
  clientSheetId,
  masterSheetId,
  sharedData,
  _sheets,
  { now = new Date() } = {}
) {
  const alerts = [];
  const acctToolLabel = formatAccountingToolName_(sharedData?.accountingTool);

  try {
    let rows = Array.isArray(sharedData?.relationalBundle?.accountingInvoices)
      ? sharedData.relationalBundle.accountingInvoices
      : null;

    if (!rows) {
      const sb = getSupabaseAdmin();
      if (!sb || !isSupabaseConfigured()) return [];
      const sbCtx = await resolveSupabaseSheetContext({ clientName, clientSheetId, masterSheetId }).catch(() => null);
      if (!sbCtx?.clientId) return [];
      const p12Status = await checkPhase12Stage2SchemaStatus({ supabase: sb });
      const invSelectCols = p12Status.creditNoteMetaReady
        ? "id, external_id, invoice_number, contact_name, description, reference, issue_date, status, invoice_type, total, amount_due, currency_code, credit_note_meta, raw_row"
        : "id, external_id, invoice_number, contact_name, description, reference, issue_date, status, invoice_type, total, amount_due, currency_code, raw_row";
      const { data: fetched, error: fetchErr } = await fetchAllPagedRows(
        () =>
          sb
            .from("accounting_invoices")
            .select(invSelectCols)
            .eq("client_id", sbCtx.clientId)
            .eq("record_kind", "invoice")
            .order("id", { ascending: true }),
        1000
      );
      if (fetchErr || !Array.isArray(fetched)) {
        markProactiveCheckFailed_(sharedData, "unallocated_credit_note");
        return [];
      }
      rows = fetched;
    }

    if (!rows.length) return [];

    const today = now instanceof Date && !isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
    today.setHours(0, 0, 0, 0);

    const groupedByParent = new Map();
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const invType = String(row.invoice_type || "").trim().toUpperCase();
      const cnMeta = parseCreditNoteMetaJson_(row);
      const isCreditNote = invType === "ACCRECCREDIT" || invType === "CREDITMEMO" || Boolean(cnMeta?.isCreditNote);
      if (!isCreditNote) continue;

      const status = String(row.status || "").trim().toUpperCase();
      if (CREDIT_NOTE_EXCLUDED_STATUSES_.has(status)) continue;

      const parentCnNo = normalizeParentCreditNoteNumber_(row.invoice_number, cnMeta);
      const normKey = normalizeCreditNoteRefForMatch_(parentCnNo) || String(row.external_id || row.id || "");
      if (!normKey) continue;

      const rowTotal = Math.abs(parseMoney_(row.total));
      const rowDue = Math.abs(parseMoney_(row.amount_due));
      const metaRem = cnMeta && cnMeta.remainingCredit !== undefined && cnMeta.remainingCredit !== null
        ? Number(cnMeta.remainingCredit)
        : NaN;

      if (!groupedByParent.has(normKey)) {
        groupedByParent.set(normKey, {
          normKey,
          accountingInvoiceId: row.id || null,
          creditNoteNumber: parentCnNo || String(row.invoice_number || "").trim() || String(row.external_id || ""),
          externalId: String(row.external_id || "").trim(),
          contactName: String(row.contact_name || "").trim(),
          issueDateRaw: row.issue_date || "",
          status: String(row.status || "").trim(),
          currencyCode: String(row.currency_code || "GBP").trim() || "GBP",
          totalAmount: rowTotal,
          summedDue: rowDue,
          metaRemainingCredit: Number.isFinite(metaRem) ? metaRem : null,
          allocatedInvoiceNumbers: Array.isArray(cnMeta?.allocatedInvoiceNumbers)
            ? [...new Set(cnMeta.allocatedInvoiceNumbers.map(x => String(x || "").trim()).filter(Boolean))]
            : [],
        });
      } else {
        const existing = groupedByParent.get(normKey);
        existing.totalAmount = Math.round((existing.totalAmount + rowTotal) * 100) / 100;
        existing.summedDue = Math.round((existing.summedDue + rowDue) * 100) / 100;
        if (existing.metaRemainingCredit === null && Number.isFinite(metaRem)) {
          existing.metaRemainingCredit = metaRem;
        }
        if (Array.isArray(cnMeta?.allocatedInvoiceNumbers)) {
          const merged = new Set([
            ...existing.allocatedInvoiceNumbers,
            ...cnMeta.allocatedInvoiceNumbers.map(x => String(x || "").trim()).filter(Boolean),
          ]);
          existing.allocatedInvoiceNumbers = Array.from(merged);
        }
      }
    }

    if (groupedByParent.size === 0) return [];

    const placedRefsMap = collectPlacedInvoiceRefsFromPulse_(sharedData);

    // Exclude permanently ignored credit notes
    const ignoredCnKeys = new Set();
    try {
      const sbCtxIg = sharedData?.sbCtx || (await resolveSupabaseSheetContext({ clientName, clientSheetId, masterSheetId }).catch(() => null));
      if (sbCtxIg?.clientId) {
        const { loadIgnoredAccountingItemsForClient } = await import("./ignoredAccountingItemsService.js");
        const igItems = await loadIgnoredAccountingItemsForClient(sbCtxIg.clientId, {
          itemType: "invoice",
        }).catch(() => []);
        for (const ig of Array.isArray(igItems) ? igItems : []) {
          if (ig?.itemType !== "invoice") continue;
          if (ig?.itemKey) ignoredCnKeys.add(normalizeCreditNoteRefForMatch_(ig.itemKey));
          if (ig?.externalId) ignoredCnKeys.add(String(ig.externalId).trim().toLowerCase());
        }
      }
    } catch { }

    for (const cn of groupedByParent.values()) {
      const cnRefNorm = normalizeCreditNoteRefForMatch_(cn.creditNoteNumber);
      if (
        (cn.normKey && ignoredCnKeys.has(normalizeCreditNoteRefForMatch_(cn.normKey))) ||
        (cnRefNorm && ignoredCnKeys.has(cnRefNorm)) ||
        (cn.externalId && ignoredCnKeys.has(cn.externalId.toLowerCase()))
      ) {
        continue;
      }
      const remainingCredit = cn.metaRemainingCredit !== null ? cn.metaRemainingCredit : cn.summedDue;
      if (!(remainingCredit > 0.01)) continue;

      const parsedIssueDate = parseConfirmedDate_(cn.issueDateRaw);
      if (!parsedIssueDate) continue;
      const issueMidnight = new Date(parsedIssueDate.getFullYear(), parsedIssueDate.getMonth(), parsedIssueDate.getDate());
      const ageDays = Math.floor((today.getTime() - issueMidnight.getTime()) / (24 * 60 * 60 * 1000));
      if (!(ageDays > 14)) continue;

      const placedInPulse = placedRefsMap.has(normalizeCreditNoteRefForMatch_(cn.creditNoteNumber));
      const matchedJobName = placedInPulse ? (placedRefsMap.get(normalizeCreditNoteRefForMatch_(cn.creditNoteNumber)) || "") : "";
      const formattedIssueDate = toSheetDateFormat(issueMidnight) || String(cn.issueDateRaw || "");
      const partialNote = cn.allocatedInvoiceNumbers.length > 0
        ? ` Partially allocated to: ${cn.allocatedInvoiceNumbers.join(", ")}.`
        : "";
      const pulseNote = placedInPulse
        ? ` Placed in Pulse${matchedJobName ? ` (${matchedJobName})` : ""}.`
        : " Not yet placed in Pulse.";

      alerts.push({
        alertType: "unallocated_credit_note",
        alertKey: `unallocated_credit_note|${clientName}|${cn.normKey}`,
        clientName,
        accountingTool: acctToolLabel,
        heading: `Unallocated credit note — ${cn.creditNoteNumber || "Credit note"}`,
        detail: `${cn.contactName || "Customer"} | Credit note ${cn.creditNoteNumber} issued ${formattedIssueDate} (${ageDays} days old): £${remainingCredit.toFixed(2)} of £${cn.totalAmount.toFixed(2)} remains unallocated in ${acctToolLabel}.${partialNote}${pulseNote}`,
        creditNoteNumber: cn.creditNoteNumber,
        ...(cn.accountingInvoiceId ? { accountingInvoiceId: cn.accountingInvoiceId } : {}),
        contactName: cn.contactName,
        issueDate: formattedIssueDate,
        ageDays,
        totalAmount: cn.totalAmount.toFixed(2),
        remainingCredit: remainingCredit.toFixed(2),
        currencyCode: cn.currencyCode,
        placedInPulse,
        matchedJobName,
        metadata: {
          creditNoteNumber: cn.creditNoteNumber,
          ...(cn.accountingInvoiceId ? { accountingInvoiceId: cn.accountingInvoiceId } : {}),
          contactName: cn.contactName,
          issueDate: formattedIssueDate,
          ageDays,
          totalAmount: cn.totalAmount.toFixed(2),
          remainingCredit: remainingCredit.toFixed(2),
          currencyCode: cn.currencyCode,
          status: cn.status,
          allocatedInvoiceNumbers: cn.allocatedInvoiceNumbers,
          placedInPulse,
          matchedJobName,
          accountingTool: acctToolLabel,
          externalId: cn.externalId,
        },
      });
    }
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "unallocated_credit_note");
    console.warn(`Error in checkUnallocatedCreditNotes_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Proactive check for CRM-imported commission agreements whose payee string could
 * not yet be matched to an employee, contractor, or saved payee alias (`payee_type = 'unlinked'`).
 * Emits one grouped action-required alert per distinct normalised payee alias for `/pma/alerts`.
 */
export async function checkUnlinkedCommissionPayees_(
  clientId,
  clientName,
  { supabase: supabaseOverride = null, sharedData = null } = {}
) {
  const alerts = [];
  const sb = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return alerts;

  try {
    let resolvedClientId = clientId || null;
    if (!resolvedClientId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        resolvedClientId = ctx?.clientId || null;
      } catch {
        resolvedClientId = null;
      }
    }
    if (!resolvedClientId) return alerts;

    const schema = await checkCommissionsSchemaStatus(sb);
    if (!schema.schemaReady) return alerts;

    const { data: unlinkedRows, error: unlErr } = await fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_commissions")
        .select("id, job_id, retainer_series_id, tab_type, payee_display_name, crm_raw_payee, calc_basis, rate_pct, fixed_amount")
        .eq("client_id", resolvedClientId)
        .eq("payee_type", "unlinked")
        .order("id", { ascending: true })
        .range(from, to)
    );

    if (unlErr) {
      markProactiveCheckFailed_(sharedData, "unlinked_commission_payee");
      return alerts;
    }
    if (!Array.isArray(unlinkedRows) || unlinkedRows.length === 0) {
      return alerts;
    }

    const commIds = unlinkedRows.map((r) => r.id).filter(Boolean);
    const hasJobs = unlinkedRows.some((r) => Boolean(r.job_id));
    const hasSeries = unlinkedRows.some((r) => Boolean(r.retainer_series_id));

    const [jobsRes, seriesRes, instRes, empRes, outgRes, kiRes, accDcRes] = await Promise.all([
      hasJobs
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_jobs")
              .select("id, customer_name, job_name, project_code, tab_type")
              .eq("client_id", resolvedClientId).order("id", { ascending: true })
          )
        : Promise.resolve({ data: [] }),
      hasSeries
        ? sb
            .from("pulse_retainer_series")
            .select("id, customer_name, series_name, project_code, tab_type")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      commIds.length > 0
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_job_commission_instalments")
              .select("commission_id, unweighted_amount, effective_amount, status")
              .eq("client_id", resolvedClientId)
              .in("commission_id", commIds).order("id", { ascending: true })
          )
        : Promise.resolve({ data: [] }),
      sb.from("pulse_employees").select("id, employee_name, end_date, raw_scalars").eq("client_id", resolvedClientId),
      fetchAllPagedRows((from, to) =>
        sb
          .from("pulse_outgoing_items")
          .select("id, name, section, row_type, sheet_row_num, delivery_pct")
          .eq("client_id", resolvedClientId)
          .order("id", { ascending: true })
          .range(from, to)
      ),
      sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", resolvedClientId)
        .maybeSingle(),
      (async () => {
        try {
          return await fetchAllPagedRows(() =>
            sb
              .from("accounting_direct_costs")
              .select("supplier_name, vat_amount, bill_details")
              .eq("client_id", resolvedClientId).order("id", { ascending: true })
          );
        } catch {
          return { data: [] };
        }
      })(),
    ]);

    const jobById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
    const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
    const instsByCommId = new Map();
    for (const inst of instRes.data || []) {
      if (!inst?.commission_id) continue;
      if (!instsByCommId.has(inst.commission_id)) instsByCommId.set(inst.commission_id, []);
      instsByCommId.get(inst.commission_id).push(inst);
    }

    const employeeOptions = (empRes.data || [])
      .filter((e) => e?.id && !e?.raw_scalars?._isSystemCommissionRow && String(e?.employee_name || "").trim())
      .map((e) => ({ id: e.id, name: String(e.employee_name || "").trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const allOutgRows = outgRes.data || [];
    const contractorOptions = allOutgRows
      .filter((c) => {
        if (!c?.id || c?.row_type === "header" || c?.section !== "contractor") return false;
        const n = String(c?.name || "").trim();
        return Boolean(n) && n.toLowerCase() !== "hide";
      })
      .map((c) => ({ id: c.id, name: String(c.name || "").trim() }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const expenseCategoryOptions = allOutgRows
      .filter((c) => {
        if (!c?.id || c?.row_type === "header") return false;
        const isExp = c.section === "expense" || (Number(c.sheet_row_num) >= 126 && Number(c.sheet_row_num) <= 223);
        if (!isExp) return false;
        const n = String(c?.name || "").trim();
        return Boolean(n) && n.toLowerCase() !== "hide";
      })
      .map((c) => ({
        id: c.id,
        name: String(c.name || "").trim(),
        costType: toNum(c.delivery_pct, 0) >= 0.5 ? "delivery" : "non_delivery",
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const commCfg = normalizeClientCommissionsConfig(kiRes?.data?.key_info_extra?.commissions);
    const directCostOptions = extractDirectCostSupplierPayees(accDcRes?.data || []);
    const extOptionByNorm = new Map();
    for (const ep of commCfg.externalPayees || []) {
      const k = normalizePayeeAliasKey(ep?.name);
      if (k && !extOptionByNorm.has(k)) {
        extOptionByNorm.set(k, {
          name: ep.name,
          defaultCostType: ep.defaultCostType || "delivery",
          vatApplicable: ep.vatApplicable || "No",
          source: "saved",
        });
      }
    }
    for (const dc of directCostOptions) {
      const k = normalizePayeeAliasKey(dc?.name);
      if (k && !extOptionByNorm.has(k)) {
        extOptionByNorm.set(k, {
          name: dc.name,
          defaultCostType: dc.defaultCostType || "delivery",
          vatApplicable: dc.vatApplicable || "No",
          source: "direct_cost",
        });
      }
    }
    const externalPayeeOptions = [...extOptionByNorm.values()].sort((a, b) => a.name.localeCompare(b.name));

    const grouped = new Map();
    for (const agr of unlinkedRows) {
      const rawName = String(agr.crm_raw_payee || agr.payee_display_name || "Unassigned payee").trim() || "Unassigned payee";
      const aliasNorm = normalizePayeeAliasKey(rawName) || "unassigned";
      if (!grouped.has(aliasNorm)) {
        grouped.set(aliasNorm, {
          aliasRaw: rawName,
          aliasNormalized: aliasNorm,
          agreements: [],
          deals: [],
          totalUnweighted: 0,
          totalEffective: 0,
        });
      }
      const g = grouped.get(aliasNorm);
      g.agreements.push(agr);

      const job = agr.job_id ? jobById.get(agr.job_id) || null : null;
      const series = agr.retainer_series_id ? seriesById.get(agr.retainer_series_id) || null : null;
      const agrInsts = (instsByCommId.get(agr.id) || []).filter((i) => i.status !== "cancelled");
      let agrUnw = 0;
      let agrEff = 0;
      for (const inst of agrInsts) {
        agrUnw = round2(agrUnw + toNum(inst.unweighted_amount, 0));
        agrEff = round2(agrEff + toNum(inst.effective_amount, 0));
      }
      g.totalUnweighted = round2(g.totalUnweighted + agrUnw);
      g.totalEffective = round2(g.totalEffective + agrEff);

      g.deals.push({
        commissionId: agr.id,
        jobId: agr.job_id || null,
        retainerSeriesId: agr.retainer_series_id || null,
        customerName: String(job?.customer_name || series?.customer_name || "").trim(),
        jobName: String(job?.job_name || series?.series_name || "").trim(),
        projectCode: String(job?.project_code || series?.project_code || "").trim(),
        tabType: String(job?.tab_type || series?.tab_type || agr.tab_type || "confirmed").toLowerCase(),
        effectiveAmount: agrEff,
      });
    }

    const sortedGroups = [...grouped.values()].sort((a, b) =>
      a.aliasNormalized.localeCompare(b.aliasNormalized)
    );

    for (const g of sortedGroups) {
      const count = g.agreements.length;
      const effStr = g.totalEffective.toFixed(2);
      const unwStr = g.totalUnweighted.toFixed(2);
      alerts.push({
        alertType: "unlinked_commission_payee",
        alertKey: `unlinked_commission_payee|${clientName}|${g.aliasNormalized}`,
        clientId: resolvedClientId,
        clientName,
        aliasRaw: g.aliasRaw,
        aliasNormalized: g.aliasNormalized,
        agreementCount: count,
        totalUnweightedAmount: unwStr,
        totalEffectiveAmount: effStr,
        heading: `Unlinked commission payee — ${g.aliasRaw}`,
        detail: `${count} commission ${count === 1 ? "agreement" : "agreements"} (£${effStr}) for "${g.aliasRaw}" must be linked to an employee or external payee before payouts can be projected.`,
        metadata: {
          clientId: resolvedClientId,
          aliasRaw: g.aliasRaw,
          aliasNormalized: g.aliasNormalized,
          agreementCount: count,
          totalUnweightedAmount: unwStr,
          totalEffectiveAmount: effStr,
          deals: g.deals.slice(0, 20),
          employeeOptions,
          contractorOptions,
          externalPayeeOptions,
          expenseCategoryOptions,
        },
      });
    }
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "unlinked_commission_payee");
    console.warn(`Error in checkUnlinkedCommissionPayees_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Proactive check for `on_client_payment` commission instalments that have become `payable`
 * because the linked client invoice was paid, and have not yet been billed or paid.
 * Alerts PMA advisors/managers so they can inform the client.
 */
export async function checkPayableCommissionsOnClientPayment_(
  clientId,
  clientName,
  { supabase: supabaseOverride = null, sharedData = null } = {}
) {
  const alerts = [];
  const sb = supabaseOverride || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
  if (!sb) return alerts;

  try {
    let resolvedClientId = clientId || null;
    if (!resolvedClientId && clientName) {
      try {
        const ctx = await resolveSupabaseSheetContext({ clientName });
        resolvedClientId = ctx?.clientId || null;
      } catch {
        resolvedClientId = null;
      }
    }
    if (!resolvedClientId) return alerts;

    const schema = await checkCommissionsSchemaStatus(sb);
    if (!schema.schemaReady) return alerts;

    const { data: agrRows, error: agrErr } = await fetchAllPagedRows((from, to) =>
      sb
        .from("pulse_job_commissions")
        .select(
          "id, job_id, retainer_series_id, tab_type, payee_type, employee_id, outgoing_item_id, payee_display_name, calc_basis, rate_pct, fixed_amount, payment_trigger"
        )
        .eq("client_id", resolvedClientId)
        .eq("payment_trigger", "on_client_payment")
        .eq("tab_type", "confirmed")
        .neq("payee_type", "unlinked")
        .order("id", { ascending: true })
        .range(from, to)
    );

    if (agrErr) {
      markProactiveCheckFailed_(sharedData, "commission_payable_on_payment");
      return alerts;
    }
    if (!Array.isArray(agrRows) || agrRows.length === 0) {
      return alerts;
    }

    const commIds = agrRows.map((r) => r.id).filter(Boolean);
    if (commIds.length === 0) return alerts;

    const { data: instRows, error: instErr } = await fetchAllPagedRows(() =>
      sb
        .from("pulse_job_commission_instalments")
        .select(
          "id, commission_id, job_id, retainer_period_id, job_invoice_id, accounting_direct_cost_id, instalment_index, status, trigger_date, scheduled_ym, unweighted_amount, effective_amount, override_ym, external_bill_id, description"
        )
        .eq("client_id", resolvedClientId)
        .eq("status", "payable")
        .in("commission_id", commIds).order("id", { ascending: true })
    );

    if (instErr) {
      markProactiveCheckFailed_(sharedData, "commission_payable_on_payment");
      return alerts;
    }
    if (!Array.isArray(instRows) || instRows.length === 0) {
      return alerts;
    }

    const eligibleInsts = instRows.filter((inst) => {
      if (!inst || String(inst.status || "").toLowerCase() !== "payable") return false;
      if (round2(toNum(inst.effective_amount, 0)) <= 0) return false;
      if (String(inst.external_bill_id || "").trim()) return false;
      if (inst.accounting_direct_cost_id) return false;
      return true;
    });

    if (eligibleInsts.length === 0) return alerts;

    const agrById = new Map(agrRows.map((a) => [a.id, a]));
    const hasJobs =
      agrRows.some((r) => Boolean(r.job_id)) || eligibleInsts.some((i) => Boolean(i.job_id));
    const hasSeries = agrRows.some((r) => Boolean(r.retainer_series_id));
    const hasPeriods = eligibleInsts.some((i) => Boolean(i.retainer_period_id));
    const hasInvoices = eligibleInsts.some((i) => Boolean(i.job_invoice_id));
    const hasEmployees = agrRows.some((r) => Boolean(r.employee_id));
    const hasOutgoings = agrRows.some((r) => Boolean(r.outgoing_item_id));

    const [jobsRes, seriesRes, periodsRes, invRes, empRes, outgRes, kiRes] = await Promise.all([
      hasJobs
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_jobs")
              .select("id, customer_name, job_name, project_code, tab_type, retainer_series_id")
              .eq("client_id", resolvedClientId).order("id", { ascending: true })
          )
        : Promise.resolve({ data: [] }),
      hasSeries
        ? sb
            .from("pulse_retainer_series")
            .select("id, customer_name, series_name, project_code, tab_type")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      hasPeriods
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_retainer_periods")
              .select("id, retainer_series_id, job_id, period_ym, customer_name, job_name, project_code")
              .eq("client_id", resolvedClientId).order("id", { ascending: true })
          )
        : Promise.resolve({ data: [] }),
      hasInvoices
        ? fetchAllPagedRows(() =>
            sb
              .from("pulse_job_invoices")
              .select("id, job_id, amount, of_which_recharged, invoice_ref, send_date, status")
              .eq("client_id", resolvedClientId).order("id", { ascending: true })
          )
        : Promise.resolve({ data: [] }),
      hasEmployees
        ? sb
            .from("pulse_employees")
            .select("id, employee_name")
            .eq("client_id", resolvedClientId)
        : Promise.resolve({ data: [] }),
      hasOutgoings
        ? fetchAllPagedRows((from, to) =>
            sb
              .from("pulse_outgoing_items")
              .select("id, name, section, row_type, vat_applicable")
              .eq("client_id", resolvedClientId)
              .order("id", { ascending: true })
              .range(from, to)
          )
        : Promise.resolve({ data: [] }),
      sb
        .from("tenant_key_info")
        .select("key_info_extra")
        .eq("client_id", resolvedClientId)
        .maybeSingle(),
    ]);

    const jobById = new Map((jobsRes.data || []).map((j) => [j.id, j]));
    const seriesById = new Map((seriesRes.data || []).map((s) => [s.id, s]));
    const periodById = new Map((periodsRes.data || []).map((p) => [p.id, p]));
    const invById = new Map((invRes.data || []).map((inv) => [inv.id, inv]));
    const empById = new Map((empRes.data || []).map((e) => [e.id, e]));
    const outgById = new Map((outgRes.data || []).map((o) => [o.id, o]));

    const commCfg = normalizeClientCommissionsConfig(kiRes?.data?.key_info_extra?.commissions);
    const extPayeeByLower = new Map(
      (commCfg.externalPayees || [])
        .filter((ep) => String(ep?.name || "").trim())
        .map((ep) => [String(ep.name).trim().toLowerCase(), ep])
    );

    const buildRuleLabel = (agr) => {
      if (agr.calc_basis === "fixed_amount") {
        return `£${round2(toNum(agr.fixed_amount, 0)).toFixed(2)} fixed`;
      }
      const pctVal = round2(toNum(agr.rate_pct, 0) * 100);
      if (agr.calc_basis === "pct_gross_margin") {
        return `${pctVal}% of gross margin`;
      }
      return `${pctVal}% of fee revenue`;
    };

    for (const inst of eligibleInsts) {
      const agr = agrById.get(inst.commission_id);
      if (!agr) continue;

      const period = inst.retainer_period_id ? periodById.get(inst.retainer_period_id) || null : null;
      const jobId = inst.job_id || period?.job_id || agr.job_id || null;
      const job = jobId ? jobById.get(jobId) || null : null;
      const seriesId = agr.retainer_series_id || period?.retainer_series_id || job?.retainer_series_id || null;
      const series = seriesId ? seriesById.get(seriesId) || null : null;

      if (
        String(job?.tab_type || "").toLowerCase() === "pipeline" ||
        String(series?.tab_type || "").toLowerCase() === "pipeline"
      ) {
        continue;
      }

      const endClientName = String(job?.customer_name || period?.customer_name || series?.customer_name || "").trim();
      const jobName = String(job?.job_name || period?.job_name || series?.series_name || "").trim();
      const projectCode = String(job?.project_code || period?.project_code || series?.project_code || "").trim();
      const retainerPeriodYm = String(period?.period_ym || "").trim();

      const empRow = agr.employee_id ? empById.get(agr.employee_id) || null : null;
      const outRow = agr.outgoing_item_id ? outgById.get(agr.outgoing_item_id) || null : null;
      const isEmployee = agr.payee_type === "employee";
      const payeeName = String(
        isEmployee
          ? empRow?.employee_name || agr.payee_display_name || "Employee"
          : (outRow && outRow.section !== "expense" ? outRow.name : "") ||
              agr.payee_display_name ||
              outRow?.name ||
              "External payee"
      ).trim();

      const expenseCategoryName = outRow?.section === "expense" ? String(outRow.name || "").trim() : "";
      const matchedExt = !isEmployee ? extPayeeByLower.get(payeeName.toLowerCase()) || null : null;
      const vatApplicable = isEmployee
        ? "No"
        : String(matchedExt?.vatApplicable || outRow?.vat_applicable || "No").trim() === "Yes"
          ? "Yes"
          : "No";

      const inv = inst.job_invoice_id ? invById.get(inst.job_invoice_id) || null : null;
      const clientInvoiceRef = String(inv?.invoice_ref || "").trim();
      const clientInvoiceTotal = inv ? round2(toNum(inv.amount, 0)) : null;
      const clientInvoiceFee = inv
        ? round2(Math.max(0, toNum(inv.amount, 0) - toNum(inv.of_which_recharged, 0)))
        : null;
      const paidDate = String(inst.trigger_date || "").trim();
      const isPartPaid = /\bpart-paid\b/i.test(String(inst.description || ""));
      const scheduledYm = String(inst.override_ym || inst.scheduled_ym || "").trim();

      const effAmt = round2(toNum(inst.effective_amount, 0));
      const effStr = effAmt.toFixed(2);
      const amtPence = Math.round(effAmt * 100);
      const sliceKey = inst.job_invoice_id
        ? `inv_${inst.job_invoice_id}`
        : inst.retainer_period_id
          ? `per_${inst.retainer_period_id}`
          : `idx_${Number(inst.instalment_index) || 0}_${scheduledYm}`;
      const alertKey = `commission_payable_on_payment|${clientName}|${agr.id}|${sliceKey}|${amtPence}`;
      const ruleLabel = buildRuleLabel(agr);
      const cleanInvRef = clientInvoiceRef.replace(/^#/, "");
      const invSummaryPart = cleanInvRef ? `client invoice #${cleanInvRef}` : "the linked client invoice";
      const dealSummaryPart = [endClientName, jobName].filter(Boolean).join(" — ");

      alerts.push({
        alertType: "commission_payable_on_payment",
        alertKey,
        clientId: resolvedClientId,
        clientName,
        commissionId: agr.id,
        instalmentId: inst.id,
        payeeType: agr.payee_type,
        payeeName,
        expenseCategoryName,
        vatApplicable,
        commissionAmount: effStr,
        calcBasis: agr.calc_basis,
        ruleLabel,
        endClientName,
        jobName,
        projectCode,
        retainerPeriodYm,
        clientInvoiceId: inst.job_invoice_id || null,
        clientInvoiceRef,
        clientInvoiceTotal,
        clientInvoiceFee,
        paidDate,
        isPartPaid,
        scheduledYm,
        heading: `Commission payable to ${payeeName} — £${effStr}`,
        detail: `${dealSummaryPart ? `${dealSummaryPart}: ` : ""}${invSummaryPart} has been ${isPartPaid ? "part-paid" : "paid"}, making £${effStr} (${vatApplicable === "Yes" ? "excl. VAT, + VAT" : isEmployee ? "payroll" : "excl. VAT"}) payable to ${payeeName} (${ruleLabel}).`,
        metadata: {
          clientId: resolvedClientId,
          commissionId: agr.id,
          instalmentId: inst.id,
          jobId: jobId || null,
          retainerSeriesId: seriesId || null,
          retainerPeriodId: inst.retainer_period_id || null,
          retainerPeriodYm,
          payeeType: agr.payee_type,
          payeeName,
          expenseCategoryName,
          vatApplicable,
          commissionAmount: effStr,
          calcBasis: agr.calc_basis,
          ruleLabel,
          endClientName,
          jobName,
          projectCode,
          clientInvoiceId: inst.job_invoice_id || null,
          clientInvoiceRef,
          clientInvoiceTotal,
          clientInvoiceFee,
          paidDate,
          isPartPaid,
          scheduledYm,
        },
      });
    }

    alerts.sort((a, b) => {
      return (
        String(a.scheduledYm || "").localeCompare(String(b.scheduledYm || "")) ||
        String(a.payeeName || "").localeCompare(String(b.payeeName || "")) ||
        String(a.endClientName || "").localeCompare(String(b.endClientName || "")) ||
        String(a.jobName || "").localeCompare(String(b.jobName || "")) ||
        String(a.clientInvoiceRef || "").localeCompare(String(b.clientInvoiceRef || "")) ||
        String(a.alertKey || "").localeCompare(String(b.alertKey || ""))
      );
    });
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "commission_payable_on_payment");
    console.warn(`Error in checkPayableCommissionsOnClientPayment_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

/**
 * Detects active `recon_carryover` cashflow adjustments in `M+1` whose backing
 * unreconciled bank items from `M` have subsequently been reconciled/cleared in
 * Xero/QuickBooks (`stale_cash_recon_carryover`).
 * Strictly pure-relational and pre-`0057` safe.
 */
export async function checkStaleCashReconCarryovers_(clientId, clientName = "", { sharedData = null } = {}) {
  const alerts = [];
  if (!clientId || !isSupabaseConfigured()) return alerts;

  try {
    const supabase = getSupabaseAdmin();
    if (!supabase) return alerts;
    try {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tkiCash = await loadTenantKeyInfo(clientId, { supabase }).catch(() => null);
      if (String(tkiCash?.portal_feature_flags?.showCashMenu ?? "Yes").trim().toLowerCase() === "no") {
        return alerts;
      }
    } catch { }
    const schema = await checkCashAdjustmentsSchemaStatus(supabase);
    if (!schema.itemsTableReady || !schema.itemsMetadataReady) return alerts;

    let carryRows;
    try {
      const carryRes = await fetchAllPagedRows((from, to) =>
        supabase
          .from("pulse_cash_adjustment_items")
          .select("id, target_row_key, period_ym, amount, title, is_active, metadata")
          .eq("client_id", clientId)
          .eq("source_kind", "recon_carryover")
          .eq("is_active", true)
          .order("id", { ascending: true })
          .range(from, to)
      );
      if (carryRes?.error) {
        markProactiveCheckFailed_(sharedData, "stale_cash_recon_carryover");
        return alerts;
      }
      carryRows = carryRes?.data || [];
    } catch {
      markProactiveCheckFailed_(sharedData, "stale_cash_recon_carryover");
      return alerts;
    }
    if (!Array.isArray(carryRows) || carryRows.length === 0) return alerts;

    const candidates = carryRows.filter((row) => {
      const m = row?.metadata && typeof row.metadata === "object" ? row.metadata : {};
      return (
        /^\d{4}-\d{2}$/.test(String(m.sourcePeriodYm || "").trim()) &&
        Array.isArray(m.unreconciledFingerprints) &&
        m.unreconciledFingerprints.length > 0
      );
    });
    if (candidates.length === 0) return alerts;

    const monthKeys = [
      ...new Set(
        candidates.map((c) => {
          const srcYm = String(c.metadata.sourcePeriodYm).trim();
          return `${srcYm.slice(2, 4)}${srcYm.slice(5, 7)}`;
        })
      ),
    ];

    const unrecRes = await fetchAllPagedRows(() =>
      supabase
        .from("bank_recon_items")
        .select("id, month_key, txn_date, payee, out_amount, in_amount, category")
        .eq("client_id", clientId)
        .eq("item_type", "unreconciled")
        .in("month_key", monthKeys)
        .order("id", { ascending: true })
    );
    if (unrecRes.error) {
      markProactiveCheckFailed_(sharedData, "stale_cash_recon_carryover");
      return alerts;
    }

    const liveByMonth = new Map();
    for (const ur of unrecRes.data || []) {
      const mk = String(ur.month_key || "").trim();
      if (!liveByMonth.has(mk)) liveByMonth.set(mk, []);
      liveByMonth.get(mk).push({
        id: ur.id,
        date: String(ur.txn_date || "").slice(0, 10),
        payee: String(ur.payee || "").trim().toLowerCase(),
        amount: round2(toNum(ur.in_amount, 0) - toNum(ur.out_amount, 0)),
      });
    }

    for (const row of candidates) {
      const srcYm = String(row.metadata.sourcePeriodYm).trim();
      const mk4 = `${srcYm.slice(2, 4)}${srcYm.slice(5, 7)}`;
      const liveItems = liveByMonth.get(mk4) || [];
      const fps = row.metadata.unreconciledFingerprints;

      let clearedCount = 0;
      let clearedAbsSum = 0;
      let totalAbsSum = 0;
      for (const fp of fps) {
        const fpAmt = round2(toNum(fp?.amount, 0));
        totalAbsSum += Math.abs(fpAmt);
        const fpId = String(fp?.id || "").trim();
        const fpDate = String(fp?.date || "").slice(0, 10);
        const fpPayee = String(fp?.payee || "").trim().toLowerCase();
        const stillUnrec = liveItems.some(
          (li) =>
            (fpId && li.id === fpId) ||
            (li.date === fpDate && li.payee === fpPayee && Math.abs(li.amount - fpAmt) < 0.02)
        );
        if (!stillUnrec) {
          clearedCount++;
          clearedAbsSum += Math.abs(fpAmt);
        }
      }

      if (clearedCount === 0) continue;

      const meta = resolveComposableCategoryMeta(row.target_row_key);
      const categoryLabel = meta?.label || row.target_row_key;
      const isSensitiveCategory = SENSITIVE_TARGET_ROW_KEYS.has(row.target_row_key);
      const curAmt = round2(toNum(row.amount, 0));
      const allCleared = clearedCount >= fps.length;
      const remainingRatio = totalAbsSum > 0.01 ? Math.max(0, 1 - clearedAbsSum / totalAbsSum) : 0;
      const recommendedRemainingAmount = allCleared ? 0 : round2(curAmt * remainingRatio);

      const alertKey = `stale_cash_recon_carryover|${clientName}|${row.id}|${clearedCount}`;
      alerts.push({
        alertType: "stale_cash_recon_carryover",
        alertKey,
        clientId,
        clientName,
        carryoverItemId: row.id,
        categoryLabel,
        periodYm: row.period_ym,
        sourcePeriodYm: srcYm,
        currentAmount: curAmt,
        clearedCount,
        totalCount: fps.length,
        allCleared,
        recommendedRemainingAmount,
        isSensitiveCategory,
        heading: allCleared
          ? `Reconciled carry-over ready to retire (${categoryLabel}, ${row.period_ym})`
          : `Part-reconciled carry-over review (${categoryLabel}, ${row.period_ym})`,
        detail: allCleared
          ? `All ${fps.length} previously unreconciled bank item(s) from ${srcYm} backing the ${categoryLabel} carry-over of £${curAmt.toFixed(2)} in ${row.period_ym} have now cleared.`
          : `${clearedCount} of ${fps.length} previously unreconciled bank item(s) from ${srcYm} backing the ${categoryLabel} carry-over of £${curAmt.toFixed(2)} in ${row.period_ym} have now cleared.`,
        metadata: {
          clientId,
          carryoverItemId: row.id,
          targetRowKey: row.target_row_key,
          categoryLabel,
          periodYm: row.period_ym,
          sourcePeriodYm: srcYm,
          currentAmount: curAmt,
          clearedCount,
          totalCount: fps.length,
          allCleared,
          recommendedRemainingAmount,
          isSensitiveCategory,
        },
      });
    }
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "stale_cash_recon_carryover");
    console.warn(`Error in checkStaleCashReconCarryovers_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

function addMonthsYmTaxCheck_(ym, deltaMonths) {
  const m = /^(\d{4})-(\d{2})$/.exec(String(ym || "").trim());
  if (!m) return "";
  const abs = Number(m[1]) * 12 + (Number(m[2]) - 1) + Number(deltaMonths || 0);
  const y = Math.floor(abs / 12);
  const m0 = ((abs % 12) + 12) % 12;
  return `${y}-${String(m0 + 1).padStart(2, "0")}`;
}

function parseLegacyTaxCellNumber_(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  if (typeof raw === "number") return Number.isFinite(raw) ? raw : null;
  const s = String(raw).trim();
  if (!s) return null;
  if (s.startsWith("=")) {
    const ifPrefix = /^=\s*if\s*\(/i.exec(s);
    if (ifPrefix && s.endsWith(")")) {
      const inner = s.slice(ifPrefix[0].length, -1);
      const topArgs = [];
      let depth = 0;
      let inQuotes = false;
      let start = 0;
      for (let i = 0; i < inner.length; i++) {
        const ch = inner[i];
        if (ch === '"') {
          if (inQuotes && inner[i + 1] === '"') {
            i++;
            continue;
          }
          inQuotes = !inQuotes;
        } else if (!inQuotes) {
          if (ch === "(") depth++;
          else if (ch === ")") depth = Math.max(0, depth - 1);
          else if (ch === "," && depth === 0) {
            topArgs.push(inner.slice(start, i).trim());
            start = i + 1;
          }
        }
      }
      topArgs.push(inner.slice(start).trim());
      if (topArgs.length >= 3) {
        const thirdNum = Number(topArgs[2].replace(/[£$€,\s]/g, ""));
        if (topArgs[2] !== "" && Number.isFinite(thirdNum)) return thirdNum;
      }
    }
    return null;
  }
  const n = Number(s.replace(/[£$€,\s]/g, ""));
  return Number.isFinite(n) ? n : null;
}

/**
 * Pure-relational proactive check detecting unconfirmed initial Year 0
 * Corporation Tax or opening-quarter VAT obligations within the next
 * 12 forecast months for live Standard-tax clients (plus any legacy
 * -£1,000,000 / +£50,000 sentinel values if still present)
 * (`unconfigured_initial_tax_placeholder`).
 */
export async function checkUnconfiguredInitialTaxPlaceholders_({
  supabase = null,
  clientId = null,
  clientName = "",
  tenantKeyInfo = null,
  isSetupClient = false,
  nowYm = "",
  sharedData = null,
} = {}) {
  const alerts = [];
  if (!clientId || isSetupClient) return alerts;

  try {
    const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
    if (!sb) return alerts;

    let tki = tenantKeyInfo;
    if (!tki) {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      tki = await loadTenantKeyInfo(clientId, { supabase: sb });
    }
    if (!tki?.fy_start_date) return alerts;
    if (String(tki?.portal_feature_flags?.showCashMenu ?? "Yes").trim().toLowerCase() === "no") {
      return alerts;
    }
    const taxMethod = String(tki.tax_payment_method || "Standard").trim().toLowerCase();
    if (taxMethod.includes("transfer")) return alerts;

    // Build rolling 12-month window from current London YYYY-MM
    let yrNow;
    let moNow;
    if (/^\d{4}-\d{2}$/.test(String(nowYm || ""))) {
      yrNow = Number(String(nowYm).slice(0, 4));
      moNow = Number(String(nowYm).slice(5, 7));
    } else {
      const londonParts = new Intl.DateTimeFormat("en-GB", {
        timeZone: "Europe/London",
        year: "numeric",
        month: "2-digit",
      }).formatToParts(new Date());
      yrNow = Number(londonParts.find((p) => p.type === "year")?.value) || new Date().getUTCFullYear();
      moNow = Number(londonParts.find((p) => p.type === "month")?.value) || new Date().getUTCMonth() + 1;
    }
    const windowYms = new Set();
    for (let offset = 0; offset < 12; offset++) {
      const abs = yrNow * 12 + (moNow - 1) + offset;
      const y = Math.floor(abs / 12);
      const m0 = ((abs % 12) + 12) % 12;
      windowYms.add(`${y}-${String(m0 + 1).padStart(2, "0")}`);
    }

    const [{ computeFyCalendar }, { computeVatQuarterIndex }] = await Promise.all([
      import("./tenantKeyInfoService.js"),
      import("./calcEngine/statementsCalc.js"),
    ]);
    const fyCalendar = tki.fyCalendar?.months?.length >= 9 ? tki.fyCalendar : computeFyCalendar(tki.fy_start_date);
    const fyMonths = Array.isArray(fyCalendar?.months) ? fyCalendar.months : [];
    const vatQIdx = computeVatQuarterIndex(tki, fyCalendar);
    const vatSchemeIsCash = String(tki.vat_payment_scheme || "Accrual").trim().toLowerCase().includes("cash");

    const [seriesRes, billsRes, cashAdjRes, vatSchedRes] = await Promise.all([
      fetchPaginatedMetricSeriesByScopes(sb, clientId, {
        scenarioId: "base",
        scopes: ["cashflow"],
        selectCols: "metric_key, period_ym, numeric_value, text_value",
        extraFilterFn: (q) => q.in("metric_key", ["R19", "R20", "R21", "R22", "R36"]),
      })
        .then((rows) => ({
          data: rows.sort((a, b) => String(a?.period_ym || "").localeCompare(String(b?.period_ym || ""))),
          error: null,
        }))
        .catch((error) => ({ data: null, error })),
      sb
        .from("pulse_tax_bills")
        .select("tax_type, period_key, default_due_ym, actual_amount, status, source")
        .eq("client_id", clientId),
      sb
        .from("pulse_cash_adjustments")
        .select("sheet_row_num, period_ym, formula, raw_value, numeric_value")
        .eq("client_id", clientId)
        .in("sheet_row_num", [19, 20, 22]),
      sb
        .from("pulse_vat_schedules")
        .select("row_index, fy1_months, fy_months_by_index")
        .eq("client_id", clientId)
        .in("row_index", [32, 34]),
    ]);
    if (seriesRes?.error || billsRes?.error || cashAdjRes?.error || vatSchedRes?.error) {
      const firstErr = seriesRes?.error || billsRes?.error || cashAdjRes?.error || vatSchedRes?.error;
      throw new Error(firstErr?.message || "Tax placeholder dependency query failed");
    }

    const rows = Array.isArray(seriesRes?.data) ? seriesRes.data : [];
    const byYm = new Map();
    for (const r of rows) {
      const ym = String(r?.period_ym || "").trim();
      if (!windowYms.has(ym)) continue;
      let rec = byYm.get(ym);
      if (!rec) {
        rec = {};
        byYm.set(ym, rec);
      }
      const mk = String(r?.metric_key || "").trim();
      if (mk === "R36") {
        rec.hasActual =
          (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
          (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
      } else {
        rec[mk] = r.numeric_value !== null && r.numeric_value !== undefined ? Number(r.numeric_value) : 0;
      }
    }

    const bills = Array.isArray(billsRes?.data) ? billsRes.data : [];
    const cashAdjs = Array.isArray(cashAdjRes?.data) ? cashAdjRes.data : [];
    const vatRows = Array.isArray(vatSchedRes?.data) ? vatSchedRes.data : [];
    const initState =
      tki?.key_info_extra?.initialTaxState &&
      typeof tki.key_info_extra.initialTaxState === "object" &&
      !Array.isArray(tki.key_info_extra.initialTaxState)
        ? tki.key_info_extra.initialTaxState
        : {};

    const ctMonthsSet = new Set();
    const vatMonthsSet = new Set();
    const statusNotes = [];

    // 1) Legacy sentinel safety net (catches any unmigrated -1,000,000 / +50,000 rows in open forecast months)
    for (const ym of [...byYm.keys()].sort()) {
      const rec = byYm.get(ym);
      if (rec?.hasActual) continue;
      const r19 = Number(rec?.R19) || 0;
      const r20 = Number(rec?.R20) || 0;
      const r21 = Number(rec?.R21) || 0;
      const r22 = Number(rec?.R22) || 0;
      if (Math.abs(r19 - -1000000) < 1 && Math.abs(r19 + r20 - -1000000) < 1) {
        ctMonthsSet.add(ym);
      }
      if (Math.abs(r21 - 50000) < 1 && Math.abs(r21 + r22 - 50000) < 1) {
        vatMonthsSet.add(ym);
      }
    }

    // 2) Structural confirmation check: Year 0 Corporation Tax (Month 9 of FY1)
    if (fyMonths.length >= 9 && fyMonths[0]?.ym && fyMonths[8]?.ym) {
      const fyStartYm = fyMonths[0].ym;
      const y0DueYm = fyMonths[8].ym;
      const y0PeriodKey = `${addMonthsYmTaxCheck_(fyStartYm, -12)}..${addMonthsYmTaxCheck_(fyStartYm, -1)}`;
      if (windowYms.has(y0DueYm) && !byYm.get(y0DueYm)?.hasActual) {
        const hasBill = bills.some((b) => b.tax_type === "corp_tax" && (b.period_key === y0PeriodKey || b.default_due_ym === y0DueYm));
        const ctState = initState?.corpTax || null;
        const ctConfirmedInState =
          ctState?.status === "confirmed" &&
          (!ctState.periodKey || ctState.periodKey === y0PeriodKey || ctState.dueYm === y0DueYm);
        const r19Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 19 && String(a.period_ym || "").trim() === y0DueYm);
        const r20Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 20 && String(a.period_ym || "").trim() === y0DueYm);
        const r19Val = r19Adj ? parseLegacyTaxCellNumber_(r19Adj.formula || r19Adj.raw_value || r19Adj.numeric_value) : null;
        const r19ExplicitManual =
          r19Val !== null &&
          Math.abs(r19Val) > 0.01 &&
          Math.abs(r19Val - -1000000) > 1 &&
          ctState?.status !== "estimated";
        const r20SeriesVal = Number(byYm.get(y0DueYm)?.R20) || 0;
        const r20ExplicitManual =
          Boolean(r20Adj && Math.abs(parseLegacyTaxCellNumber_(r20Adj.numeric_value) || 0) > 0.01) ||
          Math.abs(r20SeriesVal) > 0.01;
        const r19Plus20Legacy =
          Math.abs((Number(byYm.get(y0DueYm)?.R19) || 0) + (Number(byYm.get(y0DueYm)?.R20) || 0) - -1000000) < 1;

        const isConfirmed = hasBill || ctConfirmedInState || r19ExplicitManual || (r20ExplicitManual && !r19Plus20Legacy);
        if (!isConfirmed) {
          ctMonthsSet.add(y0DueYm);
          const curCt = Math.abs((Number(byYm.get(y0DueYm)?.R19) || 0) + (Number(byYm.get(y0DueYm)?.R20) || 0));
          statusNotes.push(
            ctState?.status === "estimated" && Number(ctState.amount) > 0
              ? `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently auto-estimated at ${fmtSubZeroGbp_(ctState.amount)}`
              : curCt > 0.01 && Math.abs(curCt - 1000000) > 1
                ? `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently forecast at ${fmtSubZeroGbp_(curCt)}`
                : `Corporation Tax due ${formatPulseMonthYm(y0DueYm)} is currently £0`
          );
        }
      }
    }

    // 3) Structural confirmation check: Opening-quarter VAT (m = 0..3 matching stagger cycle)
    const vatRow = vatRows.find((r) => Number(r.row_index) === (vatSchemeIsCash ? 34 : 32));
    const vatArr = vatRow?.fy_months_by_index?.["0"] || vatRow?.fy1_months || [];
    for (let m = 0; m < Math.min(4, fyMonths.length); m++) {
      if ((m % 3) + 1 !== vatQIdx) continue;
      const vDueYm = fyMonths[m]?.ym || "";
      if (!vDueYm || !windowYms.has(vDueYm) || byYm.get(vDueYm)?.hasActual) continue;
      const vPeriodKey = `${addMonthsYmTaxCheck_(vDueYm, -4)}..${addMonthsYmTaxCheck_(vDueYm, -2)}`;
      const hasBill = bills.some((b) => b.tax_type === "vat" && (b.period_key === vPeriodKey || b.default_due_ym === vDueYm));
      const vState = initState?.vat?.[vPeriodKey] || null;
      const vConfirmedInState = vState?.status === "confirmed";
      const slotVal = parseLegacyTaxCellNumber_(vatArr[m]);
      const slotExplicitManual =
        slotVal !== null &&
        Math.abs(slotVal) > 0.01 &&
        Math.abs(slotVal - 50000) > 1 &&
        vState?.status !== "estimated";
      const r22Adj = cashAdjs.find((a) => Number(a.sheet_row_num) === 22 && String(a.period_ym || "").trim() === vDueYm);
      const r22SeriesVal = Number(byYm.get(vDueYm)?.R22) || 0;
      const r22ExplicitManual =
        Boolean(r22Adj && Math.abs(parseLegacyTaxCellNumber_(r22Adj.numeric_value) || 0) > 0.01) ||
        Math.abs(r22SeriesVal) > 0.01;
      const r21Plus22Legacy =
        Math.abs((Number(byYm.get(vDueYm)?.R21) || 0) + (Number(byYm.get(vDueYm)?.R22) || 0) - 50000) < 1;

      const isConfirmed = hasBill || vConfirmedInState || slotExplicitManual || (r22ExplicitManual && !r21Plus22Legacy);
      if (!isConfirmed) {
        vatMonthsSet.add(vDueYm);
        statusNotes.push(
          vState?.status === "estimated" && Math.abs(Number(vState.amount) || 0) > 0.01
            ? `VAT due ${formatPulseMonthYm(vDueYm)} is currently auto-estimated at ${fmtSubZeroGbp_(Math.abs(Number(vState.amount)))}`
            : `VAT due ${formatPulseMonthYm(vDueYm)} is currently £0`
        );
      }
    }

    const ctMonths = [...ctMonthsSet].sort();
    const vatMonths = [...vatMonthsSet].sort();
    const taxKinds = [];
    if (ctMonths.length > 0) taxKinds.push("Corporation Tax");
    if (vatMonths.length > 0) taxKinds.push("VAT");
    if (taxKinds.length === 0) return alerts;

    const affectedMonths = [...new Set([...ctMonths, ...vatMonths])].sort();
    const kindsLabel = taxKinds.join(" and ");
    const taxesUrl = `/pma?nav=taxes&client=${encodeURIComponent(clientName || "")}`;
    const alertKey = `unconfigured_initial_tax_placeholder|${clientName}|${taxKinds.join("+")}|${affectedMonths.join(",")}`;
    const notesSuffix = statusNotes.length > 0 ? ` ${statusNotes.join("; ")}.` : "";
    alerts.push({
      alertType: "unconfigured_initial_tax_placeholder",
      alertKey,
      clientId,
      clientName,
      taxKinds,
      affectedMonths,
      taxesUrl,
      setupUrl: "/pma?nav=setup",
      heading: `Initial ${kindsLabel} estimate needs confirmation`,
      detail: `${clientName || "This client"} has upcoming initial ${kindsLabel} period(s) (${affectedMonths.map(formatPulseMonthYm).join(", ")}) without a confirmed actual bill or best estimate.${notesSuffix} Review and confirm in Taxes.`,
      metadata: {
        clientId,
        taxKinds,
        affectedMonths,
        ctMonths,
        vatMonths,
        taxesUrl,
        setupUrl: "/pma?nav=setup",
      },
    });
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "unconfigured_initial_tax_placeholder");
    console.warn(`Error in checkUnconfiguredInitialTaxPlaceholders_ for ${clientName}:`, err?.message || err);
  }

  return alerts;
}

function fmtSubZeroGbp_(val) {
  const num = Math.round(Number(val) || 0);
  const abs = Math.abs(num).toLocaleString("en-GB");
  return num < 0 ? `-£${abs}` : `£${abs}`;
}

/**
 * Pure helper evaluating whether a client's 13-week daily simulation or
 * near-term 6-month monthly forecast dips strictly below zero (`< -0.01`).
 * Never triggers on reserve target breaches above £0.
 */
export function evaluateSubZeroCashDipFromModels({
  clientId = null,
  clientName = "",
  confirmedWeekly = null,
  weightedWeekly = null,
  monthlySeriesRows = [],
  nowYm = "",
  requireRecentActualBalance = true,
  maxActualAgeMonths = 3,
} = {}) {
  // Resolve current reference year/month (London) before scanning R36 recency & 6-month window
  let baseYr;
  let baseMo;
  if (/^\d{4}-\d{2}$/.test(String(nowYm || ""))) {
    baseYr = Number(nowYm.slice(0, 4));
    baseMo = Number(nowYm.slice(5, 7));
  } else {
    const londonParts = new Intl.DateTimeFormat("en-GB", {
      timeZone: "Europe/London",
      year: "numeric",
      month: "2-digit",
    }).formatToParts(new Date());
    baseYr = Number(londonParts.find((p) => p.type === "year")?.value) || new Date().getUTCFullYear();
    baseMo = Number(londonParts.find((p) => p.type === "month")?.value) || new Date().getUTCMonth() + 1;
  }
  const baseAbs = baseYr * 12 + (baseMo - 1);

  // Scan ALL rows for latest actual EoM balance (R36) before filtering to forward windowYms
  let latestActualYm = "";
  let latestActualAbs = null;
  for (const r of monthlySeriesRows || []) {
    if (String(r?.metric_key || "").trim() !== "R36") continue;
    const hasActual =
      (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
      (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
    if (!hasActual) continue;
    const ym = String(r?.period_ym || "").trim();
    const m = /^(\d{4})-(\d{2})$/.exec(ym);
    if (!m) continue;
    const abs = Number(m[1]) * 12 + (Number(m[2]) - 1);
    if (latestActualAbs === null || abs > latestActualAbs) {
      latestActualAbs = abs;
      latestActualYm = ym;
    }
  }

  // Option 3: Suppress projected sub-zero alerts when actual EoM cash balance tracking is absent or stale
  if (requireRecentActualBalance) {
    if (latestActualAbs === null || baseAbs - latestActualAbs > maxActualAgeMonths) {
      return [];
    }
  }

  let weeklyDip = null;
  const confWeeks = Array.isArray(confirmedWeekly?.weeks) ? confirmedWeekly.weeks : [];
  const weightWeeks = Array.isArray(weightedWeekly?.weeks) ? weightedWeekly.weeks : [];
  const confLowest = Number(confirmedWeekly?.summary?.lowestDailyBalance);
  if (Number.isFinite(confLowest) && confLowest < -0.01) {
    const firstNegWeek = confWeeks.find((w) => Number(w?.lowestDailyBalance) < -0.01);
    const firstDipDate =
      confirmedWeekly?.summary?.firstSubZeroDate ||
      firstNegWeek?.firstSubZeroDate ||
      firstNegWeek?.lowestDailyDate ||
      confirmedWeekly?.summary?.lowestDailyDate ||
      "";
    const weightLowest = Number(weightedWeekly?.summary?.lowestDailyBalance);
    weeklyDip = {
      lowestBalance: round2(confLowest),
      lowestDate: String(confirmedWeekly?.summary?.lowestDailyDate || firstDipDate || ""),
      firstDipDate: String(firstDipDate || ""),
      firstDipYm: String(firstDipDate || "").slice(0, 7),
      dipsWithPipeline: Number.isFinite(weightLowest) ? weightLowest < -0.01 : false,
      weightedLowestBalance: Number.isFinite(weightLowest) ? round2(weightLowest) : null,
      dipsWeekCount: confWeeks.filter((w) => Number(w?.lowestDailyBalance) < -0.01).length,
      weightedDipsWeekCount: weightWeeks.filter((w) => Number(w?.lowestDailyBalance) < -0.01).length,
    };
  }

  // Rolling 6-month monthly window (current month + 5 ahead)
  const windowYms = new Set();
  for (let offset = 0; offset < 6; offset++) {
    const abs = baseAbs + offset;
    const y = Math.floor(abs / 12);
    const m0 = ((abs % 12) + 12) % 12;
    windowYms.add(`${y}-${String(m0 + 1).padStart(2, "0")}`);
  }

  const byYm = new Map();
  for (const r of monthlySeriesRows || []) {
    const ym = String(r?.period_ym || "").trim();
    if (!windowYms.has(ym)) continue;
    let rec = byYm.get(ym);
    if (!rec) {
      rec = {};
      byYm.set(ym, rec);
    }
    const mk = String(r?.metric_key || "").trim();
    if (mk === "R36") {
      rec.hasActual =
        (r.numeric_value !== null && r.numeric_value !== undefined && Number.isFinite(Number(r.numeric_value))) ||
        (r.text_value !== null && r.text_value !== undefined && String(r.text_value).trim() !== "");
    } else if (r.numeric_value !== null && r.numeric_value !== undefined) {
      rec[mk] = Number(r.numeric_value);
    }
  }

  let monthlyDip = null;
  for (const ym of [...byYm.keys()].sort()) {
    const rec = byYm.get(ym);
    if (!rec || rec.hasActual) continue;
    const exclClose = Number(rec.R34);
    if (!Number.isFinite(exclClose) || exclClose >= -0.01) continue;
    const inclClose = Number.isFinite(Number(rec.R76)) ? Number(rec.R76) : exclClose;
    if (!monthlyDip) {
      monthlyDip = {
        firstDipYm: ym,
        worstBalance: round2(exclClose),
        worstYm: ym,
        dipsWithPipeline: inclClose < -0.01,
        weightedWorstBalance: round2(inclClose),
        affectedMonths: [ym],
      };
    } else {
      monthlyDip.affectedMonths.push(ym);
      if (exclClose < monthlyDip.worstBalance) {
        monthlyDip.worstBalance = round2(exclClose);
        monthlyDip.worstYm = ym;
      }
      if (inclClose < -0.01) {
        monthlyDip.dipsWithPipeline = true;
      }
      if (inclClose < monthlyDip.weightedWorstBalance) {
        monthlyDip.weightedWorstBalance = round2(inclClose);
      }
    }
  }

  if (!weeklyDip && !monthlyDip) return [];

  const candidateFirstYms = [weeklyDip?.firstDipYm, monthlyDip?.firstDipYm].filter((v) => /^\d{4}-\d{2}$/.test(String(v || ""))).sort();
  const firstDipYm = candidateFirstYms[0] || "";
  const dipsEvenWithPipeline = Boolean(weeklyDip?.dipsWithPipeline || monthlyDip?.dipsWithPipeline);

  let worstBalance = 0;
  let worstWhenLabel = "";
  let sourceKind = "monthly";
  if (weeklyDip && (!monthlyDip || weeklyDip.lowestBalance <= monthlyDip.worstBalance)) {
    worstBalance = weeklyDip.lowestBalance;
    worstWhenLabel = weeklyDip.lowestDate ? formatPulseDateDmy(weeklyDip.lowestDate) : formatPulseMonthYm(weeklyDip.firstDipYm);
    sourceKind = "weekly";
  } else if (monthlyDip) {
    worstBalance = monthlyDip.worstBalance;
    worstWhenLabel = formatPulseMonthYm(monthlyDip.worstYm);
    sourceKind = "monthly";
  }

  const cashUrl = `/pma?nav=cash&client=${encodeURIComponent(clientName || "")}`;
  const alertKey = `sub_zero_cash_dip|${clientName}`;
  const legacyAlertKey = `sub_zero_cash_dip|${clientName}|${firstDipYm}|${dipsEvenWithPipeline ? "incl_pipe" : "excl_pipe"}`;
  const scopeLabel = dipsEvenWithPipeline ? "" : " excluding pipeline";
  const heading = `Projected cash balance dips below zero${scopeLabel} (${fmtSubZeroGbp_(worstBalance)} on ${worstWhenLabel})`;

  const parts = [];
  if (weeklyDip) {
    parts.push(
      `13-week daily simulation dips to ${fmtSubZeroGbp_(weeklyDip.lowestBalance)} on ${formatPulseDateDmy(weeklyDip.lowestDate)} (${weeklyDip.dipsWeekCount} week(s) below zero${weeklyDip.dipsWithPipeline ? ", including with weighted pipeline" : ", covered by weighted pipeline"}).`
    );
  }
  if (monthlyDip) {
    parts.push(
      `Monthly forecast closes below zero in ${monthlyDip.affectedMonths.map(formatPulseMonthYm).join(", ")} (lowest ${fmtSubZeroGbp_(monthlyDip.worstBalance)} in ${formatPulseMonthYm(monthlyDip.worstYm)}${monthlyDip.dipsWithPipeline ? ", including with weighted pipeline" : ", covered by weighted pipeline"}).`
    );
  }
  parts.push("Review upcoming timing, payment schedules, or pipeline conversion in the cashflow forecast.");

  return [
    {
      alertType: "sub_zero_cash_dip",
      alertKey,
      legacyAlertKey,
      clientId,
      clientName,
      firstDipYm,
      worstBalance,
      worstWhenLabel,
      sourceKind,
      dipsEvenWithPipeline,
      cashUrl,
      heading,
      detail: parts.join(" "),
      metadata: {
        clientId,
        legacyAlertKey,
        firstDipYm,
        worstBalance,
        worstWhenLabel,
        sourceKind,
        dipsEvenWithPipeline,
        weeklyDip,
        monthlyDip,
        cashUrl,
      },
    },
  ];
}

/**
 * Pure-relational proactive check detecting projected operating cash balances
 * dipping strictly below zero (`< £0`) in either the 13-week daily simulation
 * or the next 6 open forecast months (`sub_zero_cash_dip`).
 * Explicitly excludes reserve target breaches above £0.
 */
export async function checkSubZeroCashDips_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
  sharedData = null,
} = {}) {
  if (!clientId || isSetupClient || !isSupabaseConfigured()) return [];

  try {
    const sb = supabase || getSupabaseAdmin();
    if (!sb) return [];

    const { data: clRow, error: clErr } = await sb
      .from("clients")
      .select("id, status")
      .eq("id", clientId)
      .maybeSingle();
    if (clErr) throw new Error(clErr.message || "clients query failed");
    const st = String(clRow?.status || "active").trim().toLowerCase();
    if (["inactive", "archived", "setup", "offboarded"].includes(st)) return [];
    try {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      const tkiCash = await loadTenantKeyInfo(clientId, { supabase: sb }).catch(() => null);
      if (String(tkiCash?.portal_feature_flags?.showCashMenu ?? "Yes").trim().toLowerCase() === "no") {
        return [];
      }
    } catch { }

    const [weekly, seriesRes] = await Promise.all([
      buildClientWeeklyCashflow(sb, {
        clientId,
        clientName,
        isSeniorUser: true,
        includeMonthlySeriesRows: true,
      }),
      fetchPaginatedMetricSeriesByScopes(sb, clientId, {
        scenarioId: "base",
        scopes: ["cashflow"],
        selectCols: "metric_key, period_ym, numeric_value, text_value",
        extraFilterFn: (q) => q.in("metric_key", ["R19", "R20", "R21", "R22", "R34", "R36", "R76"]),
      })
        .then((rows) => ({
          data: rows.sort((a, b) => String(a?.period_ym || "").localeCompare(String(b?.period_ym || ""))),
          error: null,
        }))
        .catch((error) => ({ data: null, error })),
    ]);
    if (seriesRes?.error) throw new Error(seriesRes.error.message || "pulse_metric_series query failed");

    const dbSeriesRows = Array.isArray(seriesRes?.data) ? seriesRes.data : [];
    let monthlySeriesRows = dbSeriesRows;
    if (weekly?._usedFreshSeries && Array.isArray(weekly?._monthlySeriesRows) && weekly._monthlySeriesRows.length > 0) {
      const freshR36Yms = new Set(
        weekly._monthlySeriesRows
          .filter((r) => String(r?.metric_key || "").trim() === "R36")
          .map((r) => String(r?.period_ym || "").trim())
          .filter(Boolean)
      );
      const preservedR36Rows = dbSeriesRows.filter(
        (r) => String(r?.metric_key || "").trim() === "R36" && !freshR36Yms.has(String(r?.period_ym || "").trim())
      );
      monthlySeriesRows = [...weekly._monthlySeriesRows, ...preservedR36Rows];
    }

    const confirmedWeekly = weekly?.modelsByBasis?.confirmed || weekly || null;
    const weightedWeekly = weekly?.modelsByBasis?.weighted || weekly || null;

    return evaluateSubZeroCashDipFromModels({
      clientId,
      clientName,
      confirmedWeekly,
      weightedWeekly,
      monthlySeriesRows,
    });
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "sub_zero_cash_dip");
    console.warn(`Error in checkSubZeroCashDips_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

function fmtTaxPotMoney_(val, currencySymbol = "£") {
  const num = Number(val) || 0;
  const abs = Math.abs(Math.round(num));
  return `${num < 0 ? "-" : ""}${currencySymbol || "£"}${abs.toLocaleString("en-GB")}`;
}

const TAX_POT_SHORTFALL_MIN_COVER_PCT = 80;

/**
 * Pure evaluator for the Transfers-mode tax savings pot shortfall proactive alert.
 * Only raises an alert when coverage falls below `80%`.
 */
export function evaluateTaxPotShortfallAlert({
  clientId = null,
  clientName = "",
  taxPotAdequacy = null,
  isTransfersMode = false,
  hasSavedTaxReserveEntry = true,
  currencySymbol = "£",
} = {}) {
  if (!isTransfersMode || !hasSavedTaxReserveEntry || !taxPotAdequacy) return [];
  if (!taxPotAdequacy.hasTaxReserveAccount || taxPotAdequacy.status !== "shortfall") return [];
  const surplusOrShortfall = Number(taxPotAdequacy.surplusOrShortfall) || 0;
  const accruedUnpaidTotal = Number(taxPotAdequacy.accruedUnpaidTotal) || 0;
  if (!(surplusOrShortfall < -0.5) || !(accruedUnpaidTotal > 0.01)) return [];

  const asOfYm = String(taxPotAdequacy.asOfYm || "").trim();
  const asOfLabel = asOfYm ? formatPulseMonthYm(asOfYm) : "latest balance";
  const taxReserveCash = round2(Number(taxPotAdequacy.taxReserveCash) || 0);
  const accruedUnpaidVat = round2(Number(taxPotAdequacy.accruedUnpaidVat) || 0);
  const accruedUnpaidCorpTax = round2(Number(taxPotAdequacy.accruedUnpaidCorpTax) || 0);
  const cleanTotal = round2(accruedUnpaidTotal);
  const shortfall = round2(Math.abs(surplusOrShortfall));
  const coverRatioPct = Number.isFinite(Number(taxPotAdequacy.coverRatioPct))
    ? Number(taxPotAdequacy.coverRatioPct)
    : Math.round((taxReserveCash / cleanTotal) * 100);
  if (coverRatioPct >= TAX_POT_SHORTFALL_MIN_COVER_PCT) return [];
  const sym = String(currencySymbol || "£").trim() || "£";
  const taxesUrl = `/pma?nav=taxes&client=${encodeURIComponent(clientName || "")}`;
  const alertKey = `tax_pot_shortfall|${clientName}|${asOfYm || "latest"}`;
  const heading = `Tax savings pot shortfall (${fmtTaxPotMoney_(shortfall, sym)} short as of ${asOfLabel})`;
  const detail = `Saved tax reserve balance is ${fmtTaxPotMoney_(taxReserveCash, sym)} against ${fmtTaxPotMoney_(cleanTotal, sym)} accrued unpaid tax (VAT ${fmtTaxPotMoney_(accruedUnpaidVat, sym)} + Corporation tax ${fmtTaxPotMoney_(accruedUnpaidCorpTax, sym)}), leaving a shortfall of ${fmtTaxPotMoney_(shortfall, sym)} (${coverRatioPct}% covered). Review the tax savings summary on the Taxes page.`;

  return [
    {
      alertType: "tax_pot_shortfall",
      alertKey,
      clientId,
      clientName,
      asOfYm,
      taxReserveCash,
      accruedUnpaidVat,
      accruedUnpaidCorpTax,
      accruedUnpaidTotal: cleanTotal,
      shortfall,
      surplusOrShortfall: round2(surplusOrShortfall),
      coverRatioPct,
      currencySymbol: sym,
      taxesUrl,
      heading,
      detail,
      metadata: {
        clientId,
        asOfYm,
        taxReserveCash,
        accruedUnpaidVat,
        accruedUnpaidCorpTax,
        accruedUnpaidTotal: cleanTotal,
        shortfall,
        surplusOrShortfall: round2(surplusOrShortfall),
        coverRatioPct,
        currencySymbol: sym,
        taxesUrl,
      },
    },
  ];
}

/**
 * Proactive check detecting Transfers-mode tax savings pot shortfalls against
 * accrued unpaid VAT + Corporation tax up to the latest saved month-end balance.
 * Requires a saved month-end entry containing at least one `tax_reserve` account
 * so newly configured accounts do not trigger false 100% shortfalls before entry.
 */
export async function checkTaxPotShortfalls_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
  sharedData = null,
} = {}) {
  if (!clientId || isSetupClient || !isSupabaseConfigured()) return [];

  try {
    const sb = supabase || getSupabaseAdmin();
    if (!sb) return [];

    const { data: clRow, error: clErr } = await sb
      .from("clients")
      .select("id, status")
      .eq("id", clientId)
      .maybeSingle();
    if (clErr) throw new Error(clErr.message || "clients query failed");
    const st = String(clRow?.status || "active").trim().toLowerCase();
    if (["inactive", "archived", "setup", "offboarded"].includes(st)) return [];

    const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
    const tki = await loadTenantKeyInfo(clientId, { supabase: sb });
    if (String(tki?.portal_feature_flags?.showCashMenu ?? "Yes").trim().toLowerCase() === "no") {
      return [];
    }
    const isTransfersMode = String(tki?.tax_payment_method || "Standard")
      .trim()
      .toLowerCase()
      .startsWith("transfer");
    if (!isTransfersMode) return [];

    const { getClientCashBankBreakdowns } = await import("./cashBankBreakdownService.js");
    const bankBd = await getClientCashBankBreakdowns(clientName);
    const bdMonths = bankBd?.months && typeof bankBd.months === "object"
      ? Object.keys(bankBd.months).sort()
      : [];
    const latestBdYm = bdMonths.length > 0 ? bdMonths[bdMonths.length - 1] : "";
    const latestBdAccounts = latestBdYm ? (bankBd.months[latestBdYm]?.accounts || []) : [];
    if (!latestBdYm || latestBdAccounts.length === 0) return [];

    const configuredBanks = [
      ...(Array.isArray(tki?.bank_account_details) ? tki.bank_account_details : []),
      ...(Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
        ? tki.key_info_extra.trackedTaxReserveAccounts.map((a) => ({ ...a, accountRole: "tax_reserve" }))
        : []),
    ];
    const split = resolveOperatingCashAccounts(latestBdAccounts, {
      isTransfersMode: true,
      configuredBankAccounts: configuredBanks,
    });
    const hasSavedTaxReserveEntry = split.allAccounts.some((a) => a.accountRole === "tax_reserve");
    if (!hasSavedTaxReserveEntry) return [];

    const { loadClientTaxBillsSchedule, computeTaxPotAdequacySummary } = await import("./taxBillsService.js");
    const { loadClientTaxPotTransfers } = await import("./taxTransfersService.js");
    const taxSchedule = await loadClientTaxBillsSchedule({
      clientId,
      clientName,
      clientSheetId: "",
    });
    if (!taxSchedule) return [];

    const configuredTaxReserveAccounts = (
      Array.isArray(tki?.key_info_extra?.trackedTaxReserveAccounts)
        ? tki.key_info_extra.trackedTaxReserveAccounts
        : []
    )
      .filter((a) => a?.name && String(a.name).trim())
      .map((a) => ({
        name: String(a.name).trim(),
        id: String(a.id || a.accountId || "").trim(),
      }));
    const transfers = await loadClientTaxPotTransfers({
      clientId,
      clientName,
      asOfYm: latestBdYm,
      configuredTaxReserveAccounts,
      isTransfersMode: true,
    });

    const adequacy = computeTaxPotAdequacySummary({
      taxSchedule,
      asOfYm: latestBdYm,
      taxReserveCash: split.taxReserveTotal,
      hasTaxReserveAccount: true,
      postAsOfTransfersTotal: transfers?.total || 0,
    });

    return evaluateTaxPotShortfallAlert({
      clientId,
      clientName,
      taxPotAdequacy: adequacy,
      isTransfersMode: true,
      hasSavedTaxReserveEntry: true,
      currencySymbol: tki?.currency_symbol || "£",
    });
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "tax_pot_shortfall");
    console.warn(`Error in checkTaxPotShortfalls_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Emits an actionable `ye_journal_review` alert for each Month 12 (`fy_end`) or
 * Month 1 (`fy_start_reverse`) period that has manual journal lines auto-held
 * (`treatment = "pending"`) out of Pulse Outgoings pending PMA review.
 */
export async function checkPendingYeJournals_({
  supabase = null,
  clientId = undefined,
  clientName = undefined,
  isSetupClient = false,
  tenantKeyInfo = null,
  plLinesOverride = null,
  outgoingItemsOverride = null,
  treatmentsOverride = null,
  sharedData = null,
} = {}) {
  try {
    if (!clientId || !clientName || isSetupClient) return [];
    const sb = supabase || (treatmentsOverride === null && isSupabaseConfigured() ? getSupabaseAdmin() : null);
    let rows = Array.isArray(treatmentsOverride) ? treatmentsOverride : null;
    if (rows === null) {
      const { loadClientYeJournalTreatments } = await import("./yeJournalTreatmentsService.js");
      rows = await loadClientYeJournalTreatments({ clientId, clientName }, { supabase: sb });
    }
    const rawPending = (rows || []).filter((r) => r && String(r.treatment || "").toLowerCase() === "pending");
    if (rawPending.length === 0) return [];

    const [{
      classifyJournalAccountBucket,
      buildKnownPlAccountNamesSet,
    }, { YE_JOURNAL_ACTIVE_BUCKETS }] = await Promise.all([
      import("./yeJournalTreatmentsService.js"),
      import("../utils/yeJournalHelpers.js"),
    ]);

    let tki = tenantKeyInfo;
    let plLines = Array.isArray(plLinesOverride) ? plLinesOverride : null;
    let outItems = Array.isArray(outgoingItemsOverride) ? outgoingItemsOverride : null;

    if (treatmentsOverride === null && sb) {
      const loads = [];
      if (!tki) {
        loads.push(
          import("./tenantKeyInfoService.js")
            .then(({ loadTenantKeyInfo }) => loadTenantKeyInfo(clientId, { supabase: sb }))
            .then((res) => { tki = res || null; })
            .catch(() => { tki = null; })
        );
      }
      if (plLines === null) {
        loads.push(
          fetchAllPagedRows((from, to) =>
            sb
              .from("accounting_pl_lines")
              .select("account_name, row_kind")
              .eq("client_id", clientId)
              .order("id", { ascending: true })
              .range(from, to)
          )
            .then((rows) => { plLines = Array.isArray(rows) ? rows : []; })
            .catch(() => { plLines = []; })
        );
      }
      if (outItems === null) {
        loads.push(
          fetchAllPagedRows((from, to) =>
            sb
              .from("pulse_outgoing_items")
              .select("name")
              .eq("client_id", clientId)
              .order("id", { ascending: true })
              .range(from, to)
          )
            .then((rows) => { outItems = Array.isArray(rows) ? rows : []; })
            .catch(() => { outItems = []; })
        );
      }
      if (loads.length > 0) await Promise.all(loads);
    }

    const fy1StartYm = parseFyStartYm(tki?.fy_start_date);
    const knownPlAccountNames = buildKnownPlAccountNamesSet({
      plLines: plLines || [],
      outgoingItems: outItems || [],
      tenantKeyInfo: tki,
    });
    const pending = rawPending.filter((r) => {
      const ym = String(r.period_ym || "").trim();
      if (fy1StartYm && ym && ym < fy1StartYm) return false;
      const storedBucket = String(r.pl_bucket || "").trim().toLowerCase();
      if (storedBucket && !YE_JOURNAL_ACTIVE_BUCKETS.has(storedBucket)) return false;
      const reBucket = classifyJournalAccountBucket(r.account_name, tki, {
        knownPlAccountNames: knownPlAccountNames.size > 0 ? knownPlAccountNames : null,
      });
      return YE_JOURNAL_ACTIVE_BUCKETS.has(reBucket);
    });
    if (pending.length === 0) return [];

    const byYm = new Map();
    for (const r of pending) {
      const ym = String(r.period_ym || "").trim();
      if (!ym) continue;
      if (!byYm.has(ym)) byYm.set(ym, []);
      byYm.get(ym).push(r);
    }

    const alerts = [];
    const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    for (const [periodYm, lines] of byYm.entries()) {
      const [yStr, mStr] = periodYm.split("-");
      const mIdx = parseInt(mStr, 10) - 1;
      const monthLabel = mIdx >= 0 && mIdx < 12 ? `${SHORT_MONTHS[mIdx]} ${yStr}` : periodYm;
      const isStart = lines.some((l) => l.period_role === "fy_start_reverse");
      const netTotal = Math.round(lines.reduce((s, l) => s + (Number(l.signed_net_amount) || 0), 0) * 100) / 100;
      const heading = isStart
        ? `Start-of-year manual journal held for review (${monthLabel})`
        : `End-of-year manual journal held for review (${monthLabel})`;
      const sign = netTotal >= 0 ? "+" : "-";
      const formattedTotal = `${sign}£${Math.abs(netTotal).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const accountPreview = [...new Set(lines.map((l) => l.account_name).filter(Boolean))].slice(0, 4).join(", ");
      const alertKey = `ye_journal_review|${clientName}|${periodYm}`;

      alerts.push({
        alertType: "ye_journal_review",
        alertKey,
        legacyAlertKey: alertKey,
        severity: "actionable",
        category: "Expenses",
        heading,
        title: heading,
        detail: `${lines.length} manual journal line${lines.length === 1 ? "" : "s"} (${formattedTotal} net impact${accountPreview ? ` across ${accountPreview}` : ""}) are held out of expenses pending review. Choose whether to ignore, spread across the financial year, or keep each line in ${monthLabel}.`,
        clientName,
        timestamp: lines[0]?.updated_at || new Date().toISOString(),
        metadata: {
          clientId,
          clientName,
          periodYm,
          monthLabel,
          periodRole: isStart ? "fy_start_reverse" : "fy_end",
          lineCount: lines.length,
          netTotal,
          lines: lines.slice(0, 30).map((l) => ({
            lineKey: l.line_key,
            accountName: l.account_name,
            docNumber: l.doc_number,
            narration: l.narration,
            signedNetAmount: Number(l.signed_net_amount) || 0,
            plBucket: l.pl_bucket,
          })),
        },
      });
    }
    return alerts;
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "ye_journal_review");
    console.warn(`Error in checkPendingYeJournals_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Emits an actionable `fixed_depreciation_actuals_detected` alert when a client's
 * effective depreciation treatment is `fixed_per_month` (default or per-FY override)
 * and the accounting tool starts capturing consistent actual monthly depreciation
 * across at least 2 consecutive recent months.
 */
export async function checkFixedDepreciationActuals_({
  supabase = null,
  clientId = null,
  clientName = "",
  isSetupClient = false,
  tenantKeyInfo = null,
  connectorConfig = null,
  plLinesOverride = null,
  yeTreatmentsOverride = null,
  nowYm = "",
  sharedData = null,
} = {}) {
  if (!clientId || !clientName || isSetupClient) return [];

  try {
    const sb = supabase || (isSupabaseConfigured() ? getSupabaseAdmin() : null);
    if (!sb && !Array.isArray(plLinesOverride)) return [];

    const connCfg =
      connectorConfig ||
      (sb ? await loadTenantConnectorConfig({ clientId, clientName }, { supabase: sb }) : {});

    const normDep = normalizeDepreciationTreatmentConfig(connCfg?.depreciation_treatment, {
      plCompSeedColsAtoE: connCfg?.pl_comp_meta?.seedColsAtoE,
    });
    const hasAnyFixed =
      normDep.defaultMode === "fixed_per_month" ||
      Object.values(normDep.byFyStartYm || {}).some((ov) => ov?.mode === "fixed_per_month");
    if (!hasAnyFixed) return [];

    let tki = tenantKeyInfo;
    if (!tki && sb) {
      const { loadTenantKeyInfo } = await import("./tenantKeyInfoService.js");
      tki = await loadTenantKeyInfo(clientId, { supabase: sb });
    }

    let plLines = Array.isArray(plLinesOverride) ? plLinesOverride : null;
    if (plLines === null && sb) {
      const plRes = await fetchAllPagedRows(() =>
        sb
          .from("accounting_pl_lines")
          .select("source_tab, sheet_row_num, row_kind, account_name, monthly_amounts, raw_row")
          .eq("client_id", clientId)
          .order("sheet_row_num", { ascending: true })
          .order("id", { ascending: true })
      );
      if (plRes?.error) throw new Error(plRes.error.message || "accounting_pl_lines query failed");
      plLines = Array.isArray(plRes?.data) ? plRes.data : [];
    }

    let yeRows = Array.isArray(yeTreatmentsOverride) ? yeTreatmentsOverride : null;
    if (yeRows === null && sb) {
      const { loadClientYeJournalTreatments } = await import("./yeJournalTreatmentsService.js");
      yeRows = await loadClientYeJournalTreatments(
        { clientId, clientName },
        { supabase: sb, connectorConfig: connCfg }
      );
    }

    const excludedJournalDepreciationByYm = Object.create(null);
    for (const r of Array.isArray(yeRows) ? yeRows : []) {
      if (!r || r.pl_bucket !== "depreciation") continue;
      const tr = String(r.treatment || "").toLowerCase();
      if (tr !== "exclude" && tr !== "spread_fy" && tr !== "pending") continue;
      const ym = String(r.period_ym || "").trim();
      if (!/^\d{4}-\d{2}$/.test(ym)) continue;
      excludedJournalDepreciationByYm[ym] = round2(
        (excludedJournalDepreciationByYm[ym] || 0) + (Number(r.signed_net_amount) || 0)
      );
    }

    const det = detectConsistentActualDepreciationUnderFixedMode({
      depConfig: normDep,
      fyStartDateRaw: tki?.fy_start_date,
      accountingCategoryMappings: tki?.accounting_category_mappings,
      contractorCategories: tki?.contractor_categories,
      passthroughCategories: tki?.passthrough_categories,
      plLines: plLines || [],
      plHeaders: connCfg?.pl_headers || [],
      year0PlHeaders: connCfg?.year0_pl_headers || [],
      excludedJournalDepreciationByYm,
      nowYm,
    });
    if (!det) return [];

    const toolLabel = formatAccountingToolName_(tki?.accounting_tool);
    const fmtGbp2 = (v) =>
      `£${Math.abs(Number(v) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
    const preview = det.monthlyBreakdown
      .slice(-4)
      .map((m) => `${m.label}: ${fmtGbp2(m.amount)}`)
      .join(", ");
    const periodSpan =
      det.firstMonthYm === det.lastMonthYm
        ? formatYmShortLabel(det.firstMonthYm)
        : `${formatYmShortLabel(det.firstMonthYm)} – ${formatYmShortLabel(det.lastMonthYm)}`;
    const avgFmt = fmtGbp2(det.averageActualMonthly);
    const fixedFmt = fmtGbp2(det.fixedMonthlyAmount);

    const heading = `Actual monthly depreciation detected in ${toolLabel} while fixed monthly estimate is active`;
    const detail = `${toolLabel} recorded consistent monthly depreciation across ${det.consecutiveMonths} consecutive months (${periodSpan}, averaging ${avgFmt}/mo — ${preview}), while Pulse is set to a fixed monthly depreciation estimate of ${fixedFmt}/mo${det.fyRangeLabel ? ` for ${det.fyRangeLabel}` : ""}. Switch depreciation treatment to follow actual ${toolLabel} P&L figures (as-is) if monthly depreciation is now posted regularly, or ignore this alert to keep your fixed monthly figure.`;
    const alertKey = `fixed_depreciation_actuals_detected|${clientName}|${det.fyStartYm || det.firstMonthYm}`;

    return [
      {
        alertType: "fixed_depreciation_actuals_detected",
        alertKey,
        legacyAlertKey: alertKey,
        clientId,
        clientName,
        heading,
        title: heading,
        detail,
        metadata: {
          clientId,
          clientName,
          accountingTool: toolLabel,
          ...det,
          expensesUrl: `/pma?nav=expenses&client=${encodeURIComponent(clientName)}`,
        },
      },
    ];
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "fixed_depreciation_actuals_detected");
    console.warn(`Error in checkFixedDepreciationActuals_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Builds the canonical `closed_month_date_change` proactive alert object from a
 * Confirmed Project row, persisted `_pendingClosedMonthDateAlert` metadata, and
 * the computed `evaluateClosedMonthDateChangeImpact` result.
 */
export function buildClosedMonthDateChangeAlertItem({
  clientId = null,
  clientName = "",
  jobRow = null,
  pendingMeta = null,
  impact = null,
} = {}) {
  if (!jobRow?.id || !pendingMeta || !impact) return null;
  const endClientName = String(jobRow.customer_name || "").trim();
  const jobName = String(jobRow.job_name || "").trim();
  const projectCode = String(jobRow.project_code || "").trim();
  const jobLabel = [endClientName, jobName].filter(Boolean).join(" — ") || "Confirmed project";
  const fmtGbp = (v) =>
    `£${Math.abs(Number(v) || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const heading = `Project dates changed across closed months — ${jobLabel}`;
  const detail = `Automation updated project dates for ${jobLabel}${projectCode ? ` [${projectCode}]` : ""} from ${impact.prevStartDate} – ${impact.prevEndDate} to ${impact.nextStartDate} – ${impact.nextEndDate}, affecting reconciled months up to ${impact.reconciledThroughLabel}. Revenue (${fmtGbp(impact.totalRevenue)}) is currently spread evenly across all ${impact.totalMonthsCount} months based on the new dates until you confirm whether to keep the even spread or lock closed months.`;
  const alertKey = `closed_month_date_change|${clientName}|${jobRow.id}`;

  return {
    alertType: "closed_month_date_change",
    alertKey,
    legacyAlertKey: alertKey,
    clientId,
    clientName,
    jobUuid: jobRow.id,
    endClientName,
    jobName,
    projectCode,
    heading,
    title: heading,
    detail,
    timestamp: String(pendingMeta.detectedAt || new Date().toISOString()),
    metadata: {
      clientId,
      clientName,
      jobId: jobRow.id,
      jobUuid: jobRow.id,
      endClientName,
      jobName,
      projectCode,
      reconciledThroughYm: impact.reconciledThroughYm,
      reconciledThroughLabel: impact.reconciledThroughLabel,
      prevStartDate: impact.prevStartDate,
      prevEndDate: impact.prevEndDate,
      appliedStartDate: impact.nextStartDate,
      appliedEndDate: impact.nextEndDate,
      totalRevenue: impact.totalRevenue,
      totalDirectCosts: impact.totalDirectCosts,
      totalMonthsCount: impact.totalMonthsCount,
      openMonthsCount: impact.openMonthsCount,
      affectedClosedMonths: impact.affectedClosedMonths,
      evenAllPreview: impact.evenAll,
      lockClosedPreview: {
        canLockClosed: impact.lockClosed.canLockClosed,
        disabledReason: impact.lockClosed.disabledReason,
        closedPinnedRevenueSum: impact.lockClosed.closedPinnedRevenueSum,
        closedPinnedDirectCostSum: impact.lockClosed.closedPinnedDirectCostSum,
        openRemainingRevenue: impact.lockClosed.openRemainingRevenue,
        openRemainingDirectCosts: impact.lockClosed.openRemainingDirectCosts,
        openMonthsCount: impact.lockClosed.openMonthsCount,
        openMonthlyRevenue: impact.lockClosed.openMonthlyRevenue,
        openMonthlyDirectCosts: impact.lockClosed.openMonthlyDirectCosts,
      },
      canLockClosed: impact.lockClosed.canLockClosed,
      lockClosedDisabledReason: impact.lockClosed.disabledReason,
    },
  };
}

/**
 * Proactive check: emits actionable `closed_month_date_change` alerts for any
 * Confirmed Project whose dates were changed across closed months by Automation
 * (`extra_fields._pendingClosedMonthDateAlert`), keeping the alert active until
 * the user explicitly chooses even spread or locks closed months.
 */
export async function checkClosedMonthDateChanges_({
  clientId = null,
  clientName = "",
  relBundle = null,
  tenantKeyInfo = null,
  sharedData = null,
} = {}) {
  try {
    let cid = clientId;
    const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
    if (!cid && clientName && supabase) {
      const ctx = await resolveSupabaseSheetContext({ clientName }).catch(() => null);
      cid = ctx?.clientId || null;
    }
    if (!cid) return [];

    let candidateJobs = [];
    const bundleJobs = Array.isArray(relBundle?.jobsRows)
      ? relBundle.jobsRows
      : Array.isArray(relBundle?.confirmedJobs)
        ? relBundle.confirmedJobs
        : null;
    if (bundleJobs) {
      candidateJobs = bundleJobs.filter(
        (j) =>
          String(j?.tab_type || "").toLowerCase() === "confirmed" &&
          j?.extra_fields?._pendingClosedMonthDateAlert
      );
    } else if (supabase) {
      const v10 = await checkDirectCostsV2SchemaStatus({ supabase });
      const jobSelectCols = v10?.jobsReady
        ? "id, tab_type, job_type, customer_name, job_name, project_code, start_date, end_date, no_end_date, revenue, direct_costs, jc_contractor_costs, jc_external_costs, job_costing_opt_out, uneven_split, extra_fields"
        : "id, tab_type, job_type, customer_name, job_name, project_code, start_date, end_date, no_end_date, revenue, direct_costs, jc_contractor_costs, jc_external_costs, uneven_split, extra_fields";
      const { data: rows, error } = await fetchAllPagedRows(() =>
        supabase
          .from("pulse_jobs")
          .select(jobSelectCols)
          .eq("client_id", cid)
          .eq("tab_type", "confirmed")
          .order("id", { ascending: true })
      );
      if (error) {
        markProactiveCheckFailed_(sharedData, "closed_month_date_change");
        console.warn(`[checkClosedMonthDateChanges_] query warning for ${clientName}:`, error.message);
        return [];
      }
      candidateJobs = (rows || []).filter((j) => j?.extra_fields?._pendingClosedMonthDateAlert);
    }

    if (candidateJobs.length === 0) return [];

    const { resolveClientReconciledThroughYm } = await import("./jobRecognitionScheduleService.js");
    const [reconciledThroughYm, tki] = await Promise.all([
      supabase ? resolveClientReconciledThroughYm(supabase, cid).catch(() => "") : Promise.resolve(""),
      tenantKeyInfo
        ? Promise.resolve(tenantKeyInfo)
        : relBundle?.tenantKeyInfo
          ? Promise.resolve(relBundle.tenantKeyInfo)
          : supabase
            ? loadTenantKeyInfo(cid, { supabase }).catch(() => null)
            : Promise.resolve(null),
    ]);
    const spreadMethod = String(tki?.revenue_spread_method || "EvenByMonth");

    const alerts = [];
    for (const jobRow of candidateJobs) {
      const pendingMeta = jobRow?.extra_fields?._pendingClosedMonthDateAlert;
      if (!pendingMeta || typeof pendingMeta !== "object") continue;
      const effectiveCutoff = String(pendingMeta.reconciledThroughYm || reconciledThroughYm || "").trim();
      const prevJobSynthetic = {
        ...jobRow,
        start_date: pendingMeta.prevStartDate || jobRow.start_date,
        end_date: pendingMeta.prevEndDate || jobRow.end_date,
        revenue: pendingMeta.prevRevenue !== undefined ? pendingMeta.prevRevenue : jobRow.revenue,
        direct_costs: pendingMeta.prevDirectCosts !== undefined ? pendingMeta.prevDirectCosts : jobRow.direct_costs,
        uneven_split: "",
      };
      const impact = evaluateClosedMonthDateChangeImpact({
        prevJob: prevJobSynthetic,
        nextJob: jobRow,
        existingScheduleRows: [],
        reconciledThroughYm: effectiveCutoff,
        spreadMethod,
        baselineClosedPinsSnapshot: Array.isArray(pendingMeta.closedPinsSnapshot)
          ? pendingMeta.closedPinsSnapshot
          : null,
      });
      if (!impact) continue;
      const item = buildClosedMonthDateChangeAlertItem({
        clientId: cid,
        clientName,
        jobRow,
        pendingMeta,
        impact,
      });
      if (item) alerts.push(item);
    }
    return alerts;
  } catch (err) {
    markProactiveCheckFailed_(sharedData, "closed_month_date_change");
    console.warn(`Error in checkClosedMonthDateChanges_ for ${clientName}:`, err?.message || err);
    return [];
  }
}

/**
 * Quick adjustment handler for `stale_unrecon_gap` (overdue Outgoings gaps and
 * unreceived contractor placeholders). Supports capping the elapsed month to real
 * received bills (`cap_to_received`) or setting a custom month total (`custom_month_total`).
 */
export async function handleQuickAdjustOutgoingsGap(sheets, {
  clientName = "",
  clientSheetId = "",
  masterSheetId = "",
  outgoingItemUuid = null,
  rowNum = null,
  contractor = "",
  periodYm = "",
  month = "",
  cellCoord = "",
  appId = "",
  mode = "cap_to_received",
  newMonthTotal = undefined,
  isSysAdmin = false,
  userEmail = "user",
  sessionId = "",
  alertKey = "",
  fingerprintHash = "",
} = {}) {
  if (mode !== "cap_to_received" && mode !== "custom_month_total") {
    return { success: false, statusCode: 400, error: "Invalid adjustment mode." };
  }
  if (!clientSheetId && !clientName) {
    return { success: false, statusCode: 400, error: "Missing client context." };
  }

  let customTargetTotal = null;
  if (mode === "custom_month_total") {
    const parsed = parseFloat(String(newMonthTotal ?? "").replace(/[£$€,\s]/g, ""));
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1e9) {
      return { success: false, statusCode: 400, error: "Enter a valid non-negative amount." };
    }
    customTargetTotal = Math.round(parsed * 100) / 100;
  }

  const sbCtx = await resolveSupabaseSheetContext({
    spreadsheetId: clientSheetId || "",
    clientName: clientName || "",
  }).catch(() => null);
  const supabase = isSupabaseConfigured() ? getSupabaseAdmin() : null;
  if (!sbCtx?.clientId || !supabase) {
    return { success: false, statusCode: 500, error: "Could not resolve client workspace." };
  }

  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const cleanYm = String(periodYm || "").trim();
  const parsedRow = parseInt(rowNum, 10);
  const colMatch = String(cellCoord || "").trim().match(/^([A-Z]{1,2})(\d+)$/i);
  const cleanColLetter = colMatch ? colMatch[1].toUpperCase() : "";

  let item = null;
  if (outgoingItemUuid && UUID_RE.test(String(outgoingItemUuid).trim())) {
    const { data } = await supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
      .eq("client_id", sbCtx.clientId)
      .eq("id", String(outgoingItemUuid).trim())
      .maybeSingle();
    if (data?.id) item = data;
  }
  if (!item && Number.isInteger(parsedRow) && parsedRow >= 13 && parsedRow <= 238) {
    const { data } = await supabase
      .from("pulse_outgoing_items")
      .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
      .eq("client_id", sbCtx.clientId)
      .eq("sheet_row_num", parsedRow)
      .maybeSingle();
    if (data?.id) item = data;
  }
  if (!item && contractor) {
    const normContr = String(contractor).trim().toLowerCase();
    const { data } = await fetchAllPagedRows(() =>
      supabase
        .from("pulse_outgoing_items")
        .select("id, name, section, sheet_row_num, cell_notes, field_notes, monthly_amounts, monthly_ym_amounts")
        .eq("client_id", sbCtx.clientId)
        .order("sheet_row_num", { ascending: true })
    ).catch(() => ({ data: [] }));
    item = (data || []).find((r) => String(r.name || "").trim().toLowerCase() === normContr) || null;
  }
  if (!item?.id) {
    return { success: false, statusCode: 404, error: "Could not locate this contractor entry." };
  }

  let effectiveYm = /^\d{4}-\d{2}$/.test(cleanYm) ? cleanYm : "";
  if (!effectiveYm && month) {
    const mMap = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
    const hm = String(month).trim().match(/^(Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)[a-z]*[\s'-]*(\d{2,4})$/i);
    if (hm) {
      const yr = hm[2].length === 2 ? `20${hm[2]}` : hm[2];
      effectiveYm = `${yr}-${mMap[hm[1].toLowerCase().slice(0, 3)]}`;
    }
  }
  let resolvedColIdx = -1;
  if (cleanColLetter) {
    const { colLetterToNum } = await import("./sheetUtils.js");
    resolvedColIdx = colLetterToNum(cleanColLetter) - 1;
  }
  const { updateOutgoingNoteDirect, loadClientYmLookups_ } = await import("./relationalWorkspaceInputsService.js");
  if (!effectiveYm && resolvedColIdx >= 0) {
    const ymLookups = await loadClientYmLookups_(sbCtx, supabase).catch(() => null);
    const mapped = ymLookups?.Outgoings?.colToYm?.get(resolvedColIdx) || "";
    if (/^\d{4}-\d{2}$/.test(mapped)) effectiveYm = mapped;
  }
  if (!/^\d{4}-\d{2}$/.test(effectiveYm)) {
    return { success: false, statusCode: 400, error: "Could not resolve target month for contractor entry." };
  }

  const rawNote =
    (effectiveYm && item.field_notes?.[`ym:${effectiveYm}`]) ||
    (resolvedColIdx >= 0 && item.cell_notes?.[String(resolvedColIdx)]) ||
    "";
  const parseBlocks = (noteStr) => {
    const blocks = [];
    if (!noteStr) return blocks;
    const rawParts = noteStr.split(/(?=\{App ID:)/i).map((b) => b.trim()).filter(Boolean);
    for (const part of rawParts) {
      const bId = part.match(/\{App ID:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      if (!bId) continue;
      const bAmt = parseMoney_(part.match(/\{Amt:\s*([^}]*)\}/i)?.[1] || "");
      const bRec = part.match(/\{Rec date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bPay = part.match(/\{Pay date:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bDesc = part.match(/\{Description:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      const bSt = part.match(/\{Status:\s*([^}]*)\}/i)?.[1]?.trim() || "";
      blocks.push({ appId: bId, amount: bAmt, recDate: bRec, payDate: bPay, description: bDesc, status: bSt });
    }
    return blocks;
  };

  let existingBlocks = parseBlocks(String(rawNote || ""));
  if (existingBlocks.length === 0) {
    const { data: ceRows } = await fetchAllPagedRows((from, to) =>
      supabase
        .from("pulse_contractor_entries")
        .select("external_app_id, amount, received_date, payment_date, description, status")
        .eq("client_id", sbCtx.clientId)
        .eq("outgoing_item_id", item.id)
        .eq("period_ym", effectiveYm)
        .order("id", { ascending: true })
        .range(from, to)
    );
    existingBlocks = (ceRows || []).map((ce) => ({
      appId: String(ce.external_app_id || "").trim(),
      amount: parseMoney_(ce.amount),
      recDate: String(ce.received_date || "").trim(),
      payDate: String(ce.payment_date || "").trim(),
      description: String(ce.description || "").trim(),
      status: String(ce.status || "").trim(),
    }));
  }

  const isTargetablePlaceholder = (blk) => {
    const idUp = String(blk.appId || "").toUpperCase();
    if (idUp.includes("PLACE-COMM")) return false;
    const stLow = String(blk.status || "").toLowerCase();
    if (["paid", "complete", "received", "part-paid (paid)", "void", "deleted", "cancelled"].includes(stLow)) return false;
    return (
      idUp.includes("UNRECON-GAP") ||
      idUp.includes("PLACE-GAP") ||
      idUp.includes("MANUAL-GAP") ||
      idUp.includes("PLACE-EXP") ||
      idUp.includes("MANUAL-EXP") ||
      idUp.includes("MANUAL-ENTRY")
    );
  };

  const keptBlocks = existingBlocks.filter((b) => !isTargetablePlaceholder(b));
  const realTotal = Math.round(keptBlocks.reduce((s, b) => s + (Number(b.amount) || 0), 0) * 100) / 100;
  let nextBlocks = [...keptBlocks];
  let finalTotal = realTotal;
  let resolved = true;

  if (mode === "custom_month_total") {
    finalTotal = customTargetTotal;
    const remainder = Math.round((customTargetTotal - realTotal) * 100) / 100;
    if (remainder > 0.005) {
      const refTemplate = existingBlocks.find((b) => isTargetablePlaceholder(b)) || null;
      const monthTag = month ? String(month).replace(/\s+/g, "-") : effectiveYm;
      const newAppId =
        refTemplate?.appId && !/^UNRECON-GAP/i.test(refTemplate.appId)
          ? refTemplate.appId
          : (appId && !/^UNRECON-GAP/i.test(appId)
              ? appId
              : `PLACE-EXP-${monthTag}-${String(item.name || "Contr").replace(/[^a-zA-Z0-9]/g, "").slice(0, 5)}-${Math.floor(1000 + Math.random() * 9000)}`);
      nextBlocks.push({
        appId: newAppId,
        amount: remainder,
        recDate: refTemplate?.recDate || "",
        payDate: refTemplate?.payDate || "",
        description: refTemplate?.description || `Placeholder Entry - ${item.name}`,
        status: "",
      });
      resolved = false;
    }
  }

  const effectiveClientSheetId = sbCtx.clientSheetId || clientSheetId || "";
  const effectiveMasterSheetId = sbCtx.masterSheetId || masterSheetId || "";
  const updRes = await updateOutgoingNoteDirect({
    clientSheetId: effectiveClientSheetId,
    clientName: sbCtx.clientName || clientName,
    contractorName: item.name || contractor,
    sheetRow: Number(item.sheet_row_num) || (Number.isInteger(parsedRow) ? parsedRow : null),
    outgoingItemUuid: item.id,
    colLetter: cleanColLetter,
    periodYm: effectiveYm,
    blocks: nextBlocks,
    isAdmin: Boolean(isSysAdmin),
    canViewSalaries: true,
  });

  if (!updRes?.handled || updRes?.success === false) {
    return {
      success: false,
      statusCode: 500,
      error: "Could not update contractor entry.",
    };
  }

  const summaryMsg = resolved
    ? `${item.name} (${month || effectiveYm}) capped at £${finalTotal.toFixed(2)} — alert resolved.`
    : `${item.name} (${month || effectiveYm}) updated to £${finalTotal.toFixed(2)} (£${Math.max(0, finalTotal - realTotal).toFixed(2)} remaining placeholder).`;

  scheduleWaitUntil_(() =>
    logPmaActivity({
      userEmail: userEmail || "system",
      sessionId,
      alertKey,
      fingerprintHash,
      action: "QUICK_ADJUST_OUTGOINGS_GAP",
      clientName: sbCtx.clientName || clientName || "Unknown",
      details: summaryMsg,
    }), 25);

  if (resolved && alertKey) {
    await resolveSingleProactiveAlertInMemoryAndCache({
      sheets,
      acId: null,
      clientName: sbCtx.clientName || clientName,
      alertType: "stale_unrecon_gap",
      alertKey,
      rowIndex: null,
      resolution: summaryMsg,
      sessionId,
    }).catch(() => {});
  }

  await invalidatePmaClientCache(
    effectiveClientSheetId || null,
    effectiveMasterSheetId || null,
    ["outgoings", "cash", "views", "dashboard"]
  ).catch(() => {});

  return {
    success: true,
    statusCode: 200,
    resolved,
    outgoingItemUuid: item.id,
    periodYm: effectiveYm,
    cellTotal: finalTotal,
    realReceivedTotal: realTotal,
    message: summaryMsg,
  };
}
