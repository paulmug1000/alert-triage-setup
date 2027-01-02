/**
 * PHASE 2: ALERT TRIAGE SYSTEM
 * Backend API for analyzing financial automation alerts
 * 
 * Correctly implements:
 * - Flag columns in row 2 of AutoUpdates (CW, DD, DK, etc.)
 * - Client URLs in columns L & M (row 3 onwards)
 * - Comparison sheet data starts at row 6
 * - CRMComp mode toggle based on which flags are raised
 * - Proper column ranges for each alert type
 */

import crypto from "node:crypto";
import { waitUntil } from "@vercel/functions";
import { redisClient, ensureRedisConnected } from "../../services/redisClient";
import { invalidatePmaClientCache } from "../../services/cacheService";
import { getSheetsClient, withRetry, extractSheetIdFromUrl } from "../../services/sheetsClient";
import {
  readFlagSweepLog,
  readPrecomputeLog,
  readBuildOptionsLog
} from "../../services/systemLogs";
import { fetchSecurityAuditLogs } from "../../services/pulseLogger";
import { logPmaActivity } from "../../services/pmaLogger";
import {
  handleBulkCreateTasks, handleCreateTask, handleGetTasks, handleAddTaskNote,
  handleSnoozeTask, handleRevertTaskToAlert, handleResolveTask, handleUpdateTask,
  handleCheckExistingTask,
  handleGetSnoozedAlerts, handleUnsnoozeAlerts, handleAddAlertNote,
  handleGetAlertNotes, handleGetActionedAlerts
} from "../../services/tasksController";
import { sendDailyAlertsSummary, checkAndNotifyClientParity } from "../../services/dailyAlertsNotifier";
import {
  getClaudeSettingsPayload,
  handleGetClaudeSettings, handleSaveClaudeSettings, handleCheckClaudeBudget,
  handleLogClaudeUsage, handleGetAppLog,
  readSweepSchedule_,
  handleGetSweepSchedule, handleSaveSweepFrequency, handleTriggerAgentRun,
  handleAgentProgress, handleGetAgentRunProgress, handleGetActiveAgentRun,
  handleSyncAllMasterScriptSecrets, handleResolveCrmSyncBlock, handleResolveCrmDataCorrection, handleResolveCrmOverride
} from "../../services/systemConfig";
import { handleResolveClosedMonthDateChange } from "../../services/jobRecognitionScheduleService";
import {
  getAllClients,
  handleGetAllClients, handleGetAssignedExpenses, handleMarkExpenseAssigned,
  handlePruneAssignedExpenses, handleRemoveAssignedExpense, handleGetOutgoingsInbox, handleGetInvoicesInbox, handleGetInvoiceDetails, handleGetExpenseDetails,
  handleCreateOutgoingsVendor, handleUpdateOutgoingsVendor, handleGetOutgoings, handleGetContractorRelatedExpenses, handleManageContractorCategories, handleSetOutgoingFyVisibility, handleGetDirectCostsJobs,
  handleGetInvoiceJobs, handleGetAllClientJobs, handleUpdateJobField, handleUpdateJobFields,
  handleAssignExpenseToJob, handleUpdateExpenseSlot, handleMoveExpenseToJob, handleAssignInvoiceToJob,
  handleUpdateInvoiceSlot, handleMoveInvoiceToJob, handleVerifyInvoiceSlot, handleVerifyExpenseInPulse, handleCreateJobFromInvoice, handleAddNewJob, handleUpdateOutgoingNote, handleUpdateOutgoingNotesBatch, handleSetMakingUpCosZero, handleSetMakingUpCosTarget,
  handleFireOutgoingsPull, handleMarkPipelineCopied, handleDeleteDirectJob, handleMarkPipelineAlreadyConfirmed, handleGetDefaultDaysToPay, handleTidyJobLayout
} from "../../services/workspaces";
import {
  getAccountingCatalog,
  refreshAccountingCatalogSource,
  batchAssignOrUnassignJobItems,
  moveAccountingItemToJob,
} from "../../services/accountingCatalogService";
import { recordManualTriageSlotFeedback } from "../../services/matchingLearningFeedbackHooks";
import {
  handleGetRetainerJobs, handleRenameRetainerJob, handleChangeRetainerStartDate, handleChangeRetainerEndDate,
  handleChangeRetainerMonthlyAmount, handleChangeRetainerSendDates, handleCreateRetainerJob, handleTidyUpRetainers,
  handleComputeRetainerAlertResolution, handleComputeRetainerSplitInvoicePreview,
  handleApplyRetainerSplitInvoice, handleDeleteRetainer,
  handleUpdateVariableRetainerBase, handleUpdateVariableRetainerMonth,
  handleConvertJobToVariableRetainer
} from "../../services/retainers";
import {
  handleEomGetOverviewBootstrap,
  handleEomGetTemplates, handleEomGetExcludedClients, handleEomToggleClientExcluded,
  handleEomReorderClients, handleEomSaveTemplate, handleEomGetClientTasks,
  handleEomGetClientDetail, handleEomSaveClientTask, handleEomGetMonthStatus,
  handleEomUpdateTaskStatus, handleEomUpdateTaskStatusBatch, handleEomUpdateTaskNotelet,
  handleEomReorderTasks, handleEomReorderTemplates, handleEomLoadBankAccounts,
  handleEomGetBankAccounts, handleEomGetCashBalanceProgress, handleEomSaveCashBalance, handleEomAutofetchCashBalances, handleEomGetBankReconStatus,
  handleEomCreateDashboardBackup, handleEomMarkMonthActual, handleEomMarkNbExclude, handleEomSeedFromChecklist,
  handleEomGetPlCompData, handleEomPullFreshPl, handleEomPushOutgoings,
  handleEomGetDefaultTasks, handleEomSaveDefaultTask, handleEomDeleteDefaultTask,
  handleEomReorderDefaultTasks, handleEomSeedDefaultTasksFromTemplates, handleEomApplyDefaultTasks,
  handleEomGetReportingData, handleEomGetReportingAllowlists, handleEomSaveReportingConfig, handleEomRunReportingAction,
  handleEomTestReportingWebApp, handleEomSaveChartRef, handleEomDeleteChartRef,
  handleEomGetOverheadExpenses, handleEomPreviewOverheadExpenses,
  handleEomAddZeroBudgetCategory, handleEomConfirmOverheadExpenses,
  handleEomGetNarrativeWorkbench, handleEomGenerateNarrative,
  handleEomSaveNarrativeDraft, handleEomApplyNarrativeToDeck,
  handleEomGetRevenueCheck, handleEomRunRevenueComparison, handleEomSaveRevenueCheckNotes, handleEomExplainRevenueVariances,
  handleEomPreviewMgmtReport,
  handleEomGetTemplateStyles, handleEomSaveTemplateStyles, handleEomResetTemplateStyles
} from "../../services/eomTools";
import {
  handleUploadPayrollChunk, handleIdentifyPayrollClient, handleIdentifyTimeClient,
  handleProcessPayrollDocument, handleProcessTimeDocument, handleResolvePayrollImportForecast
} from "../../services/importTools";
import { handleGetActivity } from "../../services/activityService";
import {
  handleGetOverdueInvoices,
  handleGetStalePipelineJobs,
} from "../../services/alertsOperationalViewsService";
import {
  handleBustCache, handleGetAlerts, handleRemoveAlert, handleIgnoreAlert,
  handleUnignoreAlert, handleGetIgnoredAlerts, handleUpdateSessionFlags,
  handleResolveNoActionFlag, handleBulkResolveNoActionFlags, handleRecordDecision, handleBulkIgnoreAlerts,
  handleAcknowledgeProactiveAlert, handleResolveProactiveAlert, handleBulkAcknowledgeProactiveAlerts,
  handleGetProactiveAlerts
} from "../../services/alertState";
import {
  handleDebugTriageState, handleCleanupAlertMemory,
  handleRehashAlertMemory, handleGetPrecomputed, handleStorePrecomputed,
  handleRunFlagSweep, handleBuildCachedAlertOptions, handleAnalyzeAlert,
  handleAcceptOption, handleDeleteJob, handleMapUnmappedCrmValue, handleAnalyzeNoActionFlag,
  handleCheckOutgoingsCell,
  handleRehashIgnoredAlerts, PRECOMPUTED_KEY,
  getTriageRefreshStatus, setTriageRefreshStatus, runBackgroundTriageRefresh, getBaseUrlFromReq
} from "../../services/triageEngine";
import { getSystemHealthSummary, checkAndNotifySystemHealth, collectAndPersistSystemIntegrityTelemetry, invalidateSystemHealthCache } from "../../services/systemHealthWatchdog";
import { collectAndPersistAlertsBurnInTelemetry } from "../../services/alertsParityWatchdogService";
import { installApi500TelemetryHook, clearApi500Telemetry, clearUiCrashTelemetry } from "../../services/apiErrorTelemetryService";
import { getClientViewData, handleUpdateViewCell, handleSpreadViewRow, handleUpdateCellNote } from "../../services/viewsService";
import {
  getCashflowReconData,
  updateCashAdjustment,
  toggleCashCellResolved,
  updateCashCellNote,
  applyCashFutureOffset,
  applySplitTaxTransferRecon,
  updateReconTransactionCategory,
  syncReconBankTransactions,
  syncReconUnreconciledItems,
  batchMatchCashflowActuals,
  setReconDa1Platform,
  setReconMonthReadyStatus,
  dismissNewBankTransactions,
  shiftReconJobItemExpectedPaymentDate
} from "../../services/cashflowReconService";
import {
  ensureReconTabExists,
  autoProvisionAllReconTabs
} from "../../services/reconTabService";
import {
  fetchClientReconciledBankTransactions,
  parseUnreconciledItems,
  enrichUnreconciledItemPredictions,
  recategoriseTransactions,
  autoReconcileClientBankTransactions,
  checkClientBankReconciliationStatus
} from "../../services/bankTransactionsService";
import { handleClassifyPLCategory, handleUpdatePartPaidDate, handleResolveSalaryForecastMismatch, handleAdjustUninvoicedRevenue, handleRevalidateProactiveAlert, handleQuickAdjustProactiveJob, handleQuickAdjustOutgoingsGap } from "../../services/proactiveChecks";
import { canUserOverrideCrm } from "../../utils/crmSyncPermissions";
import {
  resolveSupabaseSheetContext,
  getSupabaseClockStatusAndSyncConfig,
  flushPendingClientRecomputes,
  flushImmediateAndScheduleBackgroundClientRecomputes,
} from "../../services/masterEngineService";
import { getSupabaseAdmin, isSupabaseControlPlaneActive } from "../../services/supabaseClient";
import { getGlobalExecutionControls } from "../../services/globalExecutionControlsService";
import { syncExpenseBreakdownToClientSheetNative } from "../../services/masterSyncEngine";
import { resolveLiveSessionUser, safeCompareSecret, clearSessionCookie, revokeRequestSessionJti, getTrustedClientIp, checkRateLimit } from "../../services/authService";
import { clearMfaTrustCookie } from "../../services/passwordAuthService";
import {
  isUserAuthorizedForClient,
  updateUserDailyAlertsEmail,
  getUserByEmail,
  getAllUsers,
  resolveClientNameBySheetId,
  verifyUserAuthorizedForSheet,
  resolveClientById,
  isUuidString,
  getCanonicalAcSheetId,
  isReadOnlySession,
  canAccessPma,
  canViewSalariesAndDividends,
  unwrapRequestSheetIds,
  installSheetIdBoundary
} from "../../services/userPermissions";
import {
  matchesClientName,
  sanitizeSpreadsheetTerms,
  sanitizeNonAdminServerErrorMessage,
  sanitizeTriageOptionsForNonAdmin_,
  sanitizeNoActionResultsMapForNonAdmin_,
  sanitizeTriageAlertCollectionForNonAdmin_,
  sanitizeClientsWithFlagsForNonAdmin_,
  assertTrustedOrigin,
} from "../../utils/helpers";

async function checkTriageClientAuth(sheets, sessionUser, clientNameClaim, sheetIds = []) {
  if (!sessionUser) return false;
  const isFullAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser));
  const canonicalAcId = getCanonicalAcSheetId();

  const rawSheetIds = Array.isArray(sheetIds) ? sheetIds : [sheetIds];
  if (rawSheetIds.some(s => s !== null && s !== undefined && typeof s !== "string")) return false;
  if (clientNameClaim !== null && clientNameClaim !== undefined && typeof clientNameClaim !== "string") return false;
  const validSheetIds = rawSheetIds
    .map(s => (typeof s === "string" ? s.trim() : ""))
    .filter(s => s && !(isFullAdmin && (s === canonicalAcId || s === "__SHARED__")));

  if (validSheetIds.length > 0) {
    let boundClient = clientNameClaim ? String(clientNameClaim).trim() : "";
    for (const sid of validSheetIds) {
      try {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, boundClient, sheets);
        if (!auth.authorized) return false;
        if (auth.clientName) {
          if (boundClient && (boundClient !== "Admin" || !isFullAdmin) && !matchesClientName(boundClient, auth.clientName)) return false;
          boundClient = auth.clientName;
        }
      } catch (_) {
        return false;
      }
    }
    return true;
  }

  if (isFullAdmin) return true;
  return Boolean(clientNameClaim && isUserAuthorizedForClient(sessionUser, clientNameClaim));
}

export const config = { maxDuration: 300, api: { bodyParser: { sizeLimit: "10mb" } } };

