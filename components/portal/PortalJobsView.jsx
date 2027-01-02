import React, { useState, useEffect, useLayoutEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import { useMobileVisualViewport } from "../../hooks/useMobileVisualViewport";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../../hooks/useModalEscape";
import { usePortalTableViewportMaxHeight } from "../../hooks/usePortalTableViewportMaxHeight";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { PortalTableSkeleton } from "../Skeleton";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { downloadCsv, isPlaceholderInvoice, isPlaceholderExpense, hasActiveAccountingIntegration, hasActiveCrmIntegration, isCrmDeal, getCrmDisplayName, toSheetDateFormat, toInputDateFormat, NO_END_DATE_SHEET_VALUE, isNoEndDateSentinel, generateDuplicateJobName, generateRenewalJobName, calculateRenewalDates, formatLikelihood, normalizeLikelihoodInput, getRetainerRowMonthLabel, isValidDateInputValue, validateDateRange, evaluateVariableRetainerConversionEligibility, sanitizeSpreadsheetTerms, getTodayLocalIsoDate, resolveJobAddedBadgeInfo, DEFAULT_DIRECT_COST_VAT, resolveDirectCostPlaceholderVat, extractCopiedJobPlaceholderDefaults } from "../../utils/helpers";
import { sumRealReceivedJobExpenses, computeJobCostingContractorFromBills, computeMatchBilledDirectCostsTarget, computeMatchBilledContractorCostsTarget } from "../../utils/jobItemsHelpers";
import { parseSplitString, formatSplitString, extractSplitMonths } from "../../services/splitHelper";
import CrmSyncBadge, { CrmSyncIcon } from "../CrmSyncBadge";
import { isCrmJobFieldLocked, normalizeOverrideProjectCode } from "../../utils/crmSyncPermissions";
import { isAutoPlaceholder } from "../PlaceholderPill";
import { useClientCommissions } from "../../hooks/useClientCommissions";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { readPortalSearchParams, syncPortalViewParams, parseBoolParam, matchCaseInsensitiveOption } from "../../utils/portalUrlState";
import { PortalJobsSurfaceSection } from "./jobs/PortalJobsSurfaceSection";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { buildJobNoteKey, buildJobNoteLabel, matchJobChildNotes } from "../../utils/pulseNotesKeys";
import { computeCurrentFyBounds, computePortalJobsKpis, evaluatePortalJobCompletion, findAllTimeJobsTodayAnchorIndex, getPortalJobNestedMatchSummary, getPortalJobSearchScore, isJobRetainerRecord, matchesJobActiveInPeriod, matchesPortalJobSearch, resolveDateWindowBounds, summarizeOutsideFilterReasons } from "../../utils/portalInvoicesHelpers";
import { computeMatchInvoicedRevenueTarget } from "../../utils/jobItemsHelpers";
import { getRetainerKey, detectRetainerCadence, evaluateRetainerStatus, computeRetainerBillingHealth, matchRetainerRenewals, resolvePortalVariableRetainerDisplayRates } from "../../utils/retainersHelpers";
import { resolveDefaultStretchLeadSource } from "../../utils/bookingAdjustmentsEngine";
import { resolveDirectCostsUiState } from "../../utils/directCostsUiVisibility";
import { HighlightText } from "../jobsViewHelpers";
import { CrmRowStatusPills } from "../jobs/JobsRoleExtensions";
import { copyPushedDateFields, resolveJobDisplayDates } from "../../utils/pipelineDateShiftHelpers";
import { formatClientNameDisplay, isNoClientNamePlaceholder, normalizeEditableClientName } from "../../utils/noClientNameHelpers";
import PortalJobEditModal, { formInputStyle } from "./PortalJobEditModal";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

export const JOBS_PERIOD_OPTIONS = [
  { id: "all", label: "All time" },
  { id: "thisMonth", label: "This month" },
  { id: "nextMonth", label: "Next month" },
  { id: "lastMonth", label: "Last month" },
  { id: "last3Months", label: "Last 3 months" },
  { id: "fy", label: "Current financial year" },
  { id: "custom", label: "Custom range" },
];

const ALLOWED_JOBS_PERIODS = JOBS_PERIOD_OPTIONS.map((o) => o.id);

const PORTAL_DATE_TS_CACHE = new Map();
const PORTAL_MONTHS_MAP = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

const parsePortalDateToTs = (dateVal) => {
  if (!dateVal) return null;
  if (dateVal instanceof Date) return isNaN(dateVal.getTime()) ? null : dateVal.getTime();
  const str = String(dateVal).trim();
  if (!str || str === "—") return null;

  if (PORTAL_DATE_TS_CACHE.has(str)) {
    return PORTAL_DATE_TS_CACHE.get(str);
  }

  let ts = null;

  // yyyy-mm-dd
  const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
  if (isoMatch) {
    const d = new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
    ts = isNaN(d.getTime()) ? null : d.getTime();
  } else {
    // dd/mm/yyyy or dd-mm-yyyy
    const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
    if (ukMatch) {
      let y = parseInt(ukMatch[3], 10);
      if (y < 100) y += 2000;
      const d = new Date(y, parseInt(ukMatch[2], 10) - 1, parseInt(ukMatch[1], 10));
      ts = isNaN(d.getTime()) ? null : d.getTime();
    } else {
      // dd-Mmm-yyyy e.g. 1-Oct-2026 or 01-Oct-26
      const mmmMatch = str.match(/^(\d{1,2})[\s\-]([a-zA-Z]{3})[\s\-](\d{2,4})$/);
      if (mmmMatch) {
        const mi = PORTAL_MONTHS_MAP[mmmMatch[2].toLowerCase()];
        let y = parseInt(mmmMatch[3], 10);
        if (y < 100) y += 2000;
        if (mi !== undefined) {
          const d = new Date(y, mi, parseInt(mmmMatch[1], 10));
          ts = isNaN(d.getTime()) ? null : d.getTime();
        }
      } else {
        // Mmm-yy or Mmm-yyyy
        const myMatch = str.match(/^([a-zA-Z]{3})[\s\-](\d{2,4})$/);
        if (myMatch) {
          const mi = PORTAL_MONTHS_MAP[myMatch[1].toLowerCase()];
          let y = parseInt(myMatch[2], 10);
          if (y < 100) y += 2000;
          if (mi !== undefined) {
            const d = new Date(y, mi, 1);
            ts = isNaN(d.getTime()) ? null : d.getTime();
          }
        } else {
          const parsed = new Date(str);
          ts = !isNaN(parsed.getTime()) ? parsed.getTime() : null;
        }
      }
    }
  }

  if (PORTAL_DATE_TS_CACHE.size > 5000) {
    PORTAL_DATE_TS_CACHE.clear();
  }
  PORTAL_DATE_TS_CACHE.set(str, ts);
  return ts;
};

export default function PortalJobsView({
  clientName,
  clientId,
  data,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  onAfterCrmSync,
  onNavigateToInvoice,
  onNavigateToDirectCost,
  isPassThroughMode = false,
  isReadOnly: isReadOnlyProp = false,
  isSeniorRestricted = false,
  commissionsEnabled = true,
  onCommissionsChanged = null,
  onJobDeleted = null,
  modalOnly = false,
  modalZIndex = 9999,
  externalOpenJobTarget = null,
  onCloseExternalJobModal = null,
  onViewInJobs = null,
  getViewInJobsHref = null,
  user = null,
  isAdmin: isAdminProp = false,
  isSysAdmin: isSysAdminProp = false,
  canSelfManageAccounting = false,
  sheetBridgeMode = "live",
  embedded = false,
  syncUrl = true,
  showKpis = true,
  surface = "portal",
  initialFilter = "",
  initialType = "",
  initialMode = "",
  initialFilterSeq = 0,
  onFilterChange = null,
  headerLeftExtra = null,
  headerRightExtra = null,
  pmaHeaderActionsEl = null,
}) {
  const isReadOnly = Boolean(isReadOnlyProp || user?.isReadOnly);
  const isSysAdmin = Boolean(
    !isReadOnly && (user?.role === "Admin" || (user ? user?.isAdmin && user?.role !== "ClientManager" : isSysAdminProp))
  );
  const isSeniorUser = Boolean(
    user?.isSenior ||
      user?.role === "Senior (Restricted)" ||
      String(user?.role || "").toLowerCase().includes("senior")
  );
  const canManageAdvanced = Boolean(!isReadOnly && (isSysAdmin || user?.role === "ClientManager" || isAdminProp));
  const canOverrideCrm = !isReadOnly;
  const isLeadSourceRelevant = Boolean(data?.formOptions?.leadSourceRelevant ?? data?.clientInfo?.hasLeadSourceAnalysis ?? data?.hasLeadSourceAnalysis);
  const canAssignAccounting = Boolean(!isReadOnly && !isSeniorUser && (canManageAdvanced || canSelfManageAccounting));
  const externalSheetLinkingEnabled = Boolean(data?.externalSheetLinkingEnabled);
  const invoiceNumberFormatting = String(data?.invoiceNumberFormatting || data?.clientInfo?.invoiceNumberFormatting || "Full").trim() || "Full";

  const [filterType, setFilterType] = useState("all"); // 'all' | 'confirmed' | 'pipeline' | 'stale_pipeline'
  const [jobTypeFilter, setJobTypeFilter] = useState("all"); // 'all' | 'project' | 'retainer'
  const [retainerSubFilter, setRetainerSubFilter] = useState("all"); // 'all' | 'fixed' | 'variable' | 'no_end_date' | 'ending_soon' | 'no_renewal' | 'needs_attention'
  const [sendDatesTarget, setSendDatesTarget] = useState(null);
  const [splitPanelOpen, setSplitPanelOpen] = useState(false);
  const [splitScope, setSplitScope] = useState("single_month");
  const [splitMonth, setSplitMonth] = useState("");
  const [splitNewAmount, setSplitNewAmount] = useState("");
  const [splitSaving, setSplitSaving] = useState(false);
  const [splitError, setSplitError] = useState("");
  const varForecastScrollRef = useRef(null);
  const [periodPreset, setPeriodPreset] = useState("all");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [sortByRelevance, setSortByRelevance] = useState(true);
  const [sortBy, setSortBy] = useState("startDateAsc");
  const [visibleRowLimit, setVisibleRowLimit] = useState(80);
  const tableScrollRef = useRef(null);
  const pendingPreserveAnchorRef = useRef(null);
  const togglePortalSort = (colBase, defaultDir = "asc") => {
    const ascKey = `${colBase}Asc`;
    const descKey = `${colBase}Desc`;
    setSortBy((prev) => (prev === ascKey ? descKey : prev === descKey ? ascKey : (defaultDir === "desc" ? descKey : ascKey)));
    setCurrentPage(1);
  };
  const [currentPage, setCurrentPage] = useState(1);
  const [editingJob, setEditingJob] = useState(null); // null or job object
  const mobileViewport = useMobileVisualViewport(Boolean(editingJob));
  const jobModalBodyRef = useRef(null);
  const [isSaving, setIsSaving] = useState(false);
  const [isConfirming, setIsConfirming] = useState(false);
  const [isDeleting, setIsDeleting] = useState(false);
  const [deleteJobPrompt, setDeleteJobPrompt] = useState(null); // null or job object pending delete confirmation
  const [bulkMoveTargetJobKey, setBulkMoveTargetJobKey] = useState("");
  const [bulkMoveSearch, setBulkMoveSearch] = useState("");
  const [saveError, setSaveError] = useState(null);
  const [optimisticJobs, setOptimisticJobs] = useState({}); // { [key]: job }
  const [enableSplit, setEnableSplit] = useState(false);
  const [lockedMonths, setLockedMonths] = useState({});
  const lockedMonthsRef = useRef(lockedMonths);
  lockedMonthsRef.current = lockedMonths;

  const [deletePromptInvoice, setDeletePromptInvoice] = useState(null); // { idx, inv }
  const [movingPromptInvoice, setMovingPromptInvoice] = useState(null); // { idx, inv }
  const [deletePromptExpense, setDeletePromptExpense] = useState(null); // { idx, exp }
  const [movingPromptExpense, setMovingPromptExpense] = useState(null); // { idx, exp }
  const [newJobFromInvoice, setNewJobFromInvoice] = useState(null); // { idx, inv }
  const [moveJobSearch, setMoveJobSearch] = useState("");
  const [isMovingInvoice, setIsMovingInvoice] = useState(false);
  const [isMovingExpense, setIsMovingExpense] = useState(false);
  const [crmWarningPrompt, setCrmWarningPrompt] = useState(null); // { type: "duplicate" | "renewal", job }
  const [commissionsModalDeal, setCommissionsModalDeal] = useState(null);
  const [pipelineInvoicesExpanded, setPipelineInvoicesExpanded] = useState(false);
  const [pipelineExpensesExpanded, setPipelineExpensesExpanded] = useState(false);
  const [pipelineCustomInvoicesMode, setPipelineCustomInvoicesMode] = useState(false);
  const [pipelineCustomExpensesMode, setPipelineCustomExpensesMode] = useState(false);
  const [isCrmModalUnlocked, setIsCrmModalUnlocked] = useState(false);
  const [crmUnlockNote, setCrmUnlockNote] = useState("");
  const [crmUnlockPrompt, setCrmUnlockPrompt] = useState(null);
  const [extLinkModalTarget, setExtLinkModalTarget] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [formulaOverrideSaving, setFormulaOverrideSaving] = useState(false);
  const [closedMonthChoicePrompt, setClosedMonthChoicePrompt] = useState(null);
  const [closedMonthChoiceSaving, setClosedMonthChoiceSaving] = useState(false);
  const [adminDeleteCrmOverride, setAdminDeleteCrmOverride] = useState(false);
  const [bookingOptions, setBookingOptions] = useState({});
  const [deleteBookingCorrection, setDeleteBookingCorrection] = useState(false);
  const [showVarRechargedCol, setShowVarRechargedCol] = useState(false);
  const editingJobBaselineRef = useRef("");
  const prevEditingJobOpenRef = useRef(false);
  const syncEditingJobBaselineRef = useRef(false);
  const openedExternalKeyRef = useRef(null);
  const externalModalWasOpenedRef = useRef(false);
  const handleOpenEditJobRef = useRef(null);
  const onCloseExternalJobModalRef = useRef(onCloseExternalJobModal);
  onCloseExternalJobModalRef.current = onCloseExternalJobModal;

  const serializeEditingJobState = (jobObj, splitVal, lockedMap) => {
    if (!jobObj) return "";
    return JSON.stringify({
      type: jobObj.type || "",
      client: jobObj.client || "",
      jobName: jobObj.jobName || "",
      projectRetainer: jobObj.projectRetainer || "Project",
      isVariableRetainer: Boolean(jobObj.isVariableRetainer),
      invoiceFrequency: jobObj.invoiceFrequency || "monthly",
      likelihood: jobObj.likelihood || "",
      revenue: jobObj.revenue || "",
      directCosts: jobObj.directCosts || "",
      rechargedExpenses: jobObj.rechargedExpenses || "",
      contractorCosts: jobObj.contractorCosts || "",
      externalCosts: jobObj.externalCosts || "",
      startDate: jobObj.startDate || "",
      endDate: jobObj.endDate || "",
      noEndDate: Boolean(jobObj.noEndDate),
      productLine: jobObj.productLine || "",
      leadSource: jobObj.leadSource || "",
      vat: jobObj.vat || "Yes",
      projectCode: jobObj.projectCode || "",
      dateConfirmed: jobObj.dateConfirmed || "",
      sendDay: jobObj.sendDay || "",
      effectiveMonth: jobObj.effectiveMonth || "",
      varMonthForecasts: jobObj.varMonthForecasts || null,
      inheritedPlaceholderDefaults: jobObj.inheritedPlaceholderDefaults || null,
      invoices: jobObj.invoices || [],
      directExpenses: jobObj.directExpenses || [],
      enableSplit: Boolean(splitVal),
      lockedMonths: lockedMap || {},
    });
  };

  useEffect(() => {
    const isNowOpen = Boolean(editingJob);
    if (!isNowOpen) {
      prevEditingJobOpenRef.current = false;
      editingJobBaselineRef.current = "";
      syncEditingJobBaselineRef.current = false;
      return;
    }
    if (!prevEditingJobOpenRef.current || syncEditingJobBaselineRef.current) {
      prevEditingJobOpenRef.current = true;
      syncEditingJobBaselineRef.current = false;
      editingJobBaselineRef.current = serializeEditingJobState(editingJob, enableSplit, lockedMonths);
    }
  }, [editingJob, enableSplit, lockedMonths]);

  const hasEditingJobChanges = () => {
    if (!editingJob || isReadOnly || !editingJobBaselineRef.current) return false;
    return serializeEditingJobState(editingJob, enableSplit, lockedMonths) !== editingJobBaselineRef.current;
  };

  const requestCloseEditingModal = () => {
    if (isSaving || isConfirming || isDeleting || isMovingInvoice || isMovingExpense || formulaOverrideSaving) return;
    if (
      hasEditingJobChanges() &&
      typeof window !== "undefined" &&
      !window.confirm("You have unsaved changes to this job. Discard changes?")
    ) {
      return;
    }
    setEditingJob(null);
    setCustomModalHeading(null);
    setDeletePromptInvoice(null);
    setMovingPromptInvoice(null);
    setDeletePromptExpense(null);
    setMovingPromptExpense(null);
    setIsCrmModalUnlocked(false);
    setCrmUnlockNote("");
    setCrmUnlockPrompt(null);
    setFormulaOverridePrompt(null);
    setClosedMonthChoicePrompt(null);
    setShowVarRechargedCol(false);
  };

  useModalEscape(
    Boolean(editingJob),
    () => {
      setEditingJob(null);
      setCustomModalHeading(null);
      setIsCrmModalUnlocked(false);
      setCrmUnlockNote("");
      setClosedMonthChoicePrompt(null);
      setDeletePromptInvoice(null);
      setMovingPromptInvoice(null);
      setDeletePromptExpense(null);
      setMovingPromptExpense(null);
    },
    {
      isSaving: Boolean(isSaving || isConfirming || isDeleting || isMovingInvoice || isMovingExpense || formulaOverrideSaving),
      hasUnsavedChanges: hasEditingJobChanges,
      unsavedMessage:
        "You have unsaved changes to this job. If you close now, your pending changes will be lost.",
      onBeforeEscape: () => {
        if (deletePromptInvoice) {
          setDeletePromptInvoice(null);
          return true;
        }
        if (movingPromptInvoice) {
          setMovingPromptInvoice(null);
          return true;
        }
        if (deletePromptExpense) {
          setDeletePromptExpense(null);
          return true;
        }
        if (movingPromptExpense) {
          setMovingPromptExpense(null);
          return true;
        }
        return false;
      },
    }
  );

  useModalEscape(
    Boolean(deleteJobPrompt),
    () => {
      setDeleteJobPrompt(null);
      setBulkMoveTargetJobKey("");
      setBulkMoveSearch("");
      setAdminDeleteCrmOverride(false);
    },
    {
      isSaving: Boolean(isDeleting),
      priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    }
  );

  useModalEscape(Boolean(crmWarningPrompt), () => setCrmWarningPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const {
    data: commissionsData,
    setData: setCommissionsData,
    reload: reloadCommissions,
    getDealCommissionSummary,
    getDealAgreements,
  } = useClientCommissions({
    clientId: clientId || "",
    clientName: clientName || "",
    surface,
    isSeniorRestricted,
    enabled: Boolean(clientId && commissionsEnabled !== false),
  });

  const buildPortalCommissionDealTarget = (jobObj) => {
    const revNum = typeof jobObj?.revNum === "number" && !Number.isNaN(jobObj.revNum)
      ? jobObj.revNum
      : (parseMoney(jobObj?.revenue, thousandsSeparator) || 0);
    const dcNum = typeof jobObj?.costsNum === "number" && !Number.isNaN(jobObj.costsNum)
      ? jobObj.costsNum
      : (parseMoney(jobObj?.directCosts, thousandsSeparator) || 0);
    const rechNum = parseMoney(jobObj?.rechargedExpenses, thousandsSeparator) || 0;
    const isRet = String(jobObj?.projectRetainer || "").toLowerCase().includes("retainer") || Boolean(jobObj?.isVariableRetainerSeries);
    const likParsed = parseFloat(String(jobObj?.likelihood || "50").replace(/[%,\s]/g, "")) || 0;
    const likFraction = String(jobObj?.type || "").toLowerCase() === "confirmed" ? 1 : Math.max(0, Math.min(1, likParsed > 1 ? likParsed / 100 : likParsed));
    return {
      jobId: jobObj?.jobUuid || null,
      retainerSeriesId: jobObj?.retainerSeriesId || null,
      tabType: String(jobObj?.type || "").toLowerCase() === "pipeline" ? "pipeline" : "confirmed",
      isRetainer: isRet,
      isVariableRetainer: Boolean(jobObj?.isVariableRetainerSeries || jobObj?.isVariableRetainer),
      customerName: normalizeEditableClientName(jobObj?.client),
      jobName: jobObj?.seriesName || jobObj?.jobName || "",
      projectCode: jobObj?.projectCode || "",
      startDate: jobObj?.startDate || "",
      endDate: jobObj?.endDate || "",
      noEndDate: Boolean(jobObj?.noEndDate),
      ...copyPushedDateFields(jobObj),
      feeRevenue: revNum,
      rechargedExpenses: rechNum,
      directCosts: dcNum,
      externalCosts: parseMoney(jobObj?.externalCosts, thousandsSeparator) || 0,
      isJobCosting: Boolean(jobObj?.isJobCosting || data?.isJobCosting),
      likelihoodPct: likFraction,
    };
  };
  const [customModalHeading, setCustomModalHeading] = useState(null);
  const [assignModalType, setAssignModalType] = useState(null); // null | "invoice" | "directCost"
  const [viewingInvoiceDetails, setViewingInvoiceDetails] = useState(null);
  const [viewingExpenseDetails, setViewingExpenseDetails] = useState(null);
  const [prefetchedCatalogByType, setPrefetchedCatalogByType] = useState({ invoice: null, directCost: null });
  const [varItemMonthFilter, setVarItemMonthFilter] = useState("all");
  const [showVarMonthlyForecasts, setShowVarMonthlyForecasts] = useState(false);
  const { openNotes, openAllNotes, getEntitySummary, getParentSummary, getJobChildNotes } = usePulseNotes();
  const getJobExtraNoteText = useCallback(
    (j) => {
      if (!j) return "";
      const k = buildJobNoteKey(j);
      const s1 = getEntitySummary(k)?.latestSnippet || "";
      const s2 = getParentSummary(k)?.latestSnippet || "";
      return `${s1} ${s2}`.trim();
    },
    [getEntitySummary, getParentSummary]
  );

  const editingJobChildMatches = useMemo(() => {
    if (!editingJob) {
      return {
        invoiceMatched: new Map(),
        invoiceUnmatched: [],
        expenseMatched: new Map(),
        expenseUnmatched: [],
      };
    }
    const jobKey = buildJobNoteKey(editingJob);
    const childNotes = getJobChildNotes(jobKey);
    const invRes = matchJobChildNotes({
      job: editingJob,
      items: editingJob.invoices || [],
      itemType: "invoice",
      childNotes,
    });
    const expRes = matchJobChildNotes({
      job: editingJob,
      items: editingJob.directExpenses || [],
      itemType: "job_expense",
      childNotes,
    });
    return {
      invoiceMatched: invRes.matchedByIndex,
      invoiceUnmatched: invRes.unmatchedNotes,
      expenseMatched: expRes.matchedByIndex,
      expenseUnmatched: expRes.unmatchedNotes,
    };
  }, [editingJob, getJobChildNotes]);

  const hasAccounting = useMemo(() => {
    if (data?.hasAccountingIntegration !== undefined) return Boolean(data.hasAccountingIntegration);
    return hasActiveAccountingIntegration(data?.accountingTool);
  }, [data?.hasAccountingIntegration, data?.accountingTool]);

  const crmTool = data?.crmTool || "None";
  const crmDrives = data?.crmDrives || "NA";
  const crmFieldLocks = data?.crmFieldLocks || null;
  const crmOverridesByCode = data?.crmOverridesByCode || {};
  const crmDisplayName = useMemo(() => getCrmDisplayName(crmTool), [crmTool]);
  const canShowCrmSync = useMemo(() => {
    if (!hasActiveCrmIntegration(crmTool)) return false;
    const drives = String(crmDrives || "").trim().toLowerCase();
    return drives !== "" && drives !== "na" && drives !== "none";
  }, [crmTool, crmDrives]);

  const [crmSyncState, setCrmSyncState] = useState({
    running: false,
    runId: null,
    startedAt: null,
    stageMessage: "",
    feedback: null,
  });
  const [crmElapsedSec, setCrmElapsedSec] = useState(0);
  const onAfterCrmSyncRef = useRef(onAfterCrmSync || onRefresh);
  onAfterCrmSyncRef.current = onAfterCrmSync || onRefresh;
  const activeClientGenRef = useRef(0);
  useEffect(() => {
    activeClientGenRef.current += 1;
  }, [clientId, clientName]);

  // Check if a CRM sync is already running on mount or client switch
  useEffect(() => {
    setCrmSyncState({ running: false, runId: null, startedAt: null, stageMessage: "", feedback: null });
    setCrmElapsedSec(0);
    if (!canShowCrmSync || !clientId) return;

    let cancelled = false;
    fetch("/api/portal/sync-crm", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "status",
        clientId,
        clientName,
        crmTool,
      }),
    })
      .then((r) => r.json())
      .then((resData) => {
        if (cancelled || !resData?.success) return;
        if (resData.running) {
          setCrmSyncState({
            running: true,
            runId: resData.runId || null,
            startedAt: resData.startedAt || Date.now(),
            stageMessage: resData.stageMessage || `Syncing with ${crmDisplayName}…`,
            feedback: null,
          });
        }
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [canShowCrmSync, clientId, clientName, crmTool, crmDisplayName]);

  // Elapsed seconds counter while CRM sync is running
  useEffect(() => {
    if (!crmSyncState.running || !crmSyncState.startedAt) {
      setCrmElapsedSec(0);
      return;
    }
    const updateElapsed = () => {
      setCrmElapsedSec(Math.max(0, Math.floor((Date.now() - crmSyncState.startedAt) / 1000)));
    };
    updateElapsed();
    const id = setInterval(updateElapsed, 1000);
    return () => clearInterval(id);
  }, [crmSyncState.running, crmSyncState.startedAt]);

  // Poll live progress while CRM sync is active
  useEffect(() => {
    if (!crmSyncState.running || !clientId) return;
    let cancelled = false;

    const pollStatus = async () => {
      try {
        const res = await fetch("/api/portal/sync-crm", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "status",
            clientId,
            clientName,
            runId: crmSyncState.runId,
            crmTool,
          }),
        });
        const resData = await res.json().catch(() => null);
        if (cancelled || !resData?.success) return;

        if (resData.running) {
          setCrmSyncState((prev) => ({
            ...prev,
            runId: resData.runId || prev.runId,
            startedAt: resData.startedAt || prev.startedAt,
            stageMessage: resData.stageMessage || prev.stageMessage || `Syncing with ${crmDisplayName}…`,
          }));
        } else {
          const isErr = resData.status === "error" || Boolean(resData.error);
          setCrmSyncState({
            running: false,
            runId: null,
            startedAt: null,
            stageMessage: "",
            feedback: isErr
              ? { type: "error", text: isSysAdmin ? (resData.error || `Could not complete ${crmDisplayName} sync.`) : sanitizeSpreadsheetTerms(resData.error || `Could not complete ${crmDisplayName} sync.`) }
              : { type: "success", text: isSysAdmin ? (resData.summaryMessage || `Synced with ${crmDisplayName}`) : sanitizeSpreadsheetTerms(resData.summaryMessage || `Synced with ${crmDisplayName}`) },
          });
          if (!isErr && onAfterCrmSyncRef.current) {
            onAfterCrmSyncRef.current();
          }
        }
      } catch {
        // Keep polling on transient network blip
      }
    };

    const intervalId = setInterval(pollStatus, 2000);
    return () => {
      cancelled = true;
      clearInterval(intervalId);
    };
  }, [crmSyncState.running, crmSyncState.runId, clientId, clientName, crmTool, crmDisplayName, isSysAdmin]);

  // Auto-clear non-error sync feedback after 4 seconds
  useEffect(() => {
    if (!crmSyncState.feedback || crmSyncState.feedback.type === "error") return;
    const t = setTimeout(() => {
      setCrmSyncState((prev) => (prev.feedback?.type === "error" ? prev : { ...prev, feedback: null }));
    }, 4000);
    return () => clearTimeout(t);
  }, [crmSyncState.feedback]);

  const handleStartCrmSync = async () => {
    if (isReadOnly || !canShowCrmSync || crmSyncState.running || !clientId) return;
    const reqGen = activeClientGenRef.current;
    setCrmSyncState({
      running: true,
      runId: null,
      startedAt: Date.now(),
      stageMessage: `Connecting to ${crmDisplayName}…`,
      feedback: null,
    });
    try {
      const res = await fetch("/api/portal/sync-crm", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "start",
          clientId,
          clientName,
          crmTool,
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (activeClientGenRef.current !== reqGen) return;
      if (!res.ok || !resData.success) {
        throw new Error(resData.error || `Could not start ${crmDisplayName} sync.`);
      }
      if (resData.onCooldown) {
        setCrmSyncState({
          running: false,
          runId: null,
          startedAt: null,
          stageMessage: "",
          feedback: { type: "info", text: isSysAdmin ? (resData.message || `Synced with ${crmDisplayName} moments ago.`) : sanitizeSpreadsheetTerms(resData.message || `Synced with ${crmDisplayName} moments ago.`) },
        });
        if (onAfterCrmSyncRef.current) onAfterCrmSyncRef.current();
        return;
      }
      if (resData.running) {
        setCrmSyncState({
          running: true,
          runId: resData.runId || null,
          startedAt: resData.startedAt || Date.now(),
          stageMessage: resData.stageMessage || `Syncing with ${crmDisplayName}…`,
          feedback: null,
        });
      }
    } catch (err) {
      if (activeClientGenRef.current !== reqGen) return;
      const msg = err.message || `Could not start ${crmDisplayName} sync.`;
      setCrmSyncState({
        running: false,
        runId: null,
        startedAt: null,
        stageMessage: "",
        feedback: { type: "error", text: isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg) },
      });
    }
  };
  const isEditingCrmDeal = useMemo(() => isCrmDeal(editingJob, crmTool, crmDrives), [editingJob, crmTool, crmDrives]);
  const isEditingCrmPipelineDeal = useMemo(() => {
    return isEditingCrmDeal && String(editingJob?.type || editingJob?.tabName || "").toLowerCase() === "pipeline";
  }, [isEditingCrmDeal, editingJob?.type, editingJob?.tabName]);
  const crmLockedTooltip = isEditingCrmDeal ? "Locked - syncing with CRM data" : undefined;

  const isPersistedEditingJob = Boolean(editingJob?.jobUuid || editingJob?.rowNumber);

  const existingVarConvertEligibility = useMemo(() => {
    if (!isPersistedEditingJob || editingJob?.isVariableRetainerSeries || editingJob?.originalIsVariableRetainer) {
      return null;
    }
    return evaluateVariableRetainerConversionEligibility({
      isVariableRetainer: false,
      isVariableRetainerSeries: false,
      isPipeline: String(editingJob.originalType || editingJob.type || "").toLowerCase() === "pipeline",
      isReadOnly,
      isCrmDeal: Boolean(isEditingCrmDeal || isEditingCrmPipelineDeal),
      copiedToConf: Boolean(editingJob.originalCopiedToConf),
      hasExternalSheetLinks: Boolean(
        editingJob.externalSheetLinks?.revenue?.linked || editingJob.externalSheetLinks?.directCosts?.linked
      ),
      invoices: editingJob.invoices || [],
      expenses: editingJob.directExpenses || [],
      isAdmin: isSysAdmin,
    });
  }, [editingJob, isPersistedEditingJob, isReadOnly, isEditingCrmDeal, isEditingCrmPipelineDeal, isSysAdmin]);

  const isConvertingExistingToVar = Boolean(
    isPersistedEditingJob &&
    !editingJob?.isVariableRetainerSeries &&
    !editingJob?.originalIsVariableRetainer &&
    String(editingJob?.projectRetainer || "").toLowerCase() === "retainer" &&
    editingJob?.isVariableRetainer
  );
  const isEditFieldLocked = (fieldKey) => {
    if (isReadOnly) return true;
    if (canOverrideCrm && isCrmModalUnlocked) {
      if (fieldKey === "projectCode") return !isSysAdmin;
      return false;
    }
    if (fieldKey === "projectCode" || fieldKey === "status") return isEditingCrmDeal;
    return isCrmJobFieldLocked(editingJob, fieldKey, {
      crmTool,
      crmDrives,
      crmFieldLocks,
    });
  };
  const getFieldLockTitle = (fieldKey) => {
    if (canOverrideCrm && isCrmModalUnlocked) {
      if (fieldKey === "projectCode" && !isSysAdmin) {
        return `Synced with ${crmDisplayName} — Project code cannot be changed here`;
      }
      return undefined;
    }
    if (fieldKey === "projectCode" || fieldKey === "status") {
      return isEditingCrmDeal && !isReadOnly ? `Synced with ${crmDisplayName}` : undefined;
    }
    return isEditFieldLocked(fieldKey) && !isReadOnly ? `Synced with ${crmDisplayName}` : undefined;
  };
  const getFieldInputStyle = (fieldKey, isSelect = false) => {
    const locked = fieldKey ? isEditFieldLocked(fieldKey) : isEditingCrmDeal;
    return {
      ...formInputStyle,
      cursor: locked ? "not-allowed" : (isSelect ? "pointer" : "text"),
      backgroundColor: locked ? "#f8fafc" : "#ffffff",
      opacity: locked ? 0.85 : 1,
    };
  };
  const editingJobCodeNorm = normalizeOverrideProjectCode(editingJob?.projectCode || "");
  const editingJobOverride = (isEditingCrmDeal && editingJobCodeNorm && crmOverridesByCode?.[editingJobCodeNorm]) || null;

  const candidateTargetJobs = useMemo(() => {
    const currentKey = editingJob?.id !== undefined ? editingJob.id : editingJob?.rowNumber;
    const currentName = String(editingJob?.jobName || "").trim().toLowerCase();
    const sourceTab = editingJob?.type || "Confirmed";
    const parsedSearch = compileSearchQuery(moveJobSearch);
    const allJobsList = Array.isArray(data?.jobs?.all)
      ? data.jobs.all
      : (Array.isArray(data?.jobs) ? data.jobs : []);
    return allJobsList.filter((j) => {
      if ((j?.type || "Confirmed") !== sourceTab) return false;
      const jKey = j.id !== undefined ? j.id : j.rowNumber;
      if (jKey && currentKey && jKey === currentKey) return false;
      if (String(j.jobName || "").trim().toLowerCase() === currentName) return false;
      if (parsedSearch.isEmpty) return true;
      return matchesCompiledSearchQuery([j.jobName, j.client, j.projectCode], parsedSearch);
    });
  }, [data?.jobs, editingJob, moveJobSearch]);

  const handleMoveInvoiceToTarget = async (targetJob, promptInfo) => {
    setIsMovingInvoice(true);
    setSaveError(null);
    let targetSaved = false;
    try {
      const inv = promptInfo.inv;
      const isSyncedReal = Boolean(
        hasAccounting &&
        inv?.ref &&
        !isPlaceholderInvoice(inv.ref, inv.status) &&
        editingJob?.type !== "Pipeline" &&
        targetJob?.type !== "Pipeline"
      );
      if (isSyncedReal) {
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            action: "move",
            itemType: "invoice",
            itemKey: inv.ref,
            sourceJob: {
              jobUuid: editingJob.jobUuid || null,
              rowNum: editingJob.rowNumber || null,
              client: normalizeEditableClientName(editingJob.client),
              jobName: editingJob.jobName || "",
              invoiceUuid: inv.invoiceUuid || null,
            },
            targetJob: {
              jobUuid: targetJob.jobUuid || null,
              rowNum: targetJob.rowNumber,
              client: normalizeEditableClientName(targetJob.client),
              jobName: targetJob.jobName || "",
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to move invoice to target job");
        }
        targetSaved = true;
        const cleanRefUpper = String(inv.ref || "").trim().replace(/^#/, "").toUpperCase();
        const removeSet = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
        const updatedInvoices = (editingJob?.invoices || []).filter((cur, i) => {
          if (removeSet.has(i)) return false;
          if (promptInfo.isComposite && cleanRefUpper) {
            return String(cur?.ref || "").trim().replace(/^#/, "").toUpperCase() !== cleanRefUpper;
          }
          return true;
        });
        syncEditingJobBaselineRef.current = true;
        setEditingJob((prev) => (prev ? { ...prev, invoices: updatedInvoices } : prev));
        setMovingPromptInvoice(null);
        if (onRefresh) onRefresh();
        return;
      }

      if (editingJob?.jobUuid && targetJob?.jobUuid) {
        const srcTabName = String(editingJob?.type || "Confirmed");
        const slotNumber = Number(inv.slotNumber || inv.num || (promptInfo.idx ?? 0) + 1);
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            action: "move_slot",
            itemType: "invoice",
            tabName: srcTabName,
            sourceJob: {
              jobUuid: editingJob.jobUuid,
              rowNumber: inv.monthRowNumber || editingJob.rowNumber,
              client: normalizeEditableClientName(editingJob.client),
              jobName: editingJob.jobName || "",
            },
            targetJob: {
              jobUuid: targetJob.jobUuid,
              rowNumber: targetJob.rowNumber,
              lastRowNumber: targetJob.lastRowNumber || targetJob.rowNumber,
              client: normalizeEditableClientName(targetJob.client),
              jobName: targetJob.jobName || "",
            },
            invoice: {
              ...inv,
              invoiceUuid: inv.invoiceUuid || null,
              rowNumber: inv.monthRowNumber || editingJob.rowNumber,
              slotNumber,
            },
            moveAllSiblingTranches: Boolean(promptInfo.isComposite),
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to move invoice to target job");
        }
        targetSaved = true;
        const cleanRefUpper = String(inv.ref || "").trim().replace(/^#/, "").toUpperCase();
        const removeSet = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
        const updatedInvoices = (editingJob?.invoices || []).filter((cur, i) => {
          if (removeSet.has(i)) return false;
          if (promptInfo.isComposite && cleanRefUpper) {
            return String(cur?.ref || "").trim().replace(/^#/, "").toUpperCase() !== cleanRefUpper;
          }
          return true;
        });
        syncEditingJobBaselineRef.current = true;
        setEditingJob((prev) => (prev ? { ...prev, invoices: updatedInvoices } : prev));
        setMovingPromptInvoice(null);
        if (onRefresh) onRefresh();
        return;
      }

      const targetInvoices = Array.isArray(targetJob.invoices) ? [...targetJob.invoices] : [];
      targetInvoices.push({
        amount: inv.amount || "",
        ofWhichRechgd: inv.ofWhichRechgd || "",
        costMonth: inv.costMonth || "",
        ref: inv.ref || "",
        sendDate: inv.sendDate || "",
        days: inv.days || "30",
        status: inv.status || "",
      });

      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          job: {
            ...targetJob,
            invoices: targetInvoices,
          },
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to move invoice to target job");
      }
      targetSaved = true;

      const previousInvoices = editingJob?.invoices || [];
      const cleanRefUpperFb = String(inv.ref || "").trim().replace(/^#/, "").toUpperCase();
      const removeSetFb = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
      const updatedInvoices = previousInvoices.filter((cur, i) => {
        if (removeSetFb.has(i)) return false;
        if (promptInfo.isComposite && cleanRefUpperFb) {
          return String(cur?.ref || "").trim().replace(/^#/, "").toUpperCase() !== cleanRefUpperFb;
        }
        return true;
      });
      syncEditingJobBaselineRef.current = true;
      setEditingJob((prev) => (prev ? { ...prev, invoices: updatedInvoices } : prev));

      if (editingJob?.jobUuid || editingJob?.rowNumber) {
        const removeRes = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: {
              ...editingJob,
              invoices: updatedInvoices,
            },
          }),
        });
        const removeData = await removeRes.json().catch(() => ({}));
        if (!removeRes.ok || !removeData?.success) {
          setEditingJob((prev) => (prev ? { ...prev, invoices: previousInvoices } : prev));
          throw new Error(
            removeData?.error ||
              "Invoice was added to the target job, but could not be removed from this job. Please refresh and verify both jobs to avoid duplication."
          );
        }
      }

      setMovingPromptInvoice(null);
      if (onRefresh) onRefresh();
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to move invoice");
      setSaveError(cleanMsg);
      alert("Error moving invoice: " + cleanMsg);
      if (targetSaved && onRefresh) onRefresh();
    } finally {
      setIsMovingInvoice(false);
    }
  };

  const handleUnassignExpense = async (promptInfo) => {
    const exp = promptInfo?.exp;
    if (!exp || isMovingExpense) return;
    const isSyncedReal = Boolean(hasAccounting && exp.appId && !isPlaceholderExpense(exp.appId, exp.desc, exp.status));
    if (!isSyncedReal) {
      if (promptInfo.isComposite && Array.isArray(promptInfo.slotIndices)) {
        const idxSet = new Set(promptInfo.slotIndices);
        setEditingJob((prev) =>
          prev
            ? {
                ...prev,
                directExpenses: (prev.directExpenses || []).filter((_, i) => !idxSet.has(i)),
              }
            : prev
        );
      } else {
        removeExpense(promptInfo.idx);
      }
      setDeletePromptExpense(null);
      return;
    }

    setIsMovingExpense(true);
    setSaveError(null);
    try {
      const res = await fetch("/api/portal/assign-job-items", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          action: "batch_assign",
          itemType: "directCost",
          targetJob: {
            jobUuid: editingJob?.jobUuid || null,
            rowNum: exp.monthRowNumber || editingJob?.rowNumber,
            client: editingJob?.client || "",
            jobName: editingJob?.jobName || "",
          },
          assignItems: [],
          unassignKeys: [exp.appId],
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to unassign direct cost from this job");
      }
      const cleanAppId = String(exp.appId || "").trim().toUpperCase();
      const updatedExpenses = (editingJob?.directExpenses || []).filter((cur, i) => {
        if (cleanAppId) {
          return String(cur?.appId || "").trim().toUpperCase() !== cleanAppId;
        }
        return i !== promptInfo.idx;
      });
      syncEditingJobBaselineRef.current = true;
      setEditingJob((prev) => (prev ? { ...prev, directExpenses: updatedExpenses } : prev));
      setDeletePromptExpense(null);
      if (onRefresh) onRefresh();
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to unassign direct cost");
      setSaveError(cleanMsg);
    } finally {
      setIsMovingExpense(false);
    }
  };

  const handleMoveExpenseToTarget = async (targetJob, promptInfo) => {
    setIsMovingExpense(true);
    setSaveError(null);
    let movedOk = false;
    try {
      const exp = promptInfo.exp;
      const isSyncedReal = Boolean(
        hasAccounting &&
        exp?.appId &&
        !isPlaceholderExpense(exp.appId, exp.desc, exp.status) &&
        editingJob?.type !== "Pipeline" &&
        targetJob?.type !== "Pipeline"
      );
      if (isSyncedReal) {
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            action: "move",
            itemType: "directCost",
            itemKey: exp.appId,
            sourceJob: {
              jobUuid: editingJob?.jobUuid || editingJob?.id || null,
              tabName: editingJob?.type || "Confirmed",
              rowNum: editingJob?.rowNumber || null,
            },
            targetJob: {
              jobUuid: targetJob.jobUuid || null,
              rowNum: targetJob.rowNumber,
              client: normalizeEditableClientName(targetJob.client),
              jobName: targetJob.jobName || "",
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to move direct cost to target job");
        }
        movedOk = true;
      } else if (editingJob?.jobUuid || editingJob?.rowNumber) {
        const srcTabName = String(editingJob?.type || "Confirmed");
        const slotNumber = Number(exp.slotNumber || exp.num || (promptInfo.idx ?? 0) + 1);
        const res = await fetch("/api/portal/assign-job-items", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            action: "move_slot",
            itemType: "directCost",
            tabName: srcTabName,
            sourceJob: {
              jobUuid: editingJob.jobUuid || null,
              rowNumber: exp.monthRowNumber || editingJob.rowNumber,
              client: normalizeEditableClientName(editingJob.client),
              jobName: editingJob.jobName || "",
            },
            targetJob: {
              jobUuid: targetJob.jobUuid || null,
              rowNumber: targetJob.rowNumber,
              lastRowNumber: targetJob.lastRowNumber || targetJob.rowNumber,
              client: normalizeEditableClientName(targetJob.client),
              jobName: targetJob.jobName || "",
            },
            expense: {
              ...exp,
              rowNumber: exp.monthRowNumber || editingJob.rowNumber,
              slotNumber,
            },
            moveAllSiblingTranches: Boolean(promptInfo.isComposite),
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to move direct cost to target job");
        }
        movedOk = true;
      } else {
        const targetExpenses = Array.isArray(targetJob.directExpenses) ? [...targetJob.directExpenses] : [];
        targetExpenses.push({
          desc: exp.desc || "",
          amount: exp.amount || "",
          vat: exp.vat || "Yes",
          recDate: exp.recDate || "",
          days: exp.days || "30",
          status: exp.status || "",
        });
        const res = await fetch("/api/portal/save-job", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            job: {
              ...targetJob,
              directExpenses: targetExpenses,
            },
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to move direct cost to target job");
        }
        movedOk = true;
      }

      const idxSet = new Set(Array.isArray(promptInfo.slotIndices) ? promptInfo.slotIndices : [promptInfo.idx]);
      const cleanAppId = String(exp?.appId || "").trim().toUpperCase();
      const updatedExpenses = (editingJob?.directExpenses || []).filter((cur, i) => {
        if (cleanAppId && !isPlaceholderExpense(cur?.appId, cur?.desc, cur?.status)) {
          return String(cur?.appId || "").trim().toUpperCase() !== cleanAppId;
        }
        return !idxSet.has(i);
      });
      syncEditingJobBaselineRef.current = true;
      setEditingJob((prev) => (prev ? { ...prev, directExpenses: updatedExpenses } : prev));
      setMovingPromptExpense(null);
      if (onRefresh) onRefresh();
    } catch (err) {
      const cleanMsg = sanitizeSpreadsheetTerms(err?.message || "Failed to move direct cost");
      setSaveError(cleanMsg);
      alert("Error moving direct cost: " + cleanMsg);
      if (movedOk && onRefresh) onRefresh();
    } finally {
      setIsMovingExpense(false);
    }
  };

  // Clear optimistic jobs when fresh server data arrives and sync open retainer items after lifecycle mutation
  useEffect(() => {
    setOptimisticJobs({});
    if (!editingJob?._pendingLifecycleItemSync || !editingJob?.jobUuid) return;
    const pool = Array.isArray(data?.jobs?.all)
      ? data.jobs.all
      : [...(data?.jobs?.confirmed || []), ...(data?.jobs?.pipeline || [])];
    const fresh = pool.find((j) => j?.jobUuid === editingJob.jobUuid);
    if (!fresh) return;
    const nextInvs = Array.isArray(fresh.invoices)
      ? fresh.invoices.map((inv, i) => ({ ...inv, num: i + 1, amount: normalizeAmount(inv.amount), ofWhichRechgd: normalizeAmount(inv.ofWhichRechgd), costMonth: inv.costMonth || "", status: inv.status || "" }))
      : editingJob.invoices;
    const nextExps = Array.isArray(fresh.directExpenses)
      ? fresh.directExpenses.map((exp, i) => ({ ...exp, num: i + 1, amount: normalizeAmount(exp.amount), status: exp.status || "" }))
      : editingJob.directExpenses;
    if (!hasEditingJobChanges()) syncEditingJobBaselineRef.current = true;
    setEditingJob((prev) =>
      prev && prev.jobUuid === fresh.jobUuid
        ? {
            ...prev,
            _pendingLifecycleItemSync: false,
            invoices: nextInvs,
            directExpenses: nextExps,
            ...(fresh.retainerLifecycle ? { retainerLifecycle: fresh.retainerLifecycle } : {}),
          }
        : prev
    );
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data?.jobs]);

  const editClient = editingJob?.client || "";
  const editJobName = editingJob?.jobName || "";
  const editProjectCode = editingJob?.projectCode || "";
  const editProjectRetainer = editingJob?.projectRetainer || "";
  const editIsVariableRetainerSeries = Boolean(editingJob?.isVariableRetainerSeries);
  const editStartDate = editingJob?.startDate || "";
  const editEndDate = editingJob?.endDate || "";
  const editRowNumber = editingJob?.rowNumber;
  const editJobUuid = editingJob?.jobUuid;
  const editType = editingJob?.type;

  // Background-prefetch accounting catalogs when an existing Confirmed job opens
  useEffect(() => {
    setPrefetchedCatalogByType({ invoice: null, directCost: null });
    if (
      (!editJobUuid && !editRowNumber) ||
      editType !== "Confirmed" ||
      !hasAccounting ||
      !canAssignAccounting ||
      isReadOnly ||
      !clientId
    ) {
      return;
    }
    let cancelled = false;
    const targetPayload = {
      client: editClient,
      jobName: editJobName,
      projectCode: editProjectCode,
      isRetainer: Boolean(String(editProjectRetainer).toLowerCase().includes("retainer") && !editIsVariableRetainerSeries),
      startDate: editStartDate,
      endDate: editEndDate,
      ...(editJobUuid ? { jobUuid: editJobUuid } : {}),
      rowNum: editRowNumber,
    };
    ["invoice", "directCost"].forEach((t) => {
      fetch("/api/portal/accounting-catalog", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "get",
          clientId,
          clientName,
          itemType: t,
          lookbackMonths: 3,
          targetJob: targetPayload,
        }),
      })
        .then((r) => r.json())
        .then((res) => {
          if (!cancelled && res?.success) {
            setPrefetchedCatalogByType((prev) => ({ ...prev, [t]: res }));
          }
        })
        .catch(() => {});
    });
    return () => {
      cancelled = true;
    };
  }, [editRowNumber, editJobUuid, editType, editJobName, editClient, editProjectCode, editProjectRetainer, editIsVariableRetainerSeries, editStartDate, editEndDate, hasAccounting, canAssignAccounting, isReadOnly, clientId, clientName]);

  const parseDate = (dateVal) => {
    if (!dateVal) return null;
    if (dateVal instanceof Date) return isNaN(dateVal.getTime()) ? null : dateVal;
    const ts = parsePortalDateToTs(dateVal);
    return ts === null ? null : new Date(ts);
  };

  const formatDateDMmmYy = (dateVal) => {
    if (isNoEndDateSentinel(dateVal)) return "No end date";
    const d = parseDate(dateVal);
    if (!d) return dateVal ? String(dateVal) : "—";
    if (isNoEndDateSentinel(d)) return "No end date";
    const day = d.getDate();
    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mmm = monthNames[d.getMonth()];
    const yy = String(d.getFullYear()).slice(-2);
    return `${day}-${mmm}-${yy}`;
  };

  const jobsData = data?.jobs;
  const [showZeroPercentJobs, setShowZeroPercentJobs] = useState(false);
  const [showCompletedJobs, setShowCompletedJobs] = useState(false);
  const [onlyLeftToInvoice, setOnlyLeftToInvoice] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const rawSymbol =
    (propCurrencySymbol && propCurrencySymbol !== "£" ? propCurrencySymbol : null) ||
    data?.currencySymbol ||
    data?.clientInfo?.currencySymbol ||
    propCurrencySymbol ||
    "£";
  const currencySymbol =
    rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;
  const thousandsSeparator =
    (propThousandsSeparator && propThousandsSeparator !== "," ? propThousandsSeparator : null) ||
    data?.thousandsSeparator ||
    data?.clientInfo?.thousandsSeparator ||
    propThousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  const isZeroPercentPipelineJob = (j) => {
    if (!j || j.type !== "Pipeline") return false;
    const lik = typeof j.likelihoodNum === "number" && !isNaN(j.likelihoodNum)
      ? j.likelihoodNum
      : (parseFloat(String(j.likelihood || "").replace("%", "")) || 0);
    return Math.abs(lik) < 0.001;
  };

  const allGroupedJobs = useMemo(() => {
    if (!jobsData?.all) return null;
    const hasOptimistic = Object.keys(optimisticJobs).length > 0;
    let baseList = jobsData.all;
    if (hasOptimistic) {
      const seenKeys = new Set();
      baseList = jobsData.all
        .map((j) => {
          const key = j.id !== undefined ? j.id : (j.jobUuid !== undefined && j.jobUuid !== null ? j.jobUuid : (j.parentId !== undefined ? j.parentId : j.rowNumber));
          if (key !== undefined) seenKeys.add(String(key));
          const opt = key !== undefined ? optimisticJobs[key] : null;
          if (opt?._deletedOptimistic) {
            const sameIdentity = !opt._deletedJobName || (
              normalizeEditableClientName(j.client).toLowerCase() === opt._deletedClient &&
              String(j.jobName || "").trim().toLowerCase() === opt._deletedJobName
            );
            if (sameIdentity) return null;
            return j;
          }
          return opt ? { ...j, ...opt } : j;
        })
        .filter(Boolean);
      for (const [optKey, optJob] of Object.entries(optimisticJobs)) {
        if (optJob && !optJob._deletedOptimistic && !seenKeys.has(String(optKey))) {
          baseList.push(optJob);
        }
      }
    }

    const grouped = [];
    const varSeriesOrder = [];
    const varSeriesMap = Object.create(null);
    for (const j of baseList) {
      if (j.type === "Confirmed" && j.isVariableRetainer) {
        const meta = j.varRetainerMeta || {};
        const clientStr = String(j.client || "").trim();
        const rawName = String(j.jobName || "").trim();
        const seriesName = meta.seriesName || rawName.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
        const k = `${clientStr.toLowerCase()}||${seriesName.toLowerCase()}`;
        if (!varSeriesMap[k]) {
          varSeriesMap[k] = [];
          varSeriesOrder.push(k);
        }
        varSeriesMap[k].push(j);
      } else {
        grouped.push(j);
      }
    }

    for (const k of varSeriesOrder) {
      const mList = varSeriesMap[k];
      mList.sort((a, b) => (parsePortalDateToTs(a.startDate) || 0) - (parsePortalDateToTs(b.startDate) || 0));
      const firstM = mList[0];
      const lastM = mList[mList.length - 1];
      const mWithConf = mList.find((m) => String(m.dateConfirmed || "").trim() !== "") || firstM;
      const earliestMetaMonth = [...mList].sort((a, b) => {
        const tsA = a.addedAt ? Date.parse(a.addedAt) : NaN;
        const tsB = b.addedAt ? Date.parse(b.addedAt) : NaN;
        if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) return tsA - tsB;
        if (Number.isFinite(tsA) && !Number.isFinite(tsB)) return -1;
        if (!Number.isFinite(tsA) && Number.isFinite(tsB)) return 1;
        return (a.rowNumber || 0) - (b.rowNumber || 0);
      })[0] || firstM;
      const meta = lastM.varRetainerMeta || firstM.varRetainerMeta || {};
      const seriesName = meta.seriesName || String(firstM.jobName || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
      const baseRevNum = Number(meta.baseRev ?? firstM.revNum ?? parseMoney(firstM.revenue, thousandsSeparator)) || 0;
      const baseDcNum = Number(meta.baseDC ?? firstM.costsNum ?? parseMoney(firstM.directCosts, thousandsSeparator)) || 0;
      const seriesEndDate = meta.noEndDate ? NO_END_DATE_SHEET_VALUE : (meta.endDate || lastM.endDate || "");
      const seriesToken = mList.find((m) => m.retainerSeriesId)?.retainerSeriesId || firstM.retainerSeriesId || firstM.jobUuid || firstM.rowNumber || `${firstM.client || ""}_${seriesName}`;
      grouped.push({
        ...firstM,
        id: `varret_${seriesToken}`,
        jobUuid: firstM.jobUuid || null,
        retainerSeriesId: mList.find((m) => m.retainerSeriesId)?.retainerSeriesId || firstM.retainerSeriesId || null,
        client: firstM.client,
        jobName: seriesName,
        seriesName,
        dateConfirmed: mWithConf?.dateConfirmed || "",
        ...(earliestMetaMonth?.addedAt ? { addedAt: earliestMetaMonth.addedAt } : {}),
        ...(earliestMetaMonth?.addedSource ? { addedSource: earliestMetaMonth.addedSource } : {}),
        ...(earliestMetaMonth?.createdAt ? { createdAt: earliestMetaMonth.createdAt } : {}),
        projectRetainer: "Retainer",
        revenue: formatMoney(baseRevNum, 2, currencySymbol, thousandsSeparator),
        directCosts: formatMoney(baseDcNum, 2, currencySymbol, thousandsSeparator),
        revNum: baseRevNum,
        costsNum: baseDcNum,
        baseRevenue: baseRevNum,
        baseDirectCosts: baseDcNum,
        sendDay: meta.sendDay || 28,
        startDate: firstM.startDate || "",
        endDate: seriesEndDate,
        noEndDate: Boolean(meta.noEndDate),
        isVariableRetainer: true,
        isVariableRetainerSeries: true,
        varRetainerMeta: meta,
        varSeriesMonths: mList,
      });
    }

    return grouped;
  }, [jobsData, optimisticJobs, currencySymbol, thousandsSeparator]);

  const baseVisibleJobs = useMemo(() => {
    if (!allGroupedJobs) return null;
    return showZeroPercentJobs ? allGroupedJobs : allGroupedJobs.filter((j) => !isZeroPercentPipelineJob(j));
  }, [allGroupedJobs, showZeroPercentJobs]);

  const todayYmd = useMemo(() => data?.todayYmd || getTodayLocalIsoDate(), [data?.todayYmd]);
  const { fyStartYmd, fyEndYmd } = useMemo(() => {
    if (data?.fyStartYmd && data?.fyEndYmd) {
      return { fyStartYmd: data.fyStartYmd, fyEndYmd: data.fyEndYmd };
    }
    const curYear = data?.outgoings?.currentYear || 1;
    const rawFyStart = data?.fyStartDate || data?.outgoings?.fyStartYms?.[curYear] || data?.outgoings?.fyStartYms?.[1] || "";
    return computeCurrentFyBounds(rawFyStart, todayYmd);
  }, [data?.fyStartYmd, data?.fyEndYmd, data?.fyStartDate, data?.outgoings, todayYmd]);

  const windowBounds = useMemo(
    () =>
      resolveDateWindowBounds({
        period: periodPreset,
        from: customFrom,
        to: customTo,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
      }),
    [periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd]
  );

  const completionByJob = useMemo(() => {
    const map = new Map();
    for (const j of allGroupedJobs || []) {
      if (!j) continue;
      map.set(j, evaluatePortalJobCompletion(j, { todayYmd, thousandsSeparator }));
    }
    return map;
  }, [allGroupedJobs, todayYmd, thousandsSeparator]);

  const retainerMetaByJob = useMemo(() => {
    const map = new Map();
    if (!Array.isArray(allGroupedJobs) || allGroupedJobs.length === 0) return map;
    let todayDateObj = new Date();
    if (todayYmd && /^\d{4}-\d{2}-\d{2}/.test(String(todayYmd))) {
      const [yy, mm, dd] = String(todayYmd).slice(0, 10).split("-").map(Number);
      todayDateObj = new Date(yy, (mm || 1) - 1, dd || 1);
    }
    const confirmedRetainers = [];
    const pipelineJobs = [];
    for (const j of allGroupedJobs) {
      if (!j) continue;
      if (j.type === "Confirmed" && isJobRetainerRecord(j)) {
        confirmedRetainers.push(j);
      } else if (j.type === "Pipeline") {
        pipelineJobs.push(j);
      }
    }
    const renewalsByKey = matchRetainerRenewals(confirmedRetainers, pipelineJobs);
    for (const j of allGroupedJobs) {
      if (!j || !isJobRetainerRecord(j)) continue;
      const isVar = Boolean(j.isVariableRetainer || j.isVariableRetainerSeries);
      const isConf = j.type === "Confirmed";
      map.set(j, {
        cadence: detectRetainerCadence(j),
        statusInfo: evaluateRetainerStatus(j, todayDateObj),
        billing: isConf && !isVar ? computeRetainerBillingHealth(j, todayDateObj) : null,
        renewal: isConf ? (renewalsByKey.get(getRetainerKey(j)) || null) : null,
        varRates: isVar ? resolvePortalVariableRetainerDisplayRates(j, todayYmd) : null,
      });
    }
    return map;
  }, [allGroupedJobs, todayYmd]);

  const hiddenCompletedCount = useMemo(() => {
    if (!baseVisibleJobs || showCompletedJobs) return 0;
    let count = 0;
    for (const j of baseVisibleJobs) {
      if (!j || !completionByJob.get(j)?.isCompleted) continue;
      if (
        matchesJobActiveInPeriod(j, {
          period: periodPreset,
          from: customFrom,
          to: customTo,
          fyStartYmd,
          fyEndYmd,
          todayYmd,
          hasLeftToInvoice: false,
        })
      ) {
        count++;
      }
    }
    return count;
  }, [baseVisibleJobs, showCompletedJobs, completionByJob, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd]);

  const jobsKpis = useMemo(
    () =>
      computePortalJobsKpis(baseVisibleJobs || [], {
        period: periodPreset,
        from: customFrom,
        to: customTo,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
        thousandsSeparator,
      }),
    [baseVisibleJobs, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd, thousandsSeparator]
  );

  const isJobStalePipeline = useCallback(
    (j) => {
      if (!j || j.type !== "Pipeline") return false;
      if (j.copied || isZeroPercentPipelineJob(j)) return false;
      const sYmd = toInputDateFormat(j.startDate);
      const eYmd = isNoEndDateSentinel(j.endDate) ? "" : toInputDateFormat(j.endDate);
      return Boolean((sYmd && sYmd < todayYmd) || (eYmd && eYmd < todayYmd));
    },
    [todayYmd]
  );

  const evaluateJobFilterStatus = useCallback(
    (j) => {
      if (!j) {
        return {
          passesAll: false,
          reasons: [],
          isZeroPct: false,
          isCompleted: false,
          isRet: false,
          isStalePipe: false,
          hasLeftToInvoice: false,
          matchesStatus: false,
          matchesType: false,
          matchesLeft: false,
          matchesPeriod: false,
        };
      }
      const isZeroPct = isZeroPercentPipelineJob(j);
      const isStalePipe = isJobStalePipeline(j);
      const comp = completionByJob.get(j);
      const isCompleted = Boolean(comp?.isCompleted);
      const isRet = isJobRetainerRecord(j);
      const hasLeftToInvoice = Boolean(j.type === "Confirmed" && (comp?.leftToInvoice || 0) > 0.01);
      const matchesStatus =
        filterType === "all" ||
        (filterType === "confirmed" && j.type === "Confirmed") ||
        (filterType === "pipeline" && j.type === "Pipeline") ||
        (filterType === "stale_pipeline" && isStalePipe);
      const matchesType =
        jobTypeFilter === "all" ||
        (jobTypeFilter === "project" && !isRet) ||
        (jobTypeFilter === "retainer" && isRet);
      const retMeta = isRet ? retainerMetaByJob.get(j) : null;
      let matchesRetainerSub = true;
      if (jobTypeFilter === "retainer" && retainerSubFilter !== "all") {
        if (!isRet) {
          matchesRetainerSub = false;
        } else if (retainerSubFilter === "fixed") {
          matchesRetainerSub = !j.isVariableRetainer && !j.isVariableRetainerSeries;
        } else if (retainerSubFilter === "variable") {
          matchesRetainerSub = Boolean(j.isVariableRetainer || j.isVariableRetainerSeries);
        } else if (retainerSubFilter === "no_end_date") {
          matchesRetainerSub = Boolean(retMeta?.statusInfo?.isNoEndDate);
        } else if (retainerSubFilter === "ending_soon") {
          matchesRetainerSub = Boolean(retMeta?.statusInfo?.isEndingSoon);
        } else if (retainerSubFilter === "no_renewal") {
          matchesRetainerSub = j.type === "Confirmed" && retMeta?.renewal?.status === "missing";
        } else if (retainerSubFilter === "needs_attention") {
          matchesRetainerSub = Boolean(retMeta?.billing?.needsAttention);
        }
      }
      const matchesLeft = !onlyLeftToInvoice || hasLeftToInvoice;
      const matchesPeriod =
        filterType === "stale_pipeline"
          ? true
          : matchesJobActiveInPeriod(j, {
              period: periodPreset,
              from: customFrom,
              to: customTo,
              fyStartYmd,
              fyEndYmd,
              todayYmd,
              hasLeftToInvoice,
            });

      const reasons = [];
      if (!showCompletedJobs && isCompleted) reasons.push("completed jobs");
      if (!showZeroPercentJobs && isZeroPct) reasons.push("0% likelihood");
      if (!matchesStatus) {
        reasons.push(
          filterType === "confirmed"
            ? "pipeline jobs"
            : filterType === "stale_pipeline"
              ? "non-stale jobs"
              : "confirmed jobs"
        );
      }
      if (!matchesType) reasons.push(jobTypeFilter === "project" ? "retainers" : "projects");
      if (matchesType && !matchesRetainerSub) reasons.push("other retainers");
      if (!matchesLeft) reasons.push(j.type === "Pipeline" ? "pipeline jobs" : "fully invoiced");
      if (!matchesPeriod) reasons.push(`outside ${windowBounds.label.toLowerCase()}`);

      return {
        passesAll: reasons.length === 0,
        reasons,
        isZeroPct,
        isCompleted,
        isRet,
        isStalePipe,
        hasLeftToInvoice,
        matchesStatus,
        matchesType,
        matchesRetainerSub,
        matchesLeft,
        matchesPeriod,
      };
    },
    [
      completionByJob,
      retainerMetaByJob,
      isJobStalePipeline,
      filterType,
      jobTypeFilter,
      retainerSubFilter,
      onlyLeftToInvoice,
      periodPreset,
      customFrom,
      customTo,
      fyStartYmd,
      fyEndYmd,
      todayYmd,
      showCompletedJobs,
      showZeroPercentJobs,
      windowBounds.label,
    ]
  );

  const visibleJobCounts = useMemo(() => {
    if (!allGroupedJobs) {
      return {
        statusAll: 0,
        confirmed: jobsData?.confirmedCount || 0,
        pipeline: jobsData?.pipelineCount || 0,
        stalePipeline: 0,
        typeAll: 0,
        project: 0,
        retainer: 0,
        leftToInvoice: 0,
      };
    }
    const q = searchTerm.trim();
    let statusAll = 0;
    let confirmed = 0;
    let pipeline = 0;
    let stalePipeline = 0;
    let typeAll = 0;
    let project = 0;
    let retainer = 0;
    let leftToInvoice = 0;

    for (let i = 0; i < allGroupedJobs.length; i++) {
      const j = allGroupedJobs[i];
      if (!j) continue;
      if (q && !matchesPortalJobSearch(j, q, { extraNoteText: getJobExtraNoteText(j) })) continue;
      const st = evaluateJobFilterStatus(j);
      if (!showCompletedJobs && st.isCompleted) continue;
      if (!showZeroPercentJobs && st.isZeroPct) continue;
      if (st.isStalePipe && st.matchesType && st.matchesLeft) {
        stalePipeline++;
      }
      if (!st.matchesPeriod) continue;

      if (st.hasLeftToInvoice && st.matchesType && (filterType === "all" || filterType === "confirmed")) {
        leftToInvoice++;
      }
      if (!st.matchesLeft) continue;

      if (st.matchesType) {
        statusAll++;
        if (j.type === "Confirmed") confirmed++;
        else if (j.type === "Pipeline") pipeline++;
      }
      if (st.matchesStatus) {
        typeAll++;
        if (st.isRet) retainer++;
        else project++;
      }
    }

    return {
      statusAll,
      confirmed,
      pipeline,
      stalePipeline,
      typeAll,
      project,
      retainer,
      leftToInvoice,
    };
  }, [
    allGroupedJobs,
    jobsData?.confirmedCount,
    jobsData?.pipelineCount,
    searchTerm,
    getJobExtraNoteText,
    evaluateJobFilterStatus,
    showCompletedJobs,
    showZeroPercentJobs,
    filterType,
  ]);

  const retainerSubCounts = useMemo(() => {
    const empty = { all: 0, fixed: 0, variable: 0, no_end_date: 0, ending_soon: 0, no_renewal: 0, needs_attention: 0 };
    if (!allGroupedJobs) return empty;
    const q = searchTerm.trim();
    const counts = { ...empty };
    for (let i = 0; i < allGroupedJobs.length; i++) {
      const j = allGroupedJobs[i];
      if (!j || !isJobRetainerRecord(j)) continue;
      if (q && !matchesPortalJobSearch(j, q, { extraNoteText: getJobExtraNoteText(j) })) continue;
      const st = evaluateJobFilterStatus(j);
      if (!showCompletedJobs && st.isCompleted) continue;
      if (!showZeroPercentJobs && st.isZeroPct) continue;
      if (!st.matchesPeriod || !st.matchesLeft || !st.matchesStatus) continue;
      counts.all++;
      const isVar = Boolean(j.isVariableRetainer || j.isVariableRetainerSeries);
      if (isVar) counts.variable++;
      else counts.fixed++;
      const retMeta = retainerMetaByJob.get(j);
      if (retMeta?.statusInfo?.isNoEndDate) counts.no_end_date++;
      if (retMeta?.statusInfo?.isEndingSoon) counts.ending_soon++;
      if (j.type === "Confirmed" && retMeta?.renewal?.status === "missing") counts.no_renewal++;
      if (retMeta?.billing?.needsAttention) counts.needs_attention++;
    }
    return counts;
  }, [
    allGroupedJobs,
    searchTerm,
    getJobExtraNoteText,
    evaluateJobFilterStatus,
    retainerMetaByJob,
    showCompletedJobs,
    showZeroPercentJobs,
  ]);

  const existingClientsList = useMemo(() => {
    const set = new Set();
    (data?.existingClients || []).forEach((c) => {
      const s = String(c || "").trim();
      if (s && !isNoClientNamePlaceholder(s)) set.add(s);
    });
    (jobsData?.all || []).forEach((j) => {
      const s = String(j?.client || "").trim();
      if (s && !isNoClientNamePlaceholder(s)) set.add(s);
    });
    return Array.from(set).sort((a, b) => a.localeCompare(b));
  }, [data?.existingClients, jobsData?.all]);

  const productLineOptions = useMemo(() => {
    const fromApi = data?.formOptions?.productLines || [];
    if (fromApi.length > 0) return fromApi;
    const set = new Set();
    (jobsData?.all || []).forEach((j) => { if (j.productLine) set.add(j.productLine); });
    return Array.from(set);
  }, [data?.formOptions?.productLines, jobsData?.all]);

  const leadSourceOptions = useMemo(() => {
    const fromApi = data?.formOptions?.leadSources || [];
    if (fromApi.length > 0) return fromApi;
    const set = new Set();
    (jobsData?.all || []).forEach((j) => { if (j.leadSource) set.add(j.leadSource); });
    return Array.from(set);
  }, [data?.formOptions?.leadSources, jobsData?.all]);

  const sortPortalJobList = useCallback(
    (inputList) => {
      const list = [...inputList];
      const getSortDateTs = (val, isEndDate = false) => {
        if (isEndDate && isNoEndDateSentinel(val)) return Number.MAX_SAFE_INTEGER;
        return parsePortalDateToTs(val);
      };
      const compareDatesWithBlankLast = (tsA, tsB, asc) => {
        if (tsA === null && tsB === null) return 0;
        if (tsA === null) return 1;
        if (tsB === null) return -1;
        return asc ? tsA - tsB : tsB - tsA;
      };
      const getLikelihoodVal = (j) => (
        typeof j.likelihoodNum === "number" && !isNaN(j.likelihoodNum)
          ? j.likelihoodNum
          : (parseFloat(String(j.likelihood || "").replace("%", "")) || 0)
      );
      const getRevVal = (j) => (
        typeof j.revNum === "number" && !isNaN(j.revNum)
          ? j.revNum
          : (parseMoney(j.revenue, thousandsSeparator) || 0)
      );
      const getCostsVal = (j) => (
        typeof j.costsNum === "number" && !isNaN(j.costsNum)
          ? j.costsNum
          : (parseMoney(j.directCosts, thousandsSeparator) || 0)
      );
      const getPortalAddedOrderTs = (j) => {
        const rawTs = j?.addedAt || j?.createdAt;
        if (!rawTs) return null;
        const ms = Date.parse(rawTs);
        return Number.isFinite(ms) ? ms : null;
      };

      const trimmedSearch = searchTerm.trim();
      const useRelevance = Boolean(trimmedSearch && sortByRelevance);
      const relevanceScores = useRelevance ? new Map() : null;
      if (useRelevance) {
        for (let i = 0; i < list.length; i++) {
          relevanceScores.set(
            list[i],
            getPortalJobSearchScore(list[i], trimmedSearch, { extraNoteText: getJobExtraNoteText(list[i]) })
          );
        }
      }

      list.sort((a, b) => {
        if (useRelevance) {
          const sDiff = (relevanceScores.get(b) || 0) - (relevanceScores.get(a) || 0);
          if (sDiff !== 0) return sDiff;
        }
        if (sortBy === "dateConfDesc" || sortBy === "dateConfAsc") {
          const isAsc = sortBy === "dateConfAsc";
          const cmp = compareDatesWithBlankLast(getSortDateTs(a.dateConfirmed), getSortDateTs(b.dateConfirmed), isAsc);
          if (cmp !== 0) return cmp;
          const cmpAdded = compareDatesWithBlankLast(getPortalAddedOrderTs(a), getPortalAddedOrderTs(b), isAsc);
          if (cmpAdded !== 0) return cmpAdded;
          return isAsc ? ((a.rowNumber || 0) - (b.rowNumber || 0)) : ((b.rowNumber || 0) - (a.rowNumber || 0));
        }
        if (sortBy === "statusAsc" || sortBy === "statusDesc") {
          const sA = String(a.type || "").trim();
          const sB = String(b.type || "").trim();
          const cmp = sortBy === "statusAsc" ? sA.localeCompare(sB) : sB.localeCompare(sA);
          if (cmp !== 0) return cmp;
          return (a.client || "").localeCompare(b.client || "");
        }
        if (sortBy === "startDateDesc" || sortBy === "startDateAsc") {
          const cmp = compareDatesWithBlankLast(getSortDateTs(resolveJobDisplayDates(a).displayStartDate), getSortDateTs(resolveJobDisplayDates(b).displayStartDate), sortBy === "startDateAsc");
          if (cmp !== 0) return cmp;
          return (a.client || "").localeCompare(b.client || "");
        }
        if (sortBy === "endDateDesc" || sortBy === "endDateAsc") {
          const cmp = compareDatesWithBlankLast(getSortDateTs(resolveJobDisplayDates(a).displayEndDate, true), getSortDateTs(resolveJobDisplayDates(b).displayEndDate, true), sortBy === "endDateAsc");
          if (cmp !== 0) return cmp;
          return (a.client || "").localeCompare(b.client || "");
        }
        if (sortBy === "clientAsc" || sortBy === "clientDesc") {
          const cmp = sortBy === "clientAsc"
            ? (a.client || "").localeCompare(b.client || "")
            : (b.client || "").localeCompare(a.client || "");
          if (cmp !== 0) return cmp;
          return (a.jobName || "").localeCompare(b.jobName || "");
        }
        if (sortBy === "jobNameAsc" || sortBy === "jobNameDesc") {
          const cmp = sortBy === "jobNameAsc"
            ? (a.jobName || "").localeCompare(b.jobName || "")
            : (b.jobName || "").localeCompare(a.jobName || "");
          if (cmp !== 0) return cmp;
          return (a.client || "").localeCompare(b.client || "");
        }
        if (sortBy === "typeAsc" || sortBy === "typeDesc") {
          const tA = String(a.projectRetainer || "Project");
          const tB = String(b.projectRetainer || "Project");
          const cmp = sortBy === "typeAsc" ? tA.localeCompare(tB) : tB.localeCompare(tA);
          if (cmp !== 0) return cmp;
          return (a.client || "").localeCompare(b.client || "");
        }
        if (sortBy === "likelihoodDesc" || sortBy === "likelihoodAsc") {
          const likA = getLikelihoodVal(a);
          const likB = getLikelihoodVal(b);
          if (likB !== likA) return sortBy === "likelihoodDesc" ? likB - likA : likA - likB;
          return getRevVal(b) - getRevVal(a);
        }
        if (sortBy === "revDesc" || sortBy === "revAsc") {
          const revA = getRevVal(a);
          const revB = getRevVal(b);
          if (revB !== revA) return sortBy === "revDesc" ? revB - revA : revA - revB;
          return compareDatesWithBlankLast(getSortDateTs(resolveJobDisplayDates(a).displayStartDate), getSortDateTs(resolveJobDisplayDates(b).displayStartDate), false);
        }
        if (sortBy === "costsDesc" || sortBy === "costsAsc") {
          const cA = getCostsVal(a);
          const cB = getCostsVal(b);
          if (cB !== cA) return sortBy === "costsDesc" ? cB - cA : cA - cB;
          return compareDatesWithBlankLast(getSortDateTs(resolveJobDisplayDates(a).displayStartDate), getSortDateTs(resolveJobDisplayDates(b).displayStartDate), false);
        }
        // Default: Start date (ascending)
        return compareDatesWithBlankLast(getSortDateTs(resolveJobDisplayDates(a).displayStartDate), getSortDateTs(resolveJobDisplayDates(b).displayStartDate), true);
      });

      return list;
    },
    [sortBy, searchTerm, sortByRelevance, getJobExtraNoteText, thousandsSeparator]
  );

  const { filteredJobs, outsideFilterJobs, outsideFilterSummaryText } = useMemo(() => {
    if (!allGroupedJobs) {
      return { filteredJobs: [], outsideFilterJobs: [], outsideFilterSummaryText: "" };
    }
    const q = searchTerm.trim();
    const inMatches = [];
    const outsideMatches = [];

    for (let i = 0; i < allGroupedJobs.length; i++) {
      const j = allGroupedJobs[i];
      if (!j) continue;
      if (q && !matchesPortalJobSearch(j, q, { extraNoteText: getJobExtraNoteText(j) })) continue;
      const status = evaluateJobFilterStatus(j);
      if (status.passesAll) {
        inMatches.push(j);
      } else if (q) {
        outsideMatches.push({ job: j, reasons: status.reasons });
      }
    }

    const sortedIn = sortPortalJobList(inMatches);
    let sortedOutside = [];
    if (outsideMatches.length > 0) {
      const reasonsByJob = new Map(outsideMatches.map((entry) => [entry.job, entry.reasons]));
      const sortedJobs = sortPortalJobList(outsideMatches.map((entry) => entry.job));
      sortedOutside = sortedJobs.map((job) => ({ job, reasons: reasonsByJob.get(job) || [] }));
    }

    return {
      filteredJobs: sortedIn,
      outsideFilterJobs: sortedOutside,
      outsideFilterSummaryText: summarizeOutsideFilterReasons(sortedOutside),
    };
  }, [allGroupedJobs, searchTerm, getJobExtraNoteText, evaluateJobFilterStatus, sortPortalJobList]);

  const totalPages = 1;
  const paginatedJobs = filteredJobs;

  const getPortalRowKey = useCallback(
    (j, idx) => String(j?.id ?? j?.jobUuid ?? j?.rowNumber ?? idx),
    []
  );

  const isTableScrollEnabled = Boolean(showCompletedJobs);
  const monthStartAnchorIdx = useMemo(() => {
    if (!isTableScrollEnabled || filteredJobs.length === 0) return -1;
    return findAllTimeJobsTodayAnchorIndex(filteredJobs, { sort: sortBy, todayYmd });
  }, [isTableScrollEnabled, filteredJobs, sortBy, todayYmd]);

  const captureTopVisibleJobAnchor = useCallback(() => {
    const containerEl = tableScrollRef.current;
    if (!containerEl) {
      pendingPreserveAnchorRef.current = { key: null };
      return;
    }
    const theadEl = containerEl.querySelector("thead");
    const theadBottom =
      theadEl && theadEl.offsetParent !== null
        ? theadEl.getBoundingClientRect().bottom
        : containerEl.getBoundingClientRect().top;
    const rows = containerEl.querySelectorAll("tbody tr[data-scroll-anchor-key]");
    let pickedKey = null;
    for (const tr of rows) {
      if (tr.offsetParent === null) continue;
      const rect = tr.getBoundingClientRect();
      if (rect.bottom > theadBottom + 4 && rect.bottom > 4) {
        pickedKey = tr.getAttribute("data-scroll-anchor-key");
        break;
      }
    }
    if (!pickedKey) {
      for (const tr of rows) {
        if (tr.offsetParent !== null) {
          pickedKey = tr.getAttribute("data-scroll-anchor-key");
          break;
        }
      }
    }
    pendingPreserveAnchorRef.current = { key: pickedKey };
  }, []);

  const { maxHeightStyle: tableMaxHeightStyle, measureAndApplyMaxHeight, outsideScrollbarWidth } =
    usePortalTableViewportMaxHeight();

  useIsomorphicLayoutEffect(() => {
    measureAndApplyMaxHeight();
    const containerEl = tableScrollRef.current;
    if (!containerEl) return;
    if (!isTableScrollEnabled) {
      pendingPreserveAnchorRef.current = null;
      containerEl.scrollTop = 0;
      return;
    }
    const pending = pendingPreserveAnchorRef.current;
    if (!pending) return;
    if (filteredJobs.length === 0 && outsideFilterJobs.length === 0) return;
    pendingPreserveAnchorRef.current = null;

    const allAnchors = Array.from(containerEl.querySelectorAll("tbody tr[data-scroll-anchor-key]"));
    let targetEl = null;
    if (pending.key) {
      targetEl =
        allAnchors.find(
          (el) => el.getAttribute("data-scroll-anchor-key") === pending.key && el.offsetParent !== null
        ) ||
        allAnchors.find((el) => el.getAttribute("data-scroll-anchor-key") === pending.key) ||
        null;
    }
    if (!targetEl) {
      targetEl =
        Array.from(containerEl.querySelectorAll('[data-month-start-anchor="true"]')).find(
          (el) => el.offsetParent !== null
        ) || containerEl.querySelector('[data-month-start-anchor="true"]');
    }
    if (!targetEl) {
      containerEl.scrollTop = 0;
      return;
    }
    const theadEl = containerEl.querySelector("thead");
    const theadHeight =
      theadEl && theadEl.offsetParent !== null ? theadEl.getBoundingClientRect().height : 0;
    const containerRect = containerEl.getBoundingClientRect();
    const rowRect = targetEl.getBoundingClientRect();
    containerEl.scrollTop = Math.max(
      0,
      Math.round(containerEl.scrollTop + (rowRect.top - containerRect.top) - theadHeight)
    );
  }, [measureAndApplyMaxHeight, isTableScrollEnabled, filteredJobs, outsideFilterJobs, monthStartAnchorIdx]);

  useEffect(() => {
    setVisibleRowLimit(80);
  }, [
    clientId,
    filterType,
    jobTypeFilter,
    periodPreset,
    customFrom,
    customTo,
    searchTerm,
    sortBy,
    showZeroPercentJobs,
    showCompletedJobs,
    onlyLeftToInvoice,
  ]);

  const displayedFilteredJobs = useMemo(
    () => filteredJobs.slice(0, visibleRowLimit),
    [filteredJobs, visibleRowLimit]
  );

  const combinedRenderItems = useMemo(() => {
    const items = displayedFilteredJobs.map((job, idx) => ({
      kind: "job",
      job,
      isOutsideFilter: false,
      outsideReasons: [],
      zebraIdx: idx,
      globalIdx: idx,
    }));
    if (outsideFilterJobs.length > 0 && displayedFilteredJobs.length >= filteredJobs.length) {
      items.push({ kind: "divider", outsideCount: outsideFilterJobs.length });
      outsideFilterJobs.forEach((entry, idx) => {
        items.push({
          kind: "job",
          job: entry.job,
          isOutsideFilter: true,
          outsideReasons: entry.reasons,
          zebraIdx: idx,
          globalIdx: filteredJobs.length + idx,
        });
      });
    }
    return items;
  }, [displayedFilteredJobs, filteredJobs.length, outsideFilterJobs]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const hasJobsData = Boolean(data?.jobs);

  useEffect(() => {
    if (!syncUrl || modalOnly) {
      setUrlHydratedKey(hydrateKey);
      return;
    }
    if (urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFilter = sp.get("filter");
    const matchedFilter = matchCaseInsensitiveOption(rawFilter, [
      "all",
      "confirmed",
      "pipeline",
      "stale_pipeline",
      "project",
      "retainer",
    ]);
    const matchedType = matchCaseInsensitiveOption(sp.get("type"), [
      "all",
      "project",
      "retainer",
    ]);
    if (matchedFilter === "project" || matchedFilter === "retainer") {
      setFilterType("all");
      setJobTypeFilter(matchedType || matchedFilter);
    } else {
      setFilterType(matchedFilter || "all");
      setJobTypeFilter(matchedType || "all");
    }

    const matchedMode = matchCaseInsensitiveOption(sp.get("mode"), [
      "all",
      "fixed",
      "variable",
      "no_end_date",
      "ending_soon",
      "no_renewal",
      "needs_attention",
    ]);
    setRetainerSubFilter(matchedMode || "all");

    const nextPeriod = matchCaseInsensitiveOption(sp.get("period"), ALLOWED_JOBS_PERIODS) || "all";
    setPeriodPreset(nextPeriod);
    setCustomFrom(sp.get("from") || "");
    setCustomTo(sp.get("to") || "");

    const rawQ = sp.get("q");
    setSearchTerm(rawQ ? String(rawQ).slice(0, 120) : "");

    const matchedSort = matchCaseInsensitiveOption(sp.get("sort"), [
      "startDateDesc",
      "startDateAsc",
      "endDateDesc",
      "endDateAsc",
      "dateConfDesc",
      "dateConfAsc",
      "statusAsc",
      "statusDesc",
      "clientAsc",
      "clientDesc",
      "jobNameAsc",
      "jobNameDesc",
      "typeAsc",
      "typeDesc",
      "likelihoodDesc",
      "likelihoodAsc",
      "revDesc",
      "revAsc",
      "costsDesc",
      "costsAsc",
    ]);
    setSortBy(matchedSort || "startDateAsc");

    setShowZeroPercentJobs(parseBoolParam(sp.get("zeroPct")));
    const nextCompleted = parseBoolParam(sp.get("completed"));
    if (nextCompleted) pendingPreserveAnchorRef.current = { key: null };
    setShowCompletedJobs(nextCompleted);
    setOnlyLeftToInvoice(parseBoolParam(sp.get("leftToInv")));

    const parsedPage = parseInt(sp.get("page") || "", 10);
    setCurrentPage(Number.isFinite(parsedPage) && parsedPage >= 1 ? parsedPage : 1);

    setUrlHydratedKey(hydrateKey);
  }, [syncUrl, urlHydratedKey, hydrateKey, modalOnly]);

  useEffect(() => {
    const f = String(initialFilter || "").trim().toLowerCase();
    const t = String(initialType || "").trim().toLowerCase();
    const m = String(initialMode || "").trim().toLowerCase();
    if (!f && !t && !m) return;

    const validTypes = ["all", "project", "retainer"];
    const validModes = ["all", "fixed", "variable", "no_end_date", "ending_soon", "no_renewal", "needs_attention"];

    if (f === "needs_invoicing" || f === "left_to_invoice") {
      setFilterType("confirmed");
      setJobTypeFilter(validTypes.includes(t) ? t : "all");
      setRetainerSubFilter(t === "retainer" && validModes.includes(m) ? m : "all");
      setOnlyLeftToInvoice(true);
    } else if (f === "project" || f === "retainer") {
      setFilterType("all");
      const effType = validTypes.includes(t) && t !== "all" ? t : f;
      setJobTypeFilter(effType);
      setRetainerSubFilter(effType === "retainer" && validModes.includes(m) ? m : "all");
      setOnlyLeftToInvoice(false);
    } else if (["all", "confirmed", "pipeline", "stale_pipeline"].includes(f)) {
      setFilterType(f);
      const effType = validTypes.includes(t) ? t : "all";
      setJobTypeFilter(effType);
      setRetainerSubFilter(effType === "retainer" && validModes.includes(m) ? m : "all");
      if (f === "pipeline" || f === "stale_pipeline") setOnlyLeftToInvoice(false);
    } else if (validTypes.includes(t)) {
      setJobTypeFilter(t);
      setRetainerSubFilter(t === "retainer" && validModes.includes(m) ? m : "all");
    } else if (validModes.includes(m)) {
      setJobTypeFilter("retainer");
      setRetainerSubFilter(m);
    }
    setCurrentPage(1);
  }, [initialFilter, initialType, initialMode, initialFilterSeq]);

  const onFilterChangeRef = useRef(onFilterChange);
  onFilterChangeRef.current = onFilterChange;
  useEffect(() => {
    if (typeof onFilterChangeRef.current === "function") {
      const nextFilter = onlyLeftToInvoice ? "left_to_invoice" : filterType;
      onFilterChangeRef.current(nextFilter, {
        filter: nextFilter,
        type: jobTypeFilter,
        mode: jobTypeFilter === "retainer" ? retainerSubFilter : "all",
      });
    }
  }, [filterType, onlyLeftToInvoice, jobTypeFilter, retainerSubFilter]);

  useEffect(() => {
    if (urlHydratedKey !== hydrateKey || !hasJobsData) return;
    if (currentPage > totalPages) {
      setCurrentPage(totalPages);
    }
  }, [urlHydratedKey, hydrateKey, hasJobsData, currentPage, totalPages]);

  useEffect(() => {
    if (!syncUrl || modalOnly) return;
    if (urlHydratedKey !== hydrateKey) return;
    const cleanQ = searchTerm.trim().slice(0, 120);
    syncPortalViewParams("jobs", {
      filter: filterType === "all" ? null : filterType,
      type: jobTypeFilter === "all" ? null : jobTypeFilter,
      mode: jobTypeFilter === "retainer" && retainerSubFilter !== "all" ? retainerSubFilter : null,
      period: periodPreset === "all" ? null : periodPreset,
      from: periodPreset === "custom" ? (customFrom || null) : null,
      to: periodPreset === "custom" ? (customTo || null) : null,
      q: cleanQ || null,
      sort: sortBy === "startDateAsc" ? null : sortBy,
      zeroPct: showZeroPercentJobs ? "1" : null,
      completed: showCompletedJobs ? "1" : null,
      leftToInv: onlyLeftToInvoice ? "1" : null,
      page: currentPage > 1 ? String(currentPage) : null,
    });
  }, [
    syncUrl,
    modalOnly,
    urlHydratedKey,
    hydrateKey,
    filterType,
    jobTypeFilter,
    retainerSubFilter,
    periodPreset,
    customFrom,
    customTo,
    searchTerm,
    sortBy,
    showZeroPercentJobs,
    showCompletedJobs,
    onlyLeftToInvoice,
    currentPage,
  ]);

  const formatGBP = (val) => {
    return formatMoney(val, 2, currencySymbol, thousandsSeparator);
  };

  const formatKpiMoney = (val) => {
    return formatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  const serializeAmountForSave = (val) => {
    if (val === undefined || val === null) return "";
    const s = String(val).trim();
    if (!s || s === "—" || s === "-") return "";
    if (s.startsWith("=")) return isSysAdmin ? s : "";
    const num = Math.round((parseMoney(s, thousandsSeparator) || 0) * 100) / 100;
    return Number.isFinite(num) ? String(num) : "";
  };

  const normalizeAmount = (val) => {
    if (!val && val !== 0) return "";
    const s = String(val).trim();
    if (!s || s === "—" || s === "-" || s.startsWith("=")) return "";
    const num = parseMoney(s, thousandsSeparator);
    return formatMoney(num, 2, currencySymbol, thousandsSeparator);
  };

  const isClientJobCosting = Boolean(data?.isJobCosting);
  const effectiveCommissionsEnabled = Boolean(commissionsData?.settings?.enabled ?? data?.commissionsEnabled);
  const standardChargeOutRate = Number(data?.standardChargeOutRate) || 2750;
  const contractorDayRate = Number(data?.contractorDayRate) || 2000;

  const resolveInitialContractorCostsOverride = (job) => {
    const raw = String(job?.contractorCosts ?? "").trim();
    if (!raw || raw === "—" || raw === "-") return "";
    if (raw.startsWith("=")) return "";
    const isDualV2 = Boolean(job?.isDualDirectCostsV2 || data?.isDualDirectCostsV2);
    if (!isDualV2 && !job?.matchContractorToBills && parseMoney(job?.revenue, thousandsSeparator) > 0 && standardChargeOutRate > 0) {
      const autoVal = (parseMoney(job?.revenue, thousandsSeparator) / standardChargeOutRate) * contractorDayRate;
      if (Math.abs(parseMoney(raw, thousandsSeparator) - autoVal) <= 0.05) return "";
    }
    return normalizeAmount(raw);
  };

  const computeJobCostingTotals = (jobState) => {
    const jobRevNum = parseMoney(jobState?.revenue, thousandsSeparator) || 0;
    const rechExpNum = parseMoney(jobState?.rechargedExpenses, thousandsSeparator) || 0;
    const totalRevNum = jobRevNum + rechExpNum;
    const rawContractor = String(jobState?.contractorCosts ?? "").trim();
    const hasManualContractor = rawContractor !== "";
    const manualContractorNum = hasManualContractor ? (parseMoney(rawContractor, thousandsSeparator) || 0) : 0;
    const isDualV2 = Boolean(jobState?.isDualDirectCostsV2 || data?.isDualDirectCostsV2);
    const jcPct = Number(jobState?.jobCostingPct ?? data?.jobCostingPct) || 0;
    const useContr = Boolean(jobState?.useDirectContractorCosts ?? data?.useDirectContractorCosts);
    const equivDays = hasManualContractor
      ? (contractorDayRate > 0 ? manualContractorNum / contractorDayRate : 0)
      : (standardChargeOutRate > 0 ? jobRevNum / standardChargeOutRate : 0);
    const extCostsNum = parseMoney(jobState?.externalCosts, thousandsSeparator) || 0;
    const equivContractorCosts = isDualV2
      ? (hasManualContractor ? manualContractorNum : (useContr && jcPct > 0 && !jobState?.jobCostingOptOut ? Math.round(Math.max(0, jobRevNum - Math.max(0, extCostsNum)) * jcPct * 100) / 100 : 0))
      : equivDays * contractorDayRate;
    const totalDcNum = equivContractorCosts + extCostsNum;

    return {
      jobRevNum,
      rechExpNum,
      totalRevNum,
      hasManualContractor,
      equivDays,
      equivContractorCosts,
      extCostsNum,
      totalDcNum,
      totalRevFormatted: formatMoney(totalRevNum, 2, currencySymbol, thousandsSeparator),
      equivContractorFormatted: formatMoney(equivContractorCosts, 2, currencySymbol, thousandsSeparator),
      totalDcFormatted: formatMoney(totalDcNum, 2, currencySymbol, thousandsSeparator),
    };
  };

  const rawPlaceholderDefaults = data?.formOptions?.placeholderDefaults || data?.clientInfo?.placeholderDefaults || {};
  const clientPlaceholderDefaults = {
    invoiceLogicMode: String(rawPlaceholderDefaults.invoiceLogicMode || "50-50").trim(),
    retainerInvoiceDay: Math.min(28, Math.max(1, parseInt(rawPlaceholderDefaults.retainerInvoiceDay, 10) || 28)),
    defaultDaysToPay: (() => {
      const v = parseInt(rawPlaceholderDefaults.defaultDaysToPay, 10);
      return !Number.isNaN(v) && v >= 0 && v <= 365 ? v : 30;
    })(),
    expenseLogicMode: String(rawPlaceholderDefaults.expenseLogicMode || "100 at start").trim(),
    retainerExpenseDay: Math.min(28, Math.max(1, parseInt(rawPlaceholderDefaults.retainerExpenseDay, 10) || 28)),
    defaultDirectCostVat: rawPlaceholderDefaults.defaultDirectCostVat || DEFAULT_DIRECT_COST_VAT,
  };

  const isPortalAutoInvoiceItem = (inv) =>
    Boolean(isPlaceholderInvoice(inv?.ref, inv?.status) && isAutoPlaceholder(inv?.ref));

  const hasNonEmptyInvoiceItem = (inv) =>
    Boolean(
      inv &&
      (Math.abs(parseMoney(inv.amount, thousandsSeparator) || 0) > 0.001 ||
        String(inv.ref || "").trim() !== "" ||
        String(inv.sendDate || "").trim() !== "" ||
        String(inv.status || "").trim() !== "")
    );

  const hasAnyNonEmptyInvoices = (invs) =>
    Array.isArray(invs) && invs.some(hasNonEmptyInvoiceItem);

  const hasRealOrManualInvoices = (invs) =>
    Array.isArray(invs) && invs.some((inv) => hasNonEmptyInvoiceItem(inv) && !isPortalAutoInvoiceItem(inv));

  const isPortalAutoExpenseItem = (exp) => {
    const id = String(exp?.appId || exp?.transactionId || "").trim();
    const desc = String(exp?.desc || "").trim();
    const st = String(exp?.status || "").trim().toLowerCase();
    const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
    return !isPaid && (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(id) || (!id && /^placeholder/i.test(desc)));
  };

  const hasNonEmptyExpenseItem = (exp) =>
    Boolean(
      exp &&
      (Math.abs(parseMoney(exp.amount, thousandsSeparator) || 0) > 0.001 ||
        String(exp.desc || "").trim() !== "" ||
        String(exp.appId || exp.transactionId || "").trim() !== "" ||
        String(exp.recDate || "").trim() !== "" ||
        String(exp.status || "").trim() !== "")
    );

  const hasAnyNonEmptyExpenses = (exps) =>
    Array.isArray(exps) && exps.some(hasNonEmptyExpenseItem);

  const hasRealOrManualExpenses = (exps) =>
    Array.isArray(exps) && exps.some((exp) => hasNonEmptyExpenseItem(exp) && !isPortalAutoExpenseItem(exp));

  const resolveDefaultExpenseVatForJob = (jobLike) =>
    resolveDirectCostPlaceholderVat({
      directCostVatOverride: jobLike?.inheritedPlaceholderDefaults?.directCostVat,
      defaultDirectCostVat: clientPlaceholderDefaults.defaultDirectCostVat,
      jobVat: jobLike?.vat || "Yes",
    });

  const resetPipelineSectionStates = (invs, exps) => {
    setPipelineInvoicesExpanded(hasRealOrManualInvoices(invs));
    setPipelineExpensesExpanded(hasRealOrManualExpenses(exps));
    setPipelineCustomInvoicesMode(false);
    setPipelineCustomExpensesMode(false);
  };

  const isRechargedActiveForJob = useCallback((jobObj) => {
    if (!jobObj || jobObj.type === "Pipeline") return false;
    if (jobObj.isVariableRetainerSeries) {
      if (showVarRechargedCol) return true;
      const hasVarRech = (jobObj.varMonthForecasts || []).some(
        (m) => (parseMoney(m.rechargedExpenses, thousandsSeparator) || 0) > 0.001
      );
      const hasVarInvRech = (jobObj.invoices || []).some(
        (inv) => (parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) > 0.001
      );
      return hasVarRech || hasVarInvRech;
    }
    if (jobObj.hasRechargedExpenses !== undefined) return Boolean(jobObj.hasRechargedExpenses);
    const hasJobRech = (parseMoney(jobObj.rechargedExpenses, thousandsSeparator) || 0) > 0.001;
    const hasInvRech = (jobObj.invoices || []).some((inv) => (parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) > 0.001);
    return hasJobRech || hasInvRech;
  }, [showVarRechargedCol, thousandsSeparator]);

  const editingJobInvoiceMatchInfo = useMemo(() => {
    if (!editingJob) return null;
    const isConfirmed = editingJob.type === "Confirmed";
    const isRet = String(editingJob.projectRetainer || "").toLowerCase().includes("retainer");
    const isVar = Boolean(
      editingJob.isVariableRetainerSeries ||
      editingJob.isVariableRetainer ||
      isConvertingExistingToVar ||
      (isPersistedEditingJob && editingJob.originalIsVariableRetainer)
    );
    const isJc = Boolean(editingJob.isJobCosting || isClientJobCosting);
    const activeRevStr = editingJob.revenue ?? "";
    const activeRevNum = parseMoney(activeRevStr, thousandsSeparator) || 0;
    const isRechargedActive = isConfirmed && (
      editingJob.hasRechargedExpenses !== undefined
        ? Boolean(editingJob.hasRechargedExpenses)
        : (
            (parseMoney(editingJob.rechargedExpenses, thousandsSeparator) || 0) > 0.001 ||
            (editingJob.invoices || []).some((inv) => (parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) > 0.001)
          )
    );
    const activeRechNum = isRechargedActive
      ? (parseMoney(editingJob.rechargedExpenses, thousandsSeparator) || 0)
      : 0;
    const liveComp = evaluatePortalJobCompletion(
      {
        ...editingJob,
        revNum: undefined,
        revenue: activeRevStr,
        rechargedExpenses: String(activeRechNum),
      },
      { todayYmd, thousandsSeparator }
    );
    const origRevNum = parseMoney(editingJob.originalRevenue ?? editingJob.revNum, thousandsSeparator) || 0;
    const origRechNum = parseMoney(editingJob.originalRechargedExpenses, thousandsSeparator) || 0;
    const persistedLeft = Math.max(0, Math.round((origRevNum + origRechNum - liveComp.invoicedTotal) * 100) / 100);
    const matchInvoicedTarget = computeMatchInvoicedRevenueTarget({
      isConfirmed,
      isRetainer: isRet,
      isVariableRetainer: isVar,
      revenue: activeRevNum,
      rechargedExpenses: activeRechNum,
      realInvoiced: liveComp.invoicedTotal,
      leftToInvoice: liveComp.leftToInvoice,
      persistedLeftToInvoice: persistedLeft,
      isRevenueBlank: String(activeRevStr ?? "").trim() === "",
      isDisabled: false,
    });
    return {
      isConfirmed,
      isRetainer: isRet,
      isVariableRetainer: isVar,
      liveComp,
      matchInvoicedTarget,
    };
  }, [editingJob, isConvertingExistingToVar, isPersistedEditingJob, isClientJobCosting, todayYmd, thousandsSeparator]);

  const editingJobCostMatchInfo = useMemo(() => {
    if (!editingJob) return null;
    const isConfirmed = editingJob.type === "Confirmed";
    const isRet = String(editingJob.projectRetainer || "").toLowerCase().includes("retainer");
    const isVar = Boolean(
      editingJob.isVariableRetainerSeries ||
      editingJob.isVariableRetainer ||
      isConvertingExistingToVar ||
      (isPersistedEditingJob && editingJob.originalIsVariableRetainer)
    );
    const isJc = Boolean(editingJob.isJobCosting || isClientJobCosting);
    const isDualV2 = Boolean(editingJob.isDualDirectCostsV2 || data?.isDualDirectCostsV2);
    const jcPct = Number(editingJob?.jobCostingPct ?? data?.jobCostingPct) || 0;
    const defaultBucket = Boolean(editingJob.useDirectContractorCosts ?? data?.useDirectContractorCosts) ? "contractor" : "passthrough";
    const realAttachedBills = isDualV2
      ? sumRealReceivedJobExpenses((editingJob.directExpenses || []).filter((exp) => exp && (exp.costCategory || exp.cost_category || defaultBucket) === "contractor"))
      : sumRealReceivedJobExpenses(editingJob.directExpenses || []);
    const jobRevNum = parseMoney(editingJob?.revenue, thousandsSeparator) || 0;
    const extCostsNum = parseMoney(editingJob?.externalCosts, thousandsSeparator) || 0;
    const rawContractorStr = String(editingJob?.contractorCosts ?? "").trim();
    const hasContractorOverride = rawContractorStr !== "";
    const manualContractorNum = hasContractorOverride ? (parseMoney(rawContractorStr, thousandsSeparator) || 0) : 0;
    const autoContractorNum = isDualV2
      ? (jcPct > 0 && !editingJob?.jobCostingOptOut ? Math.round(Math.max(0, jobRevNum - Math.max(0, extCostsNum)) * jcPct * 100) / 100 : 0)
      : (standardChargeOutRate > 0 ? (jobRevNum / standardChargeOutRate) * contractorDayRate : 0);
    const currentContractorNum = hasContractorOverride ? manualContractorNum : autoContractorNum;
    const contractorMatchTarget = computeMatchBilledContractorCostsTarget({
      isConfirmed,
      isRetainer: isRet,
      isVariableRetainer: isVar,
      isJobCostingStyle: isJc,
      contractorCosts: currentContractorNum,
      externalCosts: isDualV2 ? 0 : extCostsNum,
      legacyPropSuccFeeAmt: 0,
      realAttachedBills,
      isContractorCostsBlank: !hasContractorOverride,
      isDisabled: false,
    });
    const activeDcNum = parseMoney(editingJob.directCosts, thousandsSeparator) || 0;
    const directCostsMatchTarget = computeMatchBilledDirectCostsTarget({
      isConfirmed,
      isRetainer: isRet,
      isVariableRetainer: isVar,
      isJobCostingStyle: isJc,
      directCosts: activeDcNum,
      realAttachedBills,
      isDirectCostsBlank: String(editingJob.directCosts ?? "").trim() === "",
      isDisabled: false,
    });
    return {
      isConfirmed,
      isRetainer: isRet,
      isVariableRetainer: isVar,
      isJobCosting: isJc,
      realAttachedBills,
      contractorMatchTarget,
      directCostsMatchTarget,
    };
  }, [editingJob, isConvertingExistingToVar, isPersistedEditingJob, isClientJobCosting, thousandsSeparator, contractorDayRate, standardChargeOutRate, data?.isDualDirectCostsV2, data?.jobCostingPct, data?.useDirectContractorCosts]);

  const overAllocationWarnings = useMemo(() => {
    if (!editingJob) return { invoicesOver: false, expensesOver: false, invoicesMessage: "", expensesMessage: "" };
    const isRetainerJob = String(editingJob?.projectRetainer || "").toLowerCase() === "retainer";
    if (isRetainerJob || editingJob.isVariableRetainerSeries) {
      return { invoicesOver: false, expensesOver: false, invoicesMessage: "", expensesMessage: "" };
    }
    const jobRevenue = parseMoney(editingJob.revenue, thousandsSeparator) || 0;
    const rechActive = editingJob.type === "Confirmed" && !isConvertingExistingToVar && isRechargedActiveForJob(editingJob);
    const jobRecharged = rechActive ? Math.max(0, parseMoney(editingJob.rechargedExpenses, thousandsSeparator) || 0) : 0;
    const totalBillable = jobRevenue + jobRecharged;
    const jobDirectCosts = parseMoney(editingJob.directCosts, thousandsSeparator) || 0;

    let nonAutoInvoicesTotal = 0;
    (editingJob.invoices || []).forEach((inv) => {
      const amt = parseMoney(inv.amount, thousandsSeparator);
      const safeAmt = isNaN(amt) ? 0 : amt;
      if (!isPortalAutoInvoiceItem(inv)) nonAutoInvoicesTotal += safeAmt;
    });
    let nonAutoExpensesTotal = 0;
    (editingJob.directExpenses || []).forEach((exp) => {
      const amt = parseMoney(exp.amount, thousandsSeparator);
      const safeAmt = isNaN(amt) ? 0 : amt;
      if (!isPortalAutoExpenseItem(exp)) nonAutoExpensesTotal += safeAmt;
    });

    const invoicesOver = nonAutoInvoicesTotal > totalBillable + 0.01;
    const expensesOver = nonAutoExpensesTotal > jobDirectCosts + 0.01;
    return {
      invoicesOver,
      expensesOver,
      invoicesMessage: invoicesOver
        ? `Assigned invoices (${formatMoney(nonAutoInvoicesTotal, 2, currencySymbol, thousandsSeparator)}) exceed ${jobRecharged > 0 ? `total billable (${formatMoney(totalBillable, 2, currencySymbol, thousandsSeparator)})` : `job revenue (${formatMoney(jobRevenue, 2, currencySymbol, thousandsSeparator)})`}. Saving will leave this flagged as over-invoiced.`
        : "",
      expensesMessage: expensesOver
        ? `Assigned direct costs (${formatMoney(nonAutoExpensesTotal, 2, currencySymbol, thousandsSeparator)}) exceed job direct costs (${formatMoney(jobDirectCosts, 2, currencySymbol, thousandsSeparator)}). Saving will leave this flagged as over-allocated.`
        : "",
    };
  }, [editingJob, isConvertingExistingToVar, isRechargedActiveForJob, thousandsSeparator, currencySymbol]);

  const applyRechargedSmartAllocation = (prevJob, rawRechValue = prevJob?.rechargedExpenses) => {
    if (!prevJob || prevJob.type === "Pipeline") return prevJob;
    const targetRech = Math.max(0, Math.round((parseMoney(rawRechValue, thousandsSeparator) || 0) * 100) / 100);
    const invs = [...(prevJob.invoices || [])];
    if (invs.length === 0) return prevJob;

    const currentSum = invs.reduce(
      (s, inv) => s + Math.max(0, parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0),
      0
    );
    const delta = Math.round((targetRech - currentSum) * 100) / 100;
    if (Math.abs(delta) < 0.01) return prevJob;

    const isSlotEligible = (inv, requirePlaceholder) => {
      const ph = isPlaceholderInvoice(inv.ref, inv.status);
      const locked = Boolean(hasAccounting && !ph && inv.ref && String(inv.ref).trim() !== "");
      const st = String(inv.status || "").trim().toLowerCase();
      const nonEditable =
        st === "paid" ||
        st === "part-paid (paid)" ||
        st === "part-paid (balance)" ||
        st === "sent" ||
        st === "submitted" ||
        st === "draft" ||
        st === "authorised";
      if (locked || nonEditable) return false;
      return requirePlaceholder ? ph : true;
    };

    let targetIdx = -1;
    for (let i = invs.length - 1; i >= 0; i--) {
      if (isSlotEligible(invs[i], true)) {
        targetIdx = i;
        break;
      }
    }
    if (targetIdx === -1) {
      for (let i = invs.length - 1; i >= 0; i--) {
        if (isSlotEligible(invs[i], false)) {
          targetIdx = i;
          break;
        }
      }
    }
    if (targetIdx === -1) return prevJob;

    const curInv = invs[targetIdx];
    const curOfWhich = Math.max(0, parseMoney(curInv.ofWhichRechgd, thousandsSeparator) || 0);
    const curGross = Math.max(0, parseMoney(curInv.amount, thousandsSeparator) || 0);
    const nextOfWhich = Math.max(0, Math.round((curOfWhich + delta) * 100) / 100);
    const applied = Math.round((nextOfWhich - curOfWhich) * 100) / 100;
    if (Math.abs(applied) < 0.01) return prevJob;
    const nextGross = Math.max(nextOfWhich, Math.round((curGross + applied) * 100) / 100);

    invs[targetIdx] = {
      ...curInv,
      ofWhichRechgd: nextOfWhich > 0 ? String(nextOfWhich) : "",
      ...(nextOfWhich <= 0 ? { costMonth: "" } : {}),
      amount: nextGross > 0 ? String(nextGross) : curInv.amount,
    };
    return { ...prevJob, invoices: invs };
  };

  const toggleRechargedExpenses = (checked) => {
    setEditingJob((prev) => {
      if (!prev) return prev;
      if (checked) {
        return { ...prev, hasRechargedExpenses: true };
      }
      const cleanedInvoices = (prev.invoices || []).map((inv) => {
        const ph = isPlaceholderInvoice(inv.ref, inv.status);
        const locked = Boolean(hasAccounting && !ph && inv.ref && String(inv.ref).trim() !== "");
        const st = String(inv.status || "").trim().toLowerCase();
        const paid = st === "paid" || st === "part-paid (paid)" || st === "part-paid (balance)";
        const prevRech = Math.max(0, parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0);
        const curAmt = Math.max(0, parseMoney(inv.amount, thousandsSeparator) || 0);
        let nextAmount = inv.amount;
        if (!locked && !paid && ph && prevRech > 0 && curAmt >= prevRech) {
          const reduced = Math.round((curAmt - prevRech) * 100) / 100;
          nextAmount = reduced > 0 ? String(reduced) : "";
        }
        return {
          ...inv,
          amount: nextAmount,
          ofWhichRechgd: "",
          costMonth: "",
        };
      });
      return {
        ...prev,
        hasRechargedExpenses: false,
        rechargedExpenses: "",
        invoices: cleanedInvoices,
      };
    });
  };

  const updateJobCostingField = (patch, opts = {}) => {
    setEditingJob((prev) => {
      if (!prev) return prev;
      const next = { ...prev, ...patch };
      if (patch.contractorCosts !== undefined && patch.matchContractorToBills === undefined) next.matchContractorToBills = false;
      const isConfProj = next.type === "Confirmed" && !String(next.projectRetainer || "").toLowerCase().includes("retainer");
      if (next.matchContractorToBills && isConfProj && (patch.contractorCosts === undefined || patch.matchContractorToBills === true)) {
        const isDualV2 = Boolean(next.isDualDirectCostsV2 || data?.isDualDirectCostsV2);
        const defaultBucket = Boolean(next.useDirectContractorCosts ?? data?.useDirectContractorCosts) ? "contractor" : "passthrough";
        const lockedContractor = isDualV2
          ? sumRealReceivedJobExpenses((next.directExpenses || []).filter((exp) => exp && (exp.costCategory || exp.cost_category || defaultBucket) === "contractor"))
          : computeJobCostingContractorFromBills({
              realAttachedBills: sumRealReceivedJobExpenses(next.directExpenses || []),
              externalCosts: Math.max(0, parseMoney(next.externalCosts, thousandsSeparator) || 0),
              legacyPropSuccFeeAmt: 0,
            });
        next.contractorCosts = formatMoney(lockedContractor, 2, currencySymbol, thousandsSeparator);
      }
      const totals = computeJobCostingTotals(next);
      const rawPureFee = next.revenue !== undefined ? next.revenue : (prev.revenue ?? "");
      const parsedPureFee = parseMoney(rawPureFee, thousandsSeparator);
      const formattedPureFee = opts?.formatRevenue === true && String(rawPureFee ?? "").trim() !== "" && !isNaN(parsedPureFee)
        ? formatMoney(parsedPureFee, 2, currencySymbol, thousandsSeparator)
        : String(rawPureFee ?? "");
      return { ...next, revenue: formattedPureFee, directCosts: totals.totalDcFormatted };
    });
  };

  const handleOpenAddJob = () => {
    if (isReadOnly) return;
    setSaveError(null);
    setCustomModalHeading(null);
    setIsCrmModalUnlocked(false);
    setCrmUnlockNote("");
    setCrmUnlockPrompt(null);
    setFormulaOverridePrompt(null);
    setClosedMonthChoicePrompt(null);
    setShowVarRechargedCol(false);
    setDeletePromptInvoice(null);
    setMovingPromptInvoice(null);
    setDeletePromptExpense(null);
    setMovingPromptExpense(null);
    setEnableSplit(false);
    setLockedMonths({});
    lockedMonthsRef.current = {};
    setVarItemMonthFilter("all");
    setShowVarMonthlyForecasts(false);
    setBookingOptions({});
    setSplitPanelOpen(false);
    setSplitScope("single_month");
    setSplitMonth("");
    setSplitNewAmount("");
    setSplitError("");
    resetPipelineSectionStates([], []);
    const defaultDaysStr = String(clientPlaceholderDefaults.defaultDaysToPay);
    const defaultExpVat = resolveDirectCostPlaceholderVat({
      defaultDirectCostVat: clientPlaceholderDefaults.defaultDirectCostVat,
      jobVat: "Yes",
    });
    setEditingJob({
      id: "new",
      rowNumber: null,
      type: "",
      client: "",
      jobName: "",
      projectRetainer: "Project",
      invoiceFrequency: "monthly",
      likelihood: "",
      revenue: formatMoney(0, 2, currencySymbol, thousandsSeparator),
      directCosts: formatMoney(0, 2, currencySymbol, thousandsSeparator),
      isJobCosting: isClientJobCosting,
      isDualDirectCostsV2: Boolean(data?.isDualDirectCostsV2 ?? data?.formOptions?.isDualDirectCostsV2),
      useDirectContractorCosts: Boolean(data?.useDirectContractorCosts ?? data?.formOptions?.useDirectContractorCosts),
      useDirectPassthroughCosts: Boolean(data?.useDirectPassthroughCosts ?? data?.formOptions?.useDirectPassthroughCosts),
      jobCostingPct: Number(data?.jobCostingPct ?? data?.formOptions?.jobCostingPct) || 0,
      jobCostingOptOut: false,
      revenueOrIncomeMode: String(data?.revenueOrIncomeMode || data?.formOptions?.revenueOrIncomeMode || data?.mode || "Revenue").trim() || "Revenue",
      rechargedExpenses: "",
      contractorCosts: "",
      externalCosts: "",
      startDate: getTodayLocalIsoDate(),
      endDate: "",
      noEndDate: false,
      productLine: "",
      leadSource: "",
      vat: "Yes",
      projectCode: "",
      dateConfirmed: getTodayLocalIsoDate(),
      _creationOrigin: "manual",
      _dateConfirmedManuallyEdited: false,
      inheritedPlaceholderDefaults: null,
      childRowNumbers: [],
      invoices: [{ num: 1, amount: "", ref: "", sendDate: "", days: defaultDaysStr, status: "" }],
      directExpenses: [{ num: 1, desc: "", amount: "", vat: defaultExpVat, recDate: "", days: defaultDaysStr, status: "" }],
    });
  };

  const handleOpenEditJob = (job, e) => {
    if (e) e.stopPropagation();
    setSaveError(null);
    setCustomModalHeading(null);
    setIsCrmModalUnlocked(false);
    setCrmUnlockNote("");
    setCrmUnlockPrompt(null);
    setFormulaOverridePrompt(null);
    setClosedMonthChoicePrompt(null);
    setBookingOptions({});
    setDeletePromptInvoice(null);
    setMovingPromptInvoice(null);
    setDeletePromptExpense(null);
    setMovingPromptExpense(null);
    setAdminDeleteCrmOverride(false);
    setBulkMoveTargetJobKey("");
    setBulkMoveSearch("");
    setSplitPanelOpen(false);
    setSplitScope("single_month");
    setSplitMonth("");
    setSplitNewAmount("");
    setSplitError("");

    if (job?.isVariableRetainerSeries) {
      const months = Array.isArray(job.varSeriesMonths) ? job.varSeriesMonths : [];
      const firstM = months[0] || job;
      const mWithConf = months.find((m) => String(m.dateConfirmed || "").trim() !== "") || firstM;
      const mWithCode = months.find((m) => String(m.projectCode || "").trim() !== "") || firstM;
      const noEnd = Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
      const nowDt = new Date();
      const curYmStr = `${nowDt.getFullYear()}-${String(nowDt.getMonth() + 1).padStart(2, "0")}`;

      const flatInvs = [];
      const flatExps = [];
      const monthForecasts = months.map((mr, mIdx) => {
        const mKey = String(toInputDateFormat(mr.startDate) || "").slice(0, 7);
        const mLabel = getRetainerRowMonthLabel(mr, mIdx, job);
        const mRealInvs = (mr.invoices || []).filter((inv) => {
          const r = String(inv.ref || "").trim();
          const st = String(inv.status || "").trim().toLowerCase();
          return (r && !isPlaceholderInvoice(r, st)) || st.includes("sent") || st.includes("paid");
        });
        (mr.invoices || []).forEach((inv) => {
          const amt = parseMoney(inv.amount, thousandsSeparator) || 0;
          if (!inv.ref && amt === 0 && !inv.sendDate && !inv.status) return;
          flatInvs.push({
            ...inv,
            amount: normalizeAmount(inv.amount),
            ofWhichRechgd: normalizeAmount(inv.ofWhichRechgd),
            costMonth: inv.costMonth || "",
            status: inv.status || "",
            monthRowNumber: mr.rowNumber,
            monthJobUuid: mr.jobUuid || null,
            monthKey: mKey,
            monthLabel: mLabel,
          });
        });
        (mr.directExpenses || []).forEach((exp) => {
          const amt = parseMoney(exp.amount, thousandsSeparator) || 0;
          if (!exp.desc && amt === 0 && !exp.recDate && !exp.appId && !exp.status) return;
          flatExps.push({
            ...exp,
            amount: normalizeAmount(exp.amount),
            status: exp.status || "",
            monthRowNumber: mr.rowNumber,
            monthJobUuid: mr.jobUuid || null,
            monthKey: mKey,
            monthLabel: mLabel,
          });
        });
        const revN = mr.revNum ?? (parseMoney(mr.revenue, thousandsSeparator) || 0);
        const dcN = mr.costsNum ?? (parseMoney(mr.directCosts, thousandsSeparator) || 0);
        const rechN = mr.rechargedExpensesNum ?? (parseMoney(mr.rechargedExpenses, thousandsSeparator) || 0);
        const contractorN = parseMoney(mr.contractorCosts, thousandsSeparator) || 0;
        const extN = parseMoney(mr.externalCosts, thousandsSeparator) || 0;
        return {
          rowNumber: mr.rowNumber,
          jobUuid: mr.jobUuid || null,
          monthKey: mKey,
          monthLabel: mLabel,
          revenue: String(revN),
          origRevenue: String(revN),
          directCosts: String(dcN),
          origDirectCosts: String(dcN),
          rechargedExpenses: String(rechN),
          contractorCosts: mr.contractorCosts !== undefined && String(mr.contractorCosts).trim() !== "" ? String(contractorN) : "",
          externalCosts: String(extN),
          isRevOverridden: Boolean(mr.varRetainerMeta?.overrideRev),
          isDcOverridden: Boolean(mr.varRetainerMeta?.overrideDc),
          externalSheetLinks: mr.externalSheetLinks || null,
          invoiced: mRealInvs.length > 0,
          resetToBase: false,
        };
      });

      setEnableSplit(false);
      setLockedMonths({});
      lockedMonthsRef.current = {};
      setVarItemMonthFilter("all");
      setShowVarMonthlyForecasts(true);
      setShowVarRechargedCol(
        monthForecasts.some((mf) => (parseFloat(mf.rechargedExpenses) || 0) > 0.005) ||
        flatInvs.some((inv) => (parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) > 0.005)
      );
      resetPipelineSectionStates(flatInvs, flatExps);
      setEditingJob({
        ...job,
        id: job.id,
        rowNumber: firstM.rowNumber || job.rowNumber,
        client: normalizeEditableClientName(job.client),
        jobName: job.seriesName || job.jobName || "",
        originalClient: normalizeEditableClientName(job.client),
        originalSeriesName: job.seriesName || job.jobName || "",
        type: "Confirmed",
        likelihood: "100%",
        projectRetainer: "Retainer",
        isVariableRetainer: true,
        isVariableRetainerSeries: true,
        projectCode: mWithCode?.projectCode || "",
        dateConfirmed: toInputDateFormat(mWithConf?.dateConfirmed || ""),
        originalDateConfirmed: toInputDateFormat(mWithConf?.dateConfirmed || ""),
        _dateConfirmedManuallyEdited: false,
        excludeFromBookings: Boolean(job?.excludeFromBookings || firstM?.excludeFromBookings),
        excludeFromBookingsReason: String(job?.excludeFromBookingsReason || firstM?.excludeFromBookingsReason || ""),
        originalRevenue: normalizeAmount(job.baseRevenue ?? job.revenue),
        originalDirectCosts: normalizeAmount(job.baseDirectCosts ?? job.directCosts),
        originalStartDate: toInputDateFormat(firstM.startDate || job.startDate),
        originalEndDate: noEnd ? "" : toInputDateFormat(job.endDate),
        originalNoEndDate: noEnd,
        vat: firstM.vat || "Yes",
        productLine: (months.find((m) => String(m.productLine || "").trim() !== "") || firstM)?.productLine || "",
        leadSource: (months.find((m) => String(m.leadSource || "").trim() !== "") || firstM)?.leadSource || "",
        revenue: normalizeAmount(job.baseRevenue ?? job.revenue),
        directCosts: normalizeAmount(job.baseDirectCosts ?? job.directCosts),
        rechargedExpenses: "",
        hasRechargedExpenses: false,
        startDate: toInputDateFormat(firstM.startDate || job.startDate),
        endDate: noEnd ? "" : toInputDateFormat(job.endDate),
        noEndDate: noEnd,
        sendDay: String(job.sendDay || 28),
        effectiveMonth: curYmStr,
        varMonthForecasts: monthForecasts,
        varSeriesMonths: months,
        invoices: flatInvs.map((inv, i) => ({ ...inv, num: i + 1 })),
        directExpenses: flatExps.map((exp, i) => ({ ...exp, num: i + 1 })),
      });
      return;
    }

    const splitStr = String(job?.splitStr || "").trim();
    if (splitStr.toLowerCase().startsWith("[split]")) {
      setEnableSplit(true);
      const rev = parseMoney(job?.revenue || 0, thousandsSeparator);
      const initialLocked = parseSplitString(splitStr, [], rev);
      setLockedMonths(initialLocked);
      lockedMonthsRef.current = initialLocked;
    } else {
      setEnableSplit(false);
      setLockedMonths({});
      lockedMonthsRef.current = {};
    }

    const hasNoEndDate = isNoEndDateSentinel(job?.endDate);
    const jobIsJobCosting = Boolean(job?.isJobCosting || isClientJobCosting);
    const defaultDaysStr = String(clientPlaceholderDefaults.defaultDaysToPay);
    const defaultExpVat = resolveDirectCostPlaceholderVat({
      defaultDirectCostVat: clientPlaceholderDefaults.defaultDirectCostVat,
      jobVat: job?.vat || "Yes",
    });
    const mappedInvs = Array.isArray(job.invoices) && job.invoices.length > 0
      ? job.invoices.map((inv, i) => ({
        ...inv,
        num: i + 1,
        amount: normalizeAmount(inv.amount),
        ofWhichRechgd: normalizeAmount(inv.ofWhichRechgd),
        costMonth: inv.costMonth || "",
        status: inv.status || "",
      }))
      : [{ num: 1, amount: "", ofWhichRechgd: "", costMonth: "", ref: "", sendDate: "", days: defaultDaysStr, status: "" }];
    const mappedExps = Array.isArray(job.directExpenses) && job.directExpenses.length > 0
      ? job.directExpenses.map((exp, i) => ({
        ...exp,
        num: i + 1,
        amount: normalizeAmount(exp.amount),
        status: exp.status || "",
      }))
      : [{ num: 1, desc: "", amount: "", vat: defaultExpVat, recDate: "", days: defaultDaysStr, status: "" }];
    resetPipelineSectionStates(mappedInvs, mappedExps);
    setEditingJob({
      ...job,
      originalType: job?.type || "",
      originalIsVariableRetainer: Boolean(job?.isVariableRetainer),
      originalCopiedToConf: Boolean(job?.copiedToConf || job?.copiedToConfirmed),
      client: normalizeEditableClientName(job?.client),
      originalClient: normalizeEditableClientName(job?.client),
      originalJobName: job?.jobName || "",
      originalProjectCode: job?.projectCode || "",
      invoiceFrequency: detectRetainerCadence(job).intervalMonths === 3 ? "quarterly" : "monthly",
      originalInvoiceFrequency: detectRetainerCadence(job).intervalMonths === 3 ? "quarterly" : "monthly",
      sendDay: String(job?.varRetainerMeta?.sendDay || 28),
      likelihood: job?.likelihood ? formatLikelihood(job.likelihood) : (String(job?.type || "").toLowerCase() === "confirmed" ? "100%" : "50%"),
      isJobCosting: jobIsJobCosting,
      isDualDirectCostsV2: Boolean(job?.isDualDirectCostsV2 ?? data?.isDualDirectCostsV2 ?? data?.formOptions?.isDualDirectCostsV2),
      useDirectContractorCosts: Boolean(job?.useDirectContractorCosts ?? data?.useDirectContractorCosts ?? data?.formOptions?.useDirectContractorCosts),
      useDirectPassthroughCosts: Boolean(job?.useDirectPassthroughCosts ?? data?.useDirectPassthroughCosts ?? data?.formOptions?.useDirectPassthroughCosts),
      jobCostingPct: Number(job?.jobCostingPct ?? data?.jobCostingPct ?? data?.formOptions?.jobCostingPct) || 0,
      jobCostingOptOut: Boolean(job?.jobCostingOptOut),
      revenueOrIncomeMode: String(job?.revenueOrIncomeMode || data?.revenueOrIncomeMode || data?.formOptions?.revenueOrIncomeMode || data?.mode || "Revenue").trim() || "Revenue",
      originalRevenue: normalizeAmount(job?.revenue),
      originalRechargedExpenses: normalizeAmount(job?.rechargedExpenses),
      rechargedExpenses: normalizeAmount(job?.rechargedExpenses),
      contractorCosts: resolveInitialContractorCostsOverride(job),
      matchContractorToBills: Boolean(job?.matchContractorToBills),
      externalCosts: normalizeAmount(job?.externalCosts),
      dateConfirmed: toInputDateFormat(job?.dateConfirmed),
      originalDateConfirmed: toInputDateFormat(job?.dateConfirmed),
      _dateConfirmedManuallyEdited: false,
      excludeFromBookings: Boolean(job?.excludeFromBookings),
      excludeFromBookingsReason: String(job?.excludeFromBookingsReason || ""),
      originalDirectCosts: normalizeAmount(job?.directCosts),
      originalStartDate: toInputDateFormat(job?.startDate),
      originalEndDate: hasNoEndDate ? "" : toInputDateFormat(job?.endDate),
      originalNoEndDate: hasNoEndDate,
      startDate: toInputDateFormat(job?.startDate),
      endDate: hasNoEndDate ? "" : toInputDateFormat(job?.endDate),
      noEndDate: hasNoEndDate,
      isDatePushed: Boolean(job?.isDatePushed),
      pushedStartDate: job?.pushedStartDate || "",
      pushedEndDate: job?.pushedEndDate || "",
      revenue: normalizeAmount(job?.revenue),
      directCosts: normalizeAmount(job?.directCosts),
      inheritedPlaceholderDefaults: null,
      childRowNumbers: Array.isArray(job.childRowNumbers) ? job.childRowNumbers : [],
      invoices: mappedInvs,
      directExpenses: mappedExps,
    });
  };
  handleOpenEditJobRef.current = handleOpenEditJob;

  useEffect(() => {
    if (!modalOnly) {
      openedExternalKeyRef.current = null;
      externalModalWasOpenedRef.current = false;
      return;
    }
    if (!externalOpenJobTarget) {
      openedExternalKeyRef.current = null;
      return;
    }
    if (!allGroupedJobs || !jobsData) return;

    const targetSeriesId = String(externalOpenJobTarget.retainerSeriesId || "").trim();
    const targetJobId = String(externalOpenJobTarget.jobId || externalOpenJobTarget.jobUuid || "").trim();
    const rawCode = String(externalOpenJobTarget.projectCode || "").trim().toLowerCase();
    const targetCode = ["-", "n/a", "none"].includes(rawCode) ? "" : rawCode;
    const targetCustomer = normalizeEditableClientName(
      externalOpenJobTarget.customerName ||
      externalOpenJobTarget.endClientName ||
      (typeof externalOpenJobTarget.client === "string" ? externalOpenJobTarget.client : "") ||
      ""
    ).toLowerCase();
    const rawJobStr = String(externalOpenJobTarget.jobName || "").trim();
    const strippedVarTag = rawJobStr.replace(/\s*\[VAR-RET:[^\]]*\]/i, "").trim();
    const strippedMonthSuffix = strippedVarTag.replace(/\s+-\s+[A-Za-z]{3,9}\s+\d{2,4}$/, "").trim();
    const rawStage = String(
      externalOpenJobTarget.stage || externalOpenJobTarget.tabName || externalOpenJobTarget.type || ""
    ).trim().toLowerCase();
    const targetStage = rawStage === "pipeline" ? "pipeline" : rawStage === "confirmed" ? "confirmed" : "";
    const targetRowNum =
      Number(
        externalOpenJobTarget.rowNum ??
        externalOpenJobTarget.rowNumber ??
        externalOpenJobTarget.confirmedRow ??
        0
      ) || null;

    const reqKey = String(
      externalOpenJobTarget.requestKey ||
        targetSeriesId ||
        targetJobId ||
        (targetRowNum ? `${targetStage}:${targetRowNum}` : "") ||
        rawJobStr ||
        ""
    );
    if (!reqKey || openedExternalKeyRef.current === reqKey) return;

    const candidates = [...allGroupedJobs, ...(Array.isArray(jobsData?.all) ? jobsData.all : [])];
    const rowMatchesNum = (j) => {
      if (!targetRowNum) return false;
      if (Number(j?.rowNumber) === targetRowNum) return true;
      if (Array.isArray(j?.varSeriesMonths) && j.varSeriesMonths.some((m) => Number(m?.rowNumber) === targetRowNum)) {
        return true;
      }
      if (Array.isArray(j?.childRows) && j.childRows.some((r) => Number(r?.rowNumber) === targetRowNum)) {
        return true;
      }
      return false;
    };
    const stageMatches = (j) => !targetStage || String(j?.type || "").trim().toLowerCase() === targetStage;
    const pickBestMatch = (list) => {
      if (!Array.isArray(list) || list.length === 0) return null;
      const stageList = targetStage ? list.filter(stageMatches) : list;
      const pool = stageList.length > 0 ? stageList : list;
      if (targetRowNum) {
        const byRow = pool.find(rowMatchesNum);
        if (byRow) return byRow;
      }
      if (targetCustomer && rawJobStr) {
        const targetLower = rawJobStr.toLowerCase();
        const byCustName = pool.find(
          (j) =>
            normalizeEditableClientName(j?.client).toLowerCase() === targetCustomer &&
            (String(j?.jobName || "").trim().toLowerCase() === targetLower ||
              String(j?.seriesName || "").trim().toLowerCase() === targetLower)
        );
        if (byCustName) return byCustName;
      }
      return pool[0] || null;
    };

    let matched = null;
    if (targetSeriesId) {
      const seriesMatches = candidates.filter(
        (j) =>
          j?.retainerSeriesId === targetSeriesId ||
          (Array.isArray(j?.varSeriesMonths) && j.varSeriesMonths.some((m) => m?.retainerSeriesId === targetSeriesId))
      );
      matched = pickBestMatch(seriesMatches);
    }
    if (!matched && targetJobId) {
      const uuidMatches = candidates.filter(
        (j) =>
          j?.jobUuid === targetJobId ||
          (Array.isArray(j?.varSeriesMonths) && j.varSeriesMonths.some((m) => m?.jobUuid === targetJobId)) ||
          (Array.isArray(j?.childRows) && j.childRows.some((r) => r?.jobUuid === targetJobId))
      );
      matched = pickBestMatch(uuidMatches);
    }
    if (!matched && targetCode) {
      const codeMatches = candidates.filter(
        (j) => String(j?.projectCode || "").trim().toLowerCase() === targetCode
      );
      matched = pickBestMatch(codeMatches);
    }
    const nameCandidates = Array.from(
      new Set(
        [
          rawJobStr.toLowerCase(),
          String(externalOpenJobTarget.rawJobName || "").trim().toLowerCase(),
          strippedVarTag.toLowerCase(),
          strippedMonthSuffix.toLowerCase(),
        ].filter(Boolean)
      )
    );
    const matchesJobNames = (j) => {
      const jNames = [
        String(j?.seriesName || "").trim().toLowerCase(),
        String(j?.jobName || "").trim().toLowerCase(),
        ...(Array.isArray(j?.varSeriesMonths)
          ? j.varSeriesMonths.map((m) => String(m?.jobName || "").trim().toLowerCase())
          : []),
      ].filter(Boolean);
      return nameCandidates.some((targetN) => jNames.includes(targetN));
    };
    if (!matched && nameCandidates.length > 0) {
      const customerNameMatches = candidates.filter((j) => {
        const jCust = normalizeEditableClientName(j?.client).toLowerCase();
        if (targetCustomer && jCust !== targetCustomer) return false;
        return matchesJobNames(j);
      });
      matched = pickBestMatch(customerNameMatches);
    }
    if (!matched && targetRowNum) {
      const rowMatches = candidates.filter(rowMatchesNum);
      matched = pickBestMatch(rowMatches);
    }
    if (!matched && nameCandidates.length > 0 && targetCustomer) {
      const nameOnlyMatches = candidates.filter(matchesJobNames);
      matched = pickBestMatch(nameOnlyMatches);
    }

    openedExternalKeyRef.current = reqKey;
    if (matched && typeof handleOpenEditJobRef.current === "function") {
      handleOpenEditJobRef.current(matched);
    } else if (!isLoading) {
      onCloseExternalJobModalRef.current?.();
    }
  }, [modalOnly, externalOpenJobTarget, allGroupedJobs, jobsData, isLoading]);

  useEffect(() => {
    if (!modalOnly) {
      externalModalWasOpenedRef.current = false;
      return;
    }
    if (editingJob) {
      externalModalWasOpenedRef.current = true;
      return;
    }
    if (externalModalWasOpenedRef.current) {
      externalModalWasOpenedRef.current = false;
      onCloseExternalJobModalRef.current?.();
    }
  }, [modalOnly, editingJob]);

  const handleDuplicateJobClick = (job) => {
    if (isCrmDeal(job, crmTool, crmDrives)) {
      setCrmWarningPrompt({ type: "duplicate", job });
      return;
    }
    applyDuplicateJob(job);
  };

  const handleRenewalJobClick = (job) => {
    if (isCrmDeal(job, crmTool, crmDrives)) {
      setCrmWarningPrompt({ type: "renewal", job });
      return;
    }
    applyRenewalJob(job);
  };

  const applyDuplicateJob = (job) => {
    if (!job) return;
    setSaveError(null);
    setBookingOptions({});
    setEnableSplit(false);
    setLockedMonths({});
    lockedMonthsRef.current = {};

    const newJobName = generateDuplicateJobName(job.jobName);
    const hasNoEndDate = Boolean(job.noEndDate || isNoEndDateSentinel(job.endDate));
    const jobIsJobCosting = Boolean(job?.isJobCosting || isClientJobCosting);
    const inheritedPlaceholderDefaults = extractCopiedJobPlaceholderDefaults(job);
    const defaultExpVat = resolveDirectCostPlaceholderVat({
      directCostVatOverride: inheritedPlaceholderDefaults?.directCostVat,
      defaultDirectCostVat: clientPlaceholderDefaults.defaultDirectCostVat,
      jobVat: job.vat || "Yes",
    });
    const defaultInvDays = String(inheritedPlaceholderDefaults?.invoiceDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
    const defaultExpDays = String(inheritedPlaceholderDefaults?.expenseDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
    resetPipelineSectionStates([], []);

    setCustomModalHeading("Add new job (duplicated)");
    setEditingJob({
      id: "new",
      rowNumber: null,
      parentId: undefined,
      childRowNumbers: [],
      type: "",
      likelihood: "",
      client: normalizeEditableClientName(job.client),
      jobName: newJobName,
      projectRetainer: job.projectRetainer || "Project",
      isVariableRetainer: Boolean(job.isVariableRetainer),
      revenue: normalizeAmount(job.revenue),
      directCosts: normalizeAmount(job.directCosts),
      isJobCosting: jobIsJobCosting,
      isDualDirectCostsV2: Boolean(job?.isDualDirectCostsV2 ?? data?.isDualDirectCostsV2 ?? data?.formOptions?.isDualDirectCostsV2),
      useDirectContractorCosts: Boolean(job?.useDirectContractorCosts ?? data?.useDirectContractorCosts ?? data?.formOptions?.useDirectContractorCosts),
      useDirectPassthroughCosts: Boolean(job?.useDirectPassthroughCosts ?? data?.useDirectPassthroughCosts ?? data?.formOptions?.useDirectPassthroughCosts),
      jobCostingPct: Number(job?.jobCostingPct ?? data?.jobCostingPct ?? data?.formOptions?.jobCostingPct) || 0,
      jobCostingOptOut: Boolean(job?.jobCostingOptOut),
      revenueOrIncomeMode: String(job?.revenueOrIncomeMode || data?.revenueOrIncomeMode || data?.formOptions?.revenueOrIncomeMode || data?.mode || "Revenue").trim() || "Revenue",
      rechargedExpenses: normalizeAmount(job.rechargedExpenses),
      contractorCosts: resolveInitialContractorCostsOverride(job),
      matchContractorToBills: false,
      externalCosts: normalizeAmount(job.externalCosts),
      startDate: toInputDateFormat(job.startDate),
      endDate: hasNoEndDate ? "" : toInputDateFormat(job.endDate),
      noEndDate: hasNoEndDate,
      productLine: job.productLine || "",
      leadSource: resolveDefaultStretchLeadSource(leadSourceOptions) || job.leadSource || "",
      vat: job.vat || "Yes",
      projectCode: "",
      dateConfirmed: getTodayLocalIsoDate(),
      _creationOrigin: "duplicate",
      _dateConfirmedManuallyEdited: false,
      inheritedPlaceholderDefaults,
      _copiedDirectCostVatFromSource: Boolean(inheritedPlaceholderDefaults?.directCostVat),
      invoices: [{ num: 1, amount: "", ref: "", sendDate: "", days: defaultInvDays, status: "" }],
      directExpenses: [{ num: 1, desc: "", amount: "", vat: defaultExpVat, recDate: "", days: defaultExpDays, status: "" }],
    });
  };

  const applyRenewalJob = (job) => {
    if (!job) return;
    setSaveError(null);
    setBookingOptions({});
    setEnableSplit(false);
    setLockedMonths({});
    lockedMonthsRef.current = {};

    const dates = calculateRenewalDates(job.startDate, job.endDate);
    if (!dates) {
      setSaveError("Cannot create a renewal for a retainer job without an end date.");
      return;
    }

    const renewalJobName = generateRenewalJobName(job.jobName, dates.renewalStartDate);
    const jobIsJobCosting = Boolean(job?.isJobCosting || isClientJobCosting);
    const inheritedPlaceholderDefaults = extractCopiedJobPlaceholderDefaults(job);
    const defaultExpVat = resolveDirectCostPlaceholderVat({
      directCostVatOverride: inheritedPlaceholderDefaults?.directCostVat,
      defaultDirectCostVat: clientPlaceholderDefaults.defaultDirectCostVat,
      jobVat: job.vat || "Yes",
    });
    const defaultInvDays = String(inheritedPlaceholderDefaults?.invoiceDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
    const defaultExpDays = String(inheritedPlaceholderDefaults?.expenseDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
    resetPipelineSectionStates([], []);

    setCustomModalHeading("Add renewal in pipeline");
    setEditingJob({
      id: "new",
      rowNumber: null,
      parentId: undefined,
      childRowNumbers: [],
      type: "Pipeline",
      likelihood: "50%",
      client: normalizeEditableClientName(job.client),
      jobName: renewalJobName,
      projectRetainer: "Retainer",
      invoiceFrequency: detectRetainerCadence(job).intervalMonths === 3 ? "quarterly" : "monthly",
      revenue: normalizeAmount(job.revenue),
      directCosts: normalizeAmount(job.directCosts),
      isJobCosting: jobIsJobCosting,
      isDualDirectCostsV2: Boolean(job?.isDualDirectCostsV2 ?? data?.isDualDirectCostsV2 ?? data?.formOptions?.isDualDirectCostsV2),
      useDirectContractorCosts: Boolean(job?.useDirectContractorCosts ?? data?.useDirectContractorCosts ?? data?.formOptions?.useDirectContractorCosts),
      useDirectPassthroughCosts: Boolean(job?.useDirectPassthroughCosts ?? data?.useDirectPassthroughCosts ?? data?.formOptions?.useDirectPassthroughCosts),
      jobCostingPct: Number(job?.jobCostingPct ?? data?.jobCostingPct ?? data?.formOptions?.jobCostingPct) || 0,
      jobCostingOptOut: Boolean(job?.jobCostingOptOut),
      revenueOrIncomeMode: String(job?.revenueOrIncomeMode || data?.revenueOrIncomeMode || data?.formOptions?.revenueOrIncomeMode || data?.mode || "Revenue").trim() || "Revenue",
      rechargedExpenses: normalizeAmount(job.rechargedExpenses),
      contractorCosts: resolveInitialContractorCostsOverride(job),
      matchContractorToBills: false,
      externalCosts: normalizeAmount(job.externalCosts),
      startDate: dates.startDateISO,
      endDate: dates.endDateISO,
      noEndDate: false,
      productLine: job.productLine || "",
      leadSource: resolveDefaultStretchLeadSource(leadSourceOptions) || job.leadSource || "",
      vat: job.vat || "Yes",
      projectCode: "",
      dateConfirmed: getTodayLocalIsoDate(),
      _creationOrigin: "renewal",
      _dateConfirmedManuallyEdited: false,
      inheritedPlaceholderDefaults,
      _copiedDirectCostVatFromSource: Boolean(inheritedPlaceholderDefaults?.directCostVat),
      invoices: [{ num: 1, amount: "", ref: "", sendDate: "", days: defaultInvDays, status: "" }],
      directExpenses: [{ num: 1, desc: "", amount: "", vat: defaultExpVat, recDate: "", days: defaultExpDays, status: "" }],
    });
  };

  const handleSplitFixedRetainer = async (overrideOpts = null) => {
    if (!editingJob || splitSaving || isReadOnly) return;
    const isOptsObj = overrideOpts && typeof overrideOpts === "object" && !overrideOpts.nativeEvent && !overrideOpts.target;
    const rawMonth = String(isOptsObj && overrideOpts.splitMonthOverride !== undefined ? overrideOpts.splitMonthOverride : (splitMonth || "")).trim();
    if (!/^\d{4}-\d{2}$/.test(rawMonth)) {
      setSplitError("Please choose a valid effective month.");
      return false;
    }
    const [yrStr, moStr] = rawMonth.split("-");
    const changeYear = parseInt(yrStr, 10);
    const changeMonth = parseInt(moStr, 10) - 1;
    if (!Number.isFinite(changeYear) || !Number.isFinite(changeMonth) || changeMonth < 0 || changeMonth > 11) {
      setSplitError("Please choose a valid effective month.");
      return false;
    }
    const revInput = isOptsObj && overrideOpts.newMonthlyRevenueOverride !== undefined ? overrideOpts.newMonthlyRevenueOverride : splitNewAmount;
    const parsedAmt = parseMoney(revInput, thousandsSeparator);
    if (!Number.isFinite(parsedAmt) || parsedAmt <= 0) {
      setSplitError("Please enter a valid positive monthly revenue amount.");
      return false;
    }
    const hasDcOverride = isOptsObj && overrideOpts.newMonthlyDirectCostsOverride !== undefined && String(overrideOpts.newMonthlyDirectCostsOverride).trim() !== "";
    const parsedDc = hasDcOverride ? parseMoney(overrideOpts.newMonthlyDirectCostsOverride, thousandsSeparator) : NaN;
    if (hasDcOverride && (!Number.isFinite(parsedDc) || parsedDc < 0)) {
      setSplitError("Please enter a valid non-negative monthly direct costs amount.");
      return false;
    }

    setSplitSaving(true);
    setSplitError("");
    try {
      const requestBody = {
        action: "change_retainer_monthly_amount",
        clientId,
        clientName,
        client: editingJob.client || "",
        jobName: editingJob.jobName || "",
        rowNumber: editingJob.rowNumber,
        code: editingJob.projectCode || "",
        ...(editingJob.jobUuid ? { jobUuid: editingJob.jobUuid } : {}),
        ...(editingJob.retainerSeriesId ? { retainerSeriesId: editingJob.retainerSeriesId } : {}),
        changeMonth,
        changeYear,
        newMonthlyAmount: parsedAmt,
        ...(hasDcOverride ? { newMonthlyDirectCosts: parsedDc } : {}),
        ...(canOverrideCrm && isCrmModalUnlocked
          ? { crmOverride: true, ...(crmUnlockNote ? { crmOverrideNote: crmUnlockNote } : {}) }
          : {}),
        ...(canManageAdvanced && Object.keys(bookingOptions || {}).length > 0 ? { bookingOptions } : {}),
      };
      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(requestBody),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        const rawErr = resData?.error || "Failed to split retainer.";
        setSplitError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
        return false;
      }
      setSplitPanelOpen(false);
      setSplitScope("from_month_onward");
      setSplitMonth("");
      setSplitNewAmount("");
      setEditingJob(null);
      if (onRefresh) await onRefresh();
      return true;
    } catch (err) {
      const rawErr = err?.message || "Failed to split retainer.";
      setSplitError(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
      return false;
    } finally {
      setSplitSaving(false);
    }
  };

  useEffect(() => {
    if (!editingJob?.isVariableRetainerSeries || !showVarMonthlyForecasts) return;
    const container = varForecastScrollRef.current;
    if (!container) return;
    const raf = typeof requestAnimationFrame === "function"
      ? requestAnimationFrame(() => {
          const curRow = container.querySelector('[data-current-month="true"]');
          if (curRow && typeof curRow.scrollIntoView === "function") {
            curRow.scrollIntoView({ block: "center" });
          }
        })
      : null;
    return () => {
      if (raf !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(raf);
      }
    };
  }, [editingJob?.id, editingJob?.isVariableRetainerSeries, showVarMonthlyForecasts]);

  // Uneven Revenue Split calculations
  const isProject = String(editingJob?.projectRetainer || "Project").toLowerCase() === "project";
  const clientSplitEnabled = data?.formOptions?.splitEnabled !== undefined
    ? data.formOptions.splitEnabled
    : (data?.splitEnabled !== undefined ? data.splitEnabled : true);
  const hasExistingSplit = Boolean(editingJob?.splitStr && String(editingJob.splitStr).trim().toLowerCase().startsWith("[split]"));
  const isSplitSectionVisible = isProject && (clientSplitEnabled || hasExistingSplit || enableSplit);

  const { splitMonths, splitDateError } = useMemo(() => {
    if (!editingJob?.startDate || !editingJob?.endDate) {
      return { splitMonths: [], splitDateError: "Please enter a start date and end date to split revenue." };
    }
    const sDate = parseDate(editingJob.startDate);
    const eDate = parseDate(editingJob.endDate);
    if (!sDate || !eDate) {
      return { splitMonths: [], splitDateError: "Please enter a start date and end date to split revenue." };
    }
    let currYear = sDate.getFullYear();
    let currMonth = sDate.getMonth();
    const endYear = eDate.getFullYear();
    const endMonth = eDate.getMonth();

    if (new Date(currYear, currMonth, 1) > new Date(endYear, endMonth, 1)) {
      return { splitMonths: [], splitDateError: "End date must be after start date." };
    }

    const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const mList = [];
    while (currYear < endYear || (currYear === endYear && currMonth <= endMonth)) {
      mList.push(`${monthNames[currMonth]}-${String(currYear).slice(-2)}`);
      currMonth++;
      if (currMonth > 11) {
        currMonth = 0;
        currYear++;
      }
    }
    return { splitMonths: mList, splitDateError: "" };
  }, [editingJob?.startDate, editingJob?.endDate]);

  const totRev = useMemo(() => {
    return parseMoney(editingJob?.revenue || 0, thousandsSeparator);
  }, [editingJob?.revenue, thousandsSeparator]);

  const { validLocked, lockedSum, lockedCount, remaining, unlockedCount, evenSplit } = useMemo(() => {
    const vLocked = {};
    let lSum = 0;
    let lCount = 0;
    splitMonths.forEach((m) => {
      const k = m.toLowerCase();
      if (lockedMonths[k] !== undefined) {
        vLocked[k] = lockedMonths[k];
        lSum += lockedMonths[k];
        lCount++;
      }
    });
    const rem = totRev - lSum;
    const uCount = splitMonths.length - lCount;
    const eSplit = uCount > 0 ? rem / uCount : 0;
    return {
      validLocked: vLocked,
      lockedSum: lSum,
      lockedCount: lCount,
      remaining: rem,
      unlockedCount: uCount,
      evenSplit: eSplit,
    };
  }, [splitMonths, lockedMonths, totRev]);

  const { isSplitError, splitErrorText } = useMemo(() => {
    if (!enableSplit) return { isSplitError: false, splitErrorText: "" };
    if (splitDateError) return { isSplitError: true, splitErrorText: splitDateError };
    if (isNaN(totRev) || totRev <= 0) return { isSplitError: true, splitErrorText: "Please enter a valid total revenue." };
    if (lockedSum > totRev + 0.05) return { isSplitError: true, splitErrorText: "Allocated revenue exceeds the total job revenue." };
    if (unlockedCount === 0 && Math.abs(remaining) > 0.05) {
      return { isSplitError: true, splitErrorText: "Total allocated revenue does not perfectly match the job revenue." };
    }
    return { isSplitError: false, splitErrorText: "" };
  }, [enableSplit, splitDateError, totRev, lockedSum, unlockedCount, remaining]);

  const formatSummaryNum = (num) =>
    Number.isInteger(num)
      ? num.toLocaleString()
      : num.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 });

  const resolveVarTargetMonthMeta = (jobObj) => {
    const list = Array.isArray(jobObj?.varMonthForecasts) ? jobObj.varMonthForecasts : [];
    if (list.length === 0) return null;
    if (varItemMonthFilter && varItemMonthFilter !== "all") {
      const picked = list.find(
        (m) => String(m.jobUuid || m.monthKey || m.rowNumber || "") === String(varItemMonthFilter)
      );
      if (picked) return picked;
    }
    const nowDt = new Date();
    const curYm = `${nowDt.getFullYear()}-${String(nowDt.getMonth() + 1).padStart(2, "0")}`;
    return list.find((m) => m.monthKey === curYm) || list[0];
  };

  const addInvoice = () => {
    setEditingJob((prev) => {
      const tm = prev?.isVariableRetainerSeries ? resolveVarTargetMonthMeta(prev) : null;
      const defaultInvDays = String(prev?.inheritedPlaceholderDefaults?.invoiceDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
      return {
        ...prev,
        invoices: [
          ...(prev.invoices || []),
          {
            num: (prev.invoices?.length || 0) + 1,
            amount: "",
            ofWhichRechgd: "",
            costMonth: "",
            ref: "",
            sendDate: "",
            days: defaultInvDays,
            status: "",
            ...(tm ? { monthRowNumber: tm.rowNumber, monthJobUuid: tm.jobUuid || null, monthKey: tm.monthKey, monthLabel: tm.monthLabel } : {}),
          },
        ],
      };
    });
  };

  const removeInvoice = (idx) => {
    setEditingJob((prev) => ({
      ...prev,
      invoices: prev.invoices.filter((_, i) => i !== idx),
    }));
  };

  const updateInvoice = (idx, field, val) => {
    setEditingJob((prev) => {
      const invs = [...(prev.invoices || [])];
      invs[idx] = { ...invs[idx], [field]: val };
      return { ...prev, invoices: invs };
    });
  };

  const addExpense = () => {
    setEditingJob((prev) => {
      const tm = prev?.isVariableRetainerSeries ? resolveVarTargetMonthMeta(prev) : null;
      const defaultExpVat = resolveDefaultExpenseVatForJob(prev);
      const defaultExpDays = String(prev?.inheritedPlaceholderDefaults?.expenseDaysToPay ?? clientPlaceholderDefaults.defaultDaysToPay);
      return {
        ...prev,
        directExpenses: [
          ...(prev.directExpenses || []),
          {
            num: (prev.directExpenses?.length || 0) + 1,
            desc: "",
            amount: "",
            vat: defaultExpVat,
            recDate: "",
            days: defaultExpDays,
            status: "",
            ...(tm ? { monthRowNumber: tm.rowNumber, monthJobUuid: tm.jobUuid || null, monthKey: tm.monthKey, monthLabel: tm.monthLabel } : {}),
          },
        ],
      };
    });
  };

  const removeExpense = (idx) => {
    setEditingJob((prev) => ({
      ...prev,
      directExpenses: prev.directExpenses.filter((_, i) => i !== idx),
    }));
  };

  const updateExpense = (idx, field, val) => {
    setEditingJob((prev) => {
      const exps = [...(prev.directExpenses || [])];
      exps[idx] = { ...exps[idx], [field]: val };
      return { ...prev, directExpenses: exps };
    });
  };

  const handleConfirmJob = async () => {
    if (isReadOnly || (!editingJob?.jobUuid && !editingJob?.rowNumber)) return;
    if (isEditingCrmPipelineDeal && !(canOverrideCrm && isCrmModalUnlocked)) {
      if (canOverrideCrm) {
        setCrmUnlockPrompt({
          crmDisplayName,
          jobLabel: `${formatClientNameDisplay(editingJob.client)} - ${editingJob.jobName || ""}`,
          isConfirmed: false,
        });
      } else {
        setSaveError(`CRM pipeline deals cannot be manually promoted to confirmed. This must be updated directly in ${crmDisplayName}.`);
      }
      return;
    }
    setIsConfirming(true);
    setSaveError(null);
    try {
      const res = await fetch("/api/portal/confirm-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          pipelineRow: editingJob.rowNumber,
          ...(editingJob.jobUuid ? { jobUuid: editingJob.jobUuid } : {}),
          ...(canManageAdvanced && isCrmModalUnlocked
            ? { crmOverride: true, ...(crmUnlockNote ? { crmOverrideNote: crmUnlockNote } : {}) }
            : {}),
        }),
      });
      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to confirm job");
      }
      setEditingJob(null);
      setIsCrmModalUnlocked(false);
      setCrmUnlockNote("");
      if (onRefresh) {
        onRefresh();
        if (resData.backgroundProvisioning) {
          setTimeout(() => onRefresh(), 4000);
          setTimeout(() => onRefresh(), 8000);
        }
      }
    } catch (err) {
      console.error("Confirm job error:", err);
      setSaveError(isSysAdmin ? (err.message || "Failed to confirm job") : sanitizeSpreadsheetTerms(err.message || "Failed to confirm job"));
    } finally {
      setIsConfirming(false);
    }
  };

  const handleUnconfirmJob = async () => {
    if (isReadOnly || (!editingJob?.jobUuid && !editingJob?.rowNumber)) return;
    if (isEditingCrmDeal && !(canOverrideCrm && isCrmModalUnlocked)) {
      if (canOverrideCrm) {
        setCrmUnlockPrompt({
          crmDisplayName,
          jobLabel: `${formatClientNameDisplay(editingJob.client)} - ${editingJob.jobName || ""}`,
          isConfirmed: true,
        });
      } else {
        setSaveError(`Synced with ${crmDisplayName} — unlock CRM fields first.`);
      }
      return;
    }
    const hasActualInvoices = (editingJob.invoices || []).some(
      (inv) => Boolean(inv.ref && String(inv.ref).trim() !== "" && !isPlaceholderInvoice(inv.ref, inv.status))
    );
    const hasActualExpenses = (editingJob.directExpenses || []).some((exp) => {
      const hasData = Boolean(
        (exp.amount && Math.abs(parseMoney(exp.amount, thousandsSeparator)) > 0) ||
        (exp.desc && String(exp.desc).trim() !== "") ||
        (exp.appId && String(exp.appId).trim() !== "")
      );
      return hasData && !isPlaceholderExpense(exp.appId, exp.desc, exp.status);
    });
    if (hasActualInvoices || hasActualExpenses) {
      setSaveError("Cannot unconfirm this job because it has actual invoices or expenses assigned to it.");
      return;
    }
    setIsConfirming(true);
    setSaveError(null);
    try {
      const res = await fetch("/api/portal/unconfirm-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          confirmedRow: editingJob.rowNumber,
          ...(editingJob.jobUuid ? { jobUuid: editingJob.jobUuid } : {}),
          ...(canManageAdvanced && isCrmModalUnlocked
            ? { crmOverride: true, ...(crmUnlockNote ? { crmOverrideNote: crmUnlockNote } : {}) }
            : {}),
        }),
      });
      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to unconfirm job");
      }
      setEditingJob(null);
      setIsCrmModalUnlocked(false);
      setCrmUnlockNote("");
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Unconfirm job error:", err);
      setSaveError(isSysAdmin ? (err.message || "Failed to unconfirm job") : sanitizeSpreadsheetTerms(err.message || "Failed to unconfirm job"));
    } finally {
      setIsConfirming(false);
    }
  };

  const handleDeleteJob = async (targetJob, { bulkMoveTargetJob = null, treatAsCorrection = false } = {}) => {
    if (isReadOnly || (!targetJob?.jobUuid && !targetJob?.rowNumber) || isDeleting) return;
    setIsDeleting(true);
    setSaveError(null);
    try {
      const activeRealInvoices = (() => {
        const seen = new Set();
        const out = [];
        for (const inv of targetJob.invoices || []) {
          const ref = String(inv?.ref || "").trim();
          if (!ref || isPlaceholderInvoice(ref, inv?.status)) continue;
          const rk = ref.toLowerCase();
          if (seen.has(rk)) continue;
          seen.add(rk);
          out.push(inv);
        }
        return out;
      })();
      if (bulkMoveTargetJob && activeRealInvoices.length > 0) {
        for (const inv of activeRealInvoices) {
          const moveRes = await fetch("/api/portal/assign-job-items", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId,
              clientName,
              action: "move",
              itemType: "invoice",
              itemKey: inv.ref,
              sourceJob: {
                jobUuid: targetJob?.jobUuid || targetJob?.id || null,
                tabName: targetJob?.type || "Confirmed",
                rowNum: targetJob?.rowNumber || null,
                invoiceUuid: inv?.invoiceUuid || null,
              },
              targetJob: {
                jobUuid: bulkMoveTargetJob.jobUuid || null,
                rowNum: bulkMoveTargetJob.rowNumber,
                client: normalizeEditableClientName(bulkMoveTargetJob.client),
                jobName: bulkMoveTargetJob.jobName || "",
              },
            }),
          });
          const moveData = await moveRes.json().catch(() => ({}));
          if (!moveRes.ok || !moveData?.success) {
            throw new Error(
              moveData?.error || `Failed to move invoice ${inv.ref} to the selected job. Job deletion aborted.`
            );
          }
        }
      }

      const res = await fetch("/api/portal/delete-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          tabName: targetJob.type || "Confirmed",
          rowNumber: targetJob.rowNumber,
          ...(targetJob.jobUuid ? { jobUuid: targetJob.jobUuid } : {}),
          jobName: targetJob.jobName || "",
          endClientName: normalizeEditableClientName(targetJob.client),
          isVariableRetainerSeries: Boolean(targetJob.isVariableRetainerSeries),
          seriesName: targetJob.seriesName || targetJob.jobName || "",
          ...(isSysAdmin && adminDeleteCrmOverride ? { crmOverride: true } : {}),
          ...(canManageAdvanced && (treatAsCorrection || deleteBookingCorrection)
            ? { bookingOptions: { treatAsCorrection: true } }
            : {}),
        }),
      });
      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to delete job");
      }

      setOptimisticJobs((prev) => {
        const next = { ...prev };
        if (targetJob.isVariableRetainerSeries && Array.isArray(targetJob.varSeriesMonths)) {
          for (const m of targetJob.varSeriesMonths) {
            const mKey = m.id !== undefined ? m.id : (m.jobUuid !== undefined && m.jobUuid !== null ? m.jobUuid : (m.parentId !== undefined ? m.parentId : m.rowNumber));
            if (mKey !== undefined && mKey !== null) {
              next[mKey] = {
                _deletedOptimistic: true,
                _deletedClient: normalizeEditableClientName(m.client || targetJob.client || "").toLowerCase(),
                _deletedJobName: String(m.jobName || "").trim().toLowerCase(),
              };
            }
          }
        }
        const jobKey = targetJob.id !== undefined ? targetJob.id : (targetJob.jobUuid !== undefined && targetJob.jobUuid !== null ? targetJob.jobUuid : (targetJob.parentId !== undefined ? targetJob.parentId : targetJob.rowNumber));
        if (jobKey !== undefined && jobKey !== null) {
          next[jobKey] = {
            _deletedOptimistic: true,
            _deletedClient: normalizeEditableClientName(targetJob.client || "").toLowerCase(),
            _deletedJobName: String(targetJob.jobName || "").trim().toLowerCase(),
          };
        }
        return next;
      });

      setDeleteJobPrompt(null);
      setBulkMoveTargetJobKey("");
      setBulkMoveSearch("");
      setAdminDeleteCrmOverride(false);
      setEditingJob(null);
      setIsCrmModalUnlocked(false);
      setCrmUnlockNote("");
      setCustomModalHeading(null);
      if (onRefresh) onRefresh();
      onJobDeleted?.();
    } catch (err) {
      console.error("Delete job error:", err);
      setDeleteJobPrompt(null);
      setBulkMoveTargetJobKey("");
      setBulkMoveSearch("");
      setAdminDeleteCrmOverride(false);
      setSaveError(sanitizeSpreadsheetTerms(err.message || "Failed to delete job."));
    } finally {
      setIsDeleting(false);
    }
  };

  const handleSaveJob = async (e, { confirmFormulaOverride = false, closedMonthSpreadMode = "" } = {}) => {
    if (e && typeof e.preventDefault === "function") e.preventDefault();
    if (isReadOnly) return;
    const allowBlankClient = Boolean(isPersistedEditingJob && !normalizeEditableClientName(editingJob.originalClient));
    if ((!allowBlankClient && !normalizeEditableClientName(editingJob.client)) || !editingJob.jobName?.trim()) {
      setSaveError(allowBlankClient ? "Job name is required." : "Client name and job name are required.");
      return;
    }

    if (!editingJob.type) {
      setSaveError("Please select a status.");
      return;
    }

    if (isEditingCrmPipelineDeal && String(editingJob?.type || "").toLowerCase() === "confirmed" && !(canOverrideCrm && isCrmModalUnlocked)) {
      setSaveError(`CRM pipeline deals cannot be manually promoted to confirmed. This must be updated directly in ${crmDisplayName}.`);
      return;
    }

    if (typeof document !== "undefined") {
      const formEl = document.getElementById("job-modal-form");
      const badDateInput = formEl && Array.from(formEl.querySelectorAll('input[type="date"]')).some((el) => el instanceof HTMLInputElement && el.validity?.badInput);
      if (badDateInput) {
        setSaveError("Please enter valid dates before saving.");
        return;
      }
    }

    const isRetainerSavingCheck = String(editingJob?.projectRetainer || "").toLowerCase() === "retainer";
    const allowNoEndCheck = Boolean(isRetainerSavingCheck && (editingJob.noEndDate || isNoEndDateSentinel(editingJob.endDate)));
    if (editingJob.dateConfirmed && !isValidDateInputValue(editingJob.dateConfirmed, { allowEmpty: false })) {
      setSaveError("Please enter a valid confirmation date.");
      return;
    }
    const jobDateRangeCheck = validateDateRange(editingJob.startDate, editingJob.endDate, {
      allowNoEndDate: allowNoEndCheck,
      requireStart: true,
      requireEnd: !allowNoEndCheck,
    });
    if (!jobDateRangeCheck.valid) {
      setSaveError(jobDateRangeCheck.error || "Please enter valid start and end dates.");
      return;
    }
    for (let i = 0; i < (editingJob.invoices || []).length; i++) {
      const sd = editingJob.invoices[i]?.sendDate;
      if (sd && !isValidDateInputValue(sd, { allowEmpty: false })) {
        setSaveError(`Please enter a valid sent date on invoice ${i + 1}.`);
        return;
      }
    }
    for (let i = 0; i < (editingJob.directExpenses || []).length; i++) {
      const rd = editingJob.directExpenses[i]?.recDate;
      if (rd && !isValidDateInputValue(rd, { allowEmpty: false })) {
        setSaveError(`Please enter a valid received date on direct cost ${i + 1}.`);
        return;
      }
    }

    if (enableSplit && isSplitError) {
      setSaveError(splitErrorText || "Please resolve the errors in the Uneven revenue split section before saving.");
      return;
    }

    // Over-allocation checks
    const parsedRev = parseMoney(editingJob.revenue, thousandsSeparator);
    const jobRevenue = isNaN(parsedRev) ? 0 : parsedRev;
    const isConfirmedForRech = editingJob.type === "Confirmed";
    const rechActiveOnSave = isConfirmedForRech && !isConvertingExistingToVar && isRechargedActiveForJob(editingJob);
    const parsedRech = rechActiveOnSave ? parseMoney(editingJob.rechargedExpenses, thousandsSeparator) : 0;
    const jobRecharged = Math.max(0, isNaN(parsedRech) ? 0 : parsedRech);
    const totalBillable = jobRevenue + jobRecharged;

    const isRetainerJob = String(editingJob?.projectRetainer || "").toLowerCase() === "retainer";
    const parsedDc = parseMoney(editingJob.directCosts, thousandsSeparator);
    const jobDirectCosts = isNaN(parsedDc) ? 0 : parsedDc;
    const rawLikelihoodStr = String(editingJob?.likelihood || "").trim();
    const parsedLikelihoodNum = parseFloat(rawLikelihoodStr.replace(/[%,\s]/g, ""));
    const isLikelihood100 = !isNaN(parsedLikelihoodNum) && (parsedLikelihoodNum >= 100 || (!rawLikelihoodStr.includes("%") && rawLikelihoodStr === "1"));
    const isTargetConfirmedJob = String(editingJob?.type || "").toLowerCase() === "confirmed" || isLikelihood100;

    if (isConvertingExistingToVar) {
      if (existingVarConvertEligibility && !existingVarConvertEligibility.eligible) {
        setSaveError(existingVarConvertEligibility.reason || "This job cannot be converted to a variable-rate retainer.");
        return;
      }
      if (!(jobRevenue > 0) || jobDirectCosts < 0) {
        setSaveError("Base monthly revenue must be greater than zero and direct costs cannot be negative.");
        return;
      }
      const sDay = parseInt(editingJob.sendDay, 10) || 28;
      if (sDay < 1 || sDay > 28) {
        setSaveError("Invoice send day must be between 1 and 28.");
        return;
      }

      const originalTab = String(editingJob.originalType || editingJob.type || "").toLowerCase() === "pipeline" ? "Pipeline" : "Confirmed";
      const targetTab = isTargetConfirmedJob ? "Confirmed" : "Pipeline";
      if (originalTab === targetTab) {
        const resolvedEndDateForConvert = (editingJob.noEndDate || isNoEndDateSentinel(editingJob.endDate))
          ? NO_END_DATE_SHEET_VALUE
          : editingJob.endDate;
        const normalizedLikelihoodForConvert = isTargetConfirmedJob
          ? "100%"
          : (normalizeLikelihoodInput(editingJob.likelihood) || "50%");

        setIsSaving(true);
        setSaveError(null);
        try {
          const res = await fetch("/api/portal/save-job", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "convert_job_to_variable_retainer",
              clientId,
              clientName,
              tabName: originalTab,
              rowNumber: editingJob.rowNumber,
              ...(editingJob.jobUuid ? { jobUuid: editingJob.jobUuid } : {}),
              expectedClient: editingJob.originalClient !== undefined ? editingJob.originalClient : editingJob.client,
              expectedJobName: editingJob.originalJobName !== undefined ? editingJob.originalJobName : editingJob.jobName,
              expectedProjectCode: editingJob.originalProjectCode !== undefined ? editingJob.originalProjectCode : editingJob.projectCode,
              client: editingJob.client,
              jobName: editingJob.jobName,
              projectCode: editingJob.projectCode,
              leadSource: editingJob.leadSource,
              productLine: editingJob.productLine,
              vat: editingJob.vat,
              baseRevenue: serializeAmountForSave(editingJob.revenue),
              baseDirectCosts: serializeAmountForSave(editingJob.directCosts),
              startDate: editingJob.startDate,
              endDate: resolvedEndDateForConvert,
              noEndDate: Boolean(editingJob.noEndDate),
              invoiceSendDay: sDay,
              dateConfirmed: editingJob.dateConfirmed,
              ...(originalTab === "Pipeline" ? { likelihood: normalizedLikelihoodForConvert } : {}),
            }),
          });
          const resData = await res.json();
          if (!resData.success) {
            throw new Error(sanitizeSpreadsheetTerms(resData.error || "Failed to convert job to variable-rate retainer."));
          }
          setOptimisticJobs((prev) => {
            if (!prev || editingJob.id === undefined || !(editingJob.id in prev)) return prev;
            const next = { ...prev };
            delete next[editingJob.id];
            return next;
          });
          setEditingJob(null);
          if (onRefresh) onRefresh();
        } catch (err) {
          console.error("Convert variable retainer error:", err);
          setSaveError(sanitizeSpreadsheetTerms(err.message || "An error occurred while converting."));
        } finally {
          setIsSaving(false);
        }
        return;
      }
    }

    const isPortalAutoInv = (inv) => isPlaceholderInvoice(inv?.ref, inv?.status) && isAutoPlaceholder(inv?.ref);
    const isPortalAutoExp = (exp) => {
      const id = String(exp?.appId || exp?.transactionId || "").trim();
      const desc = String(exp?.desc || "").trim();
      const st = String(exp?.status || "").trim().toLowerCase();
      const isPaid = ["paid", "complete", "part-paid (paid)"].includes(st);
      return !isPaid && (/^(PLACE-EXP|PLACE-GAP|MANUAL-ENTRY|MANUAL-GAP|UNRECON-GAP)/i.test(id) || (!id && /^placeholder/i.test(desc)));
    };

    let nonAutoInvoicesTotal = 0;
    (editingJob.invoices || []).forEach((inv) => {
      const amt = parseMoney(inv.amount, thousandsSeparator);
      const safeAmt = isNaN(amt) ? 0 : amt;
      if (!isPortalAutoInv(inv)) nonAutoInvoicesTotal += safeAmt;
    });

    let totalRechAllocated = 0;
    if (isConfirmedForRech && !isConvertingExistingToVar) {
      for (let i = 0; i < (editingJob.invoices || []).length; i++) {
        const inv = editingJob.invoices[i];
        const invAmt = Math.max(0, parseMoney(inv.amount, thousandsSeparator) || 0);
        const invRech = rechActiveOnSave ? Math.max(0, parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) : 0;
        totalRechAllocated += invRech;
        if (invRech > invAmt + 0.01) {
          setSaveError(`Recharged amount on invoice ${i + 1} (${formatGBP(invRech)}) cannot exceed the invoice total (${formatGBP(invAmt)}).`);
          return;
        }
        const costMonthStr = String(inv.costMonth || "").trim();
        if (invRech > 0 && costMonthStr.toLowerCase().startsWith("[split]")) {
          const splitEntries = extractSplitMonths(costMonthStr);
          const hasAllNumbers = splitEntries.length > 0 && splitEntries.every((e) => e.amount !== null && !isNaN(e.amount));
          const splitSum = splitEntries.reduce((s, e) => s + (e.amount || 0), 0);
          if (splitEntries.length === 0 || (hasAllNumbers && Math.abs(splitSum - invRech) > 0.02)) {
            setSaveError(`Split cost months on invoice ${i + 1} (${formatGBP(splitSum)}) must equal its recharged amount (${formatGBP(invRech)}).`);
            return;
          }
        }
      }
      const unallocRech = Math.max(0, jobRecharged - totalRechAllocated);
      const canAttachUnallocRechToAuto =
        !isRetainerJob &&
        unallocRech > 0.001 &&
        (totalBillable - nonAutoInvoicesTotal) >= (unallocRech - 0.01);
      if (
        !editingJob.isVariableRetainerSeries &&
        (totalRechAllocated > jobRecharged + 0.01 ||
          ((jobRecharged > 0.001 || totalRechAllocated > 0.001) &&
            Math.abs(totalRechAllocated - jobRecharged) > 0.01 &&
            !canAttachUnallocRechToAuto))
      ) {
        setSaveError(`Recharged amounts across invoices (${formatGBP(totalRechAllocated)}) must equal total recharged expenses (${formatGBP(jobRecharged)}) before saving.`);
        return;
      }
    }

    let nonAutoExpensesTotal = 0;
    (editingJob.directExpenses || []).forEach((exp) => {
      const amt = parseMoney(exp.amount, thousandsSeparator);
      const safeAmt = isNaN(amt) ? 0 : amt;
      if (!isPortalAutoExp(exp)) nonAutoExpensesTotal += safeAmt;
    });

    // Over-allocation check (non-blocking warning shown in modal UI)
    const _invoicesOverAllocated = !isRetainerJob && nonAutoInvoicesTotal > totalBillable + 0.01;
    const _expensesOverAllocated = !isRetainerJob && nonAutoExpensesTotal > jobDirectCosts + 0.01;

    // Under-allocation gaps are filled silently behind the scenes by /api/portal/save-job automatic placeholders.

    if (editingJob.isVariableRetainerSeries) {
      const sDay = parseInt(editingJob.sendDay, 10) || 28;
      if (sDay < 1 || sDay > 28) {
        setSaveError("Invoice send day must be between 1 and 28.");
        return;
      }
      if (!editingJob.noEndDate && !editingJob.endDate) {
        setSaveError("End date is required unless No end date is ticked.");
        return;
      }
    }

    setIsSaving(true);
    setSaveError(null);

    let splitStrResult = "";
    const activeRecMode = String(editingJob?.recognitionMode || "straight_line");
    if (closedMonthSpreadMode === "even_all") {
      splitStrResult = "";
    } else if (activeRecMode !== "straight_line" && editingJob?._phasingCompiledSplitStr !== undefined) {
      splitStrResult = String(editingJob._phasingCompiledSplitStr || "");
    } else if (enableSplit && splitMonths.length > 0 && String(editingJob?.projectRetainer || "").toLowerCase() === "project") {
      const curLocked = lockedMonthsRef.current || {};
      const vLocked = {};
      let lSum = 0;
      let lCount = 0;
      splitMonths.forEach((m) => {
        const k = m.toLowerCase();
        if (curLocked[k] !== undefined) {
          vLocked[k] = curLocked[k];
          lSum += curLocked[k];
          lCount++;
        }
      });
      const rem = totRev - lSum;
      const uCount = splitMonths.length - lCount;
      const eSplit = uCount > 0 ? rem / uCount : 0;
      splitStrResult = formatSplitString(splitMonths, /** @type {any} */ (vLocked), eSplit);
    }

    const isRetainerSaving = String(editingJob?.projectRetainer || "").toLowerCase() === "retainer";
    const resolvedEndDateForSave = isRetainerSaving && (editingJob.noEndDate || isNoEndDateSentinel(editingJob.endDate))
      ? NO_END_DATE_SHEET_VALUE
      : editingJob.endDate;

    const sanitizedInvoicesForSave = (editingJob.invoices || []).map((inv) => ({
      ...inv,
      amount: serializeAmountForSave(inv.amount),
      ofWhichRechgd: rechActiveOnSave ? serializeAmountForSave(inv.ofWhichRechgd) : "",
      costMonth: rechActiveOnSave && (parseMoney(inv.ofWhichRechgd, thousandsSeparator) || 0) > 0 ? (inv.costMonth || "") : "",
    }));

    const sanitizedExpensesForSave = (editingJob.directExpenses || []).map((exp) => ({
      ...exp,
      amount: serializeAmountForSave(exp.amount),
    }));

    const normalizedLikelihoodForSave = isTargetConfirmedJob
      ? "100%"
      : (normalizeLikelihoodInput(editingJob.likelihood) || "50%");

    const jobToSave = {
      ...editingJob,
      likelihood: normalizedLikelihoodForSave,
      revenue: serializeAmountForSave(editingJob.revenue),
      directCosts: serializeAmountForSave(editingJob.directCosts),
      ...(editingJob.contractorCosts !== undefined ? { contractorCosts: serializeAmountForSave(editingJob.contractorCosts) } : {}),
      ...(editingJob.externalCosts !== undefined ? { externalCosts: serializeAmountForSave(editingJob.externalCosts) } : {}),
      ...(editingJob.jobCostingOptOut !== undefined ? { jobCostingOptOut: Boolean(editingJob.jobCostingOptOut) } : {}),
      matchContractorToBills: Boolean(
        isTargetConfirmedJob &&
        !isRetainerSaving &&
        (editingJob.isJobCosting || isClientJobCosting || editingJob.isDualDirectCostsV2 || data?.isDualDirectCostsV2) &&
        editingJob.matchContractorToBills
      ),
      rechargedExpenses: rechActiveOnSave ? serializeAmountForSave(editingJob.rechargedExpenses) : "",
      invoices: sanitizedInvoicesForSave,
      directExpenses: sanitizedExpensesForSave,
      endDate: resolvedEndDateForSave,
      noEndDate: Boolean(isRetainerSaving && editingJob.noEndDate),
      ...(isRetainerSaving && editingJob.isVariableRetainer
        ? {
            isVariableRetainer: true,
            retainerMode: "variable",
            ...(editingJob.sendDay ? { invoiceSendDay: Math.min(28, Math.max(1, parseInt(editingJob.sendDay, 10) || 28)) } : {}),
          }
        : {}),
      ...(isRetainerSaving && !editingJob.isVariableRetainer && !editingJob.isVariableRetainerSeries
        ? {
            invoiceFrequency: editingJob.invoiceFrequency === "quarterly" ? "quarterly" : "monthly",
          }
        : {}),
      ...(editingJob.isVariableRetainerSeries
        ? {
            isVariableRetainerSeries: true,
            originalClient: editingJob.originalClient || editingJob.client,
            originalSeriesName: editingJob.originalSeriesName || editingJob.seriesName || editingJob.jobName,
            sendDay: Math.min(28, Math.max(1, parseInt(editingJob.sendDay, 10) || 28)),
            effectiveMonth: editingJob.effectiveMonth || "",
            varMonthForecasts: Array.isArray(editingJob.varMonthForecasts) ? editingJob.varMonthForecasts : [],
          }
        : {}),
      splitStr: splitStrResult,
      excludeFromBookings: Boolean(editingJob.excludeFromBookings),
      excludeFromBookingsReason: String(editingJob.excludeFromBookingsReason || ""),
      ...(editingJob._lifecycleMutated ? { preserveServerRetainerTimeline: true } : {}),
      ...(editingJob.inheritedPlaceholderDefaults ? { inheritedPlaceholderDefaults: editingJob.inheritedPlaceholderDefaults } : {}),
      ...(editingJob._creationOrigin ? { creationOrigin: editingJob._creationOrigin } : {}),
    };

    try {
      const res = await fetch("/api/portal/save-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          job: jobToSave,
          ...(canManageAdvanced && isCrmModalUnlocked
            ? { crmOverride: true, ...(crmUnlockNote ? { crmOverrideNote: crmUnlockNote } : {}) }
            : {}),
          ...(canManageAdvanced && Object.keys(bookingOptions || {}).length > 0 ? { bookingOptions } : {}),
          ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
          ...(closedMonthSpreadMode ? { closedMonthSpreadMode } : {}),
        }),
      });

      const resData = await res.json();
      if (res.status === 409 && resData?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: Array.isArray(resData.formulaConflicts) ? resData.formulaConflicts : [],
          message: resData.error || "",
        });
        return;
      }
      if (res.status === 409 && resData?.requiresClosedMonthChoice) {
        setClosedMonthChoicePrompt({
          impact: resData.closedMonthImpact || {},
          message: resData.error || "",
          selectedMode: "even_all",
        });
        return;
      }
      if (!resData.success) {
        throw new Error(resData.error || "Failed to save job");
      }

      // Optimistically update local job state immediately so new/promoted job is visible with zero delay
      const savedJob = { ...jobToSave };
      if (resData.recognitionMode) {
        savedJob.recognitionMode = resData.recognitionMode;
      }
      if (resData.compiledSplitTagString !== undefined) {
        savedJob.splitStr = resData.compiledSplitTagString;
        savedJob.unevenSplit = resData.compiledSplitTagString;
      } else if (closedMonthSpreadMode === "even_all") {
        savedJob.recognitionMode = "straight_line";
        savedJob.splitStr = "";
        savedJob.unevenSplit = "";
      }
      const parsedRev = parseMoney(savedJob.revenue, thousandsSeparator);
      const parsedDc = parseMoney(savedJob.directCosts, thousandsSeparator);
      const targetType = isTargetConfirmedJob ? "Confirmed" : "Pipeline";
      const canonicalId = resData.rowNumber
        ? `${targetType.toLowerCase()}-${resData.rowNumber}`
        : (resData.jobUuid ? `${targetType.toLowerCase()}-${resData.jobUuid}` : savedJob.id);
      savedJob.id = canonicalId;
      savedJob.client = formatClientNameDisplay(jobToSave.client);
      savedJob.type = targetType;
      savedJob.revNum = isNaN(parsedRev) ? 0 : parsedRev;
      savedJob.costsNum = isNaN(parsedDc) ? 0 : parsedDc;
      savedJob.dcNum = isNaN(parsedDc) ? 0 : parsedDc;
      const likPctNum = parseFloat(String(savedJob.likelihood || "").replace(/[%,\s]/g, "")) || 0;
      savedJob.likelihoodNum = isTargetConfirmedJob ? 1 : (likPctNum / 100);
      if (resData.rowNumber) savedJob.rowNumber = resData.rowNumber;
      if (resData.jobUuid) savedJob.jobUuid = resData.jobUuid;
      if (resData.childRowNumbers) savedJob.childRowNumbers = resData.childRowNumbers;
      if (Array.isArray(resData.invoices)) savedJob.invoices = resData.invoices;
      if (Array.isArray(resData.directExpenses)) savedJob.directExpenses = resData.directExpenses;
      const wasPipeEdit = String(editingJob.originalType || "").toLowerCase() === "pipeline";
      const wasConfEdit = String(editingJob.originalType || "").toLowerCase() === "confirmed";
      const isNewOrPromoted =
        editingJob.id === "new" || !isPersistedEditingJob || (wasPipeEdit && isTargetConfirmedJob);
      savedJob.dateConfirmed =
        resData.dateConfirmed !== undefined
          ? resData.dateConfirmed
          : savedJob.dateConfirmed
            ? toSheetDateFormat(savedJob.dateConfirmed)
            : isNewOrPromoted
              ? toSheetDateFormat(new Date())
              : "";
      if (editingJob.id === "new" || !isPersistedEditingJob) {
        savedJob.addedAt = resData.addedAt || new Date().toISOString();
        savedJob.addedSource = resData.addedSource || editingJob._creationOrigin || "manual";
      } else if (wasPipeEdit && isTargetConfirmedJob) {
        savedJob.addedAt = resData.addedAt || new Date().toISOString();
        savedJob.addedSource = resData.addedSource || "promoted";
      } else if (wasConfEdit && !isTargetConfirmedJob) {
        savedJob.addedAt = resData.addedAt || new Date().toISOString();
        savedJob.addedSource = resData.addedSource || "unconfirmed";
      }

      if (!jobToSave.isVariableRetainerSeries && !(isTargetConfirmedJob && isRetainerSaving && editingJob.isVariableRetainer)) {
        const jobKey = canonicalId !== undefined ? canonicalId : (savedJob.parentId !== undefined ? savedJob.parentId : savedJob.rowNumber);
        if (jobKey !== undefined) {
          setOptimisticJobs((prev) => {
            const next = { ...prev, [jobKey]: savedJob };
            if (jobToSave.id && jobToSave.id !== "new" && jobToSave.id !== jobKey) {
              next[jobToSave.id] = { _deletedOptimistic: true };
            }
            return next;
          });
        }
      }

      setEditingJob(null);
      if (onRefresh) {
        onRefresh();
        if (resData.backgroundProvisioning) {
          setTimeout(() => onRefresh(), 4000);
          setTimeout(() => onRefresh(), 8000);
        }
      }
    } catch (err) {
      console.error("Save job error:", err);
      setSaveError(isSysAdmin ? (err.message || "An error occurred while saving.") : sanitizeSpreadsheetTerms(err.message || "An error occurred while saving."));
    } finally {
      setIsSaving(false);
    }
  };

  const handleDownloadCSV = () => {
    if (!jobsData?.all || jobsData.all.length === 0) return;
    const dateStr = new Date().toISOString().split("T")[0];

    const header = [
      "Type", "Client", "Job name", "Project/retainer", "Revenue",
      ...(dcUi.showJobDirectCosts ? [dcUi.jobDirectCostsLabel] : []),
      "Likelihood", "Start date", "End date", "Product line", "Lead source",
    ];
    const rowsData = (filteredJobs || []).map((j) => {
      const effDates = resolveJobDisplayDates(j);
      return [
        j.type || "", formatClientNameDisplay(j.client), j.jobName || "", j.projectRetainer || "",
        j.revenue ? formatGBP(j.revenue) : "",
        ...(dcUi.showJobDirectCosts ? [j.directCosts ? formatGBP(j.directCosts) : ""] : []),
        formatLikelihood(j.likelihood) || "", formatDateDMmmYy(effDates.displayStartDate), formatDateDMmmYy(effDates.displayEndDate),
        j.productLine || "", j.leadSource || "",
      ];
    });

    downloadCsv(`Pulse_Jobs_${dateStr}.csv`, [header, ...rowsData]);
  };

  const dcUi = resolveDirectCostsUiState({ isDualDirectCostsV2: data?.isDualDirectCostsV2, useDirectContractorCosts: data?.useDirectContractorCosts, useDirectPassthroughCosts: data?.useDirectPassthroughCosts, jobCostingPct: data?.jobCostingPct, directCostsMode: data?.directCostsMode, hasLegacyNonZeroJobDc: (jobsData?.all || []).some((j) => Math.abs(parseMoney(j?.directCosts, thousandsSeparator) || 0) > 0.005) });
  useEffect(() => { if (!dcUi.showJobDirectCosts && (sortBy === "costsDesc" || sortBy === "costsAsc")) setSortBy("startDateDesc"); }, [dcUi.showJobDirectCosts, sortBy]);

  if (error && !jobsData) {
    if (modalOnly) {
      return (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => onCloseExternalJobModalRef.current?.()}
          style={{
            position: "fixed",
            inset: 0,
            zIndex: modalZIndex,
            background: "rgba(15, 23, 42, 0.52)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              padding: "20px",
              maxWidth: "420px",
              width: "100%",
              boxShadow: "0 20px 40px rgba(15, 23, 42, 0.25)",
            }}
          >
            <h4 style={{ margin: "0 0 6px 0", fontWeight: 700, color: "#991b1b" }}>Unable to load job details</h4>
            <p style={{ margin: "0 0 14px 0", fontSize: "var(--pma-text-base, 13px)", color: "#475569" }}>{isSysAdmin ? error : sanitizeSpreadsheetTerms(error)}</p>
            <div style={{ display: "flex", gap: "8px", justifyContent: "flex-end" }}>
              <button
                type="button"
                onClick={() => onRefresh?.()}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "1px solid #cbd5e1", background: "#ffffff", color: "#1e293b", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
              >
                Try again
              </button>
              <button
                type="button"
                onClick={() => onCloseExternalJobModalRef.current?.()}
                style={{ padding: "6px 12px", borderRadius: "6px", border: "none", background: "#0047AB", color: "#ffffff", fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, cursor: "pointer" }}
              >
                Close
              </button>
            </div>
          </div>
        </div>

      );
    }
    return (
      <div
        style={{
          background: "#fef2f2",
          border: "1px solid #fecaca",
          borderRadius: "8px",
          padding: "1.5rem",
          color: "#991b1b",
          margin: "1rem 0",
        }}
      >
        <h4 style={{ margin: "0 0 6px 0", fontWeight: 700 }}>Unable to load jobs data</h4>
        <p style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-md, 14px)" }}>{isSysAdmin ? error : sanitizeSpreadsheetTerms(error)}</p>
        <button
          onClick={onRefresh}
          style={{
            padding: "6px 14px",
            background: "#dc2626",
            color: "#ffffff",
            border: "none",
            borderRadius: "6px",
            cursor: "pointer",
            fontWeight: 600,
          }}
        >
          Try again
        </button>
      </div>
    );
  }

  if (!jobsData) {
    if (modalOnly) {
      return (
        <div
          role="dialog"
          aria-modal="true"
          style={{
            position: "fixed",
            inset: 0,
            zIndex: modalZIndex,
            background: "rgba(15, 23, 42, 0.52)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              padding: "18px 24px",
              display: "flex",
              alignItems: "center",
              gap: "10px",
              boxShadow: "0 20px 40px rgba(15, 23, 42, 0.25)",
              fontSize: "var(--pma-text-base, 13.5px)",
              fontWeight: 600,
              color: "#334155",
            }}
          >
            <Spinner size={18} color="#0047AB" />
            <span>Loading job details...</span>
          </div>
        </div>

      );
    }
    return <PortalTableSkeleton title="Jobs" columns={7} embedded={embedded || surface === "pma"} />;
  }

  const renderToolbarUtilityControls = () => (
    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      {headerRightExtra}
      <button
        type="button"
        className="refresh-btn no-click-spinner"
        onClick={onRefresh}
        disabled={isLoading}
        title="Refresh data"
        style={{
          background: "transparent",
          border: "none",
          cursor: "pointer",
          padding: "6px",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          color: "#0047AB",
          borderRadius: "50%",
        }}
      >
        <svg
          width="22"
          height="22"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.2"
          strokeLinecap="round"
          strokeLinejoin="round"
          style={{
            animation: isLoading ? "spin 1s linear infinite" : "none",
          }}
        >
          <path d="M23 4v6h-6" />
          <path d="M1 20v-6h6" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
      </button>

      <span className={!modalOnly ? "portal-desktop-header-utility" : undefined} style={{ display: "inline-flex" }}>
        <button
          type="button"
          onClick={handleDownloadCSV}
          title="Download CSV"
          style={{
            background: "transparent",
            border: "none",
            cursor: "pointer",
            padding: "6px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#0047AB",
            borderRadius: "50%",
          }}
        >
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
      </span>

      <PulseNoteTrigger
        variant="toolbar"
        title="Job notes"
        onClick={() => openAllNotes({ entityType: "job" })}
      />

      {!modalOnly && (
        <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCSV} />
      )}
    </div>
  );

  const toolbarUtilityControls = !modalOnly ? renderToolbarUtilityControls() : null;
  const isPortalJobsSurface = !modalOnly;
  const activeMobileJobsFilterCount =
    (periodPreset !== "all" ? 1 : 0) +
    (jobTypeFilter !== "all" ? 1 : 0) +
    (jobTypeFilter === "retainer" && retainerSubFilter !== "all" ? 1 : 0) +
    (showCompletedJobs ? 1 : 0) +
    (onlyLeftToInvoice ? 1 : 0) +
    (showZeroPercentJobs ? 1 : 0);

  const jobsSurfaceCtx = { dcUi,
    activeMobileJobsFilterCount,
    addExpense,
    addInvoice,
    adminDeleteCrmOverride,
    bookingOptions,
    setBookingOptions,
    deleteBookingCorrection,
    setDeleteBookingCorrection,
    applyDuplicateJob,
    applyRechargedSmartAllocation,
    applyRenewalJob,
    assignModalType,
    buildPortalCommissionDealTarget,
    bulkMoveSearch,
    bulkMoveTargetJobKey,
    canAssignAccounting,
    canManageAdvanced,
    canOverrideCrm,
    canShowCrmSync,
    candidateTargetJobs,
    captureTopVisibleJobAnchor,
    clientId,
    clientName,
    clientPlaceholderDefaults,
    combinedRenderItems,
    commissionsData,
    commissionsEnabled,
    commissionsModalDeal,
    completionByJob,
    computeJobCostingTotals,
    contractorDayRate,
    crmDisplayName,
    crmDrives,
    crmElapsedSec,
    crmLockedTooltip,
    crmOverridesByCode,
    crmSyncState,
    crmTool,
    crmUnlockNote,
    crmUnlockPrompt,
    crmWarningPrompt,
    currencySymbol,
    currentPage,
    customFrom,
    customModalHeading,
    customTo,
    data,
    deleteJobPrompt,
    deletePromptExpense,
    deletePromptInvoice,
    displayedFilteredJobs,
    editingJob,
    editingJobChildMatches,
    editingJobCostMatchInfo,
    editingJobInvoiceMatchInfo,
    editingJobOverride,
    embedded,
    enableSplit,
    evenSplit,
    existingClientsList,
    existingVarConvertEligibility,
    extLinkModalTarget,
    externalSheetLinkingEnabled,
    invoiceNumberFormatting,
    filterType,
    filteredJobs,
    formatDateDMmmYy,
    formatGBP,
    formatKpiMoney,
    formatSummaryNum,
    formulaOverridePrompt,
    formulaOverrideSaving,
    closedMonthChoicePrompt,
    closedMonthChoiceSaving,
    setClosedMonthChoicePrompt,
    setClosedMonthChoiceSaving,
    getDealAgreements,
    getDealCommissionSummary,
    getEntitySummary,
    getFieldInputStyle,
    getFieldLockTitle,
    getParentSummary,
    getPortalRowKey,
    getViewInJobsHref,
    handleConfirmJob,
    handleDeleteJob,
    handleDuplicateJobClick,
    handleMoveExpenseToTarget,
    handleMoveInvoiceToTarget,
    handleOpenAddJob,
    handleOpenEditJob,
    handleRenewalJobClick,
    handleSaveJob,
    handleSplitFixedRetainer,
    handleStartCrmSync,
    handleUnassignExpense,
    handleUnconfirmJob,
    hasAccounting,
    hasAnyNonEmptyExpenses,
    hasAnyNonEmptyInvoices,
    hasEditingJobChanges,
    hasNonEmptyExpenseItem,
    hasNonEmptyInvoiceItem,
    hasRealOrManualExpenses,
    hasRealOrManualInvoices,
    headerLeftExtra,
    hiddenCompletedCount,
    isClientJobCosting,
    isConfirming,
    isConvertingExistingToVar,
    isCrmModalUnlocked,
    isDeleting,
    isEditFieldLocked,
    isEditingCrmDeal,
    isEditingCrmPipelineDeal,
    isLeadSourceRelevant,
    isMovingExpense,
    isMovingInvoice,
    isPassThroughMode,
    isPersistedEditingJob,
    isPortalAutoExpenseItem,
    isPortalAutoInvoiceItem,
    isPortalJobsSurface,
    isReadOnly,
    isRechargedActiveForJob,
    isSaving,
    isSeniorRestricted,
    isSplitError,
    isSplitSectionVisible,
    isSysAdmin,
    isTableScrollEnabled,
    jobModalBodyRef,
    jobTypeFilter,
    jobsKpis,
    leadSourceOptions,
    lockedMonthsRef,
    lockedSum,
    mobileFiltersOpen,
    mobileViewport,
    modalOnly,
    modalZIndex,
    monthStartAnchorIdx,
    moveJobSearch,
    movingPromptExpense,
    movingPromptInvoice,
    newJobFromInvoice,
    normalizeAmount,
    onCommissionsChanged,
    onNavigateToDirectCost,
    onNavigateToInvoice,
    onRefresh,
    onViewInJobs,
    onlyLeftToInvoice,
    openNotes,
    outsideFilterSummaryText,
    outsideScrollbarWidth,
    overAllocationWarnings,
    parseDate,
    pendingPreserveAnchorRef,
    periodPreset,
    pipelineCustomExpensesMode,
    pipelineCustomInvoicesMode,
    pipelineExpensesExpanded,
    pipelineInvoicesExpanded,
    pmaHeaderActionsEl,
    prefetchedCatalogByType,
    productLineOptions,
    reloadCommissions,
    remaining,
    removeExpense,
    removeInvoice,
    renderToolbarUtilityControls,
    requestCloseEditingModal,
    onPhasingScheduleSaved: (json) => {
      setEditingJob((prev) =>
        prev
          ? {
              ...prev,
              recognitionMode: String(json?.recognitionMode || "straight_line"),
              directCostPhasingMode: String(json?.directCostPhasingMode || prev.directCostPhasingMode || "follow_revenue"),
              unevenSplit: json?.compiled?.unevenSplitString ?? prev.unevenSplit,
              _phasingCompiledSplitStr: json?.compiled?.unevenSplitString ?? "",
            }
          : prev
      );
    },
    onRetainerLifecycleMutated: (json) => {
      setEditingJob((prev) =>
        prev
          ? {
              ...prev,
              _lifecycleMutated: true,
              _pendingLifecycleItemSync: true,
              ...(json?.anchorJobUuid ? { jobUuid: json.anchorJobUuid } : {}),
              ...(json?.compiled?.billingIntervalMonths ? { billingIntervalMonths: json.compiled.billingIntervalMonths } : {}),
              ...(json?.compiled ? { retainerLifecycle: { ...(prev.retainerLifecycle || {}), compiled: json.compiled } } : {}),
            }
          : prev
      );
    },
    onRetainerPromoted: () => {
      setEditingJob(null);
      setCustomModalHeading(null);
      if (typeof onRefresh === "function") onRefresh();
    },
    resetPipelineSectionStates,
    resolveDefaultExpenseVatForJob,
    resolveVarTargetMonthMeta,
    retainerMetaByJob,
    retainerSubCounts,
    retainerSubFilter,
    saveError,
    searchTerm,
    sendDatesTarget,
    setAdminDeleteCrmOverride,
    setAssignModalType,
    setBulkMoveSearch,
    setBulkMoveTargetJobKey,
    setCommissionsData,
    setCommissionsModalDeal,
    setCrmSyncState,
    setCrmUnlockNote,
    setCrmUnlockPrompt,
    setCrmWarningPrompt,
    setCurrentPage,
    setCustomFrom,
    setCustomModalHeading,
    setCustomTo,
    setDeleteJobPrompt,
    setDeletePromptExpense,
    setDeletePromptInvoice,
    setEditingJob,
    setEnableSplit,
    setExtLinkModalTarget,
    setFilterType,
    setFormulaOverridePrompt,
    setFormulaOverrideSaving,
    setIsCrmModalUnlocked,
    setJobTypeFilter,
    setLockedMonths,
    setMobileFiltersOpen,
    setMoveJobSearch,
    setMovingPromptExpense,
    setMovingPromptInvoice,
    setNewJobFromInvoice,
    setOnlyLeftToInvoice,
    setPeriodPreset,
    setPipelineCustomExpensesMode,
    setPipelineCustomInvoicesMode,
    setPipelineExpensesExpanded,
    setPipelineInvoicesExpanded,
    setPrefetchedCatalogByType,
    setRetainerSubFilter,
    setSaveError,
    setSearchTerm,
    setSendDatesTarget,
    setShowCompletedJobs,
    setShowVarMonthlyForecasts,
    setShowVarRechargedCol,
    setShowZeroPercentJobs,
    setSortBy,
    setSortByRelevance,
    setSplitError,
    setSplitMonth,
    setSplitNewAmount,
    setSplitPanelOpen,
    setSplitScope,
    setVarItemMonthFilter,
    setViewingExpenseDetails,
    setViewingInvoiceDetails,
    setVisibleRowLimit,
    sheetBridgeMode,
    showCompletedJobs,
    showKpis,
    showVarMonthlyForecasts,
    showVarRechargedCol,
    showZeroPercentJobs,
    sortBy,
    sortByRelevance,
    splitDateError,
    splitError,
    splitErrorText,
    splitMonth,
    splitMonths,
    splitNewAmount,
    splitPanelOpen,
    splitSaving,
    splitScope,
    standardChargeOutRate,
    surface,
    syncEditingJobBaselineRef,
    tableMaxHeightStyle,
    tableScrollRef,
    thousandsSeparator,
    todayYmd,
    togglePortalSort,
    toggleRechargedExpenses,
    toolbarUtilityControls,
    totRev,
    totalPages,
    unlockedCount,
    updateExpense,
    updateInvoice,
    updateJobCostingField,
    user,
    validLocked,
    varForecastScrollRef,
    varItemMonthFilter,
    viewingExpenseDetails,
    viewingInvoiceDetails,
    visibleJobCounts,
    visibleRowLimit,
  };
  return <PortalJobsSurfaceSection ctx={jobsSurfaceCtx} />;
}

const pageBtnStyle = {
  padding: "3px 8px",
  borderRadius: "4px",
  border: "1px solid #cbd5e1",
  background: "#ffffff",
  fontSize: "var(--pma-text-xs, 11px)",
  fontWeight: 600,
  color: "#0047AB",
  cursor: "pointer",
};