export default async function handler(req, res) {
  // Set CORS headers (MED-03: strict origin allowlist)
  const allowedOrigins = [
    "https://app.pulsedashboard.co.uk",
    "https://pulsedashboard.co.uk",
    "https://pma.pulsedashboard.co.uk",
    ...(!process.env.VERCEL &&
      (process.env.NODE_ENV !== "production" ||
        /^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(String(req.headers.host || "").trim().toLowerCase()))
      ? ["http://localhost:3000", "http://127.0.0.1:3000"]
      : [])
  ];
  res.setHeader("Vary", "Origin");
  const origin = req.headers.origin;
  if (origin && allowedOrigins.includes(origin)) {
    res.setHeader("Access-Control-Allow-Origin", origin);
  } else {
    res.setHeader("Access-Control-Allow-Origin", "https://app.pulsedashboard.co.uk");
  }
  res.setHeader("Access-Control-Allow-Methods", "POST, GET, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, x-pma-token"
  );

  if (req.method === "OPTIONS") {
    res.status(200).end();
    return;
  }

  if (req.method !== "GET" && req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ success: false, error: "Method not allowed" });
  }

  installApi500TelemetryHook(req, res);

  const requestAction = req.method === "GET" ? req.query?.action : req.body?.action;
  const BACKGROUND_POOL_ACTIONS = new Set([
    "run_flag_sweep",
    "build_cached_alert_options",
    "store_precomputed",
    "cleanup_alert_memory",
    "rehash_alert_memory",
    "rehash_ignored_alerts",
    "send_daily_alerts_summary",
  ]);
  const rawScopedClient_ =
    (req.method === "POST" ? req.body?.clientName : req.query?.clientName) || "";
  let scopedFlushClient =
    typeof rawScopedClient_ === "string" && rawScopedClient_.trim()
      ? rawScopedClient_.trim()
      : null;
  let isReadOnlyTriageRequest = false;
  let dispatchedAsyncChainAck = false;

  try {
    // Handle both POST (req.body) and GET (req.query) requests
    const action = requestAction;
    const automationCommanderSheetId = getCanonicalAcSheetId();
    if (req.body && typeof req.body === "object") {
      req.body.automationCommanderSheetId = automationCommanderSheetId;
    }
    if (req.query && typeof req.query === "object") {
      req.query.automationCommanderSheetId = automationCommanderSheetId;
    }

    // Intercept successful mutation responses to automatically bust corresponding PMA L1/L2 caches
    const PMA_MUTATION_SCOPES = {
      update_job_field: ["jobs", "retainers", "invoices", "cash"],
      update_job_fields: ["jobs", "retainers", "invoices", "cash"],
      assign_expense_to_job: ["outgoings", "jobs", "cash"],
      update_expense_slot: ["outgoings", "jobs", "retainers", "cash", "views"],
      move_expense_to_job: ["outgoings", "jobs", "retainers", "cash", "views"],
      assign_invoice_to_job: ["invoices", "jobs", "cash"],
      update_invoice_slot: ["invoices", "jobs", "cash"],
      move_invoice_to_job: ["invoices", "jobs", "cash"],
      batch_assign_job_items: ["invoices", "jobs", "outgoings", "retainers", "cash", "views"],
      move_job_item: ["invoices", "jobs", "outgoings", "retainers", "cash", "views"],
      refresh_accounting_catalog: ["invoices", "outgoings"],
      verify_invoice_slot: ["invoices", "jobs"],
      create_job_from_invoice: ["invoices", "jobs", "retainers", "cash"],
      add_new_job: ["jobs", "retainers", "invoices", "outgoings", "cash"],
      mark_pipeline_copied: ["jobs", "retainers", "cash"],
      mark_pipeline_already_confirmed: ["jobs", "retainers", "cash"],
      tidy_job_layout: ["jobs", "invoices", "outgoings", "retainers", "cash"],
      delete_direct_job: ["jobs", "retainers", "invoices", "outgoings", "cash"],
      rename_retainer_job: ["retainers", "jobs", "invoices", "cash"],
      change_retainer_start_date: ["retainers", "jobs", "invoices", "cash"],
      change_retainer_end_date: ["retainers", "jobs", "invoices", "cash"],
      change_retainer_monthly_amount: ["retainers", "jobs", "invoices", "cash"],
      update_fixed_retainer_period_direct_cost: ["retainers", "jobs", "invoices", "outgoings", "cash", "views", "dashboard"],
      update_fixed_retainer_period_revenue: ["retainers", "jobs", "invoices", "cash", "views", "dashboard"],
      change_retainer_send_dates: ["retainers", "jobs", "invoices", "cash"],
      create_retainer_job: ["retainers", "jobs", "invoices", "cash"],
      tidy_up_retainers: ["retainers", "jobs", "invoices", "cash"],
      apply_retainer_split_invoice: ["retainers", "jobs", "invoices", "cash"],
      apply_retainer_move_invoice: ["retainers", "jobs", "invoices", "outgoings", "cash", "views", "dashboard"],
      apply_retainer_alert_change_amount: ["retainers", "jobs", "invoices", "outgoings", "cash", "views", "dashboard"],
      delete_retainer: ["retainers", "jobs", "invoices", "cash"],
      update_variable_retainer_base: ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
      update_variable_retainer_month: ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
      convert_job_to_variable_retainer: ["retainers", "jobs", "invoices", "outgoings", "cash", "views"],
      create_outgoings_vendor: ["outgoings", "views"],
      update_outgoings_vendor: ["outgoings", "views"],
      manage_contractor_categories: ["outgoings", "views"],
      set_outgoing_fy_visibility: ["outgoings", "expenses", "views"],
      update_outgoing_note: ["outgoings", "cash", "views"],
      update_outgoing_notes_batch: ["outgoings", "cash", "views"],
      set_making_up_cos_zero: ["outgoings", "views", "performance", "dashboard", "budget", "cash"],
      set_making_up_cos_target: ["outgoings", "views", "performance", "dashboard", "budget", "cash", "settings"],
      mark_expense_assigned: ["outgoings", "cash"],
      prune_assigned_expenses: ["outgoings", "cash"],
      remove_assigned_expense: ["outgoings", "cash"],
      delete_invoice_from_pulse: ["invoices", "jobs", "cash"],
      eom_add_zero_budget_category: ["budget", "expenses", "views"],
      set_recon_month_ready: ["outgoings", "expenses", "cash", "views"],
      sync_client_expense_breakdown: ["outgoings", "expenses", "cash", "views"],
      classify_pl_category: ["outgoings", "budget", "expenses", "cash", "views", "dashboard"],
      update_part_paid_date: ["invoices", "jobs", "cash"],
      adjust_uninvoiced_revenue: ["jobs", "retainers", "invoices", "cash", "views", "dashboard"],
      quick_adjust_proactive_job: ["jobs", "retainers", "invoices", "outgoings", "cash", "views", "dashboard"],
      quick_adjust_outgoings_gap: ["outgoings", "cash", "views", "dashboard"],
      resolve_crm_sync_block: ["jobs", "views"],
      resolve_crm_data_correction: ["jobs", "views"],
      resolve_crm_override: ["jobs", "views"],
      resolve_closed_month_date_change: ["jobs", "views", "commissions"],
      map_unmapped_crm_value: ["jobs", "views", "settings"],
      eom_push_outgoings: ["outgoings", "expenses", "cash", "views"],
      eom_save_cash_balance: ["cash"],
      eom_mark_month_actual: ["cash", "views"],
      eom_mark_nb_exclude: ["nbtofind", "views"],
      process_payroll_document: ["salaries", "outgoings", "cash"],
      resolve_payroll_import_forecast: ["salaries", "outgoings", "cash"],
      update_cash_adjustment: ["cash", "views"],
      toggle_cash_cell_resolved: ["cash", "views"],
      update_cash_cell_note: ["cash", "views"],
      apply_cash_future_offset: ["cash", "views"],
      apply_split_tax_transfer_recon: ["cash", "views"],
      batch_match_cashflow_actuals: ["cash", "views"],
      update_recon_transaction_category: ["cash", "views"],
      sync_recon_bank_transactions: ["cash", "views"],
      sync_recon_unreconciled_items: ["cash", "views"],
      shift_recon_job_item_timing: ["jobs", "invoices", "direct-costs", "cash", "views", "dashboard"],
      set_recon_da1_platform: ["cash", "views"],
      dismiss_new_bank_transactions: ["cash", "views"],
      ensure_recon_tab: ["cash", "views"],
      eom_pull_fresh_pl: ["outgoings", "expenses", "views"],
      update_view_cell: ["budget", "outgoings", "salaries", "nbtofind", "cash", "views", "dashboard"],
      spread_view_row: ["budget", "outgoings", "nbtofind", "views", "dashboard"],
    };

    const redactNonAdminReconPayload_ = (val) => {
      if (!val || typeof val !== "object") return val;
      if (Array.isArray(val)) return val.map((item) => redactNonAdminReconPayload_(item));
      const copy = { ...val };
      if (typeof copy.rawVal === "string" && copy.rawVal.trim().startsWith("=")) {
        delete copy.rawVal;
      }
      if (typeof copy.formulaExpr === "string" && copy.formulaExpr.trim().startsWith("=")) {
        copy.formulaExpr = "";
      }
      if (typeof copy.semanticFormula === "string" && copy.semanticFormula.trim().startsWith("=")) {
        copy.semanticFormula = "";
      }
      delete copy.cellRef;
      delete copy.reconSheetId;
      delete copy.reconSheetUrl;
      if (typeof copy.formattedValue === "string" && copy.formattedValue.trim().startsWith("=")) {
        copy.formattedValue = "";
      }
      if (typeof copy.nextValue === "string" && copy.nextValue.trim().startsWith("=")) {
        delete copy.nextValue;
      }
      if (typeof copy.title === "string") {
        copy.title = sanitizeSpreadsheetTerms(copy.title);
      }
      if (typeof copy.clientNote === "string") {
        copy.clientNote = sanitizeSpreadsheetTerms(copy.clientNote);
      }
      if (typeof copy.internalNote === "string") {
        copy.internalNote = sanitizeSpreadsheetTerms(copy.internalNote);
      }
      if (typeof copy.primaryClientNote === "string") {
        copy.primaryClientNote = sanitizeSpreadsheetTerms(copy.primaryClientNote);
      }
      if (typeof copy.primaryInternalNote === "string") {
        copy.primaryInternalNote = sanitizeSpreadsheetTerms(copy.primaryInternalNote);
      }
      if (Array.isArray(copy.availableReconTabs)) {
        copy.availableReconTabs = copy.availableReconTabs.filter((t) => /^\d{4}$/.test(String(t || "").trim()));
      }
      if (Array.isArray(copy.overheadScheduleItems)) {
        copy.overheadScheduleItems = copy.overheadScheduleItems.map((it) =>
          it && typeof it === "object" && typeof it.category === "string"
            ? { ...it, category: sanitizeSpreadsheetTerms(it.category) }
            : it
        );
      }
      if (!canViewSalariesAndDividends(req._liveSessionUser)) {
        const sensitivePrefixRe = /^(salaries_adjustment|dividends_adjustment)::/;
        if (copy.composableByPair && typeof copy.composableByPair === "object") {
          const filtered = Object.create(null);
          for (const [pk, entry] of Object.entries(copy.composableByPair)) {
            if (!sensitivePrefixRe.test(pk)) filtered[pk] = entry;
          }
          copy.composableByPair = filtered;
        }
        if (copy.carryoverByPair && typeof copy.carryoverByPair === "object") {
          const filtered = Object.create(null);
          for (const [pk, entry] of Object.entries(copy.carryoverByPair)) {
            if (!sensitivePrefixRe.test(pk)) filtered[pk] = entry;
          }
          copy.carryoverByPair = filtered;
        }
        if (Array.isArray(copy.splits)) {
          copy.splits = copy.splits.map((leg) => {
            if (!leg || typeof leg !== "object") return leg;
            const lc = String(leg.cash_category || leg.cashCategory || "").trim().toLowerCase();
            if (lc === "salaries" || lc === "dividends") {
              return { ...leg, note: "", pl_category: "", isRestricted: true };
            }
            return leg;
          });
        }
      }
      for (const [k, v] of Object.entries(copy)) {
        if (v && typeof v === "object") copy[k] = redactNonAdminReconPayload_(v);
      }
      return copy;
    };

    const originalJson = res.json.bind(res);
    res.json = async function (data) {
      const callerIsPrivileged = Boolean(
        req.isSystemAuthorized ||
        (!req._liveSessionUser?.isReadOnly && (req._liveSessionUser?.isAdmin || req._liveSessionUser?.role === "Admin"))
      );
      if (!callerIsPrivileged && data && typeof data === "object" && !Array.isArray(data)) {
        const scrubNonAdminText = (val) => {
          if (typeof val !== "string" || !val) return val;
          return sanitizeSpreadsheetTerms(val).replace(
            /[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.iam\.gserviceaccount\.com/gi,
            "system service"
          );
        };
        data = { ...data };
        if (typeof data.error === "string") {
          data.error = scrubNonAdminText(data.error);
        }
        if (typeof data.reconError === "string") {
          data.reconError = scrubNonAdminText(data.reconError);
        }
        if (typeof data.details === "string") {
          data.details = scrubNonAdminText(data.details);
        }
        if (typeof data.message === "string") {
          data.message = scrubNonAdminText(data.message);
        }
        if (typeof data.generatedSalariesNote === "string") {
          data.generatedSalariesNote = scrubNonAdminText(data.generatedSalariesNote);
        }
        if (Array.isArray(data.warnings)) {
          data.warnings = data.warnings.map((w) => (typeof w === "string" ? scrubNonAdminText(w) : w));
        }
        if (Array.isArray(data.options)) {
          data.options = sanitizeTriageOptionsForNonAdmin_(data.options);
        }
        if (data.noActionAnalysisResults && typeof data.noActionAnalysisResults === "object") {
          data.noActionAnalysisResults = sanitizeNoActionResultsMapForNonAdmin_(data.noActionAnalysisResults);
        }
        if (Array.isArray(data.alerts)) {
          data.alerts = sanitizeTriageAlertCollectionForNonAdmin_(data.alerts);
        }
        if (Array.isArray(data.noActionAlerts)) {
          data.noActionAlerts = sanitizeTriageAlertCollectionForNonAdmin_(data.noActionAlerts);
        }
        if (Array.isArray(data.proactiveAlerts)) {
          data.proactiveAlerts = sanitizeTriageAlertCollectionForNonAdmin_(data.proactiveAlerts);
        }
        if (data.alert && typeof data.alert === "object") {
          const scrubbedSingle = sanitizeTriageAlertCollectionForNonAdmin_([data.alert])[0];
          if (scrubbedSingle) data.alert = scrubbedSingle;
        }
        if (Array.isArray(data.clientsWithFlags)) {
          data.clientsWithFlags = sanitizeClientsWithFlagsForNonAdmin_(data.clientsWithFlags);
        }
      }
      const alreadyInvalidated = Boolean(
        data && typeof data === "object" && !Array.isArray(data) && data.didInvalidateCache
      );
      if (
        data &&
        typeof data === "object" &&
        !Array.isArray(data) &&
        Object.prototype.hasOwnProperty.call(data, "didInvalidateCache")
      ) {
        data = { ...data };
        delete data.didInvalidateCache;
      }
      if (data && data.success && !data.deferredSheetWrite && !alreadyInvalidated && PMA_MUTATION_SCOPES[action]) {
        const scopeList = PMA_MUTATION_SCOPES[action];
        const rawCId = req.body?.clientSheetId || req.body?.payrollClientSheetId || "";
        const rawMId = req.body?.masterSheetId || req.body?.timeMasterSheetId || "";
        const fallbackClientUuid = isUuidString(String(req.body?.clientId || "").trim()) ? String(req.body.clientId).trim() : "";
        const fallbackClientName = req.body?.clientName || "";
        let invPromise;
        if (rawCId) {
          // invalidatePmaClientCache runs L1 memoryCache.del synchronously before its first await
          invPromise = invalidatePmaClientCache(rawCId, rawMId, scopeList).catch((err) => {
            console.warn(`[PMA Invalidation] Error for ${action}:`, err?.message);
          });
        } else if (rawMId || fallbackClientUuid || fallbackClientName) {
          invPromise = (async () => {
            const supaCtx = await resolveSupabaseSheetContext(
              fallbackClientUuid
                ? { clientId: fallbackClientUuid }
                : (fallbackClientName ? { clientName: fallbackClientName } : { spreadsheetId: rawMId })
            ).catch(() => null);
            await invalidatePmaClientCache(supaCtx?.clientSheetId || "", rawMId || supaCtx?.masterSheetId || "", scopeList);
          })().catch((err) => {
            console.warn(`[PMA Invalidation] Error for ${action}:`, err?.message);
          });
        }
        if (invPromise) {
          try { await invPromise; } catch (_) { }
        }
      }
      return originalJson(data);
    };

    // Enforce POST for all state-mutating actions
    const READ_ONLY_ACTIONS = new Set([
      "get_session",
      "get_refresh_status",
      "get_alerts",
      "get_precomputed",
      "get_system_health",
      "get_ignored_alerts",
      "get_proactive_alerts",
      "get_activity",
      "get_client_view_data",
      "get_cashflow_recon_data",
      "get_users",
      "get_user_preferences",
      "get_tasks",
      "get_snoozed_alerts",
      "get_alert_notes",
      "get_actioned_alerts",
      "check_existing_task",
      "get_app_log",
      "get_flag_sweep_log",
      "get_precompute_log",
      "get_build_options_log",
      "get_security_audit_log",
      "get_claude_settings",
      "get_admin_settings_bundle",
      "check_claude_budget",
      "get_sweep_schedule",
      "get_agent_run_progress",
      "get_active_agent_run",
      "get_all_clients",
      "check_bank_reconciliation_status",
      "get_assigned_expenses",
      "get_outgoings_inbox",
      "get_invoices_inbox",
      "get_invoice_details",
      "get_expense_details",
      "get_accounting_catalog",
      "get_outgoings",
      "get_contractor_related_expenses",
      "get_direct_costs_jobs",
      "get_invoice_jobs",
      "get_all_client_jobs",
      "get_retainer_jobs",
      "verify_expense_in_pulse",
      "eom_get_overview_bootstrap",
      "eom_get_templates",
      "eom_get_excluded_clients",
      "eom_get_client_tasks",
      "eom_get_client_detail",
      "eom_get_month_status",
      "eom_get_default_tasks",
      "eom_get_bank_accounts",
      "eom_get_cash_balance_progress",
      "eom_get_pl_comp_data",
      "eom_get_plcomp_data",
      "get_cash_cells",
      "get_cash_inbox",
      "get_cash_adjustments",
      "eom_get_reporting_data",
      "get_reporting_allowlists",
      "eom_get_revenue_check",
      "get_overdue_invoices", "get_stale_pipeline_jobs",
      "compute_retainer_move_invoice_preview", "compute_retainer_alert_change_amount_preview",
    ]);

    isReadOnlyTriageRequest = READ_ONLY_ACTIONS.has(action);
    if (req.method === "GET" && !isReadOnlyTriageRequest) {
      return res.status(405).json({
        success: false,
        error: `Method Not Allowed: Action '${action}' modifies state and requires POST.`
      });
    }

    // Public endpoints that do not require an active user session
    const PUBLIC_ACTIONS = new Set(["send_otp", "verify_otp", "get_session", "logout"]);

    // Background jobs allowed with verified CRON_SECRET, AGENT_TRIGGER_SECRET, or PULSE_INTERNAL_SECRET
    const cronSecret = (process.env.CRON_SECRET || "").trim();
    const isCronAuthorized = Boolean(
      cronSecret && (
        safeCompareSecret(String(req.body?.secret || "").trim(), cronSecret) ||
        safeCompareSecret(String(req.headers["x-cron-secret"] || "").trim(), cronSecret) ||
        safeCompareSecret(String(req.headers.authorization || "").trim(), `Bearer ${cronSecret}`)
      )
    );
    const validAgentSecrets = [
      process.env.AGENT_TRIGGER_SECRET,
      process.env.CRON_SECRET,
    ].filter(Boolean).map(s => String(s).replace(/^["']|["']$/g, '').trim());
    const incomingSecret = String(req.body?.secret || req.headers["x-cron-secret"] || "").replace(/^["']|["']$/g, '').trim();
    const agentAuthHeader = String(req.headers.authorization || "").trim();
    const isAgentAuthorized = Boolean(
      validAgentSecrets.length > 0 &&
      validAgentSecrets.some(s =>
        (incomingSecret && safeCompareSecret(incomingSecret, s)) ||
        (agentAuthHeader && safeCompareSecret(agentAuthHeader, `Bearer ${s}`))
      )
    );
    const internalSecret = (process.env.PULSE_INTERNAL_SECRET || "").trim();
    const isInternalAuthorized = Boolean(
      internalSecret && (
        safeCompareSecret(String(req.body?.secret || "").trim(), internalSecret) ||
        safeCompareSecret(String(req.headers["x-internal-secret"] || "").trim(), internalSecret) ||
        safeCompareSecret(String(req.headers.authorization || "").trim(), `Bearer ${internalSecret}`)
      )
    );
    const reportingSecret = (process.env.REPORTING_WEBAPP_SECRET || "").trim();
    const isReportingAuthorized = Boolean(
      reportingSecret && (
        safeCompareSecret(String(req.body?.secret || "").trim(), reportingSecret) ||
        safeCompareSecret(String(req.headers["x-reporting-secret"] || "").trim(), reportingSecret) ||
        safeCompareSecret(String(req.headers.authorization || "").trim(), `Bearer ${reportingSecret}`)
      )
    );

    const isSystemAuthorized =
      (isCronAuthorized && (
        action === "trigger_refresh" ||
        action === "get_refresh_status" ||
        action === "run_flag_sweep" ||
        action === "build_cached_alert_options" ||
        action === "analyze_alert" ||
        action === "analyze_noaction_flag" ||
        action === "store_precomputed" ||
        action === "send_daily_alerts_summary" ||
        action === "get_activity" ||
        action === "auto_provision_recon_tabs" ||
        action === "auto_reconcile_bank_feeds" ||
        action === "get_supabase_mode_clients"
      )) ||
      ((isReportingAuthorized || isCronAuthorized) && action === "get_reporting_allowlists") ||
      (isAgentAuthorized && action === "agent_progress") ||
      (isInternalAuthorized && (action === "auto_reconcile_bank_feeds" || action === "fetch_api_bank_transactions"));

    if (!isSystemAuthorized) {
      const rl = await checkRateLimit("triage-api", getTrustedClientIp(req), 180, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many requests. Please slow down and try again." });
      }
    }

    if (req.method === "POST" && !isSystemAuthorized && !assertTrustedOrigin(req, res)) {
      return;
    }

    req.isSystemAuthorized = Boolean(isSystemAuthorized);
    req.isReportingAuthorized = Boolean(isReportingAuthorized);
    req.isCronAuthorized = Boolean(isCronAuthorized);

    const sessionUser = isSystemAuthorized
      ? null
      : await resolveLiveSessionUser(req, res);
    installSheetIdBoundary(req, res, sessionUser);
    const callerIsAdmin = Boolean(isSystemAuthorized || (sessionUser && !sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin")));
    const formatTriageError = (err, fallback = "Request failed.") => (
      callerIsAdmin ? (err?.message || fallback) : sanitizeNonAdminServerErrorMessage(fallback, fallback)
    );

    // Wrap res.json inside request lifecycle so non-admin callers never receive leaked spreadsheet terms or DB schema from inner catch blocks
    const rawJsonFn = res.json.bind(res);
    res.json = (body) => {
      if (
        sessionUser &&
        !sessionUser.isAdmin &&
        body &&
        typeof body === "object" &&
        body.success === false &&
        typeof body.error === "string"
      ) {
        const safeErr = Number(res.statusCode || 200) >= 500
          ? "An unexpected error occurred."
          : sanitizeNonAdminServerErrorMessage(body.error, "Request failed.");
        return rawJsonFn({ ...body, error: safeErr });
      }
      return rawJsonFn(body);
    };

    // Enforce authentication gateway before initializing Sheets pools or logging payloads
    if (!PUBLIC_ACTIONS.has(action) && !isSystemAuthorized) {
      if (!sessionUser) {
        return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
      }
    }

    const FAST_NO_SHEETS_ACTIONS = new Set([
      "get_session",
      "logout",
      "get_refresh_status",
      "get_alerts",
      "get_precomputed",
      "get_system_health",
      "clear_api_500_errors",
      "clear_ui_client_crashes",
      "rerun_health_checks",
      "get_reporting_allowlists",
      "get_overdue_invoices", "get_stale_pipeline_jobs", "get_contractor_related_expenses",
      "compute_retainer_move_invoice_preview", "apply_retainer_move_invoice",
      "compute_retainer_alert_change_amount_preview", "apply_retainer_alert_change_amount",
      "update_fixed_retainer_period_revenue", "update_fixed_retainer_period_direct_cost",
    ]);

    const SUPA_NO_SHEETS_SETTINGS_ACTIONS = new Set([
      "get_admin_settings_bundle",
      "get_flag_sweep_log",
      "get_precompute_log",
      "get_build_options_log",
      "get_security_audit_log",
      "get_sweep_schedule",
      "get_claude_settings",
      "accept_option",
      "delete_job",
    ]);
    const isEomAction = typeof action === "string" && action.startsWith("eom_");
    const skipEagerSheets =
      FAST_NO_SHEETS_ACTIONS.has(action) ||
      ((isEomAction || SUPA_NO_SHEETS_SETTINGS_ACTIONS.has(action)) &&
        (await isSupabaseControlPlaneActive().catch(() => false)));

    const sheets = skipEagerSheets
      ? null
      : await getSheetsClient({
        pool: BACKGROUND_POOL_ACTIONS.has(action) ? "background" : "interactive",
      });

    console.log(`\n📍 API Request: method=${req.method}, action=${action}, bodyKeys=${Object.keys(req.body || {}).join(",")}, contentLength=${req.headers?.["content-length"] || "0"}`);

    // Enforce authentication role checks across all protected actions
    if (!PUBLIC_ACTIONS.has(action) && !isSystemAuthorized) {
      if (!sessionUser) {
        return res.status(401).json({ success: false, error: "Unauthorized: Active session required" });
      }

      // Enforce strict read-only lock across all state-mutating actions for EmailOTP / read-only sessions
      if (isReadOnlySession(sessionUser) && !READ_ONLY_ACTIONS.has(action)) {
        return res.status(403).json({
          success: false,
          error: "Forbidden: Read-only sessions cannot perform modifications."
        });
      }

      // Block ClientUser, Senior (Restricted), and any EmailOTP / read-only session from accessing internal PMA actions
      const isPulseOnly = !canAccessPma(sessionUser) ||
        isReadOnlySession(sessionUser) ||
        sessionUser.role === "ClientUser" ||
        sessionUser.role === "Senior (Restricted)" ||
        Boolean(sessionUser.isSenior);

      const ALLOWED_CLIENT_ACTIONS = new Set(["get_session", "logout", "get_user_preferences", "update_user_preference"]);
      if (isPulseOnly && !ALLOWED_CLIENT_ACTIONS.has(action)) {
        return res.status(403).json({ success: false, error: "Forbidden: Access restricted to Pulse Portal" });
      }

      // Restrict system/admin-only actions (HIGH-02 & R2-CRIT-01 & R2-HIGH-01)
      const ADMIN_ONLY_TRIAGE_ACTIONS = new Set([
        "agent_progress",
        "trigger_agent_run",
        "store_precomputed",
        "rehash_ignored_alerts",
        "send_daily_alerts_summary",
        "eom_save_template",
        "eom_reorder_templates",
        "eom_toggle_client_excluded",
        "eom_reorder_clients",
        "eom_seed_from_checklist",
        "eom_save_default_task",
        "eom_delete_default_task",
        "eom_reorder_default_tasks",
        "eom_seed_default_tasks",
        "eom_apply_default_tasks",
        "eom_save_reporting_config",
        "eom_get_reporting_data",
        "get_reporting_allowlists",
        "eom_get_overhead_expenses",
        "eom_preview_overhead_expenses",
        "eom_add_zero_budget_category",
        "eom_confirm_overhead_expenses",
        "eom_get_narrative_workbench",
        "eom_generate_narrative",
        "eom_save_narrative_draft",
        "eom_apply_narrative_to_deck",
        "eom_preview_mgmt_report",
        "eom_get_template_styles",
        "eom_save_template_styles",
        "eom_reset_template_styles",
        "identify_time_client",
        "process_time_document",
        "get_agent_run_progress",
        "get_active_agent_run",
        "eom_test_reporting_webapp",
        "eom_run_reporting_action",
        "eom_save_chart_ref",
        "eom_delete_chart_ref",
        "save_claude_settings",
        "get_claude_settings",
        "get_admin_settings_bundle",
        "check_claude_budget",
        "get_sweep_schedule",
        "log_claude_usage",
        "get_app_log",
        "get_flag_sweep_log",
        "get_precompute_log",
        "get_build_options_log",
        "run_flag_sweep",
        "build_cached_alert_options",
        "trigger_refresh",
        "sync_all_master_script_secrets",
        "bust_cache",
        "analyze_alert_ai",
        "tidy_job_layout",
        "tidy_up_retainers",
        "eom_load_bank_accounts",
        "get_ignored_alerts",
        "unignore_alert",
        "clear_api_500_errors",
        "clear_ui_client_crashes",
        "rerun_health_checks"
      ]);
      if (ADMIN_ONLY_TRIAGE_ACTIONS.has(action) && !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required for this action." });
      }

      // Universal Multi-Tenant Pre-Dispatch & Dual-Sheet Binding Guard (enforced for BOTH admins and non-admins)
      {
        const b = req.body || {};
        const q = req.query || {};
        const rawClientClaim = b.clientName || q.clientName || b.alert?.clientName || "";
        const isActivityAll = action === "get_activity" && (!rawClientClaim || String(rawClientClaim).trim().toUpperCase() === "ALL");
        const targetClientClaim = isActivityAll ? "" : rawClientClaim;
        const targetSheetIds = [
          b.clientSheetId, q.clientSheetId,
          b.masterSheetId, q.masterSheetId,
          b.masterId, q.masterId,
          b.reconSheetId, q.reconSheetId,
          b.reconId, q.reconId,
          b.reconSheetUrl ? extractSheetIdFromUrl(b.reconSheetUrl) : null,
          q.reconSheetUrl ? extractSheetIdFromUrl(q.reconSheetUrl) : null,
          b.payrollClientSheetId, q.payrollClientSheetId,
          b.timeMasterSheetId, q.timeMasterSheetId,
          b.sheetId, q.sheetId,
          b.clientId, q.clientId,
          b.alert?.masterSheetId, b.alert?.masterId, b.alert?.reconId, b.alert?.clientSheetId, b.alert?.clientId, b.alert?.pulseClientId, b.alert?.clientUuid
        ].filter(Boolean);

        if (targetSheetIds.length > 0 || (targetClientClaim && !sessionUser.isAdmin)) {
          const isTenantAllowed = await checkTriageClientAuth(sheets, sessionUser, targetClientClaim, targetSheetIds);
          if (!isTenantAllowed) {
            return res.status(403).json({
              success: false,
              error: sessionUser.isAdmin
                ? "Forbidden: Access denied to this client or spreadsheet."
                : "Forbidden: Access denied to this client."
            });
          }
        }

        const metaCacheByUuid = new Map();
        const metaCacheByName = new Map();
        let allClientsListCache = null;

        const resolveClientMetaForHydration_ = async (rawUuid, rawName) => {
          const cleanUuid = String(rawUuid || "").trim();
          const cleanName = String(rawName || "").trim();
          if (cleanUuid && isUuidString(cleanUuid)) {
            if (metaCacheByUuid.has(cleanUuid)) return metaCacheByUuid.get(cleanUuid);
            const resolved = await resolveClientById(cleanUuid, sheets).catch(() => null);
            if (resolved) {
              metaCacheByUuid.set(cleanUuid, resolved);
              if (resolved.clientName) metaCacheByName.set(resolved.clientName.toLowerCase(), resolved);
            }
            return resolved;
          }
          if (cleanName && cleanName.toUpperCase() !== "ALL" && cleanName !== "Admin") {
            const lower = cleanName.toLowerCase();
            if (metaCacheByName.has(lower)) return metaCacheByName.get(lower);
            const supaCtx = await resolveSupabaseSheetContext({ clientName: cleanName }).catch(() => null);
            if (supaCtx?.clientId && (supaCtx.clientSheetId || supaCtx.masterSheetId)) {
              const resolved = {
                clientId: supaCtx.clientId,
                clientName: supaCtx.clientName || cleanName,
                clientSheetId: supaCtx.clientSheetId || "",
                masterSheetId: supaCtx.masterSheetId || "",
                reconSheetId: supaCtx.reconSheetId || "",
              };
              metaCacheByName.set(lower, resolved);
              metaCacheByUuid.set(supaCtx.clientId, resolved);
              return resolved;
            }
            if (!allClientsListCache) {
              const resClients = await getAllClients(sheets, sessionUser, false, automationCommanderSheetId).catch(() => null);
              allClientsListCache = Array.isArray(resClients?.clientsArray) ? resClients.clientsArray : [];
            }
            const found = allClientsListCache.find((c) => matchesClientName(c.clientName, cleanName)) || null;
            if (found) {
              metaCacheByName.set(lower, found);
              if (found.clientId && isUuidString(found.clientId)) metaCacheByUuid.set(found.clientId, found);
            }
            return found;
          }
          return null;
        };

        const hydrateTopLevelTarget_ = (target, meta) => {
          if (!target || typeof target !== "object" || !meta) return;
          if (!target.clientId && meta.clientId && isUuidString(meta.clientId)) target.clientId = meta.clientId;
          if (!target.clientName && meta.clientName) target.clientName = meta.clientName;
          if (!target.clientSheetId && meta.clientSheetId) target.clientSheetId = meta.clientSheetId;
          if (!target.masterSheetId && meta.masterSheetId) target.masterSheetId = meta.masterSheetId;
          if (!target.masterId && meta.masterSheetId) target.masterId = meta.masterSheetId;
          if (!target.reconSheetId && meta.reconSheetId) target.reconSheetId = meta.reconSheetId;
          if (!target.reconId && meta.reconSheetId) target.reconId = meta.reconSheetId;
          if (!target.reconSheetUrl && meta.reconSheetId && !String(meta.reconSheetId).startsWith("sb-")) target.reconSheetUrl = `https://docs.google.com/spreadsheets/d/${meta.reconSheetId}`;
          if (!target.sheetId && meta.clientSheetId) target.sheetId = meta.clientSheetId;
          if (!target.payrollClientSheetId && meta.clientSheetId) target.payrollClientSheetId = meta.clientSheetId;
          if (!target.timeMasterSheetId && meta.masterSheetId) target.timeMasterSheetId = meta.masterSheetId;
        };

        const reqClientUuid = String(b.clientId || q.clientId || "").trim();
        const topMeta = (reqClientUuid && isUuidString(reqClientUuid))
          ? await resolveClientMetaForHydration_(reqClientUuid, rawClientClaim)
          : ((!b.clientSheetId && !q.clientSheetId && !b.masterSheetId && !q.masterSheetId && rawClientClaim)
              ? await resolveClientMetaForHydration_("", rawClientClaim)
              : null);
        if (topMeta) {
          hydrateTopLevelTarget_(req.body, topMeta);
          hydrateTopLevelTarget_(req.query, topMeta);
        }

        if (b.alert && typeof b.alert === "object") {
          const al = b.alert;
          const alertUuidCandidate = String(
            al.pulseClientId || al.clientUuid || (isUuidString(al.clientId) ? al.clientId : "") || reqClientUuid || ""
          ).trim();
          const alertMeta = await resolveClientMetaForHydration_(alertUuidCandidate, al.clientName || rawClientClaim);
          if (alertMeta) {
            if (!al.clientName && alertMeta.clientName) al.clientName = alertMeta.clientName;
            if (!al.clientSheetId && alertMeta.clientSheetId) al.clientSheetId = alertMeta.clientSheetId;
            if (!al.masterSheetId && alertMeta.masterSheetId) al.masterSheetId = alertMeta.masterSheetId;
            if (!al.masterId && alertMeta.masterSheetId) al.masterId = alertMeta.masterSheetId;
            if (!al.reconSheetId && alertMeta.reconSheetId) al.reconSheetId = alertMeta.reconSheetId;
            if (!al.reconId && alertMeta.reconSheetId) al.reconId = alertMeta.reconSheetId;
            if (!al.pulseClientId && alertMeta.clientId && isUuidString(alertMeta.clientId)) al.pulseClientId = alertMeta.clientId;
            if ((!al.clientId || isUuidString(al.clientId)) && alertMeta.clientSheetId) {
              al.clientId = alertMeta.clientSheetId;
            }
          }
        }

        const batchAuthMemo = new Map();
        const checkTriageClientAuthMemo_ = async (cName, cSheets) => {
          const key = `${String(cName || "").trim().toLowerCase()}::${[...cSheets].map(String).sort().join(",")}`;
          if (batchAuthMemo.has(key)) return batchAuthMemo.get(key);
          const ok = await checkTriageClientAuth(sheets, sessionUser, cName, cSheets);
          batchAuthMemo.set(key, ok);
          return ok;
        };
        const batchHydrateMemo = new Map();
        const resolveClientMetaMemo_ = async (uuidVal, nameVal) => {
          const key = `${String(uuidVal || "").trim().toLowerCase()}::${String(nameVal || "").trim().toLowerCase()}`;
          if (batchHydrateMemo.has(key)) return batchHydrateMemo.get(key);
          const meta = await resolveClientMetaForHydration_(uuidVal, nameVal);
          batchHydrateMemo.set(key, meta);
          return meta;
        };

        if (Array.isArray(b.alerts) && b.alerts.length > 0) {
          if (b.alerts.length > 500) {
            return res.status(400).json({ success: false, error: "Too many alert items in batch (max 500)." });
          }
          for (let i = 0; i < b.alerts.length; i += 10) {
            const chunk = b.alerts.slice(i, i + 10);
            const outcomes = await Promise.all(
              chunk.map(async (item) => {
                if (!item) return true;
                const itemSheets = [item.clientSheetId, item.masterSheetId, item.masterId, item.reconId, item.clientId, item.pulseClientId, item.clientUuid].filter(Boolean);
                if (!sessionUser.isAdmin || itemSheets.length > 0) {
                  const itemAllowed = await checkTriageClientAuthMemo_(item.clientName || targetClientClaim, itemSheets);
                  if (!itemAllowed) return false;
                }
                const itemUuid = String(item.pulseClientId || item.clientUuid || (isUuidString(item.clientId) ? item.clientId : "") || "").trim();
                if (itemUuid || (item.clientName && (!item.clientSheetId || !item.masterSheetId))) {
                  const itemMeta = await resolveClientMetaMemo_(itemUuid, item.clientName || targetClientClaim);
                  if (itemMeta) {
                    if (!item.clientName && itemMeta.clientName) item.clientName = itemMeta.clientName;
                    if (!item.clientSheetId && itemMeta.clientSheetId) item.clientSheetId = itemMeta.clientSheetId;
                    if (!item.masterSheetId && itemMeta.masterSheetId) item.masterSheetId = itemMeta.masterSheetId;
                    if (!item.masterId && itemMeta.masterSheetId) item.masterId = itemMeta.masterSheetId;
                    if (!item.reconId && itemMeta.reconSheetId) item.reconId = itemMeta.reconSheetId;
                    if (!item.pulseClientId && itemMeta.clientId && isUuidString(itemMeta.clientId)) item.pulseClientId = itemMeta.clientId;
                    if ((!item.clientId || isUuidString(item.clientId)) && itemMeta.clientSheetId) item.clientId = itemMeta.clientSheetId;
                  }
                }
                return true;
              })
            );
            if (outcomes.includes(false)) {
              return res.status(403).json({ success: false, error: "Forbidden: Access denied to one or more client alerts in batch." });
            }
          }
        }

        if (Array.isArray(b.alertKeys) && b.alertKeys.length > 500) {
          return res.status(400).json({ success: false, error: "Too many alert keys in batch (max 500)." });
        }
        if (Array.isArray(b.invoices) && b.invoices.length > 100) {
          return res.status(400).json({ success: false, error: "Too many invoices in request (max 100)." });
        }
        if (Array.isArray(b.updates) && b.updates.length > 0) {
          if (b.updates.length > 500) {
            return res.status(400).json({ success: false, error: "Too many update items in batch (max 500)." });
          }
          for (let i = 0; i < b.updates.length; i += 10) {
            const chunk = b.updates.slice(i, i + 10);
            const outcomes = await Promise.all(
              chunk.map(async (item) => {
                if (!item) return true;
                const updSheets = [item.clientSheetId, item.masterSheetId, item.masterId, item.reconId, item.clientId].filter(Boolean);
                if (Boolean(item.clientName) || updSheets.length > 0) {
                  return checkTriageClientAuthMemo_(item.clientName || targetClientClaim, updSheets);
                }
                return true;
              })
            );
            if (outcomes.includes(false)) {
              return res.status(403).json({ success: false, error: "Forbidden: Access denied to one or more clients in batch update." });
            }
          }
        }

        if (Array.isArray(b.clients) && b.clients.length > 0) {
          if (b.clients.length > 100) {
            return res.status(400).json({ success: false, error: "Too many client items in batch (max 100)." });
          }
          for (let i = 0; i < b.clients.length; i += 10) {
            const chunk = b.clients.slice(i, i + 10);
            const outcomes = await Promise.all(
              chunk.map(async (item) => {
                if (!item || typeof item !== "object") return true;
                const cSheets = [
                  item.clientSheetId,
                  item.masterSheetId,
                  item.masterId,
                  item.reconSheetId,
                  item.reconId,
                  item.clientId,
                  item.pulseClientId,
                  item.clientUuid,
                ].filter(Boolean);
                if (cSheets.length > 0 || (item.clientName && !sessionUser.isAdmin)) {
                  const cAllowed = await checkTriageClientAuthMemo_(item.clientName || targetClientClaim, cSheets);
                  if (!cAllowed) return false;
                }
                const cUuid = String(item.pulseClientId || item.clientUuid || (isUuidString(item.clientId) ? item.clientId : "") || "").trim();
                if (cUuid || (item.clientName && (!item.clientSheetId || !item.masterSheetId))) {
                  const cMeta = await resolveClientMetaMemo_(cUuid, item.clientName);
                  if (cMeta) hydrateTopLevelTarget_(item, cMeta);
                }
                return true;
              })
            );
            if (outcomes.includes(false)) {
              return res.status(403).json({ success: false, error: "Forbidden: Access denied to one or more clients in batch." });
            }
          }
        }
      }
    }

    if (action === "send_otp" || action === "verify_otp") {
      return res.status(410).json({
        success: false,
        retired: true,
        error: "One-time email code sign-in has been retired. Please sign in with Microsoft, Google, or your email and password.",
      });

    } else if (action === "get_session") {
      return res.status(200).json({ authenticated: !!sessionUser, user: sessionUser });

    } else if (action === "logout") {
      await revokeRequestSessionJti(req);
      clearSessionCookie(res);
      clearMfaTrustCookie(res);
      return res.status(200).json({ success: true, message: "Logged out" });

    } else if (action === "get_users") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }
      const users = await getAllUsers(sheets, automationCommanderSheetId);
      return res.status(200).json({ success: true, users });

    } else if (action === "sync_all_master_script_secrets") {
      if (!isInternalAuthorized && (!sessionUser || !sessionUser.isAdmin)) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin access required." });
      }
      return await handleSyncAllMasterScriptSecrets(req, res, sheets);

    } else if (action === "get_user_preferences") {
      if (!sessionUser || !sessionUser.email) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }
      try {
        const userRecord = await getUserByEmail(sessionUser.email, sheets, automationCommanderSheetId);
        return res.status(200).json({
          success: true,
          dailyAlertsEmail: userRecord?.dailyAlertsEmail || "Yes"
        });
      } catch (err) {
        console.error("❌ get_user_preferences error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to load user preferences.") });
      }

    } else if (action === "update_user_preference") {
      if (!sessionUser || !sessionUser.email) {
        return res.status(401).json({ success: false, error: "Unauthorized" });
      }
      try {
        const { dailyAlertsEmail } = req.body;
        const result = await updateUserDailyAlertsEmail(sessionUser.email, dailyAlertsEmail, sheets, automationCommanderSheetId);
        const prefLogP = logPmaActivity(sheets, {
          automationCommanderSheetId,
          category: "SETTINGS",
          action: "UPDATE_DAILY_ALERTS_PREF",
          summary: `Updated daily alerts digest email preference to "${result.dailyAlertsEmail}"`,
          details: { dailyAlertsEmail: result.dailyAlertsEmail },
          userEmail: sessionUser.email,
        }).catch(() => {});
        if (process.env.VERCEL && typeof waitUntil === "function") {
          try { waitUntil(prefLogP); } catch {}
        } else {
          await prefLogP;
        }
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ update_user_preference error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update user preference.") });
      }

    } else if (action === "emergency_flush_redis") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      await redisClient.flushDb();
      return res.status(200).json({ success: true, message: "Redis database flushed successfully." });

    } else if (action === "get_all_clients") {
      return await handleGetAllClients(req, res, sheets);
    } else if (action === "get_assigned_expenses") {
      return await handleGetAssignedExpenses(req, res, sheets);
    } else if (action === "mark_expense_assigned") {
      return await handleMarkExpenseAssigned(req, res, sheets);
    } else if (action === "prune_assigned_expenses") {
      return await handlePruneAssignedExpenses(req, res, sheets);
    } else if (action === "remove_assigned_expense") {
      return await handleRemoveAssignedExpense(req, res, sheets);
    } else if (action === "get_outgoings_inbox") {
      return await handleGetOutgoingsInbox(req, res, sheets);
    } else if (action === "get_invoices_inbox") {
      return await handleGetInvoicesInbox(req, res, sheets);
    } else if (action === "get_invoice_details") {
      return await handleGetInvoiceDetails(req, res, sheets);
    } else if (action === "get_expense_details") {
      return await handleGetExpenseDetails(req, res, sheets);
    } else if (action === "create_outgoings_vendor") {
      return await handleCreateOutgoingsVendor(req, res, sheets);
    } else if (action === "update_outgoings_vendor") {
      return await handleUpdateOutgoingsVendor(req, res, sheets);
    } else if (action === "manage_contractor_categories") {
      return await handleManageContractorCategories(req, res, sheets);
    } else if (action === "set_outgoing_fy_visibility") {
      return await handleSetOutgoingFyVisibility(req, res, sheets);
    } else if (action === "get_outgoings") {
      return await handleGetOutgoings(req, res, sheets);
    } else if (action === "get_contractor_related_expenses") {
      return await handleGetContractorRelatedExpenses(req, res);
    } else if (action === "check_outgoings_cell") {
      return await handleCheckOutgoingsCell(req, res, sheets);
    } else if (action === "get_direct_costs_jobs") {
      return await handleGetDirectCostsJobs(req, res, sheets);
    } else if (action === "get_invoice_jobs") {
      return await handleGetInvoiceJobs(req, res, sheets);
    } else if (action === "get_all_client_jobs") {
      return await handleGetAllClientJobs(req, res, sheets);
    } else if (action === "update_job_field") {
      return await handleUpdateJobField(req, res, sheets);
    } else if (action === "update_job_fields") {
      return await handleUpdateJobFields(req, res, sheets);
    } else if (action === "assign_expense_to_job" || action === "update_expense_slot" || action === "assign_invoice_to_job" || action === "update_invoice_slot") {
      const _origJ = res.json.bind(res);
      res.json = (p) => { if (p?.success) { try { const fbBody = { ...(req.body || {}), clientName: req.body?.clientName || p?.clientName || "", clientId: req.body?.clientId || p?.clientId || "" }; waitUntil(recordManualTriageSlotFeedback({ action, body: fbBody, userEmail: sessionUser?.email || "" })); } catch (_) {} } return _origJ(p); };
      if (action === "assign_expense_to_job") return await handleAssignExpenseToJob(req, res, sheets);
      if (action === "update_expense_slot") return await handleUpdateExpenseSlot(req, res, sheets);
      if (action === "assign_invoice_to_job") return await handleAssignInvoiceToJob(req, res, sheets);
      return await handleUpdateInvoiceSlot(req, res, sheets);
    } else if (action === "move_invoice_to_job") {
      return await handleMoveInvoiceToJob(req, res, sheets);
    } else if (action === "move_expense_to_job") {
      return await handleMoveExpenseToJob(req, res, sheets);
    } else if (action === "get_accounting_catalog" || action === "refresh_accounting_catalog" || action === "batch_assign_job_items" || action === "move_job_item") {
      const b = req.body || {};
      const isSysAdmin = Boolean(!sessionUser.isReadOnly && (sessionUser.isAdmin || sessionUser.role === "Admin"));
      const sheetIdsToBind = [b.clientId, b.clientSheetId, b.masterSheetId].filter(Boolean);
      if (sheetIdsToBind.length === 0) {
        return res.status(400).json({ success: false, error: isSysAdmin ? "Missing clientSheetId" : "Missing client identifier." });
      }
      let boundClient = b.clientName ? String(b.clientName).trim() : "";
      for (const sid of sheetIdsToBind) {
        const auth = await verifyUserAuthorizedForSheet(sessionUser, sid, boundClient, sheets);
        if (!auth.authorized) {
          const authErr = auth.error || "Access denied to this client.";
          return res.status(auth.status || 403).json({
            success: false,
            error: isSysAdmin ? authErr : sanitizeSpreadsheetTerms(authErr),
          });
        }
        if (auth.clientName) boundClient = auth.clientName;
      }
      try {
        if (action === "get_accounting_catalog") {
          const result = await getAccountingCatalog({
            sheets,
            clientSheetId: b.clientSheetId,
            masterSheetId: b.masterSheetId || "",
            clientName: boundClient,
            itemType: b.itemType || "invoice",
            lookbackMonths: b.lookbackMonths || 3,
            targetJob: b.targetJob || null,
          });
          if (!isSysAdmin && result && typeof result === "object") {
            return res.status(200).json({
              ...result,
              ...(Array.isArray(result.assignedToOtherJobs)
                ? {
                    assignedToOtherJobs: result.assignedToOtherJobs.map((entry) => {
                      if (!entry?.assignedJob || typeof entry.assignedJob !== "object") return entry;
                      const { rowNum: _hiddenRowNum, ...safeAssignedJob } = entry.assignedJob;
                      return { ...entry, assignedJob: safeAssignedJob };
                    }),
                  }
                : {}),
              ...(result.learnedMatchingBundle
                ? {
                    learnedMatchingBundle: {
                      enabled: Boolean(result.learnedMatchingBundle.enabled),
                      rows: Array.isArray(result.learnedMatchingBundle.rows)
                        ? result.learnedMatchingBundle.rows.map((r) => ({
                            ...r,
                            source_display: sanitizeSpreadsheetTerms(String(r?.source_display || "")),
                            context_display: sanitizeSpreadsheetTerms(String(r?.context_display || "")),
                            target_display: sanitizeSpreadsheetTerms(String(r?.target_display || "")),
                            target_client_name: sanitizeSpreadsheetTerms(String(r?.target_client_name || "")),
                            target_series_name: sanitizeSpreadsheetTerms(String(r?.target_series_name || "")),
                          }))
                        : [],
                    },
                  }
                : {}),
            });
          }
          return res.status(200).json(result);
        }
        if (action === "refresh_accounting_catalog") {
          const result = await refreshAccountingCatalogSource({
            sheets,
            clientSheetId: b.clientSheetId,
            masterSheetId: b.masterSheetId || "",
            clientName: boundClient,
            itemType: b.itemType || "invoice",
            force: Boolean(b.force),
            userEmail: sessionUser?.email || "PMA User",
          });
          return res.status(200).json(result);
        }
        if (action === "batch_assign_job_items") {
          const assignItems = Array.isArray(b.assignItems) ? b.assignItems : [];
          const unassignKeys = Array.isArray(b.unassignKeys) ? b.unassignKeys : [];
          if (assignItems.length > 500 || unassignKeys.length > 500) {
            return res.status(400).json({ success: false, error: "Too many items in batch assignment (max 500)." });
          }
          const result = await batchAssignOrUnassignJobItems({
            sheets,
            clientSheetId: b.clientSheetId,
            masterSheetId: b.masterSheetId || "",
            clientName: boundClient,
            itemType: b.itemType || "invoice",
            targetJob: b.targetJob,
            assignItems,
            unassignKeys,
            updateJobRevenue: Boolean(b.updateJobRevenue),
            newJobRevenue: b.newJobRevenue,
            keepJobRevenue: Boolean(b.keepJobRevenue),
            unlinkExternalRevenue: Boolean(b.unlinkExternalRevenue),
            updateJobBudget: Boolean(b.updateJobBudget),
            newJobBudget: b.newJobBudget,
            keepJobBudget: Boolean(b.keepJobBudget),
            updatePeriodDirectCost: Boolean(b.updatePeriodDirectCost),
            newPeriodDirectCosts: b.newPeriodDirectCosts,
            retainerPeriodIndex: b.retainerPeriodIndex ?? null,
            retainerRowOffset: b.retainerRowOffset ?? null,
            retainerPeriodYm: String(b.retainerPeriodYm || ""),
            retainerPeriodId: b.retainerPeriodId || null,
            retainerFeeMode: String(b.retainerFeeMode || ""),
            newPeriodRevenue: b.newPeriodRevenue,
            newRetainerMonthlyFee: b.newRetainerMonthlyFee,
            replacePlaceholderSlot: b.replacePlaceholderSlot || null,
            keepManualPlaceholders: Boolean(b.keepManualPlaceholders),
            ...(b.targetRowNumber !== undefined ? { targetRowNumber: b.targetRowNumber } : {}),
            ...(b.updateJobRecharged !== undefined ? { updateJobRecharged: Boolean(b.updateJobRecharged) } : {}),
            ...(b.newJobRecharged !== undefined ? { newJobRecharged: b.newJobRecharged } : {}),
            ...(b.updateClientName !== undefined ? { updateClientName: Boolean(b.updateClientName) } : {}),
            ...(b.newClientName !== undefined ? { newClientName: b.newClientName } : {}),
            ...(b.updateJobName !== undefined ? { updateJobName: Boolean(b.updateJobName) } : {}),
            ...(b.newJobName !== undefined ? { newJobName: b.newJobName } : {}),
            userEmail: sessionUser?.email || "PMA User",
            automationCommanderSheetId,
            sessionId: b.sessionId || null,
            isSysAdmin,
            rememberMapping: Boolean(b.rememberMapping),
          });
          return res.status(200).json(result);
        }
        const result = await moveAccountingItemToJob({
          sheets,
          clientSheetId: b.clientSheetId,
          masterSheetId: b.masterSheetId || "",
          clientName: boundClient,
          itemType: b.itemType || "invoice",
          itemKey: b.itemKey || "",
          sourceType: b.sourceType || "auto",
          sourceJob: b.sourceJob || null,
          targetJob: b.targetJob,
          updateJobRevenue: Boolean(b.updateJobRevenue),
          newJobRevenue: b.newJobRevenue,
          keepJobRevenue: Boolean(b.keepJobRevenue),
          unlinkExternalRevenue: Boolean(b.unlinkExternalRevenue),
          updateJobBudget: Boolean(b.updateJobBudget),
          newJobBudget: b.newJobBudget,
          keepJobBudget: Boolean(b.keepJobBudget),
          updatePeriodDirectCost: Boolean(b.updatePeriodDirectCost),
          newPeriodDirectCosts: b.newPeriodDirectCosts,
          retainerPeriodIndex: b.retainerPeriodIndex ?? null,
          retainerRowOffset: b.retainerRowOffset ?? null,
          retainerPeriodYm: String(b.retainerPeriodYm || ""),
          retainerPeriodId: b.retainerPeriodId || null,
          retainerFeeMode: String(b.retainerFeeMode || ""),
          newPeriodRevenue: b.newPeriodRevenue,
          newRetainerMonthlyFee: b.newRetainerMonthlyFee,
          replacePlaceholderSlot: b.replacePlaceholderSlot || null,
          keepManualPlaceholders: Boolean(b.keepManualPlaceholders),
          userEmail: sessionUser?.email || "PMA User",
          automationCommanderSheetId,
          sessionId: b.sessionId || null,
          isSysAdmin,
          rememberMapping: Boolean(b.rememberMapping),
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error(`❌ triage (${action}) error:`, err);
        const status = err?.statusCode || 500;
        const rawMsg = err?.message || "Failed to process accounting assignment.";
        return res.status(status).json({
          success: false,
          error: isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg),
        });
      }
    } else if (action === "verify_invoice_slot") {
      return await handleVerifyInvoiceSlot(req, res, sheets);
    } else if (action === "verify_expense_in_pulse") {
      return await handleVerifyExpenseInPulse(req, res, sheets);
    } else if (action === "create_job_from_invoice") {
      return await handleCreateJobFromInvoice(req, res, sheets);
    } else if (action === "get_default_days_to_pay") {
      return await handleGetDefaultDaysToPay(req, res, sheets);
    } else if (action === "add_new_job") {
      return await handleAddNewJob(req, res, sheets);
    } else if (action === "mark_pipeline_copied") {
      return await handleMarkPipelineCopied(req, res, sheets);
    } else if (action === "mark_pipeline_already_confirmed") {
      return await handleMarkPipelineAlreadyConfirmed(req, res, sheets);
    } else if (action === "tidy_job_layout") {
      return await handleTidyJobLayout(req, res, sheets);
    } else if (action === "delete_direct_job") {
      return await handleDeleteDirectJob(req, res, sheets);
    } else if (action === "get_retainer_jobs") {
      return await handleGetRetainerJobs(req, res, sheets);
    } else if (action === "rename_retainer_job") {
      return await handleRenameRetainerJob(req, res, sheets);
    } else if (action === "change_retainer_start_date") {
      return await handleChangeRetainerStartDate(req, res, sheets);
    } else if (action === "change_retainer_end_date") {
      return await handleChangeRetainerEndDate(req, res, sheets);
    } else if (action === "change_retainer_monthly_amount") {
      return await handleChangeRetainerMonthlyAmount(req, res, sheets);
    } else if (action === "update_fixed_retainer_period_direct_cost") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify retainer periods." });
      }
      const {
        clientId: pClientId,
        clientName: pClientName,
        clientSheetId: pClientSheetId,
        masterSheetId: pMasterSheetId,
        tabName: pTabName = "Confirmed",
        jobUuid: pJobUuid,
        retainerSeriesId: pSeriesId,
        retainerPeriodId: pPeriodId,
        periodIndex: pPeriodIdx,
        rowOffset: pRowOffset,
        rowNum: pRowNum,
        periodYm: pPeriodYm,
        newPeriodDirectCosts: pNewDc,
        resetToBase: pResetToBase = false,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, pClientName, [pClientSheetId, pMasterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(!isReadOnlySession(sessionUser) && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
      const { updateFixedRetainerPeriodDirectCostDirect } = await import("../../services/relationalRetainersService.js");
      const directRes = await updateFixedRetainerPeriodDirectCostDirect({
        clientId: pClientId || null,
        clientSheetId: pClientSheetId || "",
        masterSheetId: pMasterSheetId || "",
        clientName: pClientName || "",
        tabName: pTabName || "Confirmed",
        jobUuid: pJobUuid || null,
        retainerSeriesId: pSeriesId || null,
        retainerPeriodId: pPeriodId || null,
        periodIndex: pPeriodIdx,
        rowOffset: pRowOffset,
        rowNum: pRowNum,
        periodYm: pPeriodYm || "",
        newPeriodDirectCosts: pNewDc,
        resetToBase: Boolean(pResetToBase),
        isSysAdmin,
        userEmail: sessionUser?.email || "",
      });
      if (!directRes?.handled || !directRes?.success) {
        const rawErr = directRes?.error || "Failed to update period direct cost budget.";
        return res.status(directRes?.statusCode || 400).json({
          success: false,
          error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body?.automationCommanderSheetId,
        clientName: directRes.clientName || pClientName || "",
        category: "RETAINER",
        action: pResetToBase ? "Retainer Period Direct Cost Reset" : "Retainer Period Direct Cost Updated",
        summary: pResetToBase
          ? `Reset period direct cost budget (${directRes.periodYm || "period"}) to retainer monthly default`
          : `Updated period direct cost budget (${directRes.periodYm || "period"}) to £${Number(directRes.periodDirectCosts || 0).toFixed(2)}`,
        details: {
          jobUuid: directRes.jobUuid,
          retainerPeriodId: directRes.retainerPeriodId,
          periodYm: directRes.periodYm,
          periodDirectCosts: directRes.periodDirectCosts,
          resetToBase: Boolean(pResetToBase),
        },
        user: sessionUser?.email || "",
      }).catch(() => {});
      return res.status(200).json(directRes);
    } else if (action === "update_fixed_retainer_period_revenue") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify retainer periods." });
      }
      const {
        clientId: pClientId,
        clientName: pClientName,
        clientSheetId: pClientSheetId,
        masterSheetId: pMasterSheetId,
        tabName: pTabName = "Confirmed",
        jobUuid: pJobUuid,
        retainerSeriesId: pSeriesId,
        retainerPeriodId: pPeriodId,
        periodIndex: pPeriodIdx,
        rowOffset: pRowOffset,
        rowNum: pRowNum,
        periodYm: pPeriodYm,
        newPeriodRevenue: pNewRev,
        resetToBase: pResetToBase = false,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, pClientName, [pClientSheetId, pMasterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(!isReadOnlySession(sessionUser) && (sessionUser?.isAdmin || sessionUser?.role === "Admin"));
      const { updateFixedRetainerPeriodRevenueDirect } = await import("../../services/relationalRetainersService.js");
      const directRes = await updateFixedRetainerPeriodRevenueDirect({
        clientId: pClientId || null,
        clientSheetId: pClientSheetId || "",
        masterSheetId: pMasterSheetId || "",
        clientName: pClientName || "",
        tabName: pTabName || "Confirmed",
        jobUuid: pJobUuid || null,
        retainerSeriesId: pSeriesId || null,
        retainerPeriodId: pPeriodId || null,
        periodIndex: pPeriodIdx,
        rowOffset: pRowOffset,
        rowNum: pRowNum,
        periodYm: pPeriodYm || "",
        newPeriodRevenue: pNewRev,
        resetToBase: Boolean(pResetToBase),
        isSysAdmin,
        userEmail: sessionUser?.email || "",
      });
      if (!directRes?.handled || !directRes?.success) {
        const rawErr = directRes?.error || "Failed to update period retainer fee.";
        return res.status(directRes?.statusCode || 400).json({
          success: false,
          error: isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr),
        });
      }
      logPmaActivity(sheets, {
        automationCommanderSheetId: req.body?.automationCommanderSheetId,
        clientName: directRes.clientName || pClientName || "",
        category: "RETAINER",
        action: pResetToBase ? "Retainer Period Fee Reset" : "Retainer Period Fee Updated",
        summary: pResetToBase
          ? `Reset period retainer fee (${directRes.periodYm || "period"}) to monthly default`
          : `Updated period retainer fee (${directRes.periodYm || "period"}) to £${Number(directRes.periodRevenue || 0).toFixed(2)}`,
        details: {
          jobUuid: directRes.jobUuid,
          retainerPeriodId: directRes.retainerPeriodId,
          periodYm: directRes.periodYm,
          periodRevenue: directRes.periodRevenue,
          mode: directRes.mode || "in_place",
          resetToBase: Boolean(pResetToBase),
        },
        user: sessionUser?.email || "",
      }).catch(() => {});
      return res.status(200).json(directRes);
    } else if (action === "change_retainer_send_dates") {
      return await handleChangeRetainerSendDates(req, res, sheets);
    } else if (action === "create_retainer_job") {
      return await handleCreateRetainerJob(req, res, sheets);
    } else if (action === "tidy_up_retainers") {
      return await handleTidyUpRetainers(req, res, sheets);
    } else if (action === "compute_retainer_alert_resolution") {
      return await handleComputeRetainerAlertResolution(req, res, sheets);
    } else if (action === "compute_retainer_split_invoice_preview") {
      return await handleComputeRetainerSplitInvoicePreview(req, res, sheets);
    } else if (action === "apply_retainer_split_invoice") {
      return await handleApplyRetainerSplitInvoice(req, res, sheets);
    } else if (action === "compute_retainer_move_invoice_preview") {
      const { handleComputeRetainerMoveInvoicePreview } = await import("../../services/retainerMoveInvoiceService.js");
      return await handleComputeRetainerMoveInvoicePreview(req, res);
    } else if (action === "apply_retainer_move_invoice") {
      const { handleApplyRetainerMoveInvoice } = await import("../../services/retainerMoveInvoiceService.js");
      return await handleApplyRetainerMoveInvoice(req, res, sheets, sessionUser);
    } else if (action === "compute_retainer_alert_change_amount_preview") {
      const { handleComputeRetainerAlertChangeAmountPreview } = await import("../../services/retainerAlertChangeAmountService.js");
      return await handleComputeRetainerAlertChangeAmountPreview(req, res);
    } else if (action === "apply_retainer_alert_change_amount") {
      const { handleApplyRetainerAlertChangeAmount } = await import("../../services/retainerAlertChangeAmountService.js");
      return await handleApplyRetainerAlertChangeAmount(req, res, sheets, sessionUser);
    } else if (action === "delete_retainer") {
      return await handleDeleteRetainer(req, res, sheets);
    } else if (action === "update_variable_retainer_base") {
      return await handleUpdateVariableRetainerBase(req, res, sheets);
    } else if (action === "update_variable_retainer_month") {
      return await handleUpdateVariableRetainerMonth(req, res, sheets);
    } else if (action === "convert_job_to_variable_retainer") {
      req.sessionUser = sessionUser;
      return await handleConvertJobToVariableRetainer(req, res, sheets);

    } else if (action === "update_outgoing_note") {
      const _origJn = res.json.bind(res);
      res.json = (p) => {
        const diff = req._outgoingNoteDiff || {};
        const addedBlocks = Array.isArray(req.body?.addedBlocks) ? req.body.addedBlocks : (Array.isArray(diff.addedBlocks) ? diff.addedBlocks : []);
        const removedBlocks = Array.isArray(req.body?.removedBlocks) ? req.body.removedBlocks : (Array.isArray(diff.removedBlocks) ? diff.removedBlocks : []);
        if (p?.success && (addedBlocks.length > 0 || removedBlocks.length > 0)) {
          try {
            waitUntil(recordManualTriageSlotFeedback({
              action,
              body: {
                ...(req.body || {}),
                addedBlocks,
                removedBlocks,
                clientName: req.body?.clientName || p?.clientName || "",
                clientId: req.body?.clientId || p?.clientId || diff.clientId || "",
                outgoingItemUuid: req.body?.outgoingItemUuid || diff.outgoingItemUuid || null,
              },
              userEmail: sessionUser?.email || "",
            }));
          } catch (_) {}
        }
        return _origJn(p);
      };
      return await handleUpdateOutgoingNote(req, res, sheets);
    } else if (action === "update_outgoing_notes_batch") {
      return await handleUpdateOutgoingNotesBatch(req, res, sheets);
    } else if (action === "set_making_up_cos_zero") {
      return await handleSetMakingUpCosZero(req, res, sheets);
    } else if (action === "set_making_up_cos_target") {
      return await handleSetMakingUpCosTarget(req, res, sheets);
    } else if (action === "get_claude_settings") {
      return await handleGetClaudeSettings(req, res, sheets);
    } else if (action === "save_claude_settings") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleSaveClaudeSettings(req, res, sheets);
    } else if (action === "check_claude_budget") {
      return await handleCheckClaudeBudget(req, res, sheets);
    } else if (action === "log_claude_usage") {
      return await handleLogClaudeUsage(req, res, sheets);
    } else if (action === "get_app_log") {
      return await handleGetAppLog(req, res, sheets);
    } else if (action === "get_activity") {
      return await handleGetActivity(req, res, sheets);
    } else if (action === "get_overdue_invoices") {
      return await handleGetOverdueInvoices(req, res, sessionUser);
    } else if (action === "get_stale_pipeline_jobs") {
      return await handleGetStalePipelineJobs(req, res, sessionUser);
    } else if (action === "get_client_view_data") {
      try {
        const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
        const { clientSheetId, masterSheetId, tab, clientName, bypassCache } = params;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const data = await getClientViewData({
          clientSheetId,
          masterSheetId,
          tab,
          bypassCache: bypassCache === true || bypassCache === "true",
          sessionUser,
        });
        return res.status(200).json(data);
      } catch (err) {
        console.error("❌ get_client_view_data error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to load client data.") });
      }
    } else if (action === "update_view_cell") {
      return await handleUpdateViewCell(req, res, sheets);
    } else if (action === "update_cell_note") {
      return await handleUpdateCellNote(req, res, sheets);
    } else if (action === "spread_view_row") {
      return await handleSpreadViewRow(req, res, sheets);
    } else if (action === "get_cashflow_recon_data") {
      try {
        const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
        const { clientSheetId, masterSheetId, reconSheetUrl, reconSheetId, eomMonthKey, targetMonthKey, clientName } = params;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId, reconSheetId, reconSheetUrl]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const rawData = await getCashflowReconData({ clientSheetId, masterSheetId, reconSheetUrl, reconSheetId, eomMonthKey, targetMonthKey, clientName });
        const data = callerIsAdmin ? rawData : redactNonAdminReconPayload_(rawData);
        return res.status(200).json(data);
      } catch (err) {
        console.error("❌ get_cashflow_recon_data error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to load cash flow reconciliation data.") });
      }
    } else if (action === "update_cash_adjustment") {
      try {
        const { clientId, clientSheetId, colLetter, sheetRow, rowKey, value, formulaSpec, note, colIdx, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, clientId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const rawResult = await updateCashAdjustment({
          clientSheetId: clientSheetId || (clientId ? `ws_${clientId}` : ""),
          colLetter,
          sheetRow,
          rowKey,
          value,
          formulaSpec,
          note,
          colIdx,
          clientName,
          automationCommanderSheetId,
          isAdmin: callerIsAdmin
        });
        const result = callerIsAdmin ? rawResult : redactNonAdminReconPayload_(rawResult);
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ update_cash_adjustment error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update cash adjustment.") });
      }
    } else if (action === "toggle_cash_cell_resolved") {
      try {
        const { clientId, clientSheetId, sheetRow, rowKey, colIdx, colLetter, resolved, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, clientId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await toggleCashCellResolved({
          clientSheetId: clientSheetId || (clientId ? `ws_${clientId}` : ""),
          sheetRow,
          rowKey,
          colIdx,
          colLetter,
          resolved,
          clientName,
          automationCommanderSheetId
        });
        if (!sessionUser?.isAdmin && !isSystemAuthorized && result?.cellRef) {
          delete result.cellRef;
        }
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ toggle_cash_cell_resolved error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update cash status.") });
      }
    } else if (action === "update_cash_cell_note") {
      try {
        const { clientId, clientSheetId, sheetRow, rowKey, colIdx, colLetter, note, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, clientId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await updateCashCellNote({
          clientSheetId: clientSheetId || (clientId ? `ws_${clientId}` : ""),
          sheetRow,
          rowKey,
          colIdx,
          colLetter,
          note,
          clientName,
          automationCommanderSheetId
        });
        if (!sessionUser?.isAdmin && !isSystemAuthorized && result?.cellRef) {
          delete result.cellRef;
        }
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ update_cash_cell_note error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update cash note.") });
      }

    } else if (action === "apply_cash_future_offset") {
      try {
        const {
          clientSheetId,
          sheetRow,
          rowKey,
          targetColIdx,
          targetColLetter,
          nextColIdx,
          nextColLetter,
          targetPeriodYm,
          nextPeriodYm,
          targetValue,
          targetFormulaSpec,
          nextValue,
          nextValueSpec,
          carryOverAmount,
          clearNextOnly,
          offsetMode,
          modelledBaseSnapshot,
          permanentFxImpact,
          unreconciledFingerprints,
          targetNote,
          nextNote,
          clientName,
          automationCommanderSheetId
        } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const rawResult = await applyCashFutureOffset({
          clientSheetId,
          sheetRow,
          rowKey,
          targetColIdx,
          targetColLetter,
          nextColIdx,
          nextColLetter,
          targetPeriodYm,
          nextPeriodYm,
          targetValue,
          targetFormulaSpec,
          nextValue,
          nextValueSpec,
          carryOverAmount,
          clearNextOnly,
          offsetMode,
          modelledBaseSnapshot,
          permanentFxImpact,
          unreconciledFingerprints: Array.isArray(unreconciledFingerprints)
            ? unreconciledFingerprints.slice(0, 200)
            : undefined,
          targetNote,
          nextNote,
          clientName,
          automationCommanderSheetId,
          isAdmin: callerIsAdmin
        });
        const result = callerIsAdmin ? rawResult : redactNonAdminReconPayload_(rawResult);
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ apply_cash_future_offset error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to apply future cash offset.") });
      }

    } else if (action === "apply_split_tax_transfer_recon") {
      try {
        const b = req.body || {};
        if (!(await checkTriageClientAuth(sheets, sessionUser, b.clientName, [b.clientSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const assertFiniteAmt = (val, label) => {
          const n = Number(val);
          if (!Number.isFinite(n) || Math.abs(n) > 100_000_000) {
            throw new Error(`Invalid ${label} amount.`);
          }
          return n;
        };
        const corpActualAmount = assertFiniteAmt(b.corpActualAmount ?? 0, "corporation tax actual");
        const vatActualAmount = assertFiniteAmt(b.vatActualAmount ?? 0, "VAT actual");
        const corpCarryOverAmount = assertFiniteAmt(b.corpCarryOverAmount ?? 0, "corporation tax carry-over");
        const vatCarryOverAmount = assertFiniteAmt(b.vatCarryOverAmount ?? 0, "VAT carry-over");
        const rawResult = await applySplitTaxTransferRecon({
          clientSheetId: b.clientSheetId,
          clientName: b.clientName,
          automationCommanderSheetId: b.automationCommanderSheetId,
          isAdmin: callerIsAdmin,
          targetColIdx: b.targetColIdx,
          targetColLetter: b.targetColLetter,
          targetPeriodYm: b.targetPeriodYm,
          nextColIdx: b.nextColIdx,
          nextColLetter: b.nextColLetter,
          nextPeriodYm: b.nextPeriodYm,
          corpBaseRowKey: b.corpBaseRowKey,
          corpBaseSheetRow: b.corpBaseSheetRow,
          corpAdjRowKey: b.corpAdjRowKey,
          corpAdjSheetRow: b.corpAdjSheetRow,
          vatBaseRowKey: b.vatBaseRowKey,
          vatBaseSheetRow: b.vatBaseSheetRow,
          vatAdjRowKey: b.vatAdjRowKey,
          vatAdjSheetRow: b.vatAdjSheetRow,
          corpBaseSnapshot: Number(b.corpBaseSnapshot) || 0,
          vatBaseSnapshot: Number(b.vatBaseSnapshot) || 0,
          corpActualAmount,
          vatActualAmount,
          deferToNextMonth: Boolean(b.deferToNextMonth),
          corpCarryOverAmount,
          vatCarryOverAmount,
          offsetMode: b.offsetMode === "linked" ? "linked" : "custom",
          corpTargetNote: String(b.corpTargetNote || "").slice(0, 1000),
          vatTargetNote: String(b.vatTargetNote || "").slice(0, 1000),
          corpNextNote: String(b.corpNextNote || "").slice(0, 1000),
          vatNextNote: String(b.vatNextNote || "").slice(0, 1000),
          markResolved: b.markResolved !== false,
        });
        const result = callerIsAdmin ? rawResult : redactNonAdminReconPayload_(rawResult);
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ apply_split_tax_transfer_recon error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to apply split tax transfer reconciliation.") });
      }

    } else if (action === "batch_match_cashflow_actuals") {
      try {
        const { clientSheetId, colIdx, colLetter, adjustments, resolvedRows, resolvedRowKeys, clientName, automationCommanderSheetId } = req.body;
        if ((Array.isArray(adjustments) && adjustments.length > 500) || (Array.isArray(resolvedRows) && resolvedRows.length > 500) || (Array.isArray(resolvedRowKeys) && resolvedRowKeys.length > 500)) {
          return res.status(400).json({ success: false, error: "Batch exceeds maximum allowed size (500 items)." });
        }
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await batchMatchCashflowActuals({
          clientSheetId,
          colIdx,
          colLetter,
          adjustments,
          resolvedRows,
          resolvedRowKeys,
          clientName,
          automationCommanderSheetId,
          isAdmin: Boolean(sessionUser?.isAdmin || isSystemAuthorized)
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ batch_match_cashflow_actuals error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to match actuals.") });
      }

    } else if (action === "set_recon_da1_platform") {
      try {
        const { reconSheetId, tabName, platform, clientName } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await setReconDa1Platform({
          reconSheetId,
          tabName,
          platform,
          clientName
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ set_recon_da1_platform error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update reconciliation platform.") });
      }

    } else if (action === "ensure_recon_tab") {
      try {
        const { reconSheetId, reconSheetUrl, targetDateInput, tabName, targetTabName, clientName } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId, reconSheetUrl]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await ensureReconTabExists({
          reconSheetId,
          reconSheetUrl,
          targetDateInput,
          tabName: tabName || targetTabName,
          clientName
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ ensure_recon_tab error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to prepare reconciliation period.") });
      }

    } else if (action === "auto_provision_recon_tabs") {
      try {
        const { targetDateInput, automationCommanderSheetId } = req.body;
        if (!req.isSystemAuthorized && !sessionUser?.isAdmin) {
          return res.status(403).json({ success: false, error: "Admin or Cron authorization required" });
        }
        if (req.isCronAuthorized) {
          const execControls = await getGlobalExecutionControls({ bypassCache: true });
          if (!execControls.automationsEnabled) {
            return res.status(200).json({ success: true, skipped: true, pausedByGlobalControl: true });
          }
        }
        const result = await autoProvisionAllReconTabs({
          targetDateInput,
          automationCommanderSheetId
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ auto_provision_recon_tabs error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to provision reconciliation periods.") });
      }

    } else if (action === "fetch_api_bank_transactions") {
      try {
        const { clientName, masterSheetId, reconSheetId, monthKey } = req.body;
        if (!req.isSystemAuthorized && !(await checkTriageClientAuth(sheets, sessionUser, clientName, [masterSheetId, reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await fetchClientReconciledBankTransactions({
          clientName,
          masterSheetId,
          reconSheetId,
          monthKey
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ fetch_api_bank_transactions error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to fetch bank transactions.") });
      }

    } else if (action === "check_bank_reconciliation_status") {
      try {
        const rlKey = sessionUser?.email || getTrustedClientIp(req);
        const rl = await checkRateLimit("bank-recon-status", rlKey, 40, 60);
        if (!rl.allowed) {
          return res.status(429).json({ success: false, error: "Too many bank reconciliation requests. Please slow down and try again." });
        }
        const params = req.method === "GET" ? (req.query || {}) : (req.body || {});
        const { clientId, clientName, masterSheetId, targetMonthKey, trackedAccountNames, clientSheetId, reconSheetId, forceRefresh } = params;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientId, masterSheetId, clientSheetId, reconSheetId].filter(Boolean)))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await checkClientBankReconciliationStatus({
          clientId,
          clientName,
          masterSheetId,
          targetMonthKey,
          trackedAccountNames,
          forceRefresh: Boolean(forceRefresh),
        });
        const safeResult = !sessionUser?.isAdmin && result && typeof result === "object"
          ? {
              ...result,
              ...(typeof result.note === "string" ? { note: sanitizeSpreadsheetTerms(result.note) } : {}),
              ...(typeof result.statusSummary === "string" ? { statusSummary: sanitizeSpreadsheetTerms(result.statusSummary) } : {}),
              ...(Array.isArray(result.warnings)
                ? { warnings: result.warnings.map((w) => (typeof w === "string" ? sanitizeSpreadsheetTerms(w) : w)) }
                : {}),
            }
          : result;
        return res.status(200).json(safeResult);
      } catch (err) {
        console.error("❌ check_bank_reconciliation_status error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to check bank reconciliation status.") });
      }

    } else if (action === "auto_reconcile_bank_feeds") {
      try {
        const { clientName, masterSheetId, reconSheetId, monthKey, automationCommanderSheetId } = req.body;
        if (!req.isSystemAuthorized && !(await checkTriageClientAuth(sheets, sessionUser, clientName, [masterSheetId, reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        if (req.isCronAuthorized) {
          const execControls = await getGlobalExecutionControls({ bypassCache: true });
          if (!execControls.automationsEnabled) {
            return res.status(200).json({ success: true, skipped: true, pausedByGlobalControl: true });
          }
        }
        const result = await autoReconcileClientBankTransactions({
          clientName,
          masterSheetId,
          reconSheetId,
          monthKey,
          automationCommanderSheetId
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ auto_reconcile_bank_feeds error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to reconcile bank feeds.") });
      }

    } else if (action === "recategorise_all_transactions") {
      try {
        const { clientName, reconSheetId, transactions } = req.body;
        if (Array.isArray(transactions) && transactions.length > 2000) {
          return res.status(400).json({ success: false, error: "Transaction batch exceeds maximum allowed size (2000 items)." });
        }
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await recategoriseTransactions({
          reconSheetId,
          transactions
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ recategorise_all_transactions error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to recategorise transactions.") });
      }

    } else if (action === "parse_unreconciled_items") {
      try {
        const {
          rawText,
          rows,
          monthKey,
          clientName,
          reconSheetId,
          clientSheetId,
          plAccountOptions,
          existingTransactions,
          knownContractors,
          knownCustomers,
          isNonCash
        } = req.body;
        if ((Array.isArray(rows) && rows.length > 5000) || (Array.isArray(existingTransactions) && existingTransactions.length > 5000)) {
          return res.status(400).json({ success: false, error: "Input exceeds maximum allowed row count (5000 rows)." });
        }
        const result = parseUnreconciledItems({ rawText, rows, monthKey });
        if (result?.items?.length > 0 && (reconSheetId || clientSheetId || (existingTransactions && existingTransactions.length > 0))) {
          let canEnrichFromSheets = true;
          if ((reconSheetId || clientSheetId) && !req.isSystemAuthorized) {
            canEnrichFromSheets = await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId, clientSheetId].filter(Boolean));
          }
          const enrichedItems = await enrichUnreconciledItemPredictions({
            items: result.items,
            reconSheetId: canEnrichFromSheets ? reconSheetId : "",
            clientSheetId: canEnrichFromSheets ? clientSheetId : "",
            plAccountOptions: plAccountOptions || [],
            existingTransactions: existingTransactions || [],
            knownContractors: knownContractors || [],
            knownCustomers: knownCustomers || [],
            isNonCash: Boolean(isNonCash)
          });
          result.items = enrichedItems;
          result.validItems = enrichedItems.filter(it => it.isInTargetMonth && it.isUnreconSection !== false);
        }
        return res.status(200).json({ success: true, ...result });
      } catch (err) {
        console.error("❌ parse_unreconciled_items error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to parse unreconciled items.") });
      }

    } else if (action === "update_recon_transaction_category") {
      try {
        const { reconSheetId, tabName, rowNum, category, expectedTx, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const rawResult = await updateReconTransactionCategory({
          reconSheetId,
          tabName,
          rowNum,
          category,
          expectedTx,
          clientName,
          automationCommanderSheetId
        });
        const result = callerIsAdmin ? rawResult : redactNonAdminReconPayload_(rawResult);
        return res.status(200).json(result);
      } catch (err) {
        if (err?.statusCode === 409 || err?.code === "RECON_ROW_MISMATCH") {
          return res.status(409).json({
            success: false,
            code: "RECON_ROW_MISMATCH",
            error: formatTriageError(err, "The transaction list changed in the background. Please refresh and try again."),
          });
        }
        console.error("❌ update_recon_transaction_category error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update transaction category.") });
      }

    } else if (action === "sync_recon_bank_transactions") {
      try {
        const { reconSheetId, tabName, transactions, allowEmpty, learnPayeeRule, clientName } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await syncReconBankTransactions({
          reconSheetId,
          tabName,
          transactions,
          allowEmpty: Boolean(allowEmpty),
          learnPayeeRule: Boolean(learnPayeeRule),
          clientName
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ sync_recon_bank_transactions error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to sync bank transactions.") });
      }

    } else if (action === "shift_recon_job_item_timing") {
      try {
        const { clientId, clientSheetId, clientName, entityType, entityUuid, targetPaymentDate, automationCommanderSheetId } = req.body || {};
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, clientId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const rawResult = await shiftReconJobItemExpectedPaymentDate({
          clientSheetId: clientSheetId || (clientId ? `ws_${clientId}` : ""),
          clientName,
          entityType,
          entityUuid,
          targetPaymentDate,
          userEmail: sessionUser?.email || "eom_recon",
          automationCommanderSheetId,
        });
        const result = callerIsAdmin ? rawResult : redactNonAdminReconPayload_(rawResult);
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ shift_recon_job_item_timing error:", err);
        const status = err?.statusCode || 400;
        return res.status(status).json({
          success: false,
          error: formatTriageError(err, "Failed to move expected payment date."),
        });
      }

    } else if (action === "sync_recon_unreconciled_items") {
      try {
        const { reconSheetId, tabName, unreconciledItems, clientName } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await syncReconUnreconciledItems({
          reconSheetId,
          tabName,
          unreconciledItems,
          clientName
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ sync_recon_unreconciled_items error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to sync unreconciled items.") });
      }

    } else if (action === "set_recon_month_ready") {
      try {
        const { reconSheetId, tabName, isComplete, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await setReconMonthReadyStatus({
          reconSheetId,
          tabName,
          isComplete,
          clientName,
          automationCommanderSheetId
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ set_recon_month_ready error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to update reconciliation ready status.") });
      }

    } else if (action === "dismiss_new_bank_transactions") {
      try {
        const { reconSheetId, tabName, clientName, automationCommanderSheetId } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [reconSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await dismissNewBankTransactions({
          reconSheetId,
          tabName,
          clientName,
          automationCommanderSheetId
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ dismiss_new_bank_transactions error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to dismiss new bank transactions.") });
      }

    } else if (action === "sync_client_expense_breakdown") {
      try {
        const { clientName, automationCommanderSheetId, clientSheetId, masterSheetId, targetMonthKey = "" } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId].filter(Boolean)))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const supaCtx = await resolveSupabaseSheetContext({ clientName, spreadsheetId: masterSheetId || clientSheetId });
        if (supaCtx && supaCtx.masterMode === "supabase") {
          const nativeRes = /** @type {any} */ (await syncExpenseBreakdownToClientSheetNative(sheets, supaCtx.clientName || clientName, { targetMonthKey }));
          await invalidatePmaClientCache(clientSheetId, masterSheetId, ["outgoings", "expenses", "cash", "views"]).catch(() => { });
          return res.status(200).json({
            success: true,
            engine: "supabase",
            result: nativeRes,
            quarantinedCategories: Array.isArray(nativeRes?.quarantinedCategories) ? nativeRes.quarantinedCategories : [],
            newlyQuarantinedCount: Number(nativeRes?.newlyQuarantinedCount || 0),
          });
        }
        return res.status(404).json({ success: false, error: "Client is not registered in the Supabase master engine." });
      } catch (err) {
        console.error("❌ sync_client_expense_breakdown error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to sync expense breakdown.") });
      }

    } else if (action === "classify_pl_category") {
      try {
        const { clientName, categoryName, classification, automationCommanderSheetId, masterSheetId, clientSheetId, sessionId, alertKey, fingerprintHash } = req.body;
        if (!(await checkTriageClientAuth(sheets, sessionUser, clientName, [masterSheetId, clientSheetId]))) {
          return res.status(403).json({ success: false, error: "Access denied to this client" });
        }
        const result = await handleClassifyPLCategory(sheets, {
          clientName,
          categoryName,
          classification,
          automationCommanderSheetId,
          masterSheetId,
          clientSheetId,
          userEmail: sessionUser?.email,
          isAdmin: Boolean(sessionUser?.isAdmin),
          sessionId,
          alertKey,
          fingerprintHash
        });
        return res.status(200).json(result);
      } catch (err) {
        console.error("❌ classify_pl_category error:", err);
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to classify category.") });
      }

    } else if (action === "trigger_refresh") {
      try {
        const execControls = await getGlobalExecutionControls({ bypassCache: true });
        if (!execControls.alertSweepsEnabled) {
          return res.status(409).json({
            success: false,
            pausedByGlobalControl: true,
            error: "Alert sweeps are currently paused globally. Switch the Alert sweeps toggle on from the Home page to run alert sweeps.",
          });
        }

        const current = await getTriageRefreshStatus();
        if (current && current.status === "running") {
          return res.status(200).json({ success: true, alreadyRunning: true, status: current });
        }

        const baseUrl = getBaseUrlFromReq(req);
        const cronSecret = process.env.CRON_SECRET;

        await setTriageRefreshStatus({
          status: "running",
          step: "init",
          progress: "Initializing background refresh...",
          startedAt: Date.now(),
          updatedAt: Date.now(),
        });

        const task = runBackgroundTriageRefresh({
          baseUrl,
          cronSecret,
          automationCommanderSheetId,
          forceProactive: req.body.forceProactive !== false,
          chain: true,
          bypassToken: String(req.headers["x-vercel-protection-bypass"] || process.env.VERCEL_BYPASS_TOKEN || "").trim(),
          sheets,
          runFirstBatchInProcess: true,
        }).catch(err => {
          console.error("❌ Background triage refresh task error:", err);
        });

        waitUntil(task);

        return res.status(200).json({ success: true, started: true });
      } catch (err) {
        console.error("❌ Error triggering background refresh:", err);
        const isPriv = Boolean(req.isSystemAuthorized || (sessionUser && !isReadOnlySession(sessionUser) && sessionUser.isAdmin));
        const msg = isPriv ? err.message : sanitizeNonAdminServerErrorMessage(err.message, "Failed to start refresh.");
        return res.status(500).json({ success: false, error: msg });
      }

    } else if (action === "get_refresh_status") {
      try {
        const rawStatus = await getTriageRefreshStatus();
        const isPriv = Boolean(req.isSystemAuthorized || (sessionUser && !isReadOnlySession(sessionUser) && sessionUser.isAdmin));
        const status =
          isPriv || !rawStatus || typeof rawStatus !== "object"
            ? rawStatus
            : {
              status: rawStatus.status || "idle",
              startedAt: rawStatus.startedAt || null,
              updatedAt: rawStatus.updatedAt || null,
              finishedAt: rawStatus.finishedAt || null,
              completed: typeof rawStatus.completed === "number" ? rawStatus.completed : undefined,
              total: typeof rawStatus.total === "number" ? rawStatus.total : undefined,
              error: typeof rawStatus.error === "string" ? sanitizeNonAdminServerErrorMessage(rawStatus.error, "Background refresh encountered an issue.") : undefined,
            };
        return res.status(200).json({ success: true, status });
      } catch (err) {
        const isPriv = Boolean(req.isSystemAuthorized || (sessionUser && !isReadOnlySession(sessionUser) && sessionUser.isAdmin));
        const msg = isPriv ? err.message : sanitizeNonAdminServerErrorMessage(err.message, "Failed to read refresh status.");
        return res.status(500).json({ success: false, error: msg });
      }

    } else if (action === "get_supabase_mode_clients") {
      try {
        if (!isCronAuthorized && (!sessionUser || !sessionUser.isAdmin)) {
          return res.status(403).json({ success: false, error: "Forbidden" });
        }
        const sb = getSupabaseAdmin();
        if (!sb) {
          return res.status(200).json({
            success: true,
            clients: [],
            normalizedKeys: [],
            masterSheetIds: [],
            clientSheetIds: [],
            supabaseClockActive: false,
          });
        }
        const { fetchAllPagedRows } = await import("../../services/supabaseClient");
        const [{ data: allClients, error: clientsErr }, { data: setupStates, error: setupErr }, clockStatus, execControls] =
          await Promise.all([
            fetchAllPagedRows((from, to) =>
              sb
                .from("clients")
                .select("client_name, normalized_key, metadata, client_sheet_id, master_sheet_id")
                .order("client_name", { ascending: true })
                .range(from, to)
            ),
            fetchAllPagedRows((from, to) =>
              sb
                .from("client_setup_state")
                .select("client_name, setup_status")
                .order("client_name", { ascending: true })
                .range(from, to)
            ),
            getSupabaseClockStatusAndSyncConfig().catch(() => null),
            getGlobalExecutionControls({ bypassCache: true }).catch(() => ({
              automationsEnabled: true,
              alertSweepsEnabled: true,
            })),
          ]);
        if (clientsErr || setupErr) {
          return res.status(503).json({
            success: false,
            error: (clientsErr || setupErr).message || "Supabase client registry query failed",
          });
        }
        const setupInProgressSet = new Set(
          (setupStates || [])
            .filter((s) => String(s.setup_status || "").trim().toUpperCase() === "IN_PROGRESS")
            .map((s) => String(s.client_name || "").trim().toLowerCase())
        );
        // All active clients are Supabase-mode in Phase 11
        const list = Array.isArray(allClients) ? allClients : [];
        return res.status(200).json({
          success: true,
          clients: list.map((r) => String(r.client_name || "").trim()).filter(Boolean),
          normalizedKeys: list.map((r) => String(r.normalized_key || "").trim()).filter(Boolean),
          masterSheetIds: list
            .map((r) => extractSheetIdFromUrl(r.master_sheet_id) || String(r.master_sheet_id || "").trim())
            .filter(Boolean),
          clientSheetIds: list
            .map((r) => extractSheetIdFromUrl(r.client_sheet_id) || String(r.client_sheet_id || "").trim())
            .filter(Boolean),
          supabaseClockActive: Boolean(clockStatus?.activeAndRunning),
          automationsEnabled: Boolean(execControls?.automationsEnabled !== false),
          alertSweepsEnabled: Boolean(execControls?.alertSweepsEnabled !== false),
          clockStatus: clockStatus || null,
        });
      } catch (err) {
        return res.status(500).json({ success: false, error: formatTriageError(err, "Failed to load Supabase mode clients.") });
      }

    } else if (action === "fire_outgoings_pull") {
      return await handleFireOutgoingsPull(req, res, sheets);
    } else if (action === "get_sweep_schedule") {
      return await handleGetSweepSchedule(req, res, sheets);
    } else if (action === "save_sweep_frequency") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleSaveSweepFrequency(req, res, sheets);
    } else if (action === "trigger_agent_run") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleTriggerAgentRun(req, res, sheets);
    } else if (action === "agent_progress") {
      return await handleAgentProgress(req, res);
    } else if (action === "get_agent_run_progress") {
      return await handleGetAgentRunProgress(req, res);
    } else if (action === "get_active_agent_run") {
      return await handleGetActiveAgentRun(req, res);

    } else if (action === "debug_triage_state") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleDebugTriageState(req, res, sheets);
    } else if (action === "cleanup_alert_memory") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleCleanupAlertMemory(req, res, sheets);
    } else if (action === "rehash_alert_memory") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      return await handleRehashAlertMemory(req, res, sheets);
    } else if (action === "get_precomputed") {
      return await handleGetPrecomputed(req, res, sheets);
    } else if (action === "store_precomputed") {
      const execControls = await getGlobalExecutionControls({ bypassCache: true });
      if (!execControls.alertSweepsEnabled) {
        if (req.body?.chain) {
          await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
        }
        return res.status(200).json({
          success: true,
          skipped: true,
          pausedByGlobalControl: true,
          stored: 0,
        });
      }
      return await handleStorePrecomputed(req, res, sheets);
    } else if (action === "run_flag_sweep") {
      const execControls = await getGlobalExecutionControls({ bypassCache: true });
      if (!execControls.alertSweepsEnabled) {
        if (req.body?.chain) {
          await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
        }
        return res.status(200).json({
          success: true,
          skipped: true,
          pausedByGlobalControl: true,
          clientsChecked: 0,
          flagsRaised: 0,
          errors: 0,
          hasMore: false,
        });
      }
      if (isCronAuthorized && req.body?.asyncChainAck === true) {
        const bgReq = {
          method: req.method,
          body: { ...(req.body || {}), asyncChainAck: false },
          query: { ...(req.query || {}) },
          headers: { ...(req.headers || {}) },
          isSystemAuthorized: true,
        };
        const bgRes = {
          statusCode: 200,
          setHeader() { },
          status(code) { this.statusCode = code; return this; },
          json() { return this; },
          end() { return this; },
        };
        dispatchedAsyncChainAck = true;
        const task = handleRunFlagSweep(bgReq, bgRes, sheets)
          .catch((bgErr) => {
            console.error("❌ [Triage API] Background run_flag_sweep error:", bgErr?.message || bgErr);
          })
          .finally(() => flushPendingClientRecomputes(null, null).catch(() => { }));
        waitUntil(task);
        return res.status(202).json({ success: true, accepted: true, action });
      }
      return await handleRunFlagSweep(req, res, sheets);
    } else if (action === "refresh_single_client") {
      if (!sessionUser || isReadOnlySession(sessionUser) || !canAccessPma(sessionUser)) {
        return res.status(sessionUser ? 403 : 401).json({ success: false, error: "Forbidden: PMA access required." });
      }
      const targetClientId = String(req.body?.clientId || "").trim();
      const targetClientName = String(req.body?.clientName || "").trim();
      if (!targetClientId && !targetClientName) {
        return res.status(400).json({ success: false, error: "Missing required clientId or clientName." });
      }
      const authIds = [targetClientId, req.body?.clientSheetId, req.body?.masterSheetId].filter(Boolean);
      const okAuth = await checkTriageClientAuth(sheets, sessionUser, targetClientName, authIds);
      if (!okAuth) {
        return res.status(403).json({
          success: false,
          error: sessionUser.isAdmin ? "Forbidden: Access denied to this client or spreadsheet." : "Forbidden: Access denied to this client.",
        });
      }
      const { runSingleClientTriageAndProactiveRefresh } = await import("../../services/triageFlagSweepRunnerService");
      const refreshRes = await runSingleClientTriageAndProactiveRefresh({
        clientId: targetClientId,
        clientName: targetClientName,
        sheets,
        triggerSource: "pma_single_client",
      });
      return res.status(refreshRes.success ? 200 : 500).json(refreshRes);
    } else if (action === "send_daily_alerts_summary") {
      const cronSecret = (process.env.CRON_SECRET || "").trim();
      const hasSecret = Boolean(cronSecret && safeCompareSecret(String(req.body?.secret || "").trim(), cronSecret));
      if (!isCronAuthorized && !hasSecret && (!sessionUser || !sessionUser.isAdmin)) {
        return res.status(403).json({ success: false, error: "Unauthorized" });
      }
      const result = await sendDailyAlertsSummary({ sheets, automationCommanderSheetId });
      return res.status(200).json(result);
    } else if (action === "get_system_health") {
      if (!isCronAuthorized && (!sessionUser || sessionUser.isReadOnly || !(sessionUser.isAdmin || sessionUser.role === "Admin"))) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const systemHealth = await getSystemHealthSummary({
        bypassCache: Boolean(req.body?.bustCache === true || req.query?.bustCache === "true"),
      });
      return res.status(200).json({ success: true, systemHealth });
    } else if (action === "clear_ui_client_crashes") {
      if (!isCronAuthorized && (!sessionUser || sessionUser.isReadOnly || !(sessionUser.isAdmin || sessionUser.role === "Admin"))) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const cleared = await clearUiCrashTelemetry();
      invalidateSystemHealthCache();
      const systemHealth = await getSystemHealthSummary({ bypassCache: true });
      logPmaActivity({
        user: sessionUser?.email || "System",
        action: "Clear browser interface errors",
        summary: "Cleared browser interface error watchdog alerts",
        details: { clearedAt: cleared.clearedAt },
      }).catch(() => { });
      return res.status(200).json({ success: true, clearedAt: cleared.clearedAt, systemHealth });
    } else if (action === "clear_api_500_errors") {
      if (!isCronAuthorized && (!sessionUser || sessionUser.isReadOnly || !(sessionUser.isAdmin || sessionUser.role === "Admin"))) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const cleared = await clearApi500Telemetry();
      invalidateSystemHealthCache();
      const systemHealth = await getSystemHealthSummary({ bypassCache: true });
      logPmaActivity({
        user: sessionUser?.email || "System",
        action: "Clear API 500 alerts",
        summary: "Cleared API 500 error watchdog alerts",
        details: { clearedAt: cleared.clearedAt },
      }).catch(() => { });
      return res.status(200).json({ success: true, clearedAt: cleared.clearedAt, systemHealth });
    } else if (action === "run_health_watchdog") {
      if (!isCronAuthorized && (!sessionUser || sessionUser.isReadOnly || !(sessionUser.isAdmin || sessionUser.role === "Admin"))) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const watchdogResult = await checkAndNotifySystemHealth({
        dryRunEmail: Boolean(req.body?.dryRunEmail),
        includeIntegrityCollection: req.body?.includeIntegrityCollection !== false,
      });
      return res.status(200).json({ success: true, watchdogResult });
    } else if (action === "rerun_health_checks") {
      if (!isCronAuthorized && (!sessionUser || sessionUser.isReadOnly || !(sessionUser.isAdmin || sessionUser.role === "Admin"))) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      if (!isCronAuthorized) {
        const rlKey = sessionUser?.email || getTrustedClientIp(req);
        const rl = await checkRateLimit("rerun-health-checks", rlKey, 4, 300);
        if (!rl.allowed) {
          return res.status(429).json({
            success: false,
            error: "Health checks were recently run. Please wait a moment before trying again.",
          });
        }
      }
      const startedAtMs = Date.now();
      const PARITY_INFLIGHT_KEY = "pulse:cron:parity_monitor_inflight";
      const parityLockToken = crypto.randomUUID();
      let parityLockAcquired = false;
      let paritySkippedInFlight = false;
      try {
        await ensureRedisConnected().catch(() => { });
        if (redisClient?.isOpen) {
          const acquired = await redisClient
            .set(PARITY_INFLIGHT_KEY, parityLockToken, { EX: 360, NX: true })
            .catch(() => null);
          parityLockAcquired = Boolean(acquired);
          paritySkippedInFlight = !parityLockAcquired;
        }

        const baseUrl = getBaseUrlFromReq(req);
        const bypassToken = String(
          req.headers["x-vercel-protection-bypass"] ||
          process.env.VERCEL_BYPASS_TOKEN ||
          process.env.VERCEL_AUTOMATION_BYPASS_SECRET ||
          ""
        ).trim();

        const integrityPromise = collectAndPersistSystemIntegrityTelemetry({
          includePhase12Reports: true,
        }).catch((err) => ({
          error: err?.message || "Integrity check failed",
        }));

        const alertsParityOutcome = await collectAndPersistAlertsBurnInTelemetry({
          triggerSource: "pma_manual",
          dryRunEmail: true,
        }).catch((err) => ({
          error: err?.message || "Alerts shadow parity check failed",
        }));

        const [parityOutcome, integrityOutcome] = await Promise.all([
          paritySkippedInFlight
            ? Promise.resolve({ skippedInFlight: true })
            : checkAndNotifyClientParity({
                dryRunEmail: true,
                persistState: true,
                persistTelemetry: true,
                triggerSource: "pma_manual",
                baseUrl,
                cronSecret,
                bypassToken,
                precomputedIntegrityPromise: integrityPromise,
              }).catch((err) => ({ error: err?.message || "Parity check failed" })),
          integrityPromise,
        ]);

        await checkAndNotifySystemHealth({
          dryRunEmail: true,
          persistState: true,
          includeIntegrityCollection: false,
        }).catch((err) => {
          console.warn("⚠️ rerun_health_checks watchdog sync warning:", err?.message || err);
        });
        invalidateSystemHealthCache();
        const systemHealth = await getSystemHealthSummary({ bypassCache: true });

        const durationMs = Date.now() - startedAtMs;
        const failedChecks = [];
        if (/** @type {any} */ (alertsParityOutcome)?.error) {
          failedChecks.push(`alerts shadow parity (${/** @type {any} */ (alertsParityOutcome).error})`);
        }
        if (parityOutcome?.error) failedChecks.push(`parity check (${parityOutcome.error})`);
        if (/** @type {any} */ (integrityOutcome)?.error) failedChecks.push(`integrity check (${/** @type {any} */ (integrityOutcome).error})`);

        let message = "";
        if (paritySkippedInFlight) {
          message = "A scheduled parity check is already in progress. Integrity checks were refreshed — try again shortly if parity status has not updated.";
        } else if (failedChecks.length > 0) {
          message = `Completed with partial warnings: ${failedChecks.join("; ")}.`;
        }

        logPmaActivity({
          user: sessionUser?.email || "System",
          action: "Re-run system health checks",
          summary: systemHealth?.healthy
            ? "Manual health check run completed with all checks healthy"
            : `Manual health check run completed (${systemHealth?.issues?.length || 0} active issue(s))`,
          details: {
            paritySkippedInFlight,
            durationMs,
            healthy: Boolean(systemHealth?.healthy),
            issuesCount: systemHealth?.issues?.length || 0,
            ...(failedChecks.length > 0 ? { failedChecks } : {}),
          },
        }).catch(() => { });

        return res.status(200).json({
          success: true,
          systemHealth,
          paritySkippedInFlight,
          durationMs,
          ...(message ? { message } : {}),
        });
      } catch (err) {
        console.error("❌ rerun_health_checks error:", err);
        return res.status(500).json({
          success: false,
          error: formatTriageError(err, "Failed to re-run health checks."),
        });
      } finally {
        if (parityLockAcquired && redisClient?.isOpen) {
          try {
            if (typeof redisClient.eval === "function") {
              await redisClient.eval(
                "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end",
                { keys: [PARITY_INFLIGHT_KEY], arguments: [parityLockToken] }
              );
            } else {
              const cur = await redisClient.get(PARITY_INFLIGHT_KEY);
              if (cur === parityLockToken) await redisClient.del(PARITY_INFLIGHT_KEY);
            }
          } catch { }
        }
      }
    } else if (action === "build_cached_alert_options") {
      const execControls = await getGlobalExecutionControls({ bypassCache: true });
      if (!execControls.alertSweepsEnabled) {
        if (req.body?.chain) {
          await setTriageRefreshStatus({ status: "idle", progress: "", updatedAt: Date.now() }, 60).catch(() => { });
        }
        return res.status(200).json({
          success: true,
          skipped: true,
          pausedByGlobalControl: true,
          processed: 0,
          built: 0,
          notFound: 0,
          errors: 0,
          hasMore: false,
        });
      }
      if (isCronAuthorized && req.body?.asyncChainAck === true) {
        const bgReq = {
          method: req.method,
          body: { ...(req.body || {}), asyncChainAck: false },
          query: { ...(req.query || {}) },
          headers: { ...(req.headers || {}) },
          isSystemAuthorized: true,
        };
        const bgRes = {
          statusCode: 200,
          setHeader() { },
          status(code) { this.statusCode = code; return this; },
          json() { return this; },
          end() { return this; },
        };
        dispatchedAsyncChainAck = true;
        const task = handleBuildCachedAlertOptions(bgReq, bgRes, sheets)
          .catch((bgErr) => {
            console.error("❌ [Triage API] Background build_cached_alert_options error:", bgErr?.message || bgErr);
          })
          .finally(() => flushPendingClientRecomputes(null, null).catch(() => { }));
        waitUntil(task);
        return res.status(202).json({ success: true, accepted: true, action });
      }
      return await handleBuildCachedAlertOptions(req, res, sheets);
    } else if (action === "get_alerts") {
      return await handleGetAlerts(req, res);
    } else if (action === "bust_cache") {
      return await handleBustCache(req, res, sheets);
    } else if (action === "analyze_alert_ai") {
      if (!sessionUser || !sessionUser.isAdmin || sessionUser.role !== "Admin") {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      req.body.action = "analyze_alert";
      req.body.forceAI = true;
      return await handleAnalyzeAlert(req, res, sheets);
    } else if (action === "analyze_alert") {
      if (!callerIsAdmin && req.body && typeof req.body === "object") {
        req.body.forceAI = false;
      }
      return await handleAnalyzeAlert(req, res, sheets);
    } else if (action === "accept_option") {
      return await handleAcceptOption(req, res, sheets, sessionUser);
    } else if (action === "map_unmapped_crm_value") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify mappings." });
      }
      if (!canAccessPma(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden." });
      }
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("triage-map-crm-value", rlKey, 30, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many mapping requests. Please slow down and try again." });
      }
      const { clientName, clientId, masterSheetId, alert: bodyAlert } = req.body || {};
      const authorized = await checkTriageClientAuth(
        sheets,
        sessionUser,
        clientName || bodyAlert?.clientName,
        [clientId || bodyAlert?.clientId, masterSheetId || bodyAlert?.masterSheetId]
      );
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      return await handleMapUnmappedCrmValue(req, res, sheets, sessionUser);
    } else if (action === "delete_job") {
      return await handleDeleteJob(req, res, sheets);
    } else if (action === "analyze_noaction_flag") {
      return await handleAnalyzeNoActionFlag(req, res, sheets);
    } else if (action === "remove_alert") {
      return await handleRemoveAlert(req, res);
    } else if (action === "ignore_alert") {
      return await handleIgnoreAlert(req, res, sheets);
    } else if (action === "unignore_alert") {
      return await handleUnignoreAlert(req, res, sheets);
    } else if (action === "get_ignored_alerts") {
      return await handleGetIgnoredAlerts(req, res, sheets);
    } else if (action === "get_proactive_alerts") {
      return await handleGetProactiveAlerts(req, res, sheets);
    } else if (action === "rehash_ignored_alerts") {
      return await handleRehashIgnoredAlerts(req, res, sheets);
    } else if (action === "update_session_flags") {
      return await handleUpdateSessionFlags(req, res);
    } else if (action === "resolve_noaction_flag") {
      return await handleResolveNoActionFlag(req, res, sheets);
    } else if (action === "bulk_resolve_noaction_flags") {
      return await handleBulkResolveNoActionFlags(req, res, sheets);
    } else if (action === "record_decision") {
      return await handleRecordDecision(req, res, sheets);
    } else if (action === "bulk_ignore_alerts") {
      return await handleBulkIgnoreAlerts(req, res, sheets);
    } else if (action === "acknowledge_proactive_alert") {
      return await handleAcknowledgeProactiveAlert(req, res, sheets);
    } else if (action === "bulk_acknowledge_proactive_alerts") {
      return await handleBulkAcknowledgeProactiveAlerts(req, res, sheets);
    } else if (action === "resolve_proactive_alert") {
      return await handleResolveProactiveAlert(req, res, sheets);
    } else if (action === "resolve_crm_sync_block") {
      return await handleResolveCrmSyncBlock(req, res, sheets);
    } else if (action === "resolve_crm_data_correction") {
      return await handleResolveCrmDataCorrection(req, res, sheets);
    } else if (action === "resolve_crm_override") {
      return await handleResolveCrmOverride(req, res, sheets);
    } else if (action === "resolve_closed_month_date_change") {
      return await handleResolveClosedMonthDateChange(req, res, sheets);
    } else if (action === "update_part_paid_date") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot update payment dates." });
      }
      const {
        clientName, clientSheetId, masterSheetId, itemType,
        rowNumber, slot, jobUuid, invoiceUuid, outgoingItemUuid, periodYm,
        sendDate, cellCoord, appId, newDate, sessionId, alertKey, fingerprintHash
      } = req.body;
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const userEmail = sessionUser?.email || "user";
      const result = await handleUpdatePartPaidDate(sheets, {
        clientName, clientSheetId, masterSheetId, itemType,
        rowNumber, slot, jobUuid, invoiceUuid, outgoingItemUuid, periodYm,
        sendDate, cellCoord, appId, newDate, userEmail,
        isAdmin: Boolean(sessionUser?.isAdmin),
        sessionId,
        alertKey,
        fingerprintHash,
      });
      return res.status(200).json(result);
    } else if (action === "resolve_salary_forecast_mismatch") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify salaries." });
      }
      if (!canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Salary access restricted." });
      }
      const {
        clientName, clientSheetId, masterSheetId, sheetRow,
        employeeUuid, employeeName, colStartLetter, monthKey, monthLabel, resolutionAction, newStartDate
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const result = await handleResolveSalaryForecastMismatch(sheets, {
        clientName, clientSheetId, masterSheetId, sheetRow,
        employeeUuid, employeeName, colStartLetter, monthKey, monthLabel, resolutionAction, newStartDate, sessionUser
      });
      return res.status(200).json(result);
    } else if (action === "adjust_uninvoiced_revenue") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify jobs." });
      }
      const {
        clientName, clientSheetId, masterSheetId, jobUuid, confirmedRow,
        endClientName, jobName, projectCode, mode, newFeeRevenue, newRechargedExpenses,
        includeRecharged, crmOverride, crmOverrideNote, confirmFormulaOverride,
        isFixedRetainerPeriod, retainerPeriodId, periodIndex, rowOffset, periodYm,
        sessionId, alertKey, fingerprintHash,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser) && sessionUser?.role !== "ClientManager");
      const canOverrideCrm = canUserOverrideCrm(sessionUser);
      const result = await handleAdjustUninvoicedRevenue(sheets, {
        clientName,
        clientSheetId,
        masterSheetId,
        jobUuid,
        confirmedRow,
        endClientName,
        jobName,
        projectCode,
        mode,
        newFeeRevenue,
        newRechargedExpenses,
        includeRecharged: Boolean(includeRecharged),
        crmOverride: Boolean(crmOverride),
        crmOverrideNote,
        confirmFormulaOverride: Boolean(confirmFormulaOverride),
        isFixedRetainerPeriod: Boolean(isFixedRetainerPeriod),
        retainerPeriodId,
        periodIndex,
        rowOffset,
        periodYm,
        isSysAdmin,
        canOverrideCrm,
        userEmail: sessionUser?.email || "user",
        userRole: sessionUser?.role || "",
        sessionId,
        alertKey,
        fingerprintHash,
      });
      return res.status(result?.statusCode || (result?.success ? 200 : 400)).json(result);
    } else if (action === "revalidate_proactive_alert") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot revalidate alerts." });
      }
      const {
        clientName, clientSheetId, masterSheetId, alertType, alertKey,
        legacyAlertKey, stableJobKey, confirmedRow, rowIndex, sessionId,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser) && sessionUser?.role !== "ClientManager");
      const result = await handleRevalidateProactiveAlert(sheets, {
        clientName,
        clientSheetId,
        masterSheetId,
        alertType,
        alertKey,
        legacyAlertKey,
        stableJobKey,
        confirmedRow,
        rowIndex,
        sessionId,
        automationCommanderSheetId,
        userEmail: sessionUser?.email || "user",
        isSysAdmin,
      });
      return res.status(200).json(result);
    } else if (action === "quick_adjust_proactive_job") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify jobs." });
      }
      const {
        clientName, clientSheetId, masterSheetId, alertType, mode, jobUuid, confirmedRow,
        endClientName, jobName, projectCode, includeRecharged, newFeeRevenue, newRechargedExpenses,
        newDirectCosts, newStartDate, crmOverride, crmOverrideNote, confirmFormulaOverride,
        retainerPeriodId, periodIndex, rowOffset, periodYm,
        jobInvoiceId, retainerAmount, extraAmount, extraJobName, extraStartDate, extraEndDate, extraProductLine, copyCommission,
        sessionId, alertKey, fingerprintHash,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser) && sessionUser?.role !== "ClientManager");
      const canOverrideCrm = canUserOverrideCrm(sessionUser);
      const result = await handleQuickAdjustProactiveJob(sheets, {
        clientName,
        clientSheetId,
        masterSheetId,
        alertType,
        mode,
        jobUuid,
        confirmedRow,
        endClientName,
        jobName,
        projectCode,
        includeRecharged: Boolean(includeRecharged),
        newFeeRevenue,
        newRechargedExpenses,
        newDirectCosts,
        newStartDate,
        crmOverride: Boolean(crmOverride),
        crmOverrideNote,
        confirmFormulaOverride: Boolean(confirmFormulaOverride),
        retainerPeriodId,
        periodIndex,
        rowOffset,
        periodYm,
        jobInvoiceId,
        retainerAmount,
        extraAmount,
        extraJobName,
        extraStartDate,
        extraEndDate,
        extraProductLine,
        copyCommission: copyCommission !== undefined ? Boolean(copyCommission) : true,
        isSysAdmin,
        canOverrideCrm,
        userEmail: sessionUser?.email || "user",
        userRole: sessionUser?.role || "",
        sessionId,
        alertKey,
        fingerprintHash,
      });
      return res.status(result?.statusCode || (result?.success ? 200 : 400)).json(result);
    } else if (action === "quick_adjust_outgoings_gap") {
      if (isReadOnlySession(sessionUser)) {
        return res.status(403).json({ success: false, error: "Read-only session cannot modify expenses." });
      }
      const {
        clientName, clientSheetId, masterSheetId, outgoingItemUuid, rowNum,
        contractor, periodYm, month, cellCoord, appId, mode, newMonthTotal,
        sessionId, alertKey, fingerprintHash,
      } = req.body || {};
      const authorized = await checkTriageClientAuth(sheets, sessionUser, clientName, [clientSheetId, masterSheetId]);
      if (!authorized) {
        return res.status(403).json({ success: false, error: "Forbidden: Access denied to this client." });
      }
      const isSysAdmin = Boolean(sessionUser?.isAdmin && !isReadOnlySession(sessionUser) && sessionUser?.role !== "ClientManager");
      const result = await handleQuickAdjustOutgoingsGap(sheets, {
        clientName,
        clientSheetId,
        masterSheetId,
        outgoingItemUuid,
        rowNum,
        contractor,
        periodYm,
        month,
        cellCoord,
        appId,
        mode,
        newMonthTotal,
        isSysAdmin,
        userEmail: sessionUser?.email || "user",
        sessionId,
        alertKey,
        fingerprintHash,
      });
      return res.status(result?.statusCode || (result?.success ? 200 : 400)).json(result);
    } else if (action === "bulk_create_tasks") {
      return await handleBulkCreateTasks(req, res, sheets);
    } else if (action === "create_task") {
      return await handleCreateTask(req, res, sheets);
    } else if (action === "get_tasks") {
      return await handleGetTasks(req, res, sheets);
    } else if (action === "add_task_note") {
      return await handleAddTaskNote(req, res, sheets);
    } else if (action === "snooze_task") {
      return await handleSnoozeTask(req, res, sheets);
    } else if (action === "revert_task_to_alert") {
      return await handleRevertTaskToAlert(req, res, sheets);
    } else if (action === "resolve_task") {
      return await handleResolveTask(req, res, sheets);
    } else if (action === "update_task") {
      return await handleUpdateTask(req, res, sheets);
    } else if (action === "check_existing_task") {
      return await handleCheckExistingTask(req, res, sheets);
    } else if (action === "get_snoozed_alerts") {
      return await handleGetSnoozedAlerts(req, res, sheets);
    } else if (action === "unsnooze_alerts") {
      return await handleUnsnoozeAlerts(req, res, sheets);
    } else if (action === "add_alert_note") {
      return await handleAddAlertNote(req, res, sheets);
    } else if (action === "get_alert_notes") {
      return await handleGetAlertNotes(req, res, sheets);
    } else if (action === "get_actioned_alerts") {
      return await handleGetActionedAlerts(req, res, sheets);
    } else if (action === "upload_payroll_chunk") {
      if (!canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Payroll access restricted." });
      }
      return await handleUploadPayrollChunk(req, res);
    } else if (action === "identify_payroll_client") {
      if (!canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Payroll access restricted." });
      }
      return await handleIdentifyPayrollClient(req, res, sheets);
    } else if (action === "identify_time_client") {
      return await handleIdentifyTimeClient(req, res, sheets);
    } else if (action === "process_payroll_document") {
      if (!canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Payroll access restricted." });
      }
      return await handleProcessPayrollDocument(req, res, sheets);
    } else if (action === "resolve_payroll_import_forecast") {
      if (!canViewSalariesAndDividends(sessionUser)) {
        return res.status(403).json({ success: false, error: "Forbidden: Payroll access restricted." });
      }
      return await handleResolvePayrollImportForecast(req, res, sheets);
    } else if (action === "process_time_document") {
      return await handleProcessTimeDocument(req, res, sheets);
    } else if (action === "eom_get_overview_bootstrap") {
      return await handleEomGetOverviewBootstrap(req, res, sheets);
    } else if (action === "eom_get_templates") {
      return await handleEomGetTemplates(req, res, sheets);
    } else if (action === "eom_get_excluded_clients") {
      return await handleEomGetExcludedClients(req, res, sheets);
    } else if (action === "eom_toggle_client_excluded") {
      return await handleEomToggleClientExcluded(req, res, sheets);
    } else if (action === "eom_reorder_clients") {
      return await handleEomReorderClients(req, res, sheets);
    } else if (action === "eom_save_template") {
      return await handleEomSaveTemplate(req, res, sheets);
    } else if (action === "eom_get_client_tasks") {
      return await handleEomGetClientTasks(req, res, sheets);
    } else if (action === "eom_get_client_detail") {
      return await handleEomGetClientDetail(req, res, sheets);
    } else if (action === "eom_save_client_task") {
      return await handleEomSaveClientTask(req, res, sheets);
    } else if (action === "eom_get_month_status") {
      return await handleEomGetMonthStatus(req, res, sheets);
    } else if (action === "eom_update_task_status") {
      return await handleEomUpdateTaskStatus(req, res, sheets);
    } else if (action === "eom_update_task_status_batch") {
      return await handleEomUpdateTaskStatusBatch(req, res, sheets);
    } else if (action === "eom_update_task_notelet") {
      return await handleEomUpdateTaskNotelet(req, res, sheets);
    } else if (action === "eom_reorder_tasks") {
      return await handleEomReorderTasks(req, res, sheets);
    } else if (action === "eom_reorder_templates") {
      return await handleEomReorderTemplates(req, res, sheets);
    } else if (action === "eom_load_bank_accounts") {
      return await handleEomLoadBankAccounts(req, res, sheets);
    } else if (action === "eom_get_bank_accounts") {
      return await handleEomGetBankAccounts(req, res, sheets);
    } else if (action === "eom_get_cash_balance_progress") {
      return await handleEomGetCashBalanceProgress(req, res, sheets);
    } else if (action === "eom_save_cash_balance") {
      return await handleEomSaveCashBalance(req, res, sheets);
    } else if (action === "eom_autofetch_cash_balances") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-autofetch-cash-balances", rlKey, 30, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many cash auto-fetch requests. Please slow down and try again." });
      }
      return await handleEomAutofetchCashBalances(req, res, sheets);
    } else if (action === "eom_get_bank_recon_status") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-bank-recon-status", rlKey, 30, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many bank reconciliation checks. Please slow down and try again." });
      }
      return await handleEomGetBankReconStatus(req, res, sheets);
    } else if (action === "eom_create_dashboard_backup") {
      return await handleEomCreateDashboardBackup(req, res, sheets);
    } else if (action === "eom_mark_month_actual") {
      return await handleEomMarkMonthActual(req, res, sheets);
    } else if (action === "eom_mark_nb_exclude") {
      return await handleEomMarkNbExclude(req, res, sheets);
    } else if (action === "eom_seed_from_checklist") {
      return await handleEomSeedFromChecklist(req, res, sheets);
    } else if (action === "eom_get_plcomp_data" || action === "eom_get_pl_comp_data") {
      return await handleEomGetPlCompData(req, res, sheets);
    } else if (action === "eom_pull_fresh_pl") {
      return await handleEomPullFreshPl(req, res, sheets);
    } else if (action === "eom_push_outgoings") {
      return await handleEomPushOutgoings(req, res, sheets);
    } else if (action === "eom_get_default_tasks") {
      return await handleEomGetDefaultTasks(req, res, sheets);
    } else if (action === "eom_save_default_task") {
      return await handleEomSaveDefaultTask(req, res, sheets);
    } else if (action === "eom_delete_default_task") {
      return await handleEomDeleteDefaultTask(req, res, sheets);
    } else if (action === "eom_reorder_default_tasks") {
      return await handleEomReorderDefaultTasks(req, res, sheets);
    } else if (action === "eom_seed_default_tasks") {
      return await handleEomSeedDefaultTasksFromTemplates(req, res, sheets);
    } else if (action === "eom_apply_default_tasks") {
      return await handleEomApplyDefaultTasks(req, res, sheets);
    } else if (action === "eom_get_reporting_data") {
      return await handleEomGetReportingData(req, res, sheets);
    } else if (action === "get_reporting_allowlists") {
      const rl = await checkRateLimit("reporting-allowlists", getTrustedClientIp(req), 120, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many requests." });
      }
      return await handleEomGetReportingAllowlists(req, res, sheets);
    } else if (action === "eom_save_reporting_config") {
      return await handleEomSaveReportingConfig(req, res, sheets);
    } else if (action === "eom_run_reporting_action") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-reporting-action", rlKey, 60, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many reporting action requests. Please slow down and try again." });
      }
      return await handleEomRunReportingAction(req, res, sheets);
    } else if (action === "eom_test_reporting_webapp") {
      return await handleEomTestReportingWebApp(req, res);
    } else if (action === "eom_save_chart_ref") {
      return await handleEomSaveChartRef(req, res, sheets);
    } else if (action === "eom_delete_chart_ref") {
      return await handleEomDeleteChartRef(req, res, sheets);
    } else if (action === "eom_get_overhead_expenses") {
      return await handleEomGetOverheadExpenses(req, res, sheets);
    } else if (action === "eom_preview_overhead_expenses") {
      return await handleEomPreviewOverheadExpenses(req, res);
    } else if (action === "eom_add_zero_budget_category") {
      return await handleEomAddZeroBudgetCategory(req, res, sheets);
    } else if (action === "eom_confirm_overhead_expenses") {
      return await handleEomConfirmOverheadExpenses(req, res, sheets);
    } else if (action === "eom_get_narrative_workbench") {
      return await handleEomGetNarrativeWorkbench(req, res, sheets);
    } else if (action === "eom_generate_narrative") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-generate-narrative", rlKey, 30, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many narrative generation requests. Please slow down and try again." });
      }
      return await handleEomGenerateNarrative(req, res, sheets);
    } else if (action === "eom_save_narrative_draft") {
      return await handleEomSaveNarrativeDraft(req, res, sheets);
    } else if (action === "eom_apply_narrative_to_deck") {
      return await handleEomApplyNarrativeToDeck(req, res, sheets);
    } else if (action === "eom_get_revenue_check") {
      return await handleEomGetRevenueCheck(req, res, sheets);
    } else if (action === "eom_run_revenue_comparison") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-revenue-comparison", rlKey, 30, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many revenue comparison requests. Please slow down and try again." });
      }
      return await handleEomRunRevenueComparison(req, res, sheets);
    } else if (action === "eom_save_revenue_check_notes") {
      return await handleEomSaveRevenueCheckNotes(req, res, sheets);
    } else if (action === "eom_explain_revenue_variances") {
      const rlKey = sessionUser?.email || getTrustedClientIp(req);
      const rl = await checkRateLimit("eom-explain-revenue-variances", rlKey, 20, 60);
      if (!rl.allowed) {
        return res.status(429).json({ success: false, error: "Too many AI explanation requests. Please slow down and try again." });
      }
      return await handleEomExplainRevenueVariances(req, res, sheets);
    } else if (action === "eom_preview_mgmt_report") {
      return await handleEomPreviewMgmtReport(req, res, sheets);
    } else if (action === "eom_get_template_styles") {
      return await handleEomGetTemplateStyles(req, res, sheets);
    } else if (action === "eom_save_template_styles") {
      return await handleEomSaveTemplateStyles(req, res, sheets);
    } else if (action === "eom_reset_template_styles") {
      return await handleEomResetTemplateStyles(req, res, sheets);

    } else if (action === "get_flag_sweep_log") {
      const logParams = req.method === "GET" ? (req.query || {}) : (req.body || {});
      const limit = Math.min(Math.max(parseInt(logParams.limit, 10) || 100, 1), 200);
      const runs = await readFlagSweepLog(sheets, logParams.automationCommanderSheetId, limit);
      return res.status(200).json({ success: true, runs });
    } else if (action === "get_precompute_log") {
      const logParams = req.method === "GET" ? (req.query || {}) : (req.body || {});
      const limit = Math.min(Math.max(parseInt(logParams.limit, 10) || 100, 1), 200);
      const runs = await readPrecomputeLog(sheets, logParams.automationCommanderSheetId, limit);
      return res.status(200).json({ success: true, runs });
    } else if (action === "get_build_options_log") {
      const logParams = req.method === "GET" ? (req.query || {}) : (req.body || {});
      const limit = Math.min(Math.max(parseInt(logParams.limit, 10) || 100, 1), 200);
      const runs = await readBuildOptionsLog(sheets, logParams.automationCommanderSheetId, limit);
      return res.status(200).json({ success: true, runs });
    } else if (action === "get_security_audit_log") {
      if (!sessionUser || !sessionUser.isAdmin) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const logParams = req.method === "GET" ? (req.query || {}) : (req.body || {});
      const logs = await fetchSecurityAuditLogs(sheets, logParams.automationCommanderSheetId);
      return res.status(200).json({ success: true, logs });
    } else if (action === "get_admin_settings_bundle") {
      if (!sessionUser || isReadOnlySession(sessionUser) || !(sessionUser.isAdmin || sessionUser.role === "Admin")) {
        return res.status(403).json({ success: false, error: "Forbidden: Admin privileges required" });
      }
      const bundleParams = req.method === "GET" ? (req.query || {}) : (req.body || {});
      const limit = Math.min(Math.max(parseInt(bundleParams.limit, 10) || 100, 1), 200);
      const acId = extractSheetIdFromUrl(bundleParams.automationCommanderSheetId || automationCommanderSheetId) ||
        bundleParams.automationCommanderSheetId ||
        automationCommanderSheetId ||
        getCanonicalAcSheetId();
      const lazySheets = sheets || ((await isSupabaseControlPlaneActive().catch(() => false)) ? null : await getSheetsClient({ pool: "interactive" }));

      const [
        prefRes,
        schedRes,
        flagLogRes,
        buildLogRes,
        precompLogRes,
        secLogRes,
        claudeRes,
      ] = await Promise.allSettled([
        getUserByEmail(sessionUser.email, lazySheets, acId),
        readSweepSchedule_(lazySheets, acId),
        readFlagSweepLog(lazySheets, acId, limit),
        readBuildOptionsLog(lazySheets, acId, limit),
        readPrecomputeLog(lazySheets, acId, limit),
        fetchSecurityAuditLogs(lazySheets, acId),
        getClaudeSettingsPayload(lazySheets, acId),
      ]);

      const warnings = [];
      const pick = (r, key, fallback) => {
        if (r.status === "fulfilled") return r.value;
        warnings.push(`${key}: ${formatTriageError(r.reason, "Failed to load")}`);
        return fallback;
      };
      const userRecord = pick(prefRes, "preferences", null);
      const schedule = pick(schedRes, "sweepSchedule", {});
      const flagSweepRuns = pick(flagLogRes, "flagSweepLog", []);
      const buildOptionsRuns = pick(buildLogRes, "buildOptionsLog", []);
      const precomputeRuns = pick(precompLogRes, "precomputeLog", []);
      const securityLogs = pick(secLogRes, "securityLogs", []);
      const claudeSettings = pick(claudeRes, "claudeSettings", null);

      return res.status(200).json({
        success: true,
        dailyAlertsEmail: userRecord?.dailyAlertsEmail || "Yes",
        schedule: schedule && typeof schedule === "object" ? schedule : {},
        flagSweepRuns: Array.isArray(flagSweepRuns) ? flagSweepRuns : [],
        buildOptionsRuns: Array.isArray(buildOptionsRuns) ? buildOptionsRuns : [],
        precomputeRuns: Array.isArray(precomputeRuns) ? precomputeRuns : [],
        securityLogs: Array.isArray(securityLogs) ? securityLogs : [],
        claudeSettings,
        ...(warnings.length > 0 ? { warnings } : {}),
      });

    } else {
      res.status(400).json({ error: "Invalid action" });
    }
  } catch (error) {
    console.error("Triage API error:", error);
    const sessionUser = await resolveLiveSessionUser(req, res).catch(() => null);
    installSheetIdBoundary(req, res, sessionUser);
    const canSeeDetails = Boolean(sessionUser && sessionUser.isAdmin && !sessionUser.isReadOnly);
    const safeMsg = canSeeDetails ? error.message : "An internal error occurred while processing the request.";
    res.status(500).json({
      success: false,
      error: safeMsg,
    });
  } finally {
    if (!dispatchedAsyncChainAck) {
      const postHydrationClientRaw =
        (req.method === "POST" ? req.body?.clientName : req.query?.clientName) || "";
      if (typeof postHydrationClientRaw === "string" && postHydrationClientRaw.trim()) {
        scopedFlushClient = postHydrationClientRaw.trim();
      }
      if (BACKGROUND_POOL_ACTIONS.has(requestAction)) {
        await flushPendingClientRecomputes(null, scopedFlushClient).catch(() => { });
      } else if (!isReadOnlyTriageRequest && req.method !== "GET" && scopedFlushClient) {
        await flushImmediateAndScheduleBackgroundClientRecomputes(null, scopedFlushClient).catch(() => { });
      }
    }
  }
}

