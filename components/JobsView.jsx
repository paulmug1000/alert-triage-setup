import React, { useState, useMemo, useEffect, useRef, useCallback } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { PmaJobsTableSkeleton } from "./Skeleton";
import EditClientSelector from "./EditClientSelector";
import NoteIndicatorButton from "./NoteIndicatorButton";
import CrmSyncBadge from "./CrmSyncBadge";
import { ExternalSheetSyncIcon } from "./ExternalSheetLinkModal";
import { useJobs } from "../hooks/useJobs";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import {
  isPlaceholderInvoice,
  isPlaceholderExpense,
  isCrmDeal,
  getCrmDisplayName,
  NO_END_DATE_SHEET_VALUE,
  isNoEndDateSentinel,
  formatJobEndDateDisplay,
  stripCurrency,
  sanitizeSpreadsheetTerms,
  generateDuplicateJobName,
  generateRenewalJobName,
  calculateRenewalDates,
  formatLikelihood,
  normalizeLikelihoodInput,
  validateDateRange,
  evaluateVariableRetainerConversionEligibility,
  extractJobRawSlotsForEligibility,
  formatCompactDateDdMmmYy,
  resolveJobAddedBadgeInfo,
  getTodayLocalIsoDate,
} from "../utils/helpers";
import {
  evaluatePmaJobCompletion,
  formatJobsRevealFullMonthLabel,
  formatJobsRevealMonthKey,
  isJobRetainerRecord,
  matchesJobActiveInPeriod,
} from "../utils/portalInvoicesHelpers";
import { useIsDesktopViewport, useJobsTopReveal } from "../hooks/useJobsTopReveal";
import {
  canUserOverrideCrm,
  isCrmJobFieldLocked,
  normalizeOverrideProjectCode,
} from "../utils/crmSyncPermissions";
import { buildJobDetailModalTarget } from "../utils/jobItemsHelpers";
import {
  computeMatchInvoicedRevenueTarget,
  computeJobCostingContractorFromBills,
  computeMatchBilledDirectCostsTarget,
  computeMatchBilledContractorCostsTarget,
} from "../utils/jobItemsHelpers";
import {
  AutoResizeTextarea,
  HighlightText,
  JobDateInput,
  formatCurrency,
  getJobFinancialMetrics,
  getJobNestedMatchSummary,
  getJobSearchScore,
  isJobMatchSearch,
  jobHasActualInvoicesOrExpenses,
  parseLikelihoodValue,
  parseSheetDateToTs,
  projectRetainerRowsForEndDate,
  textMatchesQuery,
  toInputDateFormat,
  toSheetDateFormat,
} from "./jobsViewHelpers";
export {
  HighlightText,
  JobDateInput,
  addMonths,
  buildMatchSnippet,
  formatCurrency,
  getJobExpenseItems,
  getJobFinancialMetrics,
  getJobInvoiceItems,
  getJobNestedMatchSummary,
  getJobNestedMatches,
  getJobSearchScore,
  getStatusPill,
  isJobMatchSearch,
  jobHasActualInvoicesOrExpenses,
  parseLikelihoodValue,
  parseSheetDate,
  projectRetainerRowsForEndDate,
  textMatchesQuery,
  toInputDateFormat,
  toSheetDateFormat,
} from "./jobsViewHelpers";
import { JobsViewTopModals, JobsViewBottomModals } from "./JobsViewModals";
import JobsViewExpandedRow from "./JobsViewExpandedRow";
import JobCommissionsModal from "./JobCommissionsModal";
import { useClientCommissions, COMMISSION_DOWNSTREAM_CACHE_TYPES } from "../hooks/useClientCommissions";
import { handleAlwaysRenderedGridKeyDown } from "../utils/spreadsheetNav";

const JOB_FIELD_COL_MAP = {
  client: 0,
  jobName: 1,
  projectRetainer: 2,
  revenue: 3,
  directCosts: 4,
  startDate: 5,
  endDate: 6,
  likelihood: 7,
};

const buildJobsViewFieldMap = (tabName, isJobCosting) => ({
  client: { colLetter: "A", fieldName: "Client" },
  jobName: { colLetter: "B", fieldName: "Job Name" },
  projectCode: { colLetter: "C", fieldName: "Project Code" },
  dateConf: { colLetter: "D", fieldName: tabName === "Pipeline" ? "Date Added" : "Date Confirmed", isDate: true },
  leadSrc: { colLetter: "E", fieldName: "Lead Source" },
  revenue: { colLetter: "AG", fieldName: "Revenue" },
  directCosts: { colLetter: "AH", fieldName: "Direct Costs" },
  vat: { colLetter: "AI", fieldName: "VAT" },
  projectRetainer: { colLetter: "AJ", fieldName: "Type" },
  prodLine: { colLetter: "AK", fieldName: "Product Line" },
  startDate: { colLetter: "AL", fieldName: "Start Date", isDate: true },
  endDate: { colLetter: "AM", fieldName: "End Date", isDate: true },
  likelihood: { colLetter: "AN", fieldName: "Likelihood" },
  ...(tabName === "Confirmed" ? { rechargedExpenses: { colLetter: "R", fieldName: "Recharged expenses" } } : {}),
  ...(isJobCosting
    ? {
        contractorCosts: { colLetter: "K", fieldName: "Contractor costs" },
        externalCosts: { colLetter: "Q", fieldName: "External costs" },
      }
    : {}),
});

const resolveContractorOverrideDisplay = (parentRow, revVal, chargeOutRate, dayRate) => {
  const raw = String(parentRow?.contractorCosts ?? "").trim();
  if (!raw) return "";
  const kNum = parseFloat(String(stripCurrency(raw) ?? "").replace(/[£$€,\s]/g, ""));
  const revRaw = revVal !== undefined ? revVal : parentRow?.revenue;
  const revNum = parseFloat(String(stripCurrency(revRaw) ?? "").replace(/[£$€,\s]/g, ""));
  const cRate = Number(chargeOutRate) || 2750;
  const dRate = Number(dayRate) || 2000;
  if (!parentRow?.matchContractorToBills && !Number.isNaN(kNum) && !Number.isNaN(revNum) && revNum > 0 && cRate > 0) {
    const autoVal = (revNum / cRate) * dRate;
    if (Math.abs(kNum - autoVal) <= 0.02) return "";
  }
  return formatCurrency(raw);
};

const computeJobsViewJobCostingInfo = (parentRow, draft, revVal, chargeOutRate, dayRate) => {
  const effChargeOut = Number(chargeOutRate) || 2750;
  const effDayRate = Number(dayRate) || 2000;
  const contractorCostsVal =
    draft?.contractorCosts !== undefined
      ? draft.contractorCosts
      : resolveContractorOverrideDisplay(parentRow, revVal, effChargeOut, effDayRate);
  const externalCostsVal =
    draft?.externalCosts !== undefined
      ? draft.externalCosts
      : (parentRow?.externalCosts !== undefined && parentRow?.externalCosts !== ""
        ? formatCurrency(parentRow.externalCosts)
        : "");

  const jobRevNum = parseFloat(String(stripCurrency(revVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const rawContractor = String(contractorCostsVal ?? "").trim();
  const hasManualContractor = rawContractor !== "";
  const manualContractorNum = hasManualContractor
    ? (parseFloat(String(stripCurrency(rawContractor) ?? "").replace(/[£$€,\s]/g, "")) || 0)
    : 0;
  const equivDays = hasManualContractor
    ? (effDayRate > 0 ? manualContractorNum / effDayRate : 0)
    : (effChargeOut > 0 ? jobRevNum / effChargeOut : 0);
  const equivContractorCosts = equivDays * effDayRate;
  const extCostsNum = parseFloat(String(stripCurrency(externalCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0;
  const totalDcNum = equivContractorCosts + extCostsNum;

  return {
    contractorCostsVal,
    externalCostsVal,
    jcTotals: {
      equivDays,
      equivDaysFormatted: Number.isInteger(equivDays) ? String(equivDays) : equivDays.toFixed(2).replace(/\.?0+$/, ""),
      equivContractorCosts,
      equivContractorFormatted: formatCurrency(equivContractorCosts),
      extCostsNum,
      extCostsFormatted: formatCurrency(extCostsNum),
      totalDcNum,
      totalDcFormatted: formatCurrency(totalDcNum),
    },
  };
};

const toJcModalMoney = (v) => {
  const s = stripCurrency(v);
  if (s === "" || s === null || s === undefined) return "";
  const n = parseFloat(String(s).replace(/,/g, ""));
  return Number.isNaN(n) ? "" : n.toFixed(2);
};

export default function JobsView({
  allOutgoingsClients,
  styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  isAdmin: propIsAdmin
}) {
  const auth = useAuth();
  const isAdmin = propIsAdmin !== undefined ? propIsAdmin : (!auth?.user?.isReadOnly && !!(auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const isSysAdmin = Boolean(!auth?.user?.isReadOnly && (auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const canOverrideCrm = canUserOverrideCrm(auth?.user);
  const { outgoingsPullPendingRef, assignedAppIds, setAssignedAppIds, invalidateCachedClientData } = useAppGlobals();

  const {
    jobsClient, setJobsClient,
    jobsTab, setJobsTab,
    jobsSortBy, setJobsSortBy,
    jobsData, setJobsData,
    jobsLoading, setJobsLoading,
    jobsLoadError,
    jobsExpanded, setJobsExpanded,
    jobsEditSplit, setJobsEditSplit,
    productLines,
    leadSources,
    existingClients,
    hasAccountingIntegration,
    crmTool,
    crmDrives,
    crmFieldLocks,
    crmOverridesByCode,
    clientMode,
    splitEnabled,
    externalSheetLinkingEnabled,
    jobsLastUpdatedAt,
    noEndDateRetainerMonths,
    isJobCosting: clientIsJobCosting,
    standardChargeOutRate,
    contractorDayRate,
    commissionsEnabled: clientCommissionsEnabled,
    loadJobsData
  } = useJobs(managedClient || initialClient);

  const invalidateClientJobCaches = useCallback((clientObj = jobsClient) => {
    if (clientObj?.clientId && typeof invalidateCachedClientData === "function") {
      invalidateCachedClientData(clientObj.clientId);
    }
  }, [jobsClient, invalidateCachedClientData]);

  const [showPullFromSheetConfirm, setShowPullFromSheetConfirm] = useState(false);
  const [pullingFromSheet, setPullingFromSheet] = useState(false);
  const [assignModalConfig, setAssignModalConfig] = useState(null); // null | { itemType, job }
  const [retainersEditJob, setRetainersEditJob] = useState(null);
  const [convertVarRetainerTarget, setConvertVarRetainerTarget] = useState(null);
  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const [commissionsModalDeal, setCommissionsModalDeal] = useState(null);

  const {
    data: commissionsData,
    setData: setCommissionsData,
    reload: reloadCommissions,
    getDealCommissionSummary,
    getDealAgreements,
  } = useClientCommissions({
    clientId: jobsClient?.clientId || "",
    clientName: jobsClient?.clientName || "",
    surface: "pma",
    enabled: Boolean(jobsClient?.clientId),
  });

  const effectiveClientCommissionsEnabled = Boolean(
    commissionsData?.settings?.enabled ?? clientCommissionsEnabled
  );

  const [searchQuery, setSearchQuery] = useState("");
  const [sortByRelevance, setSortByRelevance] = useState(true);
  const hasActiveSearch = Boolean(searchQuery.trim());

  useEffect(() => {
    if (!hasActiveSearch) {
      setSortByRelevance(true);
    }
  }, [hasActiveSearch]);

  const toggleJobsSort = (colBase, defaultDir = "asc") => {
    const ascKey = colBase === "clientName" ? "clientName" : colBase === "rowNumber" ? "rowNumber" : `${colBase}Asc`;
    const descKey = colBase === "clientName" ? "clientDesc" : colBase === "rowNumber" ? "rowNumberDesc" : `${colBase}Desc`;
    if (searchQuery.trim()) {
      setSortByRelevance(false);
    }
    setJobsSortBy((prev) => (prev === ascKey ? descKey : prev === descKey ? ascKey : (defaultDir === "desc" ? descKey : ascKey)));
  };

  const renderSortableTh = ({ label, colBase, defaultDir = "asc", style = {}, title = undefined }) => {
    const ascKey = colBase === "clientName" ? "clientName" : colBase === "rowNumber" ? "rowNumber" : `${colBase}Asc`;
    const descKey = colBase === "clientName" ? "clientDesc" : colBase === "rowNumber" ? "rowNumberDesc" : `${colBase}Desc`;
    const isAsc = jobsSortBy === ascKey || (colBase === "clientName" && jobsSortBy === "clientAsc");
    const isDesc = jobsSortBy === descKey;
    const isRelevanceOverride = Boolean(searchQuery.trim() && sortByRelevance);
    const isActive = (isAsc || isDesc) && !isRelevanceOverride;
    const arrow = isAsc ? "▲" : isDesc ? "▼" : "⇅";
    return (
      <th
        key={colBase}
        onClick={() => toggleJobsSort(colBase, defaultDir)}
        aria-sort={isAsc && !isRelevanceOverride ? "ascending" : isDesc && !isRelevanceOverride ? "descending" : "none"}
        title={title || `Sort by ${label}`}
        style={{
          cursor: "pointer",
          userSelect: "none",
          whiteSpace: "nowrap",
          color: isActive ? "#1d4ed8" : isRelevanceOverride ? "#64748b" : style.color,
          ...style,
        }}
      >
        <span>{label}</span>
        <span style={{ fontSize: "10px", marginLeft: "4px", color: isActive ? "#1d4ed8" : isRelevanceOverride ? "#cbd5e1" : "#94a3b8" }}>{arrow}</span>
      </th>
    );
  };

  const prevInitialClientRef = useRef(null);
  const prevManagedClientRef = useRef(null);
  // Auto-select managedClient when in manage mode, or initialClient when passed, or clear when manage mode cancelled
  useEffect(() => {
    if (managedClient) {
      const currentName = managedClient.clientName?.toLowerCase();
      const hasFullClient = Boolean(jobsClient?.clientId);
      const clientWithId = (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName && c.clientId) || (managedClient.clientId ? managedClient : null);
      if (prevManagedClientRef.current !== currentName || (!hasFullClient && clientWithId)) {
        prevManagedClientRef.current = currentName;
        const clientObj = clientWithId || (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === currentName) || managedClient;
        setJobsClient(clientObj);
        if (clientObj?.clientId) {
          loadJobsData(clientObj, "All");
        }
      }
    } else if (initialClient && (initialClient !== prevInitialClientRef.current || (!jobsClient?.clientId && initialClient?.clientId))) {
      prevInitialClientRef.current = initialClient;
      const initName = (typeof initialClient === "string" ? initialClient : initialClient?.clientName)?.trim()?.toLowerCase();
      const matched = initName
        ? (allOutgoingsClients || []).find(c => c.clientName?.toLowerCase() === initName)
        : null;
      const fallbackObj = typeof initialClient === "string"
        ? (initName ? { clientName: initialClient.trim() } : null)
        : initialClient;
      const clientObj = matched || fallbackObj;
      setJobsClient(clientObj);
      if (clientObj?.clientId) {
        loadJobsData(clientObj, "All");
      }
    } else if (prevManagedClientRef.current) {
      prevManagedClientRef.current = null;
      setJobsClient(null);
      setJobsData(null);
      setDraftEdits({});
      setUnlockedCrmJobKeys(new Set());
      setCrmUnlockPrompt(null);
      recentlyDeletedJobKeysRef.current.clear();
      recentlyDeletedJobRowsRef.current.clear();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient, initialClient, allOutgoingsClients, jobsClient?.clientId]);

  const handlePullJobsFromSheet = async () => {
    if (!isSysAdmin || !jobsClient?.clientName || pullingFromSheet) return;
    setPullingFromSheet(true);
    setActionError(null);
    try {
      const res = await fetch("/api/pma/master-engine", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "seed_client_sheet", clientId: jobsClient.clientId, clientName: jobsClient.clientName }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to pull latest jobs from sheet");
      }
      setShowPullFromSheetConfirm(false);
      invalidateClientJobCaches();
      await loadJobsData(jobsClient, "All", true);
    } catch (e) {
      setActionError(e.message || "Failed to pull latest jobs from sheet");
    } finally {
      setPullingFromSheet(false);
    }
  };

  // Legacy 3-slot spreadsheet table retired in Phase 8B; always render modern view
  const effectiveViewMode = "modern";

  // Modern view filter: 'all' | 'confirmed' | 'pipeline' | 'project' | 'retainer' | 'stale_pipeline'
  const [filterType, setFilterType] = useState("all");
  const [timeScope, setTimeScope] = useState("activeUpcoming");
  const [showZeroPercentJobs, setShowZeroPercentJobs] = useState(false);
  const [hideCompletedJobs, setHideCompletedJobs] = useState(false);
  const [onlyLeftToInvoice, setOnlyLeftToInvoice] = useState(false);
  const [focusedRevJobKey, setFocusedRevJobKey] = useState(null);
  const [focusedCostJobKey, setFocusedCostJobKey] = useState(null);
  const [visibleJobsCount, setVisibleJobsCount] = useState(80);
  const loadMoreJobsSentinelRef = useRef(null);

  // Set of expanded job IDs in modern view
  const [expandedJobIds, setExpandedJobIds] = useState(() => new Set());

  // Draft edits keyed by job identifier: { [jobKey]: { [field]: newValue } }
  const [draftEdits, setDraftEdits] = useState({});
  const draftEditsRef = useRef(draftEdits);
  draftEditsRef.current = draftEdits;
  const [rechargedToggleByKey, setRechargedToggleByKey] = useState({});
  const [externalLinkToggleByKey, setExternalLinkToggleByKey] = useState({});
  const [extLinkModalTarget, setExtLinkModalTarget] = useState(null);
  const [unlinkingExtKeys, setUnlinkingExtKeys] = useState(() => new Set());
  const [unlockedCrmJobKeys, setUnlockedCrmJobKeys] = useState(() => new Set());
  const [crmOverrideNotesByKey, setCrmOverrideNotesByKey] = useState({});
  const [crmUnlockPrompt, setCrmUnlockPrompt] = useState(null);
  const [resolvingOverrideCode, setResolvingOverrideCode] = useState("");

  // Loading / saving states
  const [savingJobKeys, setSavingJobKeys] = useState(() => new Set());
  const savingJobKeysRef = useRef(savingJobKeys);
  savingJobKeysRef.current = savingJobKeys;
  const jobsLastUpdatedAtRef = useRef(jobsLastUpdatedAt);
  jobsLastUpdatedAtRef.current = jobsLastUpdatedAt;
  const jobsLoadingRef = useRef(jobsLoading);
  jobsLoadingRef.current = jobsLoading;
  const pullingFromSheetRef = useRef(pullingFromSheet);
  pullingFromSheetRef.current = pullingFromSheet;
  const jobsClientRef = useRef(jobsClient);
  jobsClientRef.current = jobsClient;
  const jobsClientId = jobsClient?.clientId || "";
  const jobsClientKey = jobsClient?.clientId || jobsClient?.clientName || "";

  useEffect(() => {
    setUnlockedCrmJobKeys(new Set());
    setCrmUnlockPrompt(null);
    setSearchQuery("");
    setSortByRelevance(true);
    setFilterType("all");
    setTimeScope("activeUpcoming");
    setShowZeroPercentJobs(false);
    setHideCompletedJobs(false);
    setOnlyLeftToInvoice(false);
    setFocusedRevJobKey(null);
    setJobsSortBy("startDateAsc");
    setExpandedJobIds(new Set());
    setDeleteJobMoveSearch("");
  }, [jobsClientKey, setJobsSortBy]);

  // Silently revalidate jobs when user returns to the tab/window after >30s
  // with no active edits or in-flight saves.
  useEffect(() => {
    if (!jobsClientId) return undefined;
    const handleFocusOrVisible = () => {
      if (typeof document !== "undefined" && document.visibilityState && document.visibilityState !== "visible") {
        return;
      }
      const activeClient = jobsClientRef.current;
      if (!activeClient?.clientId) return;
      if (jobsLoadingRef.current || pullingFromSheetRef.current) return;
      if (savingJobKeysRef.current && savingJobKeysRef.current.size > 0) return;
      if (Object.keys(draftEditsRef.current || {}).length > 0) return;
      const lastTs = jobsLastUpdatedAtRef.current ? new Date(jobsLastUpdatedAtRef.current).getTime() : 0;
      if (Date.now() - lastTs < 30000) return;
      const targetTab = effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All";
      loadJobsData(activeClient, targetTab, true);
    };
    window.addEventListener("focus", handleFocusOrVisible);
    document.addEventListener("visibilitychange", handleFocusOrVisible);
    return () => {
      window.removeEventListener("focus", handleFocusOrVisible);
      document.removeEventListener("visibilitychange", handleFocusOrVisible);
    };
  }, [jobsClientId, effectiveViewMode, jobsTab, loadJobsData]);
  const [confirmingJobKeys, setConfirmingJobKeys] = useState(() => new Set());
  const [markingAlreadyConfirmedKeys, setMarkingAlreadyConfirmedKeys] = useState(() => new Set());
  const [deletingJobKeys, setDeletingJobKeys] = useState(() => new Set());
  const [deletingJob, setDeletingJob] = useState(null);
  const [movingInvoicesForDelete, setMovingInvoicesForDelete] = useState(false);
  const [deleteJobMoveSearch, setDeleteJobMoveSearch] = useState("");
  const [targetJobForMoveDelete, setTargetJobForMoveDelete] = useState(null);
  const [movingInvoiceThenDeleteLoading, setMovingInvoiceThenDeleteLoading] = useState(false);
  const [recentlySavedKeys, setRecentlySavedKeys] = useState(() => new Set());
  const [actionError, setActionError] = useState(null);

  const deletingJobRealInvoices = useMemo(() => {
    if (!deletingJob?.rows) return [];
    const list = [];
    deletingJob.rows.forEach((r) => {
      (r.invoiceSlots || []).forEach((sl) => {
        if (sl.ref && !isPlaceholderInvoice(sl.ref, sl.status)) {
          list.push({
            ...sl,
            rowNum: r.rowNum,
            slotNum: sl.slotNum,
            client: r.client || deletingJob.client,
            jobName: r.jobName || deletingJob.jobName
          });
        }
      });
    });
    return list;
  }, [deletingJob]);

  // Set of recently deleted job identifiers (jobKeys and tab+rowNum) to prevent stale Google Sheets API reads from restoring deleted jobs
  const recentlyDeletedJobKeysRef = useRef(new Set());
  const recentlyDeletedJobRowsRef = useRef(new Map()); // tabName -> Set of row numbers

  // Modals state
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [directCostsEditSlot, setDirectCostsEditSlot] = useState(null);
  const [showAddJobModal, setShowAddJobModal] = useState(false);
  const [newJobModalInitialData, setNewJobModalInitialData] = useState(null);
  const [crmWarningPrompt, setCrmWarningPrompt] = useState(null);
  const [cellNoteModalConfig, setCellNoteModalConfig] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  const openJobNoteModal = (job) => {
    const parentRow = job.rows?.[0] || {};
    const tabName = job.tabName || parentRow.tabName || "Confirmed";
    const currentNote = job.note || parentRow.note || "";
    setCellNoteModalConfig({
      isOpen: true,
      title: "Job note",
      subtitle: `${job.client || parentRow.client || ""} · ${job.jobName || parentRow.jobName || ""}${isAdmin ? ` (${tabName} Row ${parentRow.rowNum})` : ""}`,
      initialNote: currentNote,
      tabName,
      sheetRow: parentRow.rowNum,
      colLetter: "A",
      onSaveSuccess: (savedNote) => {
        setJobsData((prev) => {
          if (!prev) return prev;
          return prev.map((j) => {
            if (getJobKey(j) === getJobKey(job)) {
              const updatedRows = (j.rows || []).map((r, rIdx) =>
                rIdx === 0 ? { ...r, note: savedNote } : r
              );
              return { ...j, note: savedNote, rows: updatedRows };
            }
            return j;
          });
        });
      }
    });
  };

  const openSlotNoteModal = ({ item, type, job }) => {
    const rowNum = item.rowNum;
    const slotNum = item.slotNum;
    const tabName = item.row?.tabName || job?.tabName || "Confirmed";
    const colLetter = type === "invoice"
      ? (slotNum === 1 ? "AP" : slotNum === 2 ? "AW" : "BD")
      : (slotNum === 1 ? "BX" : slotNum === 2 ? "CE" : "CL");
    const currentNote = item.slot?.note || "";

    const invRefDisplay = item.slot?.ref ? `#${item.slot.ref}` : (item.label || "Invoice");
    setCellNoteModalConfig({
      isOpen: true,
      title: type === "invoice" ? `Invoice note (${invRefDisplay})` : `Direct cost note (${item.label})`,
      subtitle: `${job?.client || ""} · ${job?.jobName || ""}${isAdmin ? ` (${tabName} Row ${rowNum})` : ""}`,
      initialNote: currentNote,
      tabName,
      sheetRow: rowNum,
      colLetter,
      onSaveSuccess: (savedNote) => {
        setJobsData((prev) => {
          if (!prev) return prev;
          return prev.map((j) => {
            if (getJobKey(j) === getJobKey(job)) {
              const updatedRows = (j.rows || []).map((r) => {
                if (r.rowNum === rowNum) {
                  if (type === "invoice") {
                    const nextInvoiceSlots = (r.invoiceSlots || []).map((s) =>
                      s.slotNum === slotNum ? { ...s, note: savedNote } : s
                    );
                    return { ...r, invoiceSlots: nextInvoiceSlots };
                  } else {
                    const nextExpenseSlots = (r.expenseSlots || []).map((s) =>
                      s.slotNum === slotNum ? { ...s, note: savedNote } : s
                    );
                    return { ...r, expenseSlots: nextExpenseSlots };
                  }
                }
                return r;
              });
              return { ...j, rows: updatedRows };
            }
            return j;
          });
        });
      }
    });
  };

  const handleSaveCellNote = async (newNote) => {
    if (isReadOnlyUser || !cellNoteModalConfig || !jobsClient?.clientId) return;
    const { tabName, sheetRow, colLetter, onSaveSuccess } = cellNoteModalConfig;
    const res = await fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "update_cell_note",
        clientId: jobsClient.clientId,
        clientName: jobsClient.clientName || "",
        tab: tabName,
        sheetRow,
        colLetter,
        note: newNote,
      }),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.success) {
      const rawErr = data?.error || (isSysAdmin ? "Failed to update cell note" : "Failed to update note");
      throw new Error(isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr));
    }
    if (onSaveSuccess) onSaveSuccess(newNote);
  };

  const handleAddNewInvoicePlaceholder = (job) => {
    if (isReadOnlyUser || !job) return;
    const isRetainer = String(job.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");
    const parentRow = job.rows?.[0] || job;
    const metrics = getJobFinancialMetrics(job, isRetainer, filterType !== "pipeline", undefined, undefined, noEndDateRetainerMonths);

    let targetRowNum = null;
    let targetSlotNum = null;
    let createNewRow = false;

    for (const r of (job.rows || [])) {
      const slots = r.invoiceSlots || [];
      for (let sNum = 1; sNum <= 3; sNum++) {
        const existing = slots.find((s) => s.slotNum === sNum);
        const isOccupied = existing && Boolean(
          (existing.ref && String(existing.ref).trim() !== "") ||
          (existing.amount && String(existing.amount).trim() !== "") ||
          isPlaceholderInvoice(existing.ref, existing.status)
        );
        if (!isOccupied) {
          targetRowNum = r.rowNum;
          targetSlotNum = sNum;
          break;
        }
      }
      if (targetRowNum) break;
    }

    if (!targetRowNum) {
      const lastRow = job.rows?.[job.rows.length - 1];
      targetRowNum = lastRow ? lastRow.rowNum : (job.rowNum || 2);
      targetSlotNum = 1;
      createNewRow = true;
    }

    const defaultAmt = metrics.leftToInvoice > 0 ? String(metrics.leftToInvoice) : "";
    const defaultRef = "";

    setInvoicesEditSlot({
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      createNewRow,
      isNewPlaceholder: true,
      slot: {
        ref: defaultRef,
        amount: defaultAmt,
        status: "",
        sentDate: "",
        daysToPay: 30
      },
      jobClient: parentRow.client || job.client,
      jobName: parentRow.jobName || job.jobName,
      slotLabel: "New placeholder",
      tabName: parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
      job
    });
  };

  const handleAddNewExpensePlaceholder = (job) => {
    if (isReadOnlyUser || !job) return;
    const isRetainer = String(job.rows?.[0]?.projectRetainer || "").toLowerCase().includes("retainer");
    const parentRow = job.rows?.[0] || job;
    const metrics = getJobFinancialMetrics(job, isRetainer, filterType !== "pipeline", undefined, undefined, noEndDateRetainerMonths);

    let targetRowNum = null;
    let targetSlotNum = null;
    let createNewRow = false;

    for (const r of (job.rows || [])) {
      const slots = r.expenseSlots || [];
      for (let sNum = 1; sNum <= 3; sNum++) {
        const existing = slots.find((s) => s.slotNum === sNum);
        const isOccupied = existing && Boolean(
          (existing.description && String(existing.description).trim() !== "") ||
          (existing.amount && String(existing.amount).trim() !== "") ||
          (existing.transactionId && String(existing.transactionId).trim() !== "") ||
          isPlaceholderExpense(existing)
        );
        if (!isOccupied) {
          targetRowNum = r.rowNum;
          targetSlotNum = sNum;
          break;
        }
      }
      if (targetRowNum) break;
    }

    if (!targetRowNum) {
      const lastRow = job.rows?.[job.rows.length - 1];
      targetRowNum = lastRow ? lastRow.rowNum : (job.rowNum || 2);
      targetSlotNum = 1;
      createNewRow = true;
    }

    const defaultAmt = metrics.costsLeftToReceive > 0 ? String(metrics.costsLeftToReceive) : "";
    const defaultDesc = "Direct cost placeholder";

    setDirectCostsEditSlot({
      rowNum: targetRowNum,
      slotNum: targetSlotNum,
      createNewRow,
      isNewPlaceholder: true,
      slot: {
        description: defaultDesc,
        amount: defaultAmt,
        vat: "Yes",
        date: "",
        daysToPay: 30,
        status: "",
        transactionId: ""
      },
      jobName: parentRow.jobName || job.jobName,
      jobClient: parentRow.client || job.client,
      slotLabel: "New placeholder",
      tabName: parentRow.tabName || job.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed"),
      jobUuid: parentRow.jobUuid || job.jobUuid || null,
      job
    });
  };

  const noJobsClient = !jobsClient && !managedClient;

  // Toggle expand for a job in modern view
  const toggleJobExpanded = (jobKey) => {
    setExpandedJobIds((prev) => {
      const next = new Set(prev);
      if (next.has(jobKey)) next.delete(jobKey);
      else next.add(jobKey);
      return next;
    });
  };

  // Expand a job row (without collapsing if already open) and scroll to a specific card section
  const expandAndFocusJobSection = (jobKey, section) => {
    setExpandedJobIds((prev) => {
      if (prev.has(jobKey)) return prev;
      const next = new Set(prev);
      next.add(jobKey);
      return next;
    });
    if (section && typeof document !== "undefined") {
      setTimeout(() => {
        const el = document.getElementById(`pma-job-card-${jobKey}-${section}`);
        if (el && typeof el.scrollIntoView === "function") {
          el.scrollIntoView({ behavior: "smooth", block: "nearest" });
        }
      }, 60);
    }
  };

  // Helper to extract a job key
  const getJobKey = useCallback((job) => {
    if (!job) return "";
    return job.id || `${job.tabName || "confirmed"}_${job.rows?.[0]?.rowNum || 0}`;
  }, []);

  const isReadOnlyUser = Boolean(auth?.user?.isReadOnly);

  const isJobCrmUnlocked = useCallback((job) => {
    if (!job || !canOverrideCrm) return false;
    if (!isCrmDeal(job, crmTool, crmDrives)) return false;
    return unlockedCrmJobKeys.has(getJobKey(job));
  }, [canOverrideCrm, crmTool, crmDrives, unlockedCrmJobKeys, getJobKey]);

  const isFieldLockedForJob = useCallback((job, fieldKey, isUnlocked) => {
    if (isReadOnlyUser) return true;
    if (isUnlocked) return false;
    return isCrmJobFieldLocked(job, fieldKey, { crmTool, crmDrives, crmFieldLocks });
  }, [isReadOnlyUser, crmTool, crmDrives, crmFieldLocks]);

  const handleRequestUnlockCrmJob = useCallback((job) => {
    if (!job || !canOverrideCrm) return;
    if (!isCrmDeal(job, crmTool, crmDrives)) return;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0] || job;
    const tab = String(job.tabName || parentRow.tabName || "Confirmed").toLowerCase();
    const jobLabel = [parentRow.client || job.client, parentRow.jobName || job.jobName].filter(Boolean).join(" · ");
    setCrmUnlockPrompt({
      job,
      jobKey,
      crmDisplayName: getCrmDisplayName(crmTool),
      isConfirmed: tab === "confirmed",
      jobLabel,
    });
  }, [canOverrideCrm, crmTool, crmDrives, getJobKey]);

  const handleConfirmUnlockCrmJob = useCallback((note = "") => {
    if (!crmUnlockPrompt?.jobKey) {
      setCrmUnlockPrompt(null);
      return;
    }
    const unlockKey = crmUnlockPrompt.jobKey;
    const cleanNote = String(note || "").trim().slice(0, 300);
    setUnlockedCrmJobKeys((prev) => {
      const next = new Set(prev);
      next.add(unlockKey);
      return next;
    });
    setCrmOverrideNotesByKey((prev) => ({
      ...prev,
      [unlockKey]: cleanNote,
    }));
    setCrmUnlockPrompt(null);
  }, [crmUnlockPrompt]);

  const handleQuickResolveCrmOverride = useCallback(async (job, payload = {}) => {
    if (!canOverrideCrm || !jobsClient?.clientId) return;
    const parentRow = job?.rows?.[0] || {};
    const projectCode = String(job?.projectCode || parentRow?.projectCode || "").trim();
    if (!projectCode) return;
    const codeKey = normalizeOverrideProjectCode(projectCode);
    setResolvingOverrideCode(codeKey);
    setActionError(null);
    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "resolve_crm_override",
          clientId: jobsClient.clientId,
          clientName: jobsClient.clientName || jobsClient.name || "",
          projectCode,
          ...payload,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed to update CRM override.");
      }
      invalidateClientJobCaches();
      await loadJobsData(jobsClient, "All", true);
    } catch (err) {
      setActionError(err?.message || "Failed to update CRM override.");
    } finally {
      setResolvingOverrideCode("");
    }
  }, [canOverrideCrm, jobsClient, invalidateClientJobCaches, loadJobsData]);

  const handleRelockCrmJob = useCallback((job) => {
    if (!job) return;
    const jobKey = getJobKey(job);
    const currentDraft = draftEditsRef.current?.[jobKey] || {};
    const hasLockedDraft = Object.keys(currentDraft).some((k) =>
      isCrmJobFieldLocked(job, k, { crmTool, crmDrives, crmFieldLocks })
    );
    if (hasLockedDraft) {
      if (!window.confirm("Discard unsaved changes to CRM-locked fields and re-lock this job?")) return;
      setDraftEdits((prev) => {
        const cur = prev[jobKey];
        if (!cur) return prev;
        const next = { ...prev };
        const kept = {};
        for (const [fk, fv] of Object.entries(cur)) {
          if (!isCrmJobFieldLocked(job, fk, { crmTool, crmDrives, crmFieldLocks })) {
            kept[fk] = fv;
          }
        }
        if (Object.keys(kept).length > 0) {
          next[jobKey] = kept;
        } else {
          delete next[jobKey];
        }
        return next;
      });
    }
    setUnlockedCrmJobKeys((prev) => {
      if (!prev.has(jobKey)) return prev;
      const next = new Set(prev);
      next.delete(jobKey);
      return next;
    });
    setCrmOverrideNotesByKey((prev) => {
      if (!Object.prototype.hasOwnProperty.call(prev, jobKey)) return prev;
      const next = { ...prev };
      delete next[jobKey];
      return next;
    });
  }, [getJobKey, crmTool, crmDrives, crmFieldLocks]);

  // Check if a specific job has unsaved changes
  const isJobDirty = (jobKey) => {
    return Boolean(draftEdits[jobKey] && Object.keys(draftEdits[jobKey]).length > 0);
  };

  // Helper to check if a job belongs to Pipeline
  const isPipelineJob = useCallback((job) => {
    if (!job) return false;
    const tab = String(job.tabName || job.status || job.rows?.[0]?.tabName || "").toLowerCase();
    return tab === "pipeline" || tab.includes("pipe");
  }, []);

  // Helper to check if a pipeline job was copied to Confirmed tab (Column DD == "Yes")
  const isJobCopiedToConfirmed = useCallback((job) => {
    if (!job || !isPipelineJob(job)) return false;
    const parentRow = job.rows?.[0] || {};
    const copiedVal = String(job.copiedToConf || parentRow.copiedToConf || "").trim().toLowerCase();
    return copiedVal === "yes" || copiedVal === "y";
  }, [isPipelineJob]);

  // Helper to check if a pipeline job has 0% likelihood
  const isJobZeroPercent = useCallback((job) => {
    if (!job || !isPipelineJob(job)) return false;
    const jobKey = getJobKey(job);
    // If the user has an active draft edit on this job, keep it visible while editing so they can save
    const hasDraft = draftEdits[jobKey]?.likelihood !== undefined;
    if (hasDraft) return false;

    const parentRow = job.rows?.[0] || {};
    const lVal = parseLikelihoodValue(parentRow.likelihood ?? job.likelihood);
    return lVal !== null && lVal === 0;
  }, [isPipelineJob, getJobKey, draftEdits]);

  // Get field value (from draft if edited, otherwise from sheet data)
  const getJobFieldValue = useCallback((job, fieldKey) => {
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0] || {};
    if (draftEdits[jobKey] && draftEdits[jobKey][fieldKey] !== undefined) {
      return draftEdits[jobKey][fieldKey];
    }
    const raw = parentRow[fieldKey] !== undefined ? parentRow[fieldKey] : "";
    if ((fieldKey === "revenue" || fieldKey === "directCosts") && raw !== "" && raw !== null && raw !== undefined) {
      return formatCurrency(raw);
    }
    if (fieldKey === "likelihood" && raw !== "" && raw !== null && raw !== undefined) {
      return formatLikelihood(raw);
    }
    return raw;
  }, [getJobKey, draftEdits]);

  // Helper to extract parsed Date Confirmed / Date Added timestamp using persisted row values
  const getJobDateConfTs = useCallback((job) => {
    if (!job) return null;
    const rawVal = job.rows?.[0]?.dateConf || job.dateConf || job.dateConfirmed || "";
    return rawVal ? parseSheetDateToTs(rawVal) : null;
  }, []);

  // Update a single draft field for a job
  const handleDraftFieldChange = (job, fieldKey, newValue) => {
    if (!job) return;
    const isUnlocked = isJobCrmUnlocked(job);
    const lockKey = fieldKey === "matchContractorToBills" ? "contractorCosts" : fieldKey;
    if (isFieldLockedForJob(job, lockKey, isUnlocked)) {
      return;
    }
    const jobKey = getJobKey(job);
    setDraftEdits((prev) => {
      const prevJobDraft = prev[jobKey] || {};
      const nextJobDraft = { ...prevJobDraft, [fieldKey]: newValue };
      const parentRow = job.rows?.[0] || {};
      const effIsJc = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
      const tabLower = String(job.tabName || parentRow.tabName || "").toLowerCase();
      const isConf = tabLower === "confirmed";
      const typeStr = String(
        nextJobDraft.projectRetainer !== undefined ? nextJobDraft.projectRetainer : (parentRow.projectRetainer || job.projectRetainer || "")
      ).toLowerCase();
      const isRet = typeStr.includes("retainer");
      if (fieldKey === "contractorCosts" && prevJobDraft.matchContractorToBills !== false) {
        if (job.matchContractorToBills || parentRow.matchContractorToBills || prevJobDraft.matchContractorToBills) {
          nextJobDraft.matchContractorToBills = false;
        }
      }
      if (effIsJc && isConf && !isRet && (fieldKey === "matchContractorToBills" ? Boolean(newValue) : (nextJobDraft.matchContractorToBills !== undefined ? Boolean(nextJobDraft.matchContractorToBills) : Boolean(job.matchContractorToBills || parentRow.matchContractorToBills)))) {
        if (fieldKey === "matchContractorToBills" || fieldKey === "externalCosts" || fieldKey === "revenue") {
          const revSrc = nextJobDraft.revenue !== undefined ? nextJobDraft.revenue : parentRow.revenue;
          const jcComputed = computeJobsViewJobCostingInfo(parentRow, nextJobDraft, revSrc, standardChargeOutRate, contractorDayRate);
          const m = getJobFinancialMetrics(job, false, true, revSrc, jcComputed.jcTotals.totalDcFormatted, noEndDateRetainerMonths, parentRow.endDate, parentRow.rechargedExpenses);
          const lockedVal = computeJobCostingContractorFromBills({
            realAttachedBills: m.realCostsReceived,
            externalCosts: jcComputed.jcTotals.extCostsNum,
            legacyPropSuccFeeAmt: 0,
          });
          nextJobDraft.contractorCosts = formatCurrency(lockedVal);
        }
      }
      return {
        ...prev,
        [jobKey]: nextJobDraft,
      };
    });
  };

  // Discard draft edits for a job
  const handleDiscardChanges = (job) => {
    const jobKey = getJobKey(job);
    setDraftEdits((prev) => {
      const next = { ...prev };
      delete next[jobKey];
      return next;
    });
  };

  // KeyDown handler to exit edit mode on Escape (undoing draft change), Enter (blurring), or spreadsheet grid nav
  const handleFieldKeyDown = (e, job, fieldKey, rowIdx = null) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      const jobKey = getJobKey(job);
      setDraftEdits((prev) => {
        if (!prev[jobKey] || prev[jobKey][fieldKey] === undefined) return prev;
        const jobDraft = { ...prev[jobKey] };
        delete jobDraft[fieldKey];
        const next = { ...prev };
        if (Object.keys(jobDraft).length === 0) {
          delete next[jobKey];
        } else {
          next[jobKey] = jobDraft;
        }
        return next;
      });
      if (e.target && typeof e.target.blur === "function") {
        e.target.blur();
      }
      return;
    }
    const gridCol = JOB_FIELD_COL_MAP[fieldKey];
    if (Number.isInteger(rowIdx) && Number.isInteger(gridCol)) {
      const moved = handleAlwaysRenderedGridKeyDown(e, {
        row: rowIdx,
        col: gridCol,
        rowCount: processedJobs.length,
        colCount: 8,
        gridId: "pma-jobs",
      });
      if (moved) return;
    }
    if (e.key === "Enter" && e.target.tagName !== "TEXTAREA") {
      e.target.blur();
    }
  };

  // Helper to persist non-excluded draft fields to the current tab row before moving tabs
  const saveJobFieldsDirect = async (job, fieldsToExclude = [], options = {}) => {
    const isConfirmedOverride = options?.confirmFormulaOverride === true;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    if (!parentRow || !isJobDirty(jobKey)) return;

    const currentDraft = draftEdits[jobKey] || {};
    const tabName = job.tabName || parentRow.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed");
    const parentRowNum = parentRow.rowNum;

    if (
      (!fieldsToExclude.includes("startDate") && currentDraft.startDate !== undefined) ||
      (!fieldsToExclude.includes("endDate") && currentDraft.endDate !== undefined)
    ) {
      const effStart = !fieldsToExclude.includes("startDate") && currentDraft.startDate !== undefined
        ? currentDraft.startDate
        : (parentRow.startDate || "");
      const effEnd = !fieldsToExclude.includes("endDate") && currentDraft.endDate !== undefined
        ? currentDraft.endDate
        : (parentRow.endDate || "");
      const isRet = String(
        (!fieldsToExclude.includes("projectRetainer") && currentDraft.projectRetainer !== undefined)
          ? currentDraft.projectRetainer
          : (parentRow.projectRetainer || "")
      ).toLowerCase().includes("retainer");
      const startIsFormula = typeof effStart === "string" && effStart.trim().startsWith("=");
      const endIsFormula = typeof effEnd === "string" && effEnd.trim().startsWith("=");
      if (!startIsFormula && !endIsFormula) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isRet && isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          throw new Error(dateCheck.error || "End date cannot be earlier than start date.");
        }
      }
    }

    const FIELD_MAP = buildJobsViewFieldMap(
      tabName,
      Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting)
    );

    const updates = [];
    Object.keys(currentDraft).forEach((fieldKey) => {
      if (fieldsToExclude.includes(fieldKey)) return;
      const meta = FIELD_MAP[fieldKey];
      if (!meta) return;
      let val = currentDraft[fieldKey];
      if (meta.isDate) {
        const formattedNext = isNoEndDateSentinel(val) ? NO_END_DATE_SHEET_VALUE : (val ? toSheetDateFormat(val) : "");
        const rawPrev = parentRow[fieldKey] ?? "";
        const formattedPrev = isNoEndDateSentinel(rawPrev) ? NO_END_DATE_SHEET_VALUE : (rawPrev ? toSheetDateFormat(rawPrev) : "");
        if (formattedNext === formattedPrev) return;
        val = formattedNext;
      } else if (fieldKey === "likelihood") {
        val = normalizeLikelihoodInput(val);
      }
      updates.push({
        colLetter: meta.colLetter,
        rowNum: parentRowNum,
        cellRef: `${meta.colLetter}${parentRowNum}`,
        fieldName: meta.fieldName,
        value: val
      });

      if ((fieldKey === "client" || fieldKey === "jobName") && job.rows && job.rows.length > 1) {
        job.rows.slice(1).forEach((childRow) => {
          updates.push({
            colLetter: meta.colLetter,
            rowNum: childRow.rowNum,
            cellRef: `${meta.colLetter}${childRow.rowNum}`,
            fieldName: meta.fieldName,
            value: val
          });
        });
      }
    });

    const hasBulkMatchFlag = currentDraft.matchContractorToBills !== undefined;
    if (updates.length > 0 || hasBulkMatchFlag) {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_job_fields",
          clientId: jobsClient?.clientId || "",
          clientName: jobsClient?.clientName || jobsClient?.name || "",
          tabName,
          rowNum: parentRowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          endClientName: currentDraft.client || parentRow.client || job.client,
          jobName: currentDraft.jobName || parentRow.jobName || job.jobName,
          updates,
          ...(hasBulkMatchFlag ? { matchContractorToBills: Boolean(currentDraft.matchContractorToBills) } : {}),
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
          ...(isJobCrmUnlocked(job) ? { crmOverride: true, ...(crmOverrideNotesByKey[jobKey] ? { crmOverrideNote: crmOverrideNotesByKey[jobKey] } : {}) } : {}),
        })
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        const overrideErr = new Error(data.error || "Formula override confirmation required.");
        overrideErr.requiresFormulaOverride = true;
        overrideErr.formulaConflicts = data.formulaConflicts || [];
        throw overrideErr;
      }
      if (!data.success) {
        throw new Error(data.error || "Failed to update job fields");
      }
    }
  };

  // Confirm a Pipeline job (moves to Confirmed tab)
  const handleConfirmJob = async (job, options = {}) => {
    if (isReadOnlyUser) return;
    const isConfirmedOverride = options?.confirmFormulaOverride === true;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    if (!parentRow || !jobsClient?.clientId) return;

    const isCrm = isCrmDeal(job, crmTool, crmDrives);
    const isUnlocked = isJobCrmUnlocked(job);
    if (isCrm && !isUnlocked) {
      setActionError(`Cannot confirm deal: Status must be updated directly in ${getCrmDisplayName(crmTool)}.`);
      return;
    }

    const pipelineRowNum = parentRow.rowNum;
    if (!pipelineRowNum || pipelineRowNum < 2) return;

    setConfirmingJobKeys((prev) => new Set(prev).add(jobKey));
    setActionError(null);

    try {
      // 1. If non-likelihood fields are modified, save them first to Pipeline
      if (isJobDirty(jobKey)) {
        await saveJobFieldsDirect(job, ["likelihood"], { confirmFormulaOverride: isConfirmedOverride });
      }

      // 2. Call confirm endpoint
      const res = await fetch("/api/portal/confirm-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId: jobsClient.clientId,
          clientName: jobsClient.clientName || jobsClient.name || "",
          pipelineRow: pipelineRowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          ...(isUnlocked ? { crmOverride: true, ...(crmOverrideNotesByKey[jobKey] ? { crmOverrideNote: crmOverrideNotesByKey[jobKey] } : {}) } : {}),
        })
      });

      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to confirm job");
      }

      setUnlockedCrmJobKeys((prev) => {
        if (!prev.has(jobKey)) return prev;
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });

      // 3. Clear draft for this job
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });

      // 4. Optimistically update local jobsData to mark confirmed
      const todayConfStr = toSheetDateFormat(new Date());
      const nowIso = new Date().toISOString();
      setJobsData((prev) => {
        if (!prev || !Array.isArray(prev)) return prev;
        return prev.map((j) => {
          if (getJobKey(j) !== jobKey) return j;
          const confRowNum = resData.confirmedRow || resData.rowNumber || j.rows?.[0]?.rowNum;
          return {
            ...j,
            status: "Confirmed",
            tabName: "Confirmed",
            type: "Confirmed",
            likelihood: "100%",
            copiedToConf: "Yes",
            dateConf: todayConfStr,
            addedAt: nowIso,
            addedSource: "promoted",
            rows: (j.rows || []).map((r, idx) => ({
              ...r,
              status: "Confirmed",
              tabName: "Confirmed",
              type: "Confirmed",
              likelihood: "100%",
              copiedToConf: "Yes",
              ...(idx === 0 ? { dateConf: todayConfStr } : {}),
              rowNum: idx === 0 && confRowNum ? confRowNum : r.rowNum,
            })),
          };
        });
      });

      // 5. Invalidate cross-screen client caches and reload jobs data in background without blocking UI
      invalidateClientJobCaches();
      loadJobsData(jobsClient, "All", true);
      if (resData.backgroundProvisioning) {
        setTimeout(() => loadJobsData(jobsClient, "All", true, true), 4000);
        setTimeout(() => loadJobsData(jobsClient, "All", true, true), 8000);
      }
    } catch (err) {
      if (err?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: err.formulaConflicts || [],
          message: err.message || "",
          onConfirmAction: () => handleConfirmJob(job, { confirmFormulaOverride: true }),
        });
        return;
      }
      console.error("Confirm job error:", err);
      setActionError(`Failed to confirm ${job.jobName || "job"}: ${err.message}`);
    } finally {
      setConfirmingJobKeys((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
    }
  };

  // Unconfirm a Confirmed job (moves to Pipeline tab)
  const handleUnconfirmJob = async (job, optionalLikelihood, options = {}) => {
    if (isReadOnlyUser) return;
    const isConfirmedOverride = options?.confirmFormulaOverride === true;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    if (!parentRow || !jobsClient?.clientId) return;

    const isCrm = isCrmDeal(job, crmTool, crmDrives);
    const isUnlocked = isJobCrmUnlocked(job);
    if (isCrm && !isUnlocked) {
      setActionError(`Cannot unconfirm deal: Status must be updated directly in ${getCrmDisplayName(crmTool)}.`);
      return;
    }

    const confirmedRowNum = parentRow.rowNum;
    if (!confirmedRowNum || confirmedRowNum < 2) return;

    if (jobHasActualInvoicesOrExpenses(job)) {
      setActionError(`Cannot unconfirm ${job.jobName || "job"}: Actual invoices or expenses are assigned to this job.`);
      return;
    }

    setConfirmingJobKeys((prev) => new Set(prev).add(jobKey));
    setActionError(null);

    try {
      // 1. If non-likelihood fields are modified, save them first to Confirmed
      if (isJobDirty(jobKey)) {
        await saveJobFieldsDirect(job, ["likelihood"], { confirmFormulaOverride: isConfirmedOverride });
      }

      const currentDraft = draftEdits[jobKey] || {};
      const rawTargetLikelihood = optionalLikelihood || currentDraft.likelihood;
      const targetLikelihood = rawTargetLikelihood ? normalizeLikelihoodInput(rawTargetLikelihood) : "";

      const payload = {
        clientId: jobsClient.clientId,
        clientName: jobsClient.clientName || jobsClient.name || "",
        confirmedRow: confirmedRowNum,
        ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
        ...(isUnlocked ? { crmOverride: true, ...(crmOverrideNotesByKey[jobKey] ? { crmOverrideNote: crmOverrideNotesByKey[jobKey] } : {}) } : {}),
      };
      if (targetLikelihood) {
        payload.likelihood = targetLikelihood;
      }

      const res = await fetch("/api/portal/unconfirm-job", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload)
      });

      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to unconfirm job");
      }

      setUnlockedCrmJobKeys((prev) => {
        if (!prev.has(jobKey)) return prev;
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });

      // Clear draft for this job
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });

      // Optimistically update local jobsData to mark as unconfirmed/pipeline
      const unconfNowIso = new Date().toISOString();
      setJobsData((prev) => {
        if (!prev || !Array.isArray(prev)) return prev;
        return prev.map((j) => {
          if (getJobKey(j) !== jobKey) return j;
          const pipeRowNum = resData.pipelineRow || resData.rowNumber || j.rows?.[0]?.rowNum;
          return {
            ...j,
            status: "Pipeline",
            tabName: "Pipeline",
            type: "Pipeline",
            likelihood: targetLikelihood || "50%",
            copiedToConf: "No",
            addedAt: unconfNowIso,
            addedSource: "unconfirmed",
            rows: (j.rows || []).map((r, idx) => ({
              ...r,
              status: "Pipeline",
              tabName: "Pipeline",
              type: "Pipeline",
              likelihood: targetLikelihood || "50%",
              copiedToConf: "No",
              rowNum: idx === 0 && pipeRowNum ? pipeRowNum : r.rowNum,
            })),
          };
        });
      });

      // Invalidate cross-screen client caches and reload jobs data in background without blocking UI
      invalidateClientJobCaches();
      loadJobsData(jobsClient, "All", true, true);
    } catch (err) {
      if (err?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: err.formulaConflicts || [],
          message: err.message || "",
          onConfirmAction: () => handleUnconfirmJob(job, optionalLikelihood, { confirmFormulaOverride: true }),
        });
        return;
      }
      console.error("Unconfirm job error:", err);
      setActionError(`Failed to unconfirm ${job.jobName || "job"}: ${err.message}`);
    } finally {
      setConfirmingJobKeys((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
    }
  };

  // Mark a Pipeline job as already confirmed (sets likelihood to 100% and Copied to confirmed to Yes)
  const handleMarkAlreadyConfirmed = async (job) => {
    if (isReadOnlyUser) return;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    if (!parentRow || !jobsClient?.clientId) return;

    const isCrm = isCrmDeal(job, crmTool, crmDrives);
    const isUnlocked = isJobCrmUnlocked(job);
    if (isCrm && !isUnlocked) {
      setActionError(`Cannot mark deal as confirmed: Status must be updated directly in ${getCrmDisplayName(crmTool)}.`);
      return;
    }

    const pipelineRowNum = parentRow.rowNum;
    if (!pipelineRowNum || pipelineRowNum < 2) return;

    setMarkingAlreadyConfirmedKeys((prev) => new Set(prev).add(jobKey));
    setActionError(null);

    try {
      // Collect any pending non-likelihood draft edits on this job to save along with marking confirmed
      const currentDraft = draftEdits[jobKey] || {};
      const updates = [];
      const FIELD_MAP = {
        client: { colLetter: "A" },
        jobName: { colLetter: "B" },
        projectCode: { colLetter: "C" },
        dateConf: { colLetter: "D", isDate: true },
        leadSrc: { colLetter: "E" },
        revenue: { colLetter: "AG" },
        directCosts: { colLetter: "AH" },
        vat: { colLetter: "AI" },
        projectRetainer: { colLetter: "AJ" },
        prodLine: { colLetter: "AK" },
        startDate: { colLetter: "AL", isDate: true },
        endDate: { colLetter: "AM", isDate: true },
      };

      Object.keys(currentDraft).forEach((fieldKey) => {
        if (fieldKey === "likelihood") return;
        const meta = FIELD_MAP[fieldKey];
        if (!meta) return;
        let val = currentDraft[fieldKey];
        if (meta.isDate && val) val = toSheetDateFormat(val);
        updates.push({
          cellRef: `${meta.colLetter}${pipelineRowNum}`,
          value: val,
        });
      });

      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "mark_pipeline_already_confirmed",
          clientId: jobsClient.clientId,
          clientName: jobsClient.clientName || jobsClient.name || "",
          jobName: currentDraft.jobName || parentRow.jobName || job.jobName,
          endClientName: currentDraft.client || parentRow.client || job.client,
          rowNum: pipelineRowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          updates,
          ...(isUnlocked ? { crmOverride: true, ...(crmOverrideNotesByKey[jobKey] ? { crmOverrideNote: crmOverrideNotesByKey[jobKey] } : {}) } : {}),
        }),
      });

      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to mark job as already confirmed");
      }

      setUnlockedCrmJobKeys((prev) => {
        if (!prev.has(jobKey)) return prev;
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });

      // Clear draft for this job
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });

      // Optimistically update local jobsData to mark as copied to confirmed
      setJobsData((prev) => {
        if (!prev) return prev;
        return prev.map((j) => {
          if (getJobKey(j) !== jobKey) return j;
          return {
            ...j,
            copiedToConf: "Yes",
            rows: (j.rows || []).map((r) => ({ ...r, copiedToConf: "Yes", likelihood: "100%" }))
          };
        });
      });

      // Invalidate cross-screen client caches and reload jobs data in background without blocking UI
      invalidateClientJobCaches();
      loadJobsData(jobsClient, "All", true, true);
    } catch (err) {
      console.error("Mark already confirmed error:", err);
      setActionError(`Failed to mark ${job.jobName || "job"} as already confirmed: ${err.message}`);
    } finally {
      setMarkingAlreadyConfirmedKeys((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
    }
  };

  // Delete a job entirely by clearing the relevant cells on the row
  const handleDeleteJobDirect = async (job) => {
    if (isReadOnlyUser || !job || !jobsClient?.clientId) return;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    const rowNums = (job.rows && job.rows.length > 0)
      ? job.rows.map((r) => r.rowNum).filter((n) => n && n >= 2)
      : [parentRow?.rowNum].filter((n) => n && n >= 2);

    if (rowNums.length === 0) return;

    const tabName = job.tabName || parentRow?.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed");
    const tabLower = tabName.toLowerCase();

    // 1. Record in tombstone refs (scoped by row + client + jobName) to defend against stale Google Sheets API reads
    const delSig = `${Number(parentRow?.rowNum || rowNums[0])}:${String(parentRow?.client || job.client || "").trim().toLowerCase()}:${String(parentRow?.jobName || job.jobName || "").trim().toLowerCase()}`;
    recentlyDeletedJobKeysRef.current.add(delSig);
    if (!recentlyDeletedJobRowsRef.current.has(tabLower)) {
      recentlyDeletedJobRowsRef.current.set(tabLower, new Set());
    }
    rowNums.forEach((rn) => recentlyDeletedJobRowsRef.current.get(tabLower).add(`${Number(rn)}:${String(parentRow?.client || job.client || "").trim().toLowerCase()}:${String(parentRow?.jobName || job.jobName || "").trim().toLowerCase()}`));

    setDeletingJobKeys((prev) => new Set(prev).add(jobKey));
    setActionError(null);

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_direct_job",
          clientId: jobsClient.clientId,
          clientName: jobsClient.clientName || jobsClient.name || "",
          tabName,
          rowNums,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          jobName: parentRow?.jobName || job.jobName || "",
          endClientName: parentRow?.client || job.client || "",
        }),
      });

      const resData = await res.json();
      if (!resData.success) {
        throw new Error(resData.error || "Failed to delete job");
      }

      // Remove job from local jobsData state and close modal
      setJobsData((prev) => {
        if (!prev || !Array.isArray(prev)) return prev;
        return prev.filter((j) => {
          const k = getJobKey(j);
          if (k === jobKey || j.id === jobKey || j.id === job.id) return false;
          const jTab = (j.tabName || j.rows?.[0]?.tabName || "").toLowerCase();
          const jRow = Number(j.rows?.[0]?.rowNum);
          if (jTab === tabLower && rowNums.map(Number).includes(jRow)) return false;
          return true;
        });
      });
      setExpandedJobIds((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });
      setUnlockedCrmJobKeys((prev) => {
        if (!prev.has(jobKey)) return prev;
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
      setDeletingJob(null);

      if (resData.unassignedInvoices && resData.unassignedInvoices.length > 0) {
        const unassignedRefs = new Set(resData.unassignedInvoices.map(inv => String(inv.invoiceNo || "").trim().toLowerCase()));
        if (setAssignedAppIds) {
          setAssignedAppIds((prev) => {
            const next = new Set(prev);
            unassignedRefs.forEach((ref) => {
              next.delete(ref);
            });
            return next;
          });
        }
        if (jobsClient?.clientId) {
          outgoingsPullPendingRef.current = { clientId: jobsClient.clientId, clientName: jobsClient.clientName };
        }
      }

      // Invalidate cross-screen client caches and reload jobs data from server in background without blocking UI
      invalidateClientJobCaches();
      loadJobsData(jobsClient, "All", true, true);
    } catch (err) {
      console.error("Delete job error:", err);
      setActionError(`Failed to delete ${job.jobName || "job"}: ${err.message}`);
      setDeletingJob(null);
      // Re-sync with server if error occurred
      await loadJobsData(jobsClient, "All", true, true);
    } finally {
      setDeletingJobKeys((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
    }
  };

  // Move real invoices to another job, then delete the original job
  const handleMoveInvoicesThenDelete = async (targetJob) => {
    if (!deletingJob || !targetJob) return;
    setMovingInvoiceThenDeleteLoading(true);
    try {
      const realInvoices = deletingJobRealInvoices;
      const sourceTab = deletingJob.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed");
      for (const inv of realInvoices) {
        const moveRes = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "move_invoice_to_job",
            clientName: jobsClient.clientName || "",
            clientId: jobsClient.clientId,
            tabName: sourceTab,
            sourceRowNum: inv.rowNum,
            sourceSlotNum: inv.slotNum,
            sourceJobClient: inv.client || deletingJob.client,
            sourceJobName: inv.jobName || deletingJob.jobName,
            ...(deletingJob.jobUuid ? { sourceJobUuid: deletingJob.jobUuid } : {}),
            ...(inv.invoiceUuid ? { sourceInvoiceUuid: inv.invoiceUuid } : {}),
            invoiceRef: inv.ref,
            targetJobClient: targetJob.client,
            targetJobName: targetJob.jobName,
            ...(targetJob.jobUuid ? { targetJobUuid: targetJob.jobUuid } : {}),
            createNewRow: true,
            targetJobLastRow: targetJob.rows?.[targetJob.rows.length - 1]?.rowNum,
            invoice: {
              invoiceNo: inv.ref,
              amount: parseFloat(stripCurrency(inv.amount)) || 0,
              sentDate: inv.sentDate || "",
              daysToPay: parseInt(inv.daysToPay, 10) || 30,
              status: inv.status || ""
            }
          })
        });
        const moveData = await moveRes.json().catch(() => ({}));
        if (!moveRes.ok || !moveData?.success) {
          throw new Error(moveData?.error || `Failed to move invoice ${inv.ref || ""} (HTTP ${moveRes.status})`);
        }
      }
      setMovingInvoicesForDelete(false);
      await handleDeleteJobDirect(deletingJob);
    } catch (err) {
      console.error("Error moving invoices then deleting:", err);
      const rawErr = err?.message || "Unknown error";
      const safeErr = isSysAdmin ? rawErr : sanitizeSpreadsheetTerms(rawErr);
      alert("Failed to move invoices before deleting: " + safeErr);
    } finally {
      setMovingInvoiceThenDeleteLoading(false);
    }
  };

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
    const parentRow = job?.rows?.[0] || job;
    const jobKey = getJobKey(job);
    const draft = draftEdits[jobKey] || {};

    const clientVal = draft.client !== undefined ? draft.client : (parentRow.client || job.client || "");
    const jobNameVal = draft.jobName !== undefined ? draft.jobName : (parentRow.jobName || job.jobName || "");
    const typeVal = draft.projectRetainer !== undefined ? draft.projectRetainer : (parentRow.projectRetainer || job.projectRetainer || "Project");
    const isRetainer = String(typeVal).toLowerCase().includes("retainer");
    const revVal = draft.revenue !== undefined ? draft.revenue : (parentRow.revenue !== undefined ? parentRow.revenue : job.revenue);
    const dcVal = draft.directCosts !== undefined ? draft.directCosts : (parentRow.directCosts !== undefined ? parentRow.directCosts : job.directCosts);
    const startDateVal = draft.startDate !== undefined ? draft.startDate : (parentRow.startDate || job.startDate || "");
    const endDateVal = draft.endDate !== undefined ? draft.endDate : (parentRow.endDate || job.endDate || "");
    const hasNoEndDate = Boolean(isNoEndDateSentinel(endDateVal) || (isRetainer && (draft.noEndDate || job.noEndDate)));

    const newJobName = generateDuplicateJobName(jobNameVal);
    const numRevenue = stripCurrency(revVal);
    const numDirectCosts = stripCurrency(dcVal);

    const dupIsJobCosting = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
    const jcDupInfo = dupIsJobCosting
      ? computeJobsViewJobCostingInfo(parentRow, draft, revVal, standardChargeOutRate, contractorDayRate)
      : null;

    setNewJobModalInitialData({
      client: clientVal,
      jobName: newJobName,
      projectRetainer: isRetainer ? "Retainer" : "Project",
      status: "Confirmed",
      likelihood: "100%",
      revenue: numRevenue !== "" ? (parseFloat(numRevenue) || 0).toFixed(2) : "0.00",
      directCosts: jcDupInfo
        ? jcDupInfo.jcTotals.totalDcNum.toFixed(2)
        : (numDirectCosts !== "" ? (parseFloat(numDirectCosts) || 0).toFixed(2) : "0.00"),
      startDate: toInputDateFormat(startDateVal),
      endDate: hasNoEndDate ? "" : toInputDateFormat(endDateVal),
      noEndDate: hasNoEndDate,
      leadSource: parentRow.leadSrc || job.leadSrc || "",
      productLine: parentRow.prodLine || job.prodLine || "",
      vat: parentRow.vat || job.vat || "Yes",
      projectCode: "",
      isJobCosting: dupIsJobCosting,
      ...(jcDupInfo ? {
        contractorCosts: toJcModalMoney(jcDupInfo.contractorCostsVal),
        externalCosts: toJcModalMoney(jcDupInfo.externalCostsVal),
      } : {}),
      creationOrigin: "duplicate",
      modalTitle: "Add new job (duplicated)"
    });
    setShowAddJobModal(true);
  };

  const applyRenewalJob = (job) => {
    if (!job) return;
    const parentRow = job?.rows?.[0] || job;
    const jobKey = getJobKey(job);
    const draft = draftEdits[jobKey] || {};

    const clientVal = draft.client !== undefined ? draft.client : (parentRow.client || job.client || "");
    const jobNameVal = draft.jobName !== undefined ? draft.jobName : (parentRow.jobName || job.jobName || "");
    const revVal = draft.revenue !== undefined ? draft.revenue : (parentRow.revenue !== undefined ? parentRow.revenue : job.revenue);
    const dcVal = draft.directCosts !== undefined ? draft.directCosts : (parentRow.directCosts !== undefined ? parentRow.directCosts : job.directCosts);
    const startDateVal = draft.startDate !== undefined ? draft.startDate : (parentRow.startDate || job.startDate || "");
    const endDateVal = draft.endDate !== undefined ? draft.endDate : (parentRow.endDate || job.endDate || "");

    const dates = calculateRenewalDates(startDateVal, endDateVal);
    if (!dates) {
      setActionError("Cannot create a renewal for a retainer job without an end date.");
      return;
    }

    const renewalName = generateRenewalJobName(jobNameVal, dates.renewalStartDate);
    const numRevenue = stripCurrency(revVal);
    const numDirectCosts = stripCurrency(dcVal);

    const renIsJobCosting = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
    const jcRenInfo = renIsJobCosting
      ? computeJobsViewJobCostingInfo(parentRow, draft, revVal, standardChargeOutRate, contractorDayRate)
      : null;

    setNewJobModalInitialData({
      client: clientVal,
      jobName: renewalName,
      projectRetainer: "Retainer",
      status: "Pipeline",
      likelihood: "50%",
      revenue: numRevenue !== "" ? (parseFloat(numRevenue) || 0).toFixed(2) : "0.00",
      directCosts: jcRenInfo
        ? jcRenInfo.jcTotals.totalDcNum.toFixed(2)
        : (numDirectCosts !== "" ? (parseFloat(numDirectCosts) || 0).toFixed(2) : "0.00"),
      startDate: dates.startDateISO,
      endDate: dates.endDateISO,
      noEndDate: false,
      leadSource: parentRow.leadSrc || job.leadSrc || "",
      productLine: parentRow.prodLine || job.prodLine || "",
      vat: parentRow.vat || job.vat || "Yes",
      projectCode: "",
      isJobCosting: renIsJobCosting,
      ...(jcRenInfo ? {
        contractorCosts: toJcModalMoney(jcRenInfo.contractorCostsVal),
        externalCosts: toJcModalMoney(jcRenInfo.externalCostsVal),
      } : {}),
      creationOrigin: "renewal",
      modalTitle: "Add renewal in pipeline"
    });
    setShowAddJobModal(true);
  };

  // Save changes for a single job (with automatic confirm/unconfirm triggers when likelihood is edited)
  const handleSaveJob = async (job, options = {}) => {
    if (isReadOnlyUser) return;
    const isConfirmedOverride = options?.confirmFormulaOverride === true;
    const jobKey = getJobKey(job);
    const parentRow = job?.rows?.[0];
    if (!parentRow || !isJobDirty(jobKey)) return;

    const currentDraft = draftEdits[jobKey] || {};
    const tabName = job.tabName || parentRow.tabName || (filterType === "pipeline" ? "Pipeline" : "Confirmed");
    const isConfirmed = tabName.toLowerCase() === "confirmed";
    const isCrm = isCrmDeal(job, crmTool, crmDrives);
    const isUnlocked = isJobCrmUnlocked(job);

    // Auto-trigger confirm/unconfirm if likelihood changed across the 100% threshold
    if (currentDraft.likelihood !== undefined) {
      const parsedL = parseLikelihoodValue(currentDraft.likelihood);
      if (!isConfirmed && parsedL !== null && parsedL >= 100) {
        if (isCrm && !isUnlocked) {
          setActionError(`Cannot promote deal to Confirmed: Status must be updated directly in ${getCrmDisplayName(crmTool)}.`);
          return;
        }
        // Pipeline job changed to 100% -> Confirm Job!
        return await handleConfirmJob(job);
      }
      if (isConfirmed && parsedL !== null && parsedL < 100) {
        if (isCrm && !isUnlocked) {
          setActionError(`Cannot unconfirm deal: Status must be updated directly in ${getCrmDisplayName(crmTool)}.`);
          return;
        }
        if (jobHasActualInvoicesOrExpenses(job)) {
          setActionError(`Cannot unconfirm ${job.jobName || "job"} because it has actual invoices or expenses assigned to it.`);
          return;
        }
        // Confirmed job changed to < 100% -> Unconfirm Job!
        return await handleUnconfirmJob(job, currentDraft.likelihood);
      }
    }

    const parentRowNum = parentRow.rowNum;
    const isJobCostingRow = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
    const FIELD_MAP = buildJobsViewFieldMap(tabName, isJobCostingRow);

    if (tabName === "Confirmed" && currentDraft.rechargedExpenses !== undefined) {
      const parseAmt = (v) => parseFloat(String(v ?? "").replace(/[£$€,\s]/g, "")) || 0;
      const newRechNum = Math.max(0, Math.round(parseAmt(currentDraft.rechargedExpenses) * 100) / 100);
      const effRevNum = parseAmt(currentDraft.revenue !== undefined ? currentDraft.revenue : parentRow?.revenue);
      let nonAutoRechgdSum = 0;
      let nonAutoGrossSum = 0;
      (job.rows || []).forEach((r) => {
        (r.invoiceSlots || []).forEach((sl) => {
          const refStr = String(sl.ref || "").trim();
          const amt = parseAmt(sl.amount);
          const rech = parseAmt(sl.ofWhichRechgd);
          const isAuto = refStr.toUpperCase().startsWith("PLACE-INV-");
          const isEmpty = !refStr && Math.abs(amt) < 0.005 && Math.abs(rech) < 0.005;
          if (!isAuto && !isEmpty) {
            nonAutoRechgdSum += rech;
            nonAutoGrossSum += amt;
          }
        });
      });
      const remainingForAuto = (effRevNum + newRechNum) - nonAutoGrossSum;
      if (nonAutoRechgdSum > newRechNum + 0.01 || (remainingForAuto <= 0.01 && Math.abs(nonAutoRechgdSum - newRechNum) > 0.01)) {
        const msg = `Invoice 'of which recharged' amounts (${formatCurrency(nonAutoRechgdSum)}) must add up to total recharged expenses (${formatCurrency(newRechNum)}). Please adjust the invoices first.`;
        setActionError(msg);
        alert(msg);
        return;
      }
    }

    if (currentDraft.startDate !== undefined || currentDraft.endDate !== undefined) {
      const effStart = currentDraft.startDate !== undefined ? currentDraft.startDate : (parentRow.startDate || "");
      const effEnd = currentDraft.endDate !== undefined ? currentDraft.endDate : (parentRow.endDate || "");
      const isRet = String(
        currentDraft.projectRetainer !== undefined ? currentDraft.projectRetainer : (parentRow.projectRetainer || "")
      ).toLowerCase().includes("retainer");
      const startIsFormula = typeof effStart === "string" && effStart.trim().startsWith("=");
      const endIsFormula = typeof effEnd === "string" && effEnd.trim().startsWith("=");
      if (!startIsFormula && !endIsFormula) {
        const dateCheck = validateDateRange(effStart, effEnd, {
          allowNoEndDate: isRet && isNoEndDateSentinel(effEnd),
          requireStart: false,
          requireEnd: false,
        });
        if (!dateCheck.valid) {
          const msg = dateCheck.error || "End date cannot be earlier than start date.";
          setActionError(msg);
          alert(msg);
          return;
        }
      }
    }

    const updates = [];
    Object.keys(currentDraft).forEach((fieldKey) => {
      if (isFieldLockedForJob(job, fieldKey, isUnlocked)) return;
      const meta = FIELD_MAP[fieldKey];
      if (!meta) return;
      let val = currentDraft[fieldKey];
      if (meta.isDate) {
        const formattedNext = isNoEndDateSentinel(val) ? NO_END_DATE_SHEET_VALUE : (val ? toSheetDateFormat(val) : "");
        const rawPrev = parentRow[fieldKey] ?? "";
        const formattedPrev = isNoEndDateSentinel(rawPrev) ? NO_END_DATE_SHEET_VALUE : (rawPrev ? toSheetDateFormat(rawPrev) : "");
        if (formattedNext === formattedPrev) return;
        val = formattedNext;
      } else if (fieldKey === "likelihood") {
        val = normalizeLikelihoodInput(val);
      }
      updates.push({
        colLetter: meta.colLetter,
        rowNum: parentRowNum,
        cellRef: `${meta.colLetter}${parentRowNum}`,
        fieldName: meta.fieldName,
        value: val
      });

      // If client name, job name, or VAT changed, also update child rows to keep sheet synchronized
      if ((fieldKey === "client" || fieldKey === "jobName" || fieldKey === "vat") && job.rows && job.rows.length > 1) {
        job.rows.slice(1).forEach((childRow) => {
          updates.push({
            colLetter: meta.colLetter,
            rowNum: childRow.rowNum,
            cellRef: `${meta.colLetter}${childRow.rowNum}`,
            fieldName: meta.fieldName,
            value: val
          });
        });
      }
    });

    const hasMatchFlag = currentDraft.matchContractorToBills !== undefined;
    if (updates.length === 0 && !hasMatchFlag) {
      setDraftEdits((prev) => {
        if (!prev[jobKey]) return prev;
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });
      return;
    }

    setActionError(null);
    setSavingJobKeys((prev) => new Set(prev).add(jobKey));

    const parentTypeVal = currentDraft.projectRetainer !== undefined
      ? currentDraft.projectRetainer
      : (parentRow.projectRetainer || job.projectRetainer || "");
    const isRetainerJob = String(parentTypeVal).trim().toLowerCase().includes("retainer");
    const hasStartUpdate = updates.some((u) => u.colLetter === "AL");
    const hasEndUpdate = updates.some((u) => u.colLetter === "AM");
    const isRetainerScheduleEdit = isConfirmed && isRetainerJob && (hasStartUpdate || hasEndUpdate);
    const preSaveJobSnapshot = isRetainerScheduleEdit ? job : null;
    const preSaveDraftSnapshot = isRetainerScheduleEdit ? { ...currentDraft } : null;

    const applyDraftFieldsToJob = (baseJob, baseRows, invUpdatesMap, expUpdatesMap) => {
      const updatedRows = baseRows.map((r, rIdx) => {
        const nextRow = { ...r };
        Object.keys(currentDraft).forEach((f) => {
          let nextVal = currentDraft[f];
          if (FIELD_MAP[f]?.isDate && nextVal) nextVal = toSheetDateFormat(nextVal);
          if ((f === "revenue" || f === "directCosts" || f === "rechargedExpenses" || f === "contractorCosts" || f === "externalCosts") && nextVal !== "" && nextVal !== null && nextVal !== undefined) {
            nextVal = formatCurrency(nextVal);
          }
          if (f === "likelihood" && nextVal !== "" && nextVal !== null && nextVal !== undefined) {
            nextVal = normalizeLikelihoodInput(nextVal);
          }
          if (rIdx === 0 || f === "client" || f === "jobName" || f === "vat") {
            nextRow[f] = nextVal;
          }
        });
        if (rIdx === 0 && isJobCostingRow && ["revenue", "contractorCosts", "externalCosts", "matchContractorToBills"].some((k) => currentDraft[k] !== undefined)) {
          const effRevForDc = currentDraft.revenue !== undefined ? currentDraft.revenue : nextRow.revenue;
          const jcComputed = computeJobsViewJobCostingInfo(nextRow, currentDraft, effRevForDc, standardChargeOutRate, contractorDayRate);
          nextRow.directCosts = jcComputed.jcTotals.totalDcFormatted;
        }
        if (rIdx === 0 && hasMatchFlag) {
          nextRow.matchContractorToBills = Boolean(currentDraft.matchContractorToBills);
        }
        if (invUpdatesMap && invUpdatesMap.size > 0 && Array.isArray(nextRow.invoiceSlots)) {
          nextRow.invoiceSlots = nextRow.invoiceSlots.map((sl) => {
            const match = invUpdatesMap.get(`${r.rowNum}_${sl.slotNum}`);
            return match ? { ...sl, ...match } : sl;
          });
        }
        if (expUpdatesMap && expUpdatesMap.size > 0 && Array.isArray(nextRow.expenseSlots)) {
          nextRow.expenseSlots = nextRow.expenseSlots.map((sl) => {
            const match = expUpdatesMap.get(`${r.rowNum}_${sl.slotNum}`);
            return match ? { ...sl, ...match } : sl;
          });
        }
        return nextRow;
      });
      return {
        ...baseJob,
        client: currentDraft.client || baseJob.client,
        jobName: currentDraft.jobName || baseJob.jobName,
        projectCode: currentDraft.projectCode !== undefined ? currentDraft.projectCode : baseJob.projectCode,
        ...(hasMatchFlag ? { matchContractorToBills: Boolean(currentDraft.matchContractorToBills) } : {}),
        rows: updatedRows
      };
    };

    // Optimistically reflect retainer end-date placeholder changes on screen immediately
    // before the backend row add/trim finishes.
    if (isConfirmed && isRetainerJob && hasEndUpdate) {
      const projectedRows = projectRetainerRowsForEndDate(
        job,
        currentDraft.endDate,
        currentDraft.revenue,
        hasStartUpdate ? currentDraft.startDate : undefined
      );
      setJobsData((prevJobs) => {
        if (!prevJobs) return prevJobs;
        return prevJobs.map((j) =>
          getJobKey(j) === jobKey ? applyDraftFieldsToJob(j, projectedRows, null, null) : j
        );
      });
      setDraftEdits((prev) => {
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });
    }

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "update_job_fields",
          clientId: jobsClient.clientId,
          clientName: jobsClient.clientName || jobsClient.name || "",
          tabName,
          rowNum: parentRowNum,
          ...(job.jobUuid ? { jobUuid: job.jobUuid } : {}),
          isRetainer: isRetainerJob,
          endClientName: currentDraft.client || parentRow.client || job.client,
          jobName: currentDraft.jobName || parentRow.jobName || job.jobName,
          updates,
          ...(hasMatchFlag ? { matchContractorToBills: Boolean(currentDraft.matchContractorToBills) } : {}),
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
          ...(isJobCrmUnlocked(job) ? { crmOverride: true, ...(crmOverrideNotesByKey[jobKey] ? { crmOverrideNote: crmOverrideNotesByKey[jobKey] } : {}) } : {}),
        })
      });

      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        if (preSaveJobSnapshot) {
          setJobsData((prevJobs) => {
            if (!prevJobs) return prevJobs;
            return prevJobs.map((j) => (getJobKey(j) === jobKey ? preSaveJobSnapshot : j));
          });
        }
        if (preSaveDraftSnapshot) {
          setDraftEdits((prev) => ({ ...prev, [jobKey]: preSaveDraftSnapshot }));
        }
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleSaveJob(job, { confirmFormulaOverride: true }),
        });
        return;
      }
      if (!data.success) {
        throw new Error(data.error || "Failed to update job");
      }

      // Reconcile local jobsData with exact server updates (trimmed rows & newly provisioned child rows)
      const invUpdatesMap = new Map();
      (data.invoiceSlotUpdates || []).forEach((u) => {
        invUpdatesMap.set(`${u.rowNum}_${u.slotNum}`, {
          ...u,
          amount: u.amount !== "" && u.amount !== undefined && u.amount !== null ? formatCurrency(u.amount) : ""
        });
      });
      const expUpdatesMap = new Map();
      (data.expenseSlotUpdates || []).forEach((u) => {
        expUpdatesMap.set(`${u.rowNum}_${u.slotNum}`, {
          ...u,
          amount: u.amount !== "" && u.amount !== undefined && u.amount !== null ? formatCurrency(u.amount) : ""
        });
      });

      const trimmedSet = new Set((data.trimmedRowNums || []).map((n) => Number(n)));

      setJobsData((prevJobs) => {
        if (!prevJobs) return prevJobs;
        return prevJobs.map((j) => {
          if (getJobKey(j) !== jobKey) return j;
          // When we applied an optimistic retainer projection, reconcile against the pre-save rows
          // so any temporary placeholder rows are replaced with the authoritative server rows.
          const sourceRows = preSaveJobSnapshot ? preSaveJobSnapshot.rows : j.rows;
          const filteredRows = (sourceRows || []).filter(
            (r, rIdx) => !r.isOptimisticPlaceholder && (rIdx === 0 || !trimmedSet.has(Number(r.rowNum)))
          );
          const reconciled = applyDraftFieldsToJob(j, filteredRows, invUpdatesMap, expUpdatesMap);

          if (Array.isArray(data.addedChildRows) && data.addedChildRows.length > 0) {
            const existingNums = new Set(reconciled.rows.map((r) => Number(r.rowNum)));
            const parentUpdated = reconciled.rows[0] || {};
            const formattedAdded = data.addedChildRows
              .filter((ar) => !existingNums.has(Number(ar.rowNum)))
              .map((ar) => ({
                ...ar,
                client: parentUpdated.client || ar.client || "",
                jobName: parentUpdated.jobName || ar.jobName || "",
                vat: parentUpdated.vat || ar.vat || "",
                invoiceSlots: (ar.invoiceSlots || []).map((sl) => ({
                  ...sl,
                  amount: sl.amount !== "" && sl.amount !== undefined && sl.amount !== null ? formatCurrency(sl.amount) : "",
                })),
              }));
            if (formattedAdded.length > 0) {
              const parentOnly = reconciled.rows.slice(0, 1);
              const childrenCombined = [...reconciled.rows.slice(1), ...formattedAdded].sort(
                (a, b) => Number(a.rowNum) - Number(b.rowNum)
              );
              reconciled.rows = [...parentOnly, ...childrenCombined];
            }
          }

          return reconciled;
        });
      });

      // Clear draft for this job
      setDraftEdits((prev) => {
        if (!prev[jobKey]) return prev;
        const next = { ...prev };
        delete next[jobKey];
        return next;
      });

      // Show brief success badge
      setRecentlySavedKeys((prev) => new Set(prev).add(jobKey));
      setTimeout(() => {
        setRecentlySavedKeys((prev) => {
          const next = new Set(prev);
          next.delete(jobKey);
          return next;
        });
      }, 3000);

      invalidateClientJobCaches();

      const usedOverrideOnSave = isJobCrmUnlocked(job);
      if (usedOverrideOnSave) {
        setCrmOverrideNotesByKey((prev) => {
          if (!Object.prototype.hasOwnProperty.call(prev, jobKey)) return prev;
          const next = { ...prev };
          delete next[jobKey];
          return next;
        });
      }

      if (data.shiftedExistingRows || usedOverrideOnSave) {
        loadJobsData(jobsClient, "All", true, true);
      } else if (data.backgroundProvisioning) {
        setTimeout(() => loadJobsData(jobsClient, "All", true, true), 4000);
        setTimeout(() => loadJobsData(jobsClient, "All", true, true), 8000);
      }
    } catch (err) {
      console.error("Save job failed:", err);
      if (preSaveJobSnapshot) {
        setJobsData((prevJobs) => {
          if (!prevJobs) return prevJobs;
          return prevJobs.map((j) => (getJobKey(j) === jobKey ? preSaveJobSnapshot : j));
        });
      }
      if (preSaveDraftSnapshot) {
        setDraftEdits((prev) => ({ ...prev, [jobKey]: preSaveDraftSnapshot }));
      }
      setActionError(`Save failed for ${job.jobName || "job"}: ${err.message}`);
    } finally {
      setSavingJobKeys((prev) => {
        const next = new Set(prev);
        next.delete(jobKey);
        return next;
      });
    }
  };

  const isJobStalePipeline = useCallback((job) => {
    if (!job || !isPipelineJob(job) || isJobCopiedToConfirmed(job) || isJobZeroPercent(job)) return false;
    const todayMid = new Date();
    todayMid.setHours(0, 0, 0, 0);
    const startTs = parseSheetDateToTs(job.rows?.[0]?.startDate || job.startDate);
    if (startTs !== null && startTs < todayMid.getTime()) return true;
    const updatedRaw = job.updatedAt || job.createdAt || job.rows?.[0]?.updatedAt || "";
    const updMs = updatedRaw ? Date.parse(updatedRaw) : NaN;
    if (Number.isFinite(updMs)) {
      const daysOld = Math.floor((todayMid.getTime() - updMs) / (24 * 60 * 60 * 1000));
      if (daysOld > 30) return true;
    }
    return false;
  }, [isPipelineJob, isJobCopiedToConfirmed, isJobZeroPercent]);

  const todayYmd = useMemo(() => getTodayLocalIsoDate(), []);
  const isDesktopViewport = useIsDesktopViewport(769);
  const effectiveTimeScope = isDesktopViewport ? "all" : timeScope;

  const isJobLeftToInvoice = useCallback((job) => {
    if (!job || isPipelineJob(job)) return false;
    const parentRow = job.rows?.[0] || {};
    const typeVal = String(parentRow.projectRetainer || job.projectRetainer || "Project").toLowerCase();
    const isRet = typeVal.includes("retainer");
    const m = getJobFinancialMetrics(job, isRet, true, undefined, undefined, noEndDateRetainerMonths);
    return Boolean((m.revenue > 0 || m.rechargedExpenses > 0) && m.leftToInvoice > 0.005);
  }, [isPipelineJob, noEndDateRetainerMonths]);

  const isJobInTimeScope = useCallback((job, scope = timeScope) => {
    if (!job) return false;
    if (scope === "all") return true;
    return matchesJobActiveInPeriod(job, {
      period: scope,
      todayYmd,
      hasLeftToInvoice: isJobLeftToInvoice(job),
    });
  }, [timeScope, todayYmd, isJobLeftToInvoice]);

  const isJobCompleted = useCallback((job) => {
    if (!job || isPipelineJob(job)) return false;
    if (job.isVariableRetainerSeries && Array.isArray(job.varSeriesMonths) && job.varSeriesMonths.length > 0) {
      return evaluatePmaJobCompletion(job, { todayYmd, isConfirmed: true }).isCompleted;
    }
    const parentRow = job.rows?.[0] || {};
    const typeVal = String(parentRow.projectRetainer || job.projectRetainer || "Project").toLowerCase();
    const isRet = typeVal.includes("retainer");
    const metrics = getJobFinancialMetrics(job, isRet, true, undefined, undefined, noEndDateRetainerMonths);
    return evaluatePmaJobCompletion(job, {
      todayYmd,
      isConfirmed: true,
      billableTotal: metrics.totalBillable,
    }).isCompleted;
  }, [isPipelineJob, todayYmd, noEndDateRetainerMonths]);

  // Base matched jobs and filter pill counts computed in a single pass
  const { baseMatchedJobs, counts, scopeCounts, hiddenCompletedCount } = useMemo(() => {
    if (!jobsData || !Array.isArray(jobsData)) {
      return {
        baseMatchedJobs: [],
        counts: { all: 0, confirmed: 0, pipeline: 0, project: 0, retainer: 0, stalePipeline: 0, leftToInvoice: 0 },
        scopeCounts: { activeUpcoming: 0, all: 0 },
        hiddenCompletedCount: 0,
      };
    }
    const hasSearch = Boolean(searchQuery.trim());
    const matched = [];
    let conf = 0;
    let pipe = 0;
    let stalePipe = 0;

    for (let i = 0; i < jobsData.length; i++) {
      const j = jobsData[i];
      const jTab = (j.tabName || j.rows?.[0]?.tabName || "").toLowerCase();
      const jRowNum = Number(j.rows?.[0]?.rowNum);
      const jClient = String(j.rows?.[0]?.client || j.client || "").trim().toLowerCase();
      const jName = String(j.rows?.[0]?.jobName || j.jobName || "").trim().toLowerCase();
      const sig = `${jRowNum}:${jClient}:${jName}`;
      if (recentlyDeletedJobKeysRef.current.has(sig)) continue;
      if (jTab && jRowNum && recentlyDeletedJobRowsRef.current.get(jTab)?.has(sig)) continue;

      // Exclude pipeline jobs copied to confirmed tab (Column DD == "Yes")
      if (isJobCopiedToConfirmed(j)) continue;

      const isPipe = isPipelineJob(j);

      // Exclude 0% likelihood pipeline jobs unless showZeroPercentJobs is true
      if (isPipe && !showZeroPercentJobs && isJobZeroPercent(j)) continue;

      // Filter by search query across all job fields (using cached structured search index)
      if (hasSearch && !isJobMatchSearch(j, searchQuery, draftEdits, "all")) continue;

      matched.push(j);
      if (isPipe) {
        pipe++;
        if (isJobStalePipeline(j)) stalePipe++;
      } else conf++;
    }

    if (effectiveViewMode !== "modern") {
      let legacyProject = 0;
      let legacyRetainer = 0;
      for (const j of matched) {
        if (isJobRetainerRecord(j)) legacyRetainer++;
        else legacyProject++;
      }
      return {
        baseMatchedJobs: matched,
        counts: {
          all: conf + pipe,
          confirmed: conf,
          pipeline: pipe,
          project: legacyProject,
          retainer: legacyRetainer,
          stalePipeline: stalePipe,
          leftToInvoice: matched.filter(isJobLeftToInvoice).length,
        },
        scopeCounts: {
          activeUpcoming: matched.length,
          all: matched.length,
        },
        hiddenCompletedCount: 0,
      };
    }

    // Group Confirmed [VarRetainer] monthly rows into a single series row in modern view
    const finalMatched = [];
    const varSeriesOrder = [];
    const varSeriesMap = Object.create(null);

    for (const j of matched) {
      if (!isPipelineJob(j) && j.isVariableRetainer) {
        const meta = j.varRetainerMeta || {};
        const clientStr = String(j.rows?.[0]?.client || j.client || "").trim();
        const rawJobStr = String(j.rows?.[0]?.jobName || j.jobName || "").trim();
        const seriesName = meta.seriesName || rawJobStr.replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
        const k = `${clientStr.toLowerCase()}||${seriesName.toLowerCase()}`;
        if (!varSeriesMap[k]) {
          varSeriesMap[k] = [];
          varSeriesOrder.push(k);
        }
        varSeriesMap[k].push(j);
      } else {
        finalMatched.push(j);
      }
    }

    let groupedConf = finalMatched.filter((x) => !isPipelineJob(x)).length;
    for (const k of varSeriesOrder) {
      const mList = varSeriesMap[k];
      mList.sort((a, b) => (parseSheetDateToTs(a.rows?.[0]?.startDate) || 0) - (parseSheetDateToTs(b.rows?.[0]?.startDate) || 0));
      const firstM = mList[0];
      const lastM = mList[mList.length - 1];
      const mWithDateConf = mList.find((m) => String(m.rows?.[0]?.dateConf || m.dateConf || "").trim() !== "") || firstM;
      const earliestMetaMonth = [...mList].sort((a, b) => {
        const tsA = a.addedAt ? Date.parse(a.addedAt) : NaN;
        const tsB = b.addedAt ? Date.parse(b.addedAt) : NaN;
        if (Number.isFinite(tsA) && Number.isFinite(tsB) && tsA !== tsB) return tsA - tsB;
        if (Number.isFinite(tsA) && !Number.isFinite(tsB)) return -1;
        if (!Number.isFinite(tsA) && Number.isFinite(tsB)) return 1;
        return (a.rows?.[0]?.rowNum || 0) - (b.rows?.[0]?.rowNum || 0);
      })[0] || firstM;
      const firstParent = firstM.rows?.[0] || {};
      const lastParent = lastM.rows?.[0] || {};
      const seriesDateConf = mWithDateConf.rows?.[0]?.dateConf || mWithDateConf.dateConf || "";
      const meta = lastM.varRetainerMeta || firstM.varRetainerMeta || {};
      const seriesName = meta.seriesName || String(firstParent.jobName || firstM.jobName || "").replace(/\s*-\s*[A-Za-z]{3}\s+\d{4}$/, "").trim();
      const baseRevNum = Number(meta.baseRev ?? parseFloat(stripCurrency(firstParent.revenue))) || 0;
      const baseDcNum = Number(meta.baseDC ?? parseFloat(stripCurrency(firstParent.directCosts))) || 0;
      const monthRows = mList.map((m) => {
        const p = m.rows?.[0] || {};
        return {
          ...p,
          jobUuid: m.jobUuid || p.jobUuid || null,
          isJobCosting: Boolean(m.isJobCosting),
          externalSheetLinks: m.externalSheetLinks || p.externalSheetLinks || null,
          isRevOverridden: Boolean(m.varRetainerMeta?.overrideRev),
          isDcOverridden: Boolean(m.varRetainerMeta?.overrideDc),
          varRetainerMeta: m.varRetainerMeta,
          sourceRows: m.rows || [p],
          invoiceSlots: (m.rows || []).flatMap((rr) => (rr.invoiceSlots || []).map((is) => ({ ...is, rowNum: rr.rowNum }))),
          expenseSlots: (m.rows || []).flatMap((rr) => (rr.expenseSlots || []).map((es) => ({ ...es, rowNum: rr.rowNum }))),
        };
      });
      const baseRevFormatted = `£${baseRevNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const baseDcFormatted = `£${baseDcNum.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
      const seriesEndDate = meta.noEndDate ? NO_END_DATE_SHEET_VALUE : (meta.endDate || lastParent.endDate || "");
      const summaryParentRow = {
        ...firstParent,
        jobName: seriesName,
        dateConf: seriesDateConf,
        revenue: baseRevFormatted,
        directCosts: baseDcFormatted,
        startDate: firstParent.startDate || "",
        endDate: seriesEndDate,
        likelihood: "100%",
        projectRetainer: "Retainer",
      };

      finalMatched.push({
        id: `varret_${firstParent.rowNum || 0}_${seriesName}`,
        jobUuid: firstM?.jobUuid || firstParent?.jobUuid || null,
        retainerSeriesId: mList.find((m) => m.retainerSeriesId)?.retainerSeriesId || firstM?.retainerSeriesId || null,
        tabName: "Confirmed",
        client: firstParent.client || firstM.client,
        jobName: seriesName,
        seriesName,
        projectCode: firstParent.projectCode || "",
        dateConf: seriesDateConf,
        dateConfirmed: seriesDateConf,
        ...(earliestMetaMonth?.addedAt ? { addedAt: earliestMetaMonth.addedAt } : {}),
        ...(earliestMetaMonth?.addedSource ? { addedSource: earliestMetaMonth.addedSource } : {}),
        ...(earliestMetaMonth?.createdAt ? { createdAt: earliestMetaMonth.createdAt } : {}),
        projectRetainer: "Retainer",
        revenue: baseRevFormatted,
        directCosts: baseDcFormatted,
        baseRevenue: baseRevNum,
        baseDirectCosts: baseDcNum,
        sendDay: meta.sendDay || 28,
        startDate: firstParent.startDate || "",
        endDate: seriesEndDate,
        noEndDate: Boolean(meta.noEndDate),
        vat: firstParent.vat || "Yes",
        likelihood: "100%",
        parentRowNum: firstParent.rowNum,
        isVariableRetainer: true,
        isVariableRetainerSeries: true,
        varRetainerMeta: meta,
        varSeriesMonths: monthRows,
        rows: [summaryParentRow, ...monthRows.slice(1)],
      });
      groupedConf++;
    }

    let hiddenCompletedCountVal = 0;
    const visibleByCompletion = hideCompletedJobs
      ? finalMatched.filter((j) => {
          if (isJobCompleted(j)) {
            if (effectiveTimeScope === "all" || isJobInTimeScope(j, "activeUpcoming")) {
              hiddenCompletedCountVal++;
            }
            return false;
          }
          return true;
        })
      : finalMatched;

    const activeUpcomingList = visibleByCompletion.filter((j) => isJobInTimeScope(j, "activeUpcoming"));
    const scopedList = effectiveTimeScope === "all" ? visibleByCompletion : activeUpcomingList;
    let scopedConf = 0;
    let scopedPipe = 0;
    let scopedProject = 0;
    let scopedRetainer = 0;
    let leftToInvoiceCountFinal = 0;
    for (let i = 0; i < scopedList.length; i++) {
      const x = scopedList[i];
      if (isPipelineJob(x)) scopedPipe++;
      else scopedConf++;
      if (isJobRetainerRecord(x)) scopedRetainer++;
      else scopedProject++;
      if (isJobLeftToInvoice(x)) leftToInvoiceCountFinal++;
    }
    const stalePipeCountFinal = visibleByCompletion.filter(isJobStalePipeline).length;
    return {
      baseMatchedJobs: visibleByCompletion,
      counts: {
        all: scopedList.length,
        confirmed: scopedConf,
        pipeline: scopedPipe,
        project: scopedProject,
        retainer: scopedRetainer,
        stalePipeline: stalePipeCountFinal,
        leftToInvoice: leftToInvoiceCountFinal,
      },
      scopeCounts: {
        activeUpcoming: activeUpcomingList.length,
        all: visibleByCompletion.length,
      },
      hiddenCompletedCount: hiddenCompletedCountVal,
    };
  }, [jobsData, showZeroPercentJobs, hideCompletedJobs, draftEdits, searchQuery, isJobCopiedToConfirmed, isJobZeroPercent, isPipelineJob, isJobStalePipeline, isJobLeftToInvoice, isJobInTimeScope, isJobCompleted, effectiveTimeScope, effectiveViewMode]);

  // Filtered and sorted jobs list
  const processedJobs = useMemo(() => {
    if (!baseMatchedJobs.length) return [];
    let list = baseMatchedJobs;

    if (effectiveViewMode === "modern" && filterType !== "stale_pipeline" && effectiveTimeScope !== "all") {
      list = list.filter((j) => isJobInTimeScope(j, effectiveTimeScope));
    }

    // 1. Filter by Confirmed / Pipeline / Projects / Retainers / Stale pipeline in modern view
    if (effectiveViewMode === "modern") {
      if (filterType === "confirmed") {
        list = list.filter((j) => {
          const tab = String(j.tabName || j.status || j.rows?.[0]?.tabName || "").toLowerCase();
          return tab === "confirmed" || (!tab.includes("pipeline") && j.rows?.[0]?.likelihood === "100%");
        });
      } else if (filterType === "pipeline") {
        list = list.filter((j) => {
          const tab = String(j.tabName || j.status || j.rows?.[0]?.tabName || "").toLowerCase();
          return tab === "pipeline" || tab.includes("pipe");
        });
      } else if (filterType === "project") {
        list = list.filter((j) => !isJobRetainerRecord(j));
      } else if (filterType === "retainer") {
        list = list.filter(isJobRetainerRecord);
      } else if (filterType === "stale_pipeline") {
        list = list.filter(isJobStalePipeline);
      } else {
        list = [...list];
      }
    }

    if (onlyLeftToInvoice) {
      list = list.filter(isJobLeftToInvoice);
    } else {
      // In legacy view, filter by jobsTab ("Confirmed" or "Pipeline" or "All")
      if (jobsTab && jobsTab.toLowerCase() !== "all") {
        const targetTabLower = jobsTab.toLowerCase();
        list = list.filter((j) => {
          const tab = String(j.tabName || j.status || j.rows?.[0]?.tabName || "Confirmed").toLowerCase();
          return tab === targetTabLower;
        });
      } else {
        list = [...list];
      }
    }

    if (onlyLeftToInvoice) {
      list = list.filter(isJobLeftToInvoice);
    }

    // 2. Sort jobs (always using persisted row values, never unsaved draftEdits; blank dates always sort last)
    const compareDateTsBlankLast = (tsA, tsB, asc) => {
      if (tsA === null && tsB === null) return 0;
      if (tsA === null) return 1;
      if (tsB === null) return -1;
      return asc ? tsA - tsB : tsB - tsA;
    };
    const parseMoneyVal = (v) => parseFloat(String(v || "0").replace(/[£$€,\s]/g, "")) || 0;
    const getJobAddedOrderTs = (job) => {
      const rawTs = job?.addedAt || job?.createdAt;
      if (!rawTs) return null;
      const ms = Date.parse(rawTs);
      return Number.isFinite(ms) ? ms : null;
    };

    const useRelevanceSort = Boolean(searchQuery.trim() && sortByRelevance);
    const relevanceScores = useRelevanceSort ? new Map() : null;
    if (relevanceScores) {
      for (let i = 0; i < list.length; i++) {
        relevanceScores.set(list[i], getJobSearchScore(list[i], searchQuery, "all"));
      }
    }

    return list.sort((a, b) => {
      if (relevanceScores) {
        const scoreDiff = (relevanceScores.get(b) || 0) - (relevanceScores.get(a) || 0);
        if (scoreDiff !== 0) return scoreDiff;
      }

      const rowA = a.rows?.[0] || {};
      const rowB = b.rows?.[0] || {};
      const tieRow = () => (rowA.rowNum || 0) - (rowB.rowNum || 0);

      switch (jobsSortBy) {
        case "statusAsc":
        case "statusDesc": {
          const sA = String(a.tabName || rowA.tabName || "Confirmed").trim();
          const sB = String(b.tabName || rowB.tabName || "Confirmed").trim();
          const cmp = jobsSortBy === "statusAsc" ? sA.localeCompare(sB) : sB.localeCompare(sA);
          return cmp !== 0 ? cmp : compareDateTsBlankLast(parseSheetDateToTs(rowA.startDate), parseSheetDateToTs(rowB.startDate), true);
        }
        case "endDateDesc": {
          const cmp = compareDateTsBlankLast(parseSheetDateToTs(rowA.endDate), parseSheetDateToTs(rowB.endDate), false);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "endDateAsc": {
          const cmp = compareDateTsBlankLast(parseSheetDateToTs(rowA.endDate), parseSheetDateToTs(rowB.endDate), true);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "dateConfDesc": {
          const cmp = compareDateTsBlankLast(getJobDateConfTs(a), getJobDateConfTs(b), false);
          if (cmp !== 0) return cmp;
          const cmpAdded = compareDateTsBlankLast(getJobAddedOrderTs(a), getJobAddedOrderTs(b), false);
          if (cmpAdded !== 0) return cmpAdded;
          return (rowB.rowNum || 0) - (rowA.rowNum || 0);
        }
        case "dateConfAsc": {
          const cmp = compareDateTsBlankLast(getJobDateConfTs(a), getJobDateConfTs(b), true);
          if (cmp !== 0) return cmp;
          const cmpAdded = compareDateTsBlankLast(getJobAddedOrderTs(a), getJobAddedOrderTs(b), true);
          if (cmpAdded !== 0) return cmpAdded;
          return tieRow();
        }
        case "revDesc": {
          const diff = parseMoneyVal(rowB.revenue) - parseMoneyVal(rowA.revenue);
          return diff !== 0 ? diff : tieRow();
        }
        case "revAsc": {
          const diff = parseMoneyVal(rowA.revenue) - parseMoneyVal(rowB.revenue);
          return diff !== 0 ? diff : tieRow();
        }
        case "costsDesc": {
          const diff = parseMoneyVal(rowB.directCosts) - parseMoneyVal(rowA.directCosts);
          return diff !== 0 ? diff : tieRow();
        }
        case "costsAsc": {
          const diff = parseMoneyVal(rowA.directCosts) - parseMoneyVal(rowB.directCosts);
          return diff !== 0 ? diff : tieRow();
        }
        case "clientName":
        case "clientAsc":
        case "clientDesc": {
          const nameA = String(a.client || rowA.client || "").trim();
          const nameB = String(b.client || rowB.client || "").trim();
          const cmp = jobsSortBy === "clientDesc"
            ? nameB.localeCompare(nameA, undefined, { sensitivity: "base", numeric: true })
            : nameA.localeCompare(nameB, undefined, { sensitivity: "base", numeric: true });
          if (cmp !== 0) return cmp;
          const jobA = String(a.jobName || rowA.jobName || "").trim();
          const jobB = String(b.jobName || rowB.jobName || "").trim();
          return jobA.localeCompare(jobB, undefined, { sensitivity: "base", numeric: true });
        }
        case "jobNameAsc":
        case "jobNameDesc": {
          const jA = String(a.jobName || rowA.jobName || "").trim();
          const jB = String(b.jobName || rowB.jobName || "").trim();
          const cmp = jobsSortBy === "jobNameDesc"
            ? jB.localeCompare(jA, undefined, { sensitivity: "base", numeric: true })
            : jA.localeCompare(jB, undefined, { sensitivity: "base", numeric: true });
          if (cmp !== 0) return cmp;
          return String(a.client || rowA.client || "").localeCompare(String(b.client || rowB.client || ""));
        }
        case "typeAsc":
        case "typeDesc": {
          const tA = String(rowA.projectRetainer || "Project").trim();
          const tB = String(rowB.projectRetainer || "Project").trim();
          const cmp = jobsSortBy === "typeDesc" ? tB.localeCompare(tA) : tA.localeCompare(tB);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "codeAsc":
        case "codeDesc": {
          const cA = String(rowA.projectCode || "").trim();
          const cB = String(rowB.projectCode || "").trim();
          const cmp = jobsSortBy === "codeDesc"
            ? cB.localeCompare(cA, undefined, { sensitivity: "base", numeric: true })
            : cA.localeCompare(cB, undefined, { sensitivity: "base", numeric: true });
          return cmp !== 0 ? cmp : tieRow();
        }
        case "leadSrcAsc":
        case "leadSrcDesc": {
          const lA = String(rowA.leadSrc || "").trim();
          const lB = String(rowB.leadSrc || "").trim();
          const cmp = jobsSortBy === "leadSrcDesc" ? lB.localeCompare(lA) : lA.localeCompare(lB);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "prodLineAsc":
        case "prodLineDesc": {
          const pA = String(rowA.prodLine || "").trim();
          const pB = String(rowB.prodLine || "").trim();
          const cmp = jobsSortBy === "prodLineDesc" ? pB.localeCompare(pA) : pA.localeCompare(pB);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "likelihoodDesc":
        case "likelihoodAsc": {
          const lA = parseFloat(String(rowA.likelihood || "0").replace(/[^0-9.-]/g, "")) || 0;
          const lB = parseFloat(String(rowB.likelihood || "0").replace(/[^0-9.-]/g, "")) || 0;
          const diff = jobsSortBy === "likelihoodAsc" ? lA - lB : lB - lA;
          return diff !== 0 ? diff : tieRow();
        }
        case "rowNumber": {
          return (rowA.rowNum || 0) - (rowB.rowNum || 0);
        }
        case "rowNumberDesc": {
          return (rowB.rowNum || 0) - (rowA.rowNum || 0);
        }
        case "startDateDesc": {
          const cmp = compareDateTsBlankLast(parseSheetDateToTs(rowA.startDate), parseSheetDateToTs(rowB.startDate), false);
          return cmp !== 0 ? cmp : tieRow();
        }
        case "startDateAsc":
        default: {
          const cmp = compareDateTsBlankLast(parseSheetDateToTs(rowA.startDate), parseSheetDateToTs(rowB.startDate), true);
          return cmp !== 0 ? cmp : tieRow();
        }
      }
    });
  }, [baseMatchedJobs, effectiveViewMode, filterType, effectiveTimeScope, isJobInTimeScope, onlyLeftToInvoice, isJobLeftToInvoice, jobsTab, jobsSortBy, getJobDateConfTs, searchQuery, sortByRelevance, isJobStalePipeline]);

  const isDesktopTopRevealEnabled = Boolean(
    isDesktopViewport &&
      effectiveViewMode === "modern" &&
      jobsSortBy === "startDateAsc" &&
      !searchQuery.trim() &&
      !onlyLeftToInvoice &&
      filterType !== "stale_pipeline"
  );
  const isAnyPmaModalOpen = Boolean(
    selectedJobForDetail ||
      showAddJobModal ||
      deletingJob ||
      invoicesEditSlot ||
      directCostsEditSlot ||
      retainersEditJob ||
      jobsEditSplit ||
      assignModalConfig ||
      commissionsModalDeal ||
      showPullFromSheetConfirm ||
      convertVarRetainerTarget ||
      extLinkModalTarget ||
      crmUnlockPrompt ||
      crmWarningPrompt ||
      cellNoteModalConfig ||
      formulaOverridePrompt
  );
  const pmaRevealResetKey = `${jobsClientKey}|${filterType}|${hideCompletedJobs ? 1 : 0}|${showZeroPercentJobs ? 1 : 0}|${onlyLeftToInvoice ? 1 : 0}|${jobsSortBy}|${searchQuery.trim() ? 1 : 0}`;
  const topReveal = useJobsTopReveal({
    jobs: processedJobs,
    getRowKey: getJobKey,
    todayYmd,
    enabled: isDesktopTopRevealEnabled,
    isPaused: isAnyPmaModalOpen,
    resetKey: pmaRevealResetKey,
  });

  // Reset progressive render window when filter, tab, client, or search changes
  useEffect(() => {
    setVisibleJobsCount(80);
  }, [searchQuery, sortByRelevance, filterType, effectiveTimeScope, hideCompletedJobs, onlyLeftToInvoice, jobsTab, effectiveViewMode, jobsClientId]);

  const visibleJobs = useMemo(() => {
    if (isDesktopTopRevealEnabled) {
      const startIdx = topReveal.visibleStartIdx;
      let endIdx = Math.min(processedJobs.length, topReveal.anchorIdx + visibleJobsCount);
      if (expandedJobIds.size > 0 || recentlySavedKeys.size > 0) {
        for (let i = endIdx; i < processedJobs.length; i++) {
          const k = getJobKey(processedJobs[i]);
          if (expandedJobIds.has(k) || recentlySavedKeys.has(k)) {
            endIdx = i + 1;
          }
        }
      }
      return processedJobs.slice(startIdx, endIdx);
    }
    if (processedJobs.length <= visibleJobsCount) return processedJobs;
    let limit = visibleJobsCount;
    if (expandedJobIds.size > 0 || recentlySavedKeys.size > 0) {
      for (let i = limit; i < processedJobs.length; i++) {
        const k = getJobKey(processedJobs[i]);
        if (expandedJobIds.has(k) || recentlySavedKeys.has(k)) {
          limit = i + 1;
        }
      }
    }
    return processedJobs.slice(0, limit);
  }, [
    isDesktopTopRevealEnabled,
    topReveal.visibleStartIdx,
    topReveal.anchorIdx,
    processedJobs,
    visibleJobsCount,
    expandedJobIds,
    recentlySavedKeys,
    getJobKey,
  ]);

  const hasMoreVisibleJobs = isDesktopTopRevealEnabled
    ? Math.min(processedJobs.length, topReveal.anchorIdx + visibleJobsCount) < processedJobs.length
    : visibleJobs.length < processedJobs.length;
  const remainingAfterVisibleCount = isDesktopTopRevealEnabled
    ? Math.max(0, processedJobs.length - (topReveal.visibleStartIdx + visibleJobs.length))
    : Math.max(0, processedJobs.length - visibleJobs.length);

  useEffect(() => {
    if (!hasMoreVisibleJobs) return undefined;
    const node = loadMoreJobsSentinelRef.current;
    if (!node || typeof IntersectionObserver === "undefined") return undefined;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          setVisibleJobsCount((prev) => prev + 80);
        }
      },
      { rootMargin: "300px" }
    );
    observer.observe(node);
    return () => observer.disconnect();
  }, [hasMoreVisibleJobs, visibleJobs.length]);

  // Number of unsaved dirty jobs
  const dirtyCount = Object.keys(draftEdits).length;
  const emptyFilterLabel =
    filterType === "all"
      ? "jobs"
      : filterType === "project"
        ? "projects"
        : filterType === "retainer"
          ? "retainers"
          : filterType === "stale_pipeline"
            ? "stale pipeline jobs"
            : `${filterType} jobs`;

  return (
    <>
      <JobsViewTopModals ctx={{ applyDuplicateJob, applyRenewalJob, cellNoteModalConfig, clientIsJobCosting, contractorDayRate, crmDrives, crmTool, crmUnlockPrompt, crmWarningPrompt, deleteJobMoveSearch, deletingJob, deletingJobKeys, deletingJobRealInvoices, directCostsEditSlot, effectiveClientCommissionsEnabled, existingClients, filterType, getJobKey, handleConfirmUnlockCrmJob, handleDeleteJobDirect, handleMoveInvoicesThenDelete, handleSaveCellNote, hasAccountingIntegration, invalidateClientJobCaches, invoicesEditSlot, isAdmin, isJobZeroPercent, jobsClient, jobsData, jobsEditSplit, jobsTab, leadSources, loadJobsData, movingInvoiceThenDeleteLoading, movingInvoicesForDelete, newJobModalInitialData, outgoingsPullPendingRef, productLines, recentlyDeletedJobKeysRef, recentlyDeletedJobRowsRef, setCellNoteModalConfig, setCrmUnlockPrompt, setCrmWarningPrompt, setDeleteJobMoveSearch, setDeletingJob, setDirectCostsEditSlot, setDraftEdits, setExpandedJobIds, setFilterType, setInvoicesEditSlot, setJobsData, setJobsEditSplit, setMovingInvoicesForDelete, setNewJobModalInitialData, setRecentlySavedKeys, setSearchQuery, setShowAddJobModal, setShowZeroPercentJobs, setTargetJobForMoveDelete, showAddJobModal, splitEnabled, standardChargeOutRate, targetJobForMoveDelete }} />
      <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
        {/* Top Header Card */}
        <div
          className="pma-jobs-header-card"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "16px",
            marginBottom: "20px",
            background: "#ffffff",
            padding: "16px 20px",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
            {jobsClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={() => {
                  if (managedClient && onClearManagedClient) {
                    onClearManagedClient();
                  } else {
                    setJobsClient(null);
                    setJobsData(null);
                    setDraftEdits({});
                    recentlyDeletedJobKeysRef.current.clear();
                    recentlyDeletedJobRowsRef.current.clear();
                    onSelectClient?.(null);
                  }
                }}
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  cursor: "pointer",
                  padding: "6px 12px",
                  fontSize: "16px",
                  color: "#475569",
                  lineHeight: 1,
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  transition: "all 0.15s ease",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.backgroundColor = "#f1f5f9";
                  e.currentTarget.style.borderColor = "#94a3b8";
                  e.currentTarget.style.color = "#0f172a";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.backgroundColor = "#ffffff";
                  e.currentTarget.style.borderColor = "#cbd5e1";
                  e.currentTarget.style.color = "#475569";
                }}
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div>
              <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
                <span>Jobs</span>
              </h1>
              {jobsClient && (
                <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                  {jobsClient.clientName}
                </div>
              )}
            </div>
          </div>

          {jobsClient && (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              {jobsLastUpdatedAt && (
                <span style={{ fontSize: "12px", color: "#64748b", whiteSpace: "nowrap" }}>
                  Updated {new Date(jobsLastUpdatedAt).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })}
                </span>
              )}

              <button
                type="button"
                onClick={() => loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true)}
                disabled={jobsLoading || pullingFromSheet}
                style={{
                  padding: "7px 13px",
                  borderRadius: "7px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "13px",
                  fontWeight: "600",
                  cursor: (jobsLoading || pullingFromSheet) ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                  opacity: (jobsLoading || pullingFromSheet) ? 0.7 : 1,
                }}
                title="Refresh jobs data"
              >
                {jobsLoading ? (
                  <><Spinner size={13} color="#334155" /> Refreshing...</>
                ) : (
                  <>
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                      <path d="M21 2v6h-6" />
                      <path d="M3 12a9 9 0 0 1 15-6.7L21 8" />
                      <path d="M3 22v-6h6" />
                      <path d="M21 12a9 9 0 0 1-15 6.7L3 16" />
                    </svg>
                    <span>Refresh</span>
                  </>
                )}
              </button>

              {isSysAdmin && clientMode === "supabase" && (
                <button
                  type="button"
                  onClick={() => setShowPullFromSheetConfirm(true)}
                  disabled={pullingFromSheet || jobsLoading}
                  style={{
                    padding: "7px 13px",
                    borderRadius: "7px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: (pullingFromSheet || jobsLoading) ? "default" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.05)",
                    opacity: (pullingFromSheet || jobsLoading) ? 0.7 : 1,
                  }}
                  title="Re-read this client's spreadsheet tabs into Supabase"
                >
                  {pullingFromSheet ? <><Spinner size={13} color="#334155" /> Pulling...</> : "Pull from sheet"}
                </button>
              )}

              {/* Add job Button */}
              {!isReadOnlyUser && (
                <button
                  type="button"
                  onClick={() => {
                    setNewJobModalInitialData(null);
                    setShowAddJobModal(true);
                  }}
                  style={{
                    padding: "7px 15px",
                    borderRadius: "7px",
                    border: "none",
                    background: "#2563eb",
                    color: "#ffffff",
                    fontSize: "13px",
                    fontWeight: "600",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 3px rgba(37,99,235,0.3)"
                  }}
                >
                  <span style={{ fontSize: "15px", fontWeight: "bold" }}>+</span> Add job
                </button>
              )}
            </div>
          )}
        </div>

        {/* Global Error Banner if any (modern workspace renders its own inline banner below toolbar) */}
        {(noJobsClient || effectiveViewMode !== "modern") && actionError && (
          <div style={{ background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "10px 14px", marginBottom: "16px", color: "#991b1b", fontSize: "13px", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
            <span>{actionError}</span>
            <button onClick={() => setActionError(null)} style={{ background: "none", border: "none", color: "#991b1b", fontSize: "16px", cursor: "pointer" }}>✕</button>
          </div>
        )}

        {/* Client Selection Screen (when no client chosen) */}
        {noJobsClient && (
          <EditClientSelector
            clients={allOutgoingsClients || []}
            onSelectClient={(c) => {
              const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
              const fullC =
                (allOutgoingsClients || []).find(item => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
                c;
              prevInitialClientRef.current = fullC;
              setJobsClient(fullC);
              setJobsData(null);
              setJobsLoading(true);
              onSelectClient?.(fullC);
              if (fullC.clientId) {
                loadJobsData(fullC, "All");
              }
            }}
            loading={(allOutgoingsClients || []).length === 0}
            title="Select a client to view and manage jobs:"
          />
        )}

        {/* Main Content when Client is selected */}
        {!noJobsClient && (
          <>
            {/* ========================================================================= */}
            {/* MODERN VIEW                                                               */}
            {/* ========================================================================= */}
            {effectiveViewMode === "modern" && (
              <div style={{ display: "flex", flexDirection: "column", gap: "16px" }}>
                {/* Filter and Control Bar */}
                <div
                  className="pma-jobs-filter-bar"
                  style={{
                    background: "#ffffff",
                    borderRadius: "10px",
                    border: "1px solid #e2e8f0",
                    padding: "14px 18px",
                    display: "flex",
                    flexDirection: "column",
                    gap: "12px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.03)"
                  }}
                >
                  {/* Mobile-Only Top row: Prominent Active & upcoming / All time time-scope selector */}
                  <div
                    className="pma-jobs-mobile-scope-bar"
                    aria-hidden={isDesktopViewport ? "true" : undefined}
                    style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", flexWrap: "wrap", gap: "10px" }}
                  >
                    <div
                      className="pma-jobs-pill-scroll"
                      role="group"
                      aria-label="Jobs time scope"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        background: "#f1f5f9",
                        padding: "4px",
                        borderRadius: "9px",
                        border: "1.5px solid #cbd5e1",
                        boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)",
                        maxWidth: "100%",
                        overflowX: "auto",
                      }}
                    >
                      {[
                        { key: "activeUpcoming", label: "Active & upcoming", count: scopeCounts.activeUpcoming },
                        { key: "all", label: "All time", count: scopeCounts.all },
                      ].map((sc) => {
                        const isActive = timeScope === sc.key;
                        return (
                          <button
                            key={sc.key}
                            type="button"
                            onClick={() => setTimeScope(sc.key)}
                            style={{
                              padding: "7px 14px",
                              border: "none",
                              borderRadius: "7px",
                              background: isActive ? "#0047AB" : "transparent",
                              color: isActive ? "#ffffff" : "#475569",
                              fontWeight: isActive ? "700" : "600",
                              fontSize: "14px",
                              cursor: "pointer",
                              boxShadow: isActive ? "0 1px 3px rgba(0, 71, 171, 0.25)" : "none",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "7px",
                              whiteSpace: "nowrap",
                              transition: "all 0.15s ease",
                            }}
                          >
                            <span>{sc.label}</span>
                            <span
                              style={{
                                fontSize: "12px",
                                padding: "1px 7px",
                                borderRadius: "10px",
                                background: isActive ? "rgba(255, 255, 255, 0.2)" : "#e2e8f0",
                                color: isActive ? "#ffffff" : "#475569",
                                fontWeight: "700",
                              }}
                            >
                              {sc.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Filter Pills row: Type pills on left, secondary checkboxes on right */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "12px"
                    }}
                  >
                    {/* Filter Pills (All / Confirmed / Pipeline / Projects / Retainers / Stale pipeline) */}
                    <div className="pma-jobs-pill-scroll" style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "8px", maxWidth: "100%", overflowX: "auto" }}>
                      {[
                        { key: "all", label: "All jobs", count: counts.all },
                        { key: "confirmed", label: "Confirmed", count: counts.confirmed },
                        { key: "pipeline", label: "Pipeline", count: counts.pipeline },
                        { key: "project", label: "Projects", count: counts.project },
                        { key: "retainer", label: "Retainers", count: counts.retainer },
                        { key: "stale_pipeline", label: "Stale pipeline", count: counts.stalePipeline || 0 }
                      ].map((tab) => {
                        const isActive = filterType === tab.key;
                        return (
                          <button
                            key={tab.key}
                            type="button"
                            onClick={() => {
                              if (tab.key === "stale_pipeline" && timeScope !== "all") {
                                setTimeScope("all");
                              }
                              setFilterType(tab.key);
                            }}
                            style={{
                              padding: "6px 14px",
                              border: "none",
                              borderRadius: "6px",
                              background: isActive ? "#ffffff" : "transparent",
                              color: isActive ? "#0f172a" : "#64748b",
                              fontWeight: isActive ? "700" : "500",
                              fontSize: "13px",
                              cursor: "pointer",
                              boxShadow: isActive ? "0 1px 3px rgba(0,0,0,0.08)" : "none",
                              display: "inline-flex",
                              alignItems: "center",
                              gap: "6px",
                              whiteSpace: "nowrap",
                              flexShrink: 0,
                              transition: "all 0.15s ease"
                            }}
                          >
                            <span>{tab.label}</span>
                            <span
                              style={{
                                fontSize: "11px",
                                padding: "1px 6px",
                                borderRadius: "10px",
                                background: isActive ? "#eff6ff" : "#e2e8f0",
                                color: isActive ? "#1d4ed8" : "#64748b",
                                fontWeight: "600"
                              }}
                            >
                              {tab.count}
                            </span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Secondary controls: Left to invoice only, Hide completed & Show 0% jobs */}
                    <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>

                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          fontSize: "13px",
                          fontWeight: onlyLeftToInvoice ? "600" : "500",
                          color: onlyLeftToInvoice ? "#92400e" : "#475569",
                          cursor: "pointer",
                          userSelect: "none",
                          padding: "5px 10px",
                          borderRadius: "6px",
                          background: onlyLeftToInvoice ? "#fffbeb" : "#ffffff",
                          border: `1px solid ${onlyLeftToInvoice ? "#fcd34d" : "#cbd5e1"}`,
                          boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                          transition: "all 0.15s ease"
                        }}
                        title="Show only confirmed jobs with an amount left to invoice"
                      >
                        <input
                          type="checkbox"
                          checked={onlyLeftToInvoice}
                          onChange={(e) => {
                            const checked = e.target.checked;
                            if (checked && (filterType === "pipeline" || filterType === "stale_pipeline")) {
                              setFilterType("all");
                            }
                            setOnlyLeftToInvoice(checked);
                          }}
                          style={{
                            cursor: "pointer",
                            accentColor: "#d97706",
                            width: "14px",
                            height: "14px",
                            margin: 0
                          }}
                        />
                        <span>Left to invoice only</span>
                        <span
                          style={{
                            fontSize: "11px",
                            padding: "1px 6px",
                            borderRadius: "10px",
                            background: onlyLeftToInvoice ? "#fef3c7" : "#f1f5f9",
                            color: onlyLeftToInvoice ? "#92400e" : "#64748b",
                            fontWeight: "600",
                          }}
                        >
                          {counts.leftToInvoice || 0}
                        </span>
                      </label>

                      {/* Hide completed jobs toggle checkbox */}
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          fontSize: "13px",
                          fontWeight: "500",
                          color: hideCompletedJobs ? "#1d4ed8" : "#475569",
                          cursor: "pointer",
                          userSelect: "none",
                          padding: "5px 10px",
                          borderRadius: "6px",
                          background: hideCompletedJobs ? "#eff6ff" : "#ffffff",
                          border: `1px solid ${hideCompletedJobs ? "#93c5fd" : "#cbd5e1"}`,
                          boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                          transition: "all 0.15s ease"
                        }}
                        title="Hide confirmed jobs that are past their end date, fully invoiced, and fully paid"
                      >
                        <input
                          type="checkbox"
                          checked={hideCompletedJobs}
                          onChange={(e) => setHideCompletedJobs(e.target.checked)}
                          style={{
                            cursor: "pointer",
                            accentColor: "#2563eb",
                            width: "14px",
                            height: "14px",
                            margin: 0
                          }}
                        />
                        <span>Hide completed jobs</span>
                      </label>

                      {/* Show 0% jobs toggle checkbox */}
                      <label
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "6px",
                          fontSize: "13px",
                          fontWeight: "500",
                          color: showZeroPercentJobs ? "#1d4ed8" : "#475569",
                          cursor: "pointer",
                          userSelect: "none",
                          padding: "5px 10px",
                          borderRadius: "6px",
                          background: showZeroPercentJobs ? "#eff6ff" : "#ffffff",
                          border: `1px solid ${showZeroPercentJobs ? "#93c5fd" : "#cbd5e1"}`,
                          boxShadow: "0 1px 2px rgba(0,0,0,0.03)",
                          transition: "all 0.15s ease"
                        }}
                        title="Toggle visibility of pipeline jobs with 0% likelihood"
                      >
                        <input
                          type="checkbox"
                          checked={showZeroPercentJobs}
                          onChange={(e) => setShowZeroPercentJobs(e.target.checked)}
                          style={{
                            cursor: "pointer",
                            accentColor: "#2563eb",
                            width: "14px",
                            height: "14px",
                            margin: 0
                          }}
                        />
                        <span>Show 0% jobs</span>
                      </label>
                    </div>
                  </div>

                  {/* Search bar and relevance toggle */}
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", width: "100%" }}>
                    <div style={{ flex: "1 1 320px", minWidth: "240px", position: "relative" }}>
                      <span
                        style={{
                          position: "absolute",
                          left: "12px",
                          top: "50%",
                          transform: "translateY(-50%)",
                          color: "#94a3b8",
                          display: "flex",
                          alignItems: "center",
                          pointerEvents: "none"
                        }}
                      >
                        <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                          <circle cx="8.5" cy="8.5" r="5.5" />
                          <line x1="13" y1="13" x2="18" y2="18" />
                        </svg>
                      </span>
                      <DeferredSearchInput
                        bare
                        resetKey={jobsClientKey}
                        className="pma-jobs-search-input"
                        type="text"
                        placeholder="Search jobs by client, job name, project code, invoice, or direct cost..."
                        value={searchQuery}
                        onChange={(e) => setSearchQuery(e.target.value)}
                        style={{
                          width: "100%",
                          boxSizing: "border-box",
                          padding: "8px 120px 8px 36px",
                          borderRadius: "7px",
                          border: "1px solid #cbd5e1",
                          fontSize: "13px",
                          outline: "none",
                          color: "#1e293b",
                          background: "#f8fafc",
                          transition: "all 0.15s ease"
                        }}
                        onFocus={(e) => {
                          e.target.style.background = "#ffffff";
                          e.target.style.borderColor = "#3b82f6";
                          e.target.style.boxShadow = "0 0 0 3px rgba(59, 130, 246, 0.12)";
                        }}
                        onBlur={(e) => {
                          e.target.style.background = "#f8fafc";
                          e.target.style.borderColor = "#cbd5e1";
                          e.target.style.boxShadow = "none";
                        }}
                        renderRight={({ localValue, isFiltering, clear }) => {
                          if (!localValue && !isFiltering) return null;
                          return (
                            <div
                              style={{
                                position: "absolute",
                                right: "10px",
                                top: "50%",
                                transform: "translateY(-50%)",
                                display: "flex",
                                alignItems: "center",
                                gap: "8px"
                              }}
                            >
                              {isFiltering && (
                                <Spinner size={13} color="#3b82f6" style={{ marginRight: 0 }} />
                              )}
                              {searchQuery ? (
                                <span
                                  style={{
                                    fontSize: "11px",
                                    color: "#64748b",
                                    background: "#e2e8f0",
                                    padding: "1px 7px",
                                    borderRadius: "10px",
                                    fontWeight: "500"
                                  }}
                                >
                                  {processedJobs.length} {processedJobs.length === 1 ? "match" : "matches"}
                                </span>
                              ) : null}
                              {localValue ? (
                                <button
                                  type="button"
                                  onClick={clear}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#94a3b8",
                                    cursor: "pointer",
                                    fontSize: "14px",
                                    lineHeight: 1,
                                    padding: 0
                                  }}
                                  title="Clear search"
                                >
                                  ✕
                                </button>
                              ) : null}
                            </div>
                          );
                        }}
                      />
                    </div>

                    {(searchQuery.trim() || (!isDesktopViewport && timeScope === "activeUpcoming" && scopeCounts.all > scopeCounts.activeUpcoming) || topReveal.hasRevealedEarlier) && (
                      <div className="pma-jobs-scope-wrap" style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", flexShrink: 0, maxWidth: "100%" }}>
                        {searchQuery.trim() ? (
                          <button
                            type="button"
                            onClick={() => setSortByRelevance((prev) => !prev)}
                            title={sortByRelevance ? "Sorted by best search match first; click to use column sort" : "Click to sort best search matches first"}
                            style={{
                              padding: "6px 10px",
                              borderRadius: "7px",
                              border: `1px solid ${sortByRelevance ? "#93c5fd" : "#cbd5e1"}`,
                              background: sortByRelevance ? "#eff6ff" : "#ffffff",
                              color: sortByRelevance ? "#1d4ed8" : "#475569",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                              transition: "all 0.15s ease"
                            }}
                          >
                            {sortByRelevance ? "Sorted by relevance" : "Sort by relevance"}
                          </button>
                        ) : null}
                        {!isDesktopViewport && searchQuery.trim() && timeScope === "activeUpcoming" && scopeCounts.all > scopeCounts.activeUpcoming ? (
                          <button
                            type="button"
                            onClick={() => setTimeScope("all")}
                            style={{
                              padding: "6px 10px",
                              borderRadius: "7px",
                              border: "1px solid #cbd5e1",
                              background: "#f8fafc",
                              color: "#1d4ed8",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            Show all time ({scopeCounts.all})
                          </button>
                        ) : null}
                        {topReveal.hasRevealedEarlier ? (
                          <button
                            type="button"
                            onClick={topReveal.resetToCurrentMonth}
                            style={{
                              padding: "6px 10px",
                              borderRadius: "7px",
                              border: "1px solid #93c5fd",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {topReveal.currentMonthLabel ? `Back to ${topReveal.currentMonthLabel}` : "Back to current month"}
                          </button>
                        ) : null}
                      </div>
                    )}
                  </div>
                </div>

                {/* Action Error Banner */}
                {actionError && (
                  <div
                    style={{
                      background: "#fef2f2",
                      border: "1px solid #fecaca",
                      borderRadius: "8px",
                      padding: "9px 14px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      color: "#991b1b",
                      fontSize: "13px",
                      fontWeight: "500",
                      marginBottom: "12px"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span>{actionError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setActionError(null)}
                      style={{ background: "none", border: "none", color: "#991b1b", cursor: "pointer", fontWeight: "700", fontSize: "14px" }}
                    >
                      ✕
                    </button>
                  </div>
                )}

                {/* Unsaved Changes Banner */}
                {dirtyCount > 0 && (
                  <div
                    style={{
                      background: "#fffbeb",
                      border: "1px solid #fef3c7",
                      borderRadius: "8px",
                      padding: "9px 14px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      color: "#92400e",
                      fontSize: "13px",
                      fontWeight: "500"
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <span>⚠️</span>
                      <span>
                        You have unsaved changes across <strong>{dirtyCount} {dirtyCount === 1 ? "job" : "jobs"}</strong>. Click &ldquo;Save&rdquo; on any modified job to save changes to Pulse.
                      </span>
                    </div>
                  </div>
                )}

                {/* Loading State */}
                {!jobsData ? (
                  jobsLoading ? (
                    <PmaJobsTableSkeleton />
                  ) : (
                    <div
                      style={{
                        textAlign: "center",
                        padding: "36px 24px",
                        background: "#ffffff",
                        borderRadius: "10px",
                        border: "1px solid #fecaca",
                        color: "#334155",
                      }}
                    >
                      <div style={{ fontSize: "14px", fontWeight: "700", color: "#991b1b", marginBottom: "6px" }}>
                        Could not load jobs
                      </div>
                      <div style={{ fontSize: "13px", color: "#64748b", marginBottom: "14px" }}>
                        {jobsLoadError || "Could not load jobs right now."}
                      </div>
                      <button
                        type="button"
                        onClick={() => loadJobsData(jobsClient, effectiveViewMode === "legacy" ? (jobsTab || "Confirmed") : "All", true)}
                        style={{
                          padding: "7px 14px",
                          borderRadius: "6px",
                          border: "1px solid #1d4ed8",
                          background: "#1d4ed8",
                          color: "#ffffff",
                          fontSize: "12.5px",
                          fontWeight: "600",
                          cursor: "pointer",
                        }}
                      >
                        Retry
                      </button>
                    </div>
                  )
                ) : processedJobs.length === 0 ? (
                  <div style={{ textAlign: "center", padding: "48px 0", background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", color: "#64748b" }}>
                    <div style={{ fontSize: "18px", fontWeight: "600", color: "#334155", marginBottom: "4px" }}>No jobs found</div>
                    <div style={{ fontSize: "13px", display: "flex", alignItems: "center", justifyContent: "center", gap: "8px", flexWrap: "wrap" }}>
                      {searchQuery ? (
                        <>
                          <span>No jobs matched query &ldquo;{searchQuery}&rdquo;.</span>
                          {!isDesktopViewport && timeScope !== "all" && scopeCounts.all > scopeCounts.activeUpcoming && (
                            <button
                              type="button"
                              onClick={() => setTimeScope("all")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Show all time ({scopeCounts.all})
                            </button>
                          )}
                          {hideCompletedJobs && hiddenCompletedCount > 0 && (
                            <button
                              type="button"
                              onClick={() => setHideCompletedJobs(false)}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Include completed jobs ({hiddenCompletedCount})
                            </button>
                          )}
                        </>
                      ) : onlyLeftToInvoice ? (
                        <>
                          <span>No jobs with an amount left to invoice match the current filter.</span>
                          <button
                            type="button"
                            onClick={() => setOnlyLeftToInvoice(false)}
                            style={{
                              padding: "4px 10px",
                              borderRadius: "6px",
                              border: "1px solid #93c5fd",
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            Show all jobs
                          </button>
                        </>
                      ) : (effectiveTimeScope !== "all" && scopeCounts.all > 0) || (hideCompletedJobs && hiddenCompletedCount > 0) ? (
                        <>
                          <span>
                            No {emptyFilterLabel} in {effectiveTimeScope === "all" ? "this view" : "active & upcoming"}.
                          </span>
                          {filterType !== "all" && counts.all > 0 && (
                            <button
                              type="button"
                              onClick={() => setFilterType("all")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Show all jobs
                            </button>
                          )}
                          {hideCompletedJobs && hiddenCompletedCount > 0 && (
                            <button
                              type="button"
                              onClick={() => setHideCompletedJobs(false)}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Include completed jobs ({hiddenCompletedCount})
                            </button>
                          )}
                          {effectiveTimeScope !== "all" && scopeCounts.all > 0 && (
                            <button
                              type="button"
                              onClick={() => setTimeScope("all")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Show all time ({scopeCounts.all})
                            </button>
                          )}
                        </>
                      ) : (
                        <>
                          <span>No {emptyFilterLabel} found for this client.</span>
                          {filterType !== "all" && counts.all > 0 && (
                            <button
                              type="button"
                              onClick={() => setFilterType("all")}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "6px",
                                border: "1px solid #93c5fd",
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                fontSize: "12px",
                                fontWeight: "600",
                                cursor: "pointer"
                              }}
                            >
                              Show all jobs
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                ) : (
                  <>
                  {/* Modern Table Container (desktop) */}
                  <div className="pma-jobs-desktop-table" style={{ background: "#ffffff", borderRadius: "10px", border: "1px solid #e2e8f0", overflowX: "auto", boxShadow: "0 1px 3px rgba(0,0,0,0.04)" }}>
                    <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px", textAlign: "left", minWidth: "1040px" }}>
                      <thead>
                        <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569", fontWeight: "600", fontSize: "12px", letterSpacing: "0.02em" }}>
                          <th style={{ padding: "10px 10px", width: "36px", textAlign: "center" }}></th>
                          {renderSortableTh({ label: "Status", colBase: "status", defaultDir: "asc", style: { padding: "10px 10px", width: "110px" } })}
                          <th style={{ padding: "10px 4px", width: "36px", textAlign: "center" }} title="Job notes"></th>
                          {renderSortableTh({ label: "Client", colBase: "clientName", defaultDir: "asc", style: { padding: "10px 10px", width: "180px", minWidth: "160px" } })}
                          {renderSortableTh({ label: "Job name", colBase: "jobName", defaultDir: "asc", style: { padding: "10px 10px", width: "240px", minWidth: "200px" } })}
                          {renderSortableTh({ label: "Type", colBase: "type", defaultDir: "asc", style: { padding: "10px 10px", width: "115px" } })}
                          {renderSortableTh({ label: "Revenue", colBase: "rev", defaultDir: "desc", style: { padding: "10px 10px", width: "125px" } })}
                          {renderSortableTh({ label: "Direct costs", colBase: "costs", defaultDir: "desc", style: { padding: "10px 10px", width: "125px" } })}
                          {renderSortableTh({ label: "Start date", colBase: "startDate", defaultDir: "asc", style: { padding: "10px 10px", width: "130px" } })}
                          {renderSortableTh({ label: "End date", colBase: "endDate", defaultDir: "desc", style: { padding: "10px 10px", width: "130px" } })}
                          {renderSortableTh({ label: "Likelihood", colBase: "likelihood", defaultDir: "desc", style: { padding: "10px 8px", width: "86px" } })}
                          {renderSortableTh({
                            label: "Date added",
                            colBase: "dateConf",
                            defaultDir: "desc",
                            title: "Sort by date added (date confirmed for confirmed jobs, date added for pipeline jobs)",
                            style: { padding: "10px 6px", width: "78px", textAlign: "center", whiteSpace: "normal", lineHeight: "1.15" },
                          })}
                        </tr>
                      </thead>
                      <tbody ref={topReveal.tbodyRef} style={{ overflowAnchor: "none" }}>
                        {visibleJobs.length > 0 && (topReveal.hiddenEarlierCount > 0 || topReveal.hasRevealedEarlier) && (
                          <tr
                            data-top-reveal-banner="true"
                            style={{
                              background: topReveal.lastRevealNoticeText ? "#eff6ff" : "#f8fafc",
                              borderBottom: topReveal.lastRevealNoticeText ? "1px solid #bfdbfe" : "1px solid #e2e8f0",
                              transition: "background-color 0.25s ease",
                            }}
                          >
                            <td colSpan={12} style={{ padding: "7px 14px" }}>
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "space-between",
                                  gap: "12px",
                                  flexWrap: "wrap",
                                  fontSize: "12px",
                                  color: "#475569",
                                }}
                              >
                                <span style={{ fontWeight: 500, display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  {topReveal.hiddenEarlierCount > 0 ? (
                                    <span>
                                      {"\u2191"} Scroll up at top to load earlier jobs ({topReveal.hiddenEarlierCount} earlier
                                      {topReveal.latestHiddenMonthLabel ? ` · up to ${topReveal.latestHiddenMonthLabel}` : ""})
                                    </span>
                                  ) : (
                                    <span>
                                      Showing all earlier jobs
                                      {topReveal.earliestVisibleMonthLabel ? ` (from ${topReveal.earliestVisibleMonthLabel})` : ""}
                                    </span>
                                  )}
                                  {topReveal.lastRevealNoticeText && (
                                    <span
                                      style={{
                                        display: "inline-flex",
                                        alignItems: "center",
                                        padding: "2px 8px",
                                        borderRadius: "999px",
                                        background: "#dbeafe",
                                        color: "#1e40af",
                                        fontSize: "11px",
                                        fontWeight: "600",
                                      }}
                                    >
                                      {topReveal.lastRevealNoticeText}
                                    </span>
                                  )}
                                </span>
                                <span style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                  {topReveal.hiddenEarlierCount > 0 && (
                                    <>
                                      <button
                                        type="button"
                                        onClick={() => topReveal.revealEarlier()}
                                        style={{
                                          padding: "3px 9px",
                                          borderRadius: "6px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#1d4ed8",
                                          fontSize: "11.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                        }}
                                      >
                                        Load earlier
                                      </button>
                                      <button
                                        type="button"
                                        onClick={topReveal.revealAll}
                                        style={{
                                          padding: "3px 9px",
                                          borderRadius: "6px",
                                          border: "1px solid #cbd5e1",
                                          background: "#ffffff",
                                          color: "#475569",
                                          fontSize: "11.5px",
                                          fontWeight: "600",
                                          cursor: "pointer",
                                        }}
                                      >
                                        Show all
                                      </button>
                                    </>
                                  )}
                                  {topReveal.hasRevealedEarlier && (
                                    <button
                                      type="button"
                                      onClick={topReveal.resetToCurrentMonth}
                                      style={{
                                        padding: "3px 9px",
                                        borderRadius: "6px",
                                        border: "1px solid #93c5fd",
                                        background: "#eff6ff",
                                        color: "#1d4ed8",
                                        fontSize: "11.5px",
                                        fontWeight: "600",
                                        cursor: "pointer",
                                      }}
                                    >
                                      {topReveal.currentMonthLabel ? `Back to ${topReveal.currentMonthLabel}` : "Back to current month"}
                                    </button>
                                  )}
                                </span>
                              </div>
                            </td>
                          </tr>
                        )}
                        {visibleJobs.map((job, jobRowIdx) => {
                          const jobKey = getJobKey(job);
                          const isExpanded = expandedJobIds.has(jobKey);
                          const isDirty = isJobDirty(jobKey);
                          const isSaving = savingJobKeys.has(jobKey);
                          const isConfirming = confirmingJobKeys.has(jobKey);
                          const recentlySaved = recentlySavedKeys.has(jobKey);

                          const parentRow = job.rows?.[0] || {};
                          const tabName = job.tabName || parentRow.tabName || "Confirmed";
                          const isConfirmed = tabName.toLowerCase() === "confirmed";
                          const isJobFromCrm = isCrmDeal(job, crmTool, crmDrives);
                          const crmDisplayName = getCrmDisplayName(crmTool);
                          const isCrmUnlocked = isJobCrmUnlocked(job);
                          const isJobLocked = Boolean(isReadOnlyUser || (isJobFromCrm && !isCrmUnlocked));
                          const isClientLocked = isFieldLockedForJob(job, "client", isCrmUnlocked);
                          const isJobNameLocked = isFieldLockedForJob(job, "jobName", isCrmUnlocked);
                          const isTypeLocked = isFieldLockedForJob(job, "projectRetainer", isCrmUnlocked);
                          const isRevFieldLocked = isFieldLockedForJob(job, "revenue", isCrmUnlocked);
                          const isDcFieldLocked = isFieldLockedForJob(job, "directCosts", isCrmUnlocked);
                          const isStartLocked = isFieldLockedForJob(job, "startDate", isCrmUnlocked);
                          const isEndLocked = isFieldLockedForJob(job, "endDate", isCrmUnlocked);
                          const isLikLocked = isFieldLockedForJob(job, "likelihood", isCrmUnlocked);
                          const jobProjectCodeNorm = normalizeOverrideProjectCode(job.projectCode || parentRow.projectCode || "");
                          const jobOverride = (isJobFromCrm && jobProjectCodeNorm && crmOverridesByCode?.[jobProjectCodeNorm]) || null;
                          const getFieldLockTitle = (fieldLocked) => (
                            fieldLocked
                              ? (isReadOnlyUser
                                ? "Read-only session"
                                : `Locked — syncing with ${crmDisplayName}${canOverrideCrm ? ". Click Unlock to edit." : ""}`)
                              : (isJobFromCrm && isCrmUnlocked
                                ? `Manual override active (${crmDisplayName}): preserved for 14 days unless changed in ${crmDisplayName}.`
                                : undefined)
                          );
                          const lockTooltip = getFieldLockTitle(isJobLocked);
                          const addedBadgeInfo = resolveJobAddedBadgeInfo(job, { isCrmDeal: isJobFromCrm, crmDisplayName });

                          // Current values (draft if modified, else parentRow)
                          const clientVal = getJobFieldValue(job, "client");
                          const jobNameVal = getJobFieldValue(job, "jobName");
                          const typeVal = getJobFieldValue(job, "projectRetainer") || "Project";
                          const isRetainer = String(typeVal).toLowerCase().includes("retainer");
                          const revVal = getJobFieldValue(job, "revenue");
                          const directCostsVal = getJobFieldValue(job, "directCosts");
                          const startDateVal = getJobFieldValue(job, "startDate");
                          const endDateVal = getJobFieldValue(job, "endDate");
                          const likelihoodVal = getJobFieldValue(job, "likelihood");

                          // Expanded values
                          const dateConfVal = getJobFieldValue(job, "dateConf");
                          const leadSrcVal = getJobFieldValue(job, "leadSrc");
                          const prodLineVal = getJobFieldValue(job, "prodLine");
                          const vatVal = getJobFieldValue(job, "vat") || "Yes";
                          const projectCodeVal = getJobFieldValue(job, "projectCode");
                          const rechVal = isConfirmed ? getJobFieldValue(job, "rechargedExpenses") : "";
                          const unevenSplitVal = getJobFieldValue(job, "unevenSplit") || parentRow.unevenSplit || "";
                          const leftToInvoiceVal = parentRow.leftToInvoice || "";
                          const costsOutstandingVal = parentRow.costsOutstanding || "";

                          const jobDraft = isDirty ? draftEdits[jobKey] : null;
                          const effectiveIsJobCosting = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
                          const jcInfo = effectiveIsJobCosting
                            ? computeJobsViewJobCostingInfo(parentRow, jobDraft, revVal, standardChargeOutRate, contractorDayRate)
                            : null;
                          const effectiveDirectCostsForDisplay = jcInfo ? jcInfo.jcTotals.totalDcFormatted : directCostsVal;
                          const storedDcNum = parseFloat(String(stripCurrency(parentRow?.directCosts) ?? "").replace(/[£$€,\s]/g, "")) || 0;
                          const hasJcCostMismatch = Boolean(jcInfo && Math.abs(storedDcNum - jcInfo.jcTotals.totalDcNum) >= 0.01);
                          const hasFinancialDraft = Boolean(
                            jobDraft &&
                            (jobDraft.revenue !== undefined ||
                              jobDraft.directCosts !== undefined ||
                              jobDraft.endDate !== undefined ||
                              jobDraft.rechargedExpenses !== undefined ||
                              jobDraft.contractorCosts !== undefined ||
                              jobDraft.externalCosts !== undefined ||
                              jobDraft.matchContractorToBills !== undefined)
                          );

                          const shouldProjectRetainerPreview = Boolean(
                            isRetainer &&
                            isConfirmed &&
                            isDirty &&
                            jobDraft?.endDate !== undefined
                          );
                          const effectiveJobForDisplay = shouldProjectRetainerPreview
                            ? {
                              ...job,
                              rows: projectRetainerRowsForEndDate(
                                job,
                                endDateVal,
                                jobDraft?.revenue !== undefined ? revVal : undefined
                              ),
                            }
                            : job;

                          // Calculate real revenue and direct cost metrics strictly excluding gap sweep placeholders (cached when unedited)
                          const metrics = (hasFinancialDraft || hasJcCostMismatch)
                            ? getJobFinancialMetrics(effectiveJobForDisplay, isRetainer, isConfirmed, revVal, effectiveDirectCostsForDisplay, noEndDateRetainerMonths, endDateVal, rechVal)
                            : getJobFinancialMetrics(effectiveJobForDisplay, isRetainer, isConfirmed, undefined, undefined, noEndDateRetainerMonths);
                          const persistedMetrics = hasFinancialDraft
                            ? getJobFinancialMetrics(job, isRetainer, isConfirmed, undefined, hasJcCostMismatch ? effectiveDirectCostsForDisplay : undefined, noEndDateRetainerMonths)
                            : metrics;

                          // Distinct product line and lead source options (computed only when row is expanded)
                          const plOptions = isExpanded ? Array.from(new Set([...(productLines || []), prodLineVal].filter(Boolean))).sort() : [];
                          const lsOptions = isExpanded ? Array.from(new Set([...(leadSources || []), leadSrcVal].filter(Boolean))).sort() : [];
                          const jobDealTarget = {
                            jobId: job.jobUuid || parentRow.jobUuid || null,
                            retainerSeriesId: job.retainerSeriesId || parentRow.retainerSeriesId || null,
                            tabType: isConfirmed ? "confirmed" : "pipeline",
                            isRetainer,
                            isVariableRetainer: Boolean(job.isVariableRetainerSeries || job.isVariableRetainer),
                            customerName: clientVal || job.client || "",
                            jobName: jobNameVal || job.jobName || "",
                            projectCode: projectCodeVal || job.projectCode || "",
                            feeRevenue: metrics.revenue,
                            rechargedExpenses: metrics.rechargedExpenses || 0,
                            directCosts: metrics.directCosts,
                            externalCosts: jcInfo ? jcInfo.jcTotals.extCostsNum : 0,
                            isJobCosting: effectiveIsJobCosting,
                            likelihoodPct: isConfirmed ? 1 : (parseLikelihoodValue(likelihoodVal) || 0) / 100,
                          };
                          const commSummary = getDealCommissionSummary(jobDealTarget);
                          const jobAgreements = getDealAgreements(jobDealTarget);
                          const hasSearch = Boolean(searchQuery.trim());
                          const showCoreHighlights = hasSearch;
                          const clientMatched = showCoreHighlights && textMatchesQuery(clientVal, searchQuery);
                          const jobNameMatched = showCoreHighlights && textMatchesQuery(jobNameVal, searchQuery);
                          const nestedMatchSummary = hasSearch
                            ? getJobNestedMatchSummary(job, searchQuery, {
                              maxItems: 2,
                              scope: "all",
                              clientText: clientVal,
                              jobNameText: jobNameVal
                            })
                            : null;

                          const globalIdx = topReveal.visibleStartIdx + jobRowIdx;
                          const isNewlyRevealed = topReveal.isRecentlyRevealedIndex(globalIdx);
                          const rowMonthKey = topReveal.hasRevealedEarlier ? formatJobsRevealMonthKey(job) : "";
                          const prevRowMonthKey =
                            topReveal.hasRevealedEarlier && jobRowIdx > 0
                              ? formatJobsRevealMonthKey(visibleJobs[jobRowIdx - 1])
                              : null;
                          const showAnchorDivider = Boolean(
                            topReveal.hasRevealedEarlier && globalIdx === topReveal.anchorIdx
                          );
                          const showMonthDivider = Boolean(
                            topReveal.hasRevealedEarlier &&
                              globalIdx < topReveal.anchorIdx &&
                              (jobRowIdx === 0 || rowMonthKey !== prevRowMonthKey)
                          );
                          const anchorDividerLabel = showAnchorDivider
                            ? (formatJobsRevealFullMonthLabel(job) || topReveal.currentMonthLabel || "Current view")
                            : "";
                          const anchorBadgeText = showAnchorDivider
                            ? (rowMonthKey === topReveal.currentMonthKey
                                ? "Current month"
                                : (rowMonthKey && topReveal.currentMonthKey && rowMonthKey > topReveal.currentMonthKey
                                    ? "From current month onward"
                                    : "Starting view"))
                            : "";
                          const monthDividerLabel = showMonthDivider
                            ? (formatJobsRevealFullMonthLabel(job) || "Earlier jobs")
                            : "";

                          return (
                            <React.Fragment key={jobKey}>
                              {(showMonthDivider || showAnchorDivider) && (
                                <tr
                                  data-top-reveal-divider={showAnchorDivider ? "anchor" : "month"}
                                  style={{
                                    background: showAnchorDivider ? "#eff6ff" : "#f8fafc",
                                    borderTop: showAnchorDivider ? "2px solid #93c5fd" : "1px solid #e2e8f0",
                                    borderBottom: "1px solid #e2e8f0",
                                  }}
                                >
                                  <td
                                    colSpan={12}
                                    style={{
                                      padding: "5px 12px",
                                      fontSize: "11px",
                                      fontWeight: "700",
                                      letterSpacing: "0.02em",
                                      color: showAnchorDivider ? "#1d4ed8" : "#475569",
                                    }}
                                  >
                                    <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                                      <span>{showAnchorDivider ? anchorDividerLabel : monthDividerLabel}</span>
                                      {showAnchorDivider && anchorBadgeText && (
                                        <span
                                          style={{
                                            padding: "1px 7px",
                                            borderRadius: "999px",
                                            background: "#dbeafe",
                                            color: "#1e40af",
                                            fontSize: "10.5px",
                                            fontWeight: "600",
                                          }}
                                        >
                                          {anchorBadgeText}
                                        </span>
                                      )}
                                    </span>
                                  </td>
                                </tr>
                              )}
                              {/* Main Job Row */}
                              <tr
                                id={`pma-job-row-${jobKey}`}
                                data-job-key={jobKey}
                                data-top-reveal-key={jobKey}
                                className={isNewlyRevealed ? "jobs-top-reveal-fresh" : undefined}
                                onClick={(e) => {
                                  // Don't toggle if user clicked directly inside an input, select, textarea, or button
                                  const tag = e.target.tagName.toLowerCase();
                                  if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button" || e.target.closest("button")) {
                                    return;
                                  }
                                  toggleJobExpanded(jobKey);
                                }}
                                style={{
                                  borderBottom: isExpanded ? "none" : "1px solid #f1f5f9",
                                  backgroundColor: isDirty ? "#fffbeb" : isExpanded ? "#f8fafc" : "#ffffff",
                                  borderLeft: isDirty ? "4px solid #f59e0b" : "4px solid transparent",
                                  transition: "background-color 0.1s ease",
                                  cursor: "pointer"
                                }}
                                onMouseEnter={(e) => {
                                  if (!isDirty && !isExpanded) e.currentTarget.style.backgroundColor = "#f8fafc";
                                }}
                                onMouseLeave={(e) => {
                                  if (!isDirty && !isExpanded) e.currentTarget.style.backgroundColor = "#ffffff";
                                }}
                              >
                                {/* Chevron expand toggle */}
                                <td
                                  title={isExpanded ? "Collapse job details" : "Expand job details"}
                                  style={{ padding: "9px 10px", textAlign: "center", verticalAlign: "middle" }}
                                >
                                  <span
                                    style={{
                                      display: "inline-block",
                                      transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)",
                                      transition: "transform 0.15s ease",
                                      color: "#64748b",
                                      fontSize: "11px",
                                      userSelect: "none"
                                    }}
                                  >
                                    ▶
                                  </span>
                                </td>

                                {/* Status Badge */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                                    <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                      <span
                                        style={{
                                          display: "inline-block",
                                          padding: "2px 8px",
                                          borderRadius: "12px",
                                          fontSize: "11px",
                                          fontWeight: "600",
                                          background: isConfirmed ? "#dcfce7" : "#e0f2fe",
                                          color: isConfirmed ? "#15803d" : "#0369a1",
                                          border: isConfirmed ? "1px solid #bbf7d0" : "1px solid #bae6fd"
                                        }}
                                      >
                                        {isConfirmed ? "Confirmed" : "Pipeline"}
                                      </span>
                                      {isJobFromCrm && <CrmSyncBadge crmDisplayName={crmDisplayName} />}
                                      {jobOverride?.hasActiveOverride && (
                                        <span
                                          title={
                                            jobOverride.conflictState
                                              ? `CRM sync conflict: ${jobOverride.conflictReason || "Review required"}`
                                              : (jobOverride.stale ? "Manual override active for over 14 days" : `Manual override active (${crmDisplayName})`)
                                          }
                                          style={{
                                            display: "inline-block",
                                            padding: "1px 6px",
                                            borderRadius: "10px",
                                            fontSize: "9.5px",
                                            fontWeight: "700",
                                            background: jobOverride.conflictState ? "#fef2f2" : (jobOverride.stale ? "#fff7ed" : "#fefce8"),
                                            color: jobOverride.conflictState ? "#b91c1c" : (jobOverride.stale ? "#c2410c" : "#a16207"),
                                            border: jobOverride.conflictState ? "1px solid #fecaca" : (jobOverride.stale ? "1px solid #fed7aa" : "1px solid #fde68a"),
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {jobOverride.conflictState ? "Sync conflict" : (jobOverride.stale ? "Override stale" : "Overridden")}
                                        </span>
                                      )}
                                      {isJobFromCrm && canOverrideCrm && !isReadOnlyUser && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (isCrmUnlocked) {
                                              handleRelockCrmJob(job);
                                            } else {
                                              handleRequestUnlockCrmJob(job);
                                            }
                                          }}
                                          title={
                                            isCrmUnlocked
                                              ? `Manual override active for this ${crmDisplayName} deal. Click to re-lock.`
                                              : `Unlock this ${crmDisplayName} deal for manual override editing`
                                          }
                                          style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "3px",
                                            padding: "2px 7px",
                                            borderRadius: "12px",
                                            fontSize: "10px",
                                            fontWeight: "700",
                                            cursor: "pointer",
                                            background: isCrmUnlocked ? "#fef3c7" : "#f1f5f9",
                                            color: isCrmUnlocked ? "#92400e" : "#475569",
                                            border: isCrmUnlocked ? "1px solid #f59e0b" : "1px solid #cbd5e1"
                                          }}
                                        >
                                          <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                                            {isCrmUnlocked ? (
                                              <>
                                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                <path d="M7 11V7a5 5 0 0 1 9.9-1" />
                                              </>
                                            ) : (
                                              <>
                                                <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                                                <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                                              </>
                                            )}
                                          </svg>
                                          {isCrmUnlocked ? "Unlocked" : "Unlock"}
                                        </button>
                                      )}
                                    </div>
                                    {addedBadgeInfo.isNew && (
                                      <div
                                        title={addedBadgeInfo.tooltip}
                                        style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}
                                      >
                                        <span
                                          style={{
                                            display: "inline-block",
                                            padding: "1px 5px",
                                            borderRadius: "8px",
                                            fontSize: "9.5px",
                                            fontWeight: "700",
                                            letterSpacing: "0.02em",
                                            background: "#eef2ff",
                                            color: "#4338ca",
                                            border: "1px solid #c7d2fe",
                                            lineHeight: "1.2",
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          New
                                        </span>
                                        {addedBadgeInfo.sourceLabel && (
                                          <span style={{ fontSize: "10px", color: "#64748b", fontWeight: "500", lineHeight: "1.2", whiteSpace: "nowrap" }}>
                                            {addedBadgeInfo.sourceLabel}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                    {isDirty ? (
                                      <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", marginTop: "2px" }}>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleSaveJob(job);
                                          }}
                                          disabled={isSaving || isConfirming}
                                          style={{
                                            padding: "2px 8px",
                                            borderRadius: "5px",
                                            border: "none",
                                            background: "#16a34a",
                                            color: "#ffffff",
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            cursor: isSaving || isConfirming ? "not-allowed" : "pointer",
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            boxShadow: "0 1px 2px rgba(22,163,74,0.2)",
                                            opacity: isSaving || isConfirming ? 0.7 : 1,
                                            whiteSpace: "nowrap"
                                          }}
                                        >
                                          {(isSaving || isConfirming) && <Spinner size={10} color="#ffffff" />}
                                          Save
                                        </button>
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            handleDiscardChanges(job);
                                          }}
                                          disabled={isSaving || isConfirming}
                                          title="Discard changes"
                                          aria-label="Discard changes"
                                          style={{
                                            padding: "2px 6px",
                                            borderRadius: "5px",
                                            border: "1px solid #cbd5e1",
                                            background: "#ffffff",
                                            color: "#64748b",
                                            fontSize: "11px",
                                            lineHeight: "1.2",
                                            cursor: isSaving || isConfirming ? "not-allowed" : "pointer"
                                          }}
                                        >
                                          ✕
                                        </button>
                                      </div>
                                    ) : isSaving ? (
                                      <span
                                        style={{
                                          marginTop: "2px",
                                          fontSize: "10.5px",
                                          fontWeight: "600",
                                          color: "#0369a1",
                                          background: "#eff6ff",
                                          padding: "2px 7px",
                                          borderRadius: "10px",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          gap: "4px",
                                          whiteSpace: "nowrap"
                                        }}
                                      >
                                        <Spinner size={10} color="#0369a1" /> Saving...
                                      </span>
                                    ) : recentlySaved ? (
                                      <span
                                        style={{
                                          marginTop: "2px",
                                          fontSize: "10.5px",
                                          fontWeight: "600",
                                          color: "#16a34a",
                                          background: "#f0fdf4",
                                          padding: "2px 7px",
                                          borderRadius: "10px",
                                          whiteSpace: "nowrap"
                                        }}
                                      >
                                        ✓ Saved
                                      </span>
                                    ) : null}
                                  </div>
                                </td>

                                {/* Job Note Indicator / Button */}
                                <td style={{ padding: "9px 4px", textAlign: "center", verticalAlign: "middle" }} onClick={(e) => e.stopPropagation()}>
                                  <NoteIndicatorButton
                                    note={job.note || parentRow.note || ""}
                                    onClick={() => openJobNoteModal(job)}
                                    title={job.note || parentRow.note ? `Job note: ${job.note || parentRow.note}` : "Add note to job"}
                                  />
                                </td>

                                {/* Client Name (Inline Editable) */}
                                <td style={{ padding: "6px 8px", verticalAlign: "middle", wordBreak: "break-word", overflowWrap: "break-word" }}>
                                  <AutoResizeTextarea
                                    data-grid-id="pma-jobs"
                                    data-grid-row={jobRowIdx}
                                    data-grid-col={0}
                                    value={clientVal}
                                    onChange={(e) => handleDraftFieldChange(job, "client", e.target.value)}
                                    onKeyDown={(e) => handleFieldKeyDown(e, job, "client", jobRowIdx)}
                                    placeholder="Client name"
                                    disabled={isClientLocked}
                                    readOnly={isClientLocked}
                                    title={getFieldLockTitle(isClientLocked)}
                                    isDirty={isDirty && draftEdits[jobKey]?.client !== undefined}
                                    isSearchMatch={clientMatched}
                                    style={{
                                      fontWeight: "600",
                                      color: isClientLocked ? "#64748b" : "#0f172a"
                                    }}
                                  />
                                </td>

                                {/* Job Name (Inline Editable) */}
                                <td style={{ padding: "6px 8px", verticalAlign: "middle", wordBreak: "break-word", overflowWrap: "break-word" }}>
                                  <AutoResizeTextarea
                                    data-grid-id="pma-jobs"
                                    data-grid-row={jobRowIdx}
                                    data-grid-col={1}
                                    value={jobNameVal}
                                    onChange={(e) => handleDraftFieldChange(job, "jobName", e.target.value)}
                                    onKeyDown={(e) => handleFieldKeyDown(e, job, "jobName", jobRowIdx)}
                                    placeholder="Job name"
                                    disabled={isJobNameLocked}
                                    readOnly={isJobNameLocked}
                                    title={getFieldLockTitle(isJobNameLocked)}
                                    isDirty={isDirty && draftEdits[jobKey]?.jobName !== undefined}
                                    isSearchMatch={jobNameMatched}
                                    style={{
                                      fontWeight: "500",
                                      color: isJobNameLocked ? "#64748b" : "#334155"
                                    }}
                                  />
                                  {nestedMatchSummary && nestedMatchSummary.totalCount > 0 && (
                                    nestedMatchSummary.collapseToSummary ? (
                                      <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "4px", paddingLeft: "4px" }}>
                                        {nestedMatchSummary.countsBySection.expenses > 0 && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              expandAndFocusJobSection(jobKey, "expenses");
                                            }}
                                            title="Click to expand and view matching direct costs"
                                            style={{
                                              fontSize: "11px",
                                              fontWeight: "600",
                                              color: "#854d0e",
                                              background: "#fefce8",
                                              border: "1px solid #fde68a",
                                              padding: "1px 7px",
                                              borderRadius: "999px",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {nestedMatchSummary.countsBySection.expenses} matching direct {nestedMatchSummary.countsBySection.expenses === 1 ? "cost" : "costs"}
                                          </button>
                                        )}
                                        {nestedMatchSummary.countsBySection.invoices > 0 && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              expandAndFocusJobSection(jobKey, "invoices");
                                            }}
                                            title="Click to expand and view matching invoices"
                                            style={{
                                              fontSize: "11px",
                                              fontWeight: "600",
                                              color: "#854d0e",
                                              background: "#fefce8",
                                              border: "1px solid #fde68a",
                                              padding: "1px 7px",
                                              borderRadius: "999px",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {nestedMatchSummary.countsBySection.invoices} matching {nestedMatchSummary.countsBySection.invoices === 1 ? "invoice" : "invoices"}
                                          </button>
                                        )}
                                        {nestedMatchSummary.countsBySection.details > 0 && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              expandAndFocusJobSection(jobKey, "details");
                                            }}
                                            title="Click to expand and view matching job details"
                                            style={{
                                              fontSize: "11px",
                                              fontWeight: "600",
                                              color: "#854d0e",
                                              background: "#fefce8",
                                              border: "1px solid #fde68a",
                                              padding: "1px 7px",
                                              borderRadius: "999px",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap"
                                            }}
                                          >
                                            {nestedMatchSummary.countsBySection.details} matching {nestedMatchSummary.countsBySection.details === 1 ? "detail" : "details"}
                                          </button>
                                        )}
                                      </div>
                                    ) : (
                                      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px", marginTop: "4px", paddingLeft: "4px", maxWidth: "100%" }}>
                                        {nestedMatchSummary.items.map((m, i) => (
                                          <button
                                            key={i}
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              expandAndFocusJobSection(jobKey, m.section);
                                            }}
                                            title={m.title}
                                            style={{
                                              display: "-webkit-box",
                                              WebkitLineClamp: 2,
                                              WebkitBoxOrient: "vertical",
                                              overflow: "hidden",
                                              maxWidth: "100%",
                                              textAlign: "left",
                                              fontSize: "11px",
                                              lineHeight: "1.35",
                                              background: "#fefce8",
                                              border: "1px solid #fde68a",
                                              color: "#713f12",
                                              padding: "2px 7px",
                                              borderRadius: "5px",
                                              cursor: "pointer",
                                              wordBreak: "break-word"
                                            }}
                                          >
                                            <span style={{ fontSize: "10px", color: "#a16207", fontWeight: "700", marginRight: "4px" }}>{m.label}:</span>
                                            <HighlightText text={m.snippet} query={searchQuery} />
                                          </button>
                                        ))}
                                        {nestedMatchSummary.totalCount > nestedMatchSummary.items.length && (() => {
                                          const remaining = nestedMatchSummary.totalCount - nestedMatchSummary.items.length;
                                          const firstSection = nestedMatchSummary.items[0]?.section || "details";
                                          return (
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                expandAndFocusJobSection(jobKey, firstSection);
                                              }}
                                              style={{
                                                fontSize: "11px",
                                                fontWeight: "600",
                                                color: "#854d0e",
                                                background: "#fef9c3",
                                                border: "1px solid #fde68a",
                                                padding: "1px 7px",
                                                borderRadius: "999px",
                                                cursor: "pointer",
                                                whiteSpace: "nowrap"
                                              }}
                                            >
                                              +{remaining} more {remaining === 1 ? "match" : "matches"}
                                            </button>
                                          );
                                        })()}
                                      </div>
                                    )
                                  )}
                                </td>

                                {/* Job Type (Project / Retainer) */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  {job.isVariableRetainerSeries || job.isVariableRetainer ? (
                                    <span
                                      title="Variable retainer"
                                      style={{
                                        padding: "3px 8px",
                                        borderRadius: "5px",
                                        border: "1px solid #bae6fd",
                                        background: "#e0f2fe",
                                        color: "#0369a1",
                                        fontSize: "11px",
                                        fontWeight: "600",
                                        display: "inline-block",
                                        whiteSpace: "nowrap"
                                      }}
                                    >
                                      Retainer (var)
                                    </span>
                                  ) : (() => {
                                    const slotDataForVar = isRetainer ? extractJobRawSlotsForEligibility(job) : { invoices: [], expenses: [] };
                                    const varConvertEligibility = isRetainer
                                      ? evaluateVariableRetainerConversionEligibility({
                                        isVariableRetainer: Boolean(job.isVariableRetainer),
                                        isVariableRetainerSeries: Boolean(job.isVariableRetainerSeries),
                                        isPipeline: !isConfirmed,
                                        isReadOnly: Boolean(auth?.user?.isReadOnly),
                                        isCrmDeal: isJobFromCrm,
                                        copiedToConf: isJobCopiedToConfirmed(job),
                                        hasExternalSheetLinks: Boolean(
                                          job.externalSheetLinks?.revenue?.spreadsheetId ||
                                          job.externalSheetLinks?.directCosts?.spreadsheetId ||
                                          parentRow.externalSheetLinks?.revenue?.spreadsheetId ||
                                          parentRow.externalSheetLinks?.directCosts?.spreadsheetId
                                        ),
                                        invoices: slotDataForVar.invoices,
                                        expenses: slotDataForVar.expenses,
                                        isAdmin: isSysAdmin,
                                      })
                                      : null;
                                    return (
                                      <div style={{ display: "inline-flex", flexDirection: "column", gap: "4px" }}>
                                        <select
                                          data-grid-id="pma-jobs"
                                          data-grid-row={jobRowIdx}
                                          data-grid-col={2}
                                          value={isRetainer ? "Retainer" : "Project"}
                                          onChange={(e) => handleDraftFieldChange(job, "projectRetainer", e.target.value)}
                                          onKeyDown={(e) => handleFieldKeyDown(e, job, "projectRetainer", jobRowIdx)}
                                          disabled={isTypeLocked}
                                          title={getFieldLockTitle(isTypeLocked)}
                                          style={{
                                            padding: "3px 6px",
                                            borderRadius: "5px",
                                            border: isDirty && draftEdits[jobKey]?.projectRetainer !== undefined ? "1px solid #f59e0b" : "1px solid #e2e8f0",
                                            background: isTypeLocked ? "#f8fafc" : (isRetainer ? "#e0f2fe" : "#f3e8ff"),
                                            color: isTypeLocked ? "#64748b" : (isRetainer ? "#0284c7" : "#7e22ce"),
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            cursor: isTypeLocked ? "not-allowed" : "pointer",
                                            outline: "none"
                                          }}
                                        >
                                          <option value="Project">Project</option>
                                          <option value="Retainer">Retainer</option>
                                        </select>
                                        {isRetainer && varConvertEligibility && (
                                          <label
                                            onClick={(e) => e.stopPropagation()}
                                            title={varConvertEligibility.eligible ? "Convert to a variable-rate retainer" : varConvertEligibility.reason}
                                            style={{
                                              display: "inline-flex",
                                              alignItems: "center",
                                              gap: "4px",
                                              fontSize: "10.5px",
                                              fontWeight: "600",
                                              color: varConvertEligibility.eligible ? "#475569" : "#94a3b8",
                                              cursor: varConvertEligibility.eligible ? "pointer" : "not-allowed",
                                              userSelect: "none",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            <input
                                              type="checkbox"
                                              checked={false}
                                              disabled={!varConvertEligibility.eligible}
                                              onChange={(e) => {
                                                e.stopPropagation();
                                                if (!varConvertEligibility.eligible) return;
                                                setConvertVarRetainerTarget({
                                                  job,
                                                  tabName,
                                                  jobKey,
                                                  draft: draftEdits[jobKey] || {},
                                                  eligibility: varConvertEligibility,
                                                });
                                              }}
                                              style={{ margin: 0, cursor: varConvertEligibility.eligible ? "pointer" : "not-allowed" }}
                                            />
                                            Variable rate
                                          </label>
                                        )}
                                      </div>
                                    );
                                  })()}
                                </td>

                                {/* Revenue */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  {(() => {
                                    const isVarSeries = Boolean(job.isVariableRetainerSeries);
                                    const extLinks = job.externalSheetLinks || parentRow.externalSheetLinks || null;
                                    const revExtLink = !isVarSeries ? (extLinks?.revenue || null) : null;
                                    const revExtLinked = Boolean(revExtLink?.spreadsheetId);
                                    const dcExtLinked = !isVarSeries && Boolean(extLinks?.directCosts?.spreadsheetId);
                                    const hasSplit = String(unevenSplitVal || "").trim().toLowerCase().startsWith("[split]");
                                    const revAllowedExt = !isFieldLockedForJob(job, "revenue", false);
                                    const dcAllowedExt = !isFieldLockedForJob(job, "directCosts", false);
                                    const canShowSync = Boolean(!isVarSeries && externalSheetLinkingEnabled && !auth?.user?.isReadOnly && revAllowedExt && !job.isJobCosting && !hasSplit);
                                    const showRevSync = canShowSync && (Boolean(externalLinkToggleByKey[jobKey]) || revExtLinked || (dcAllowedExt && dcExtLinked));
                                    const revDisabled = Boolean(isRevFieldLocked || revExtLinked);
                                    const revTitle = revExtLinked
                                      ? "Synced with Google Sheet — click the sync icon to edit or remove"
                                      : getFieldLockTitle(isRevFieldLocked);
                                    const matchInvoicedTarget = computeMatchInvoicedRevenueTarget({
                                      isConfirmed,
                                      isRetainer,
                                      isVariableRetainer: Boolean(job.isVariableRetainerSeries || job.isVariableRetainer),
                                      revenue: parseFloat(stripCurrency(revVal)) || 0,
                                      rechargedExpenses: metrics.rechargedExpenses,
                                      realInvoiced: metrics.realInvoiced,
                                      leftToInvoice: metrics.leftToInvoice,
                                      persistedLeftToInvoice: persistedMetrics.leftToInvoice,
                                      isRevenueBlank: String(revVal ?? "").trim() === "",
                                      isDisabled: revDisabled,
                                    });
                                    return (
                                      <>
                                      <div style={{ position: "relative", display: "flex", alignItems: "center", gap: "4px" }}>
                                        <input
                                          type="text"
                                          data-grid-id="pma-jobs"
                                          data-grid-row={jobRowIdx}
                                          data-grid-col={3}
                                          value={revVal}
                                          onChange={(e) => {
                                            if (revDisabled) return;
                                            handleDraftFieldChange(job, "revenue", e.target.value);
                                          }}
                                          onKeyDown={(e) => {
                                            if (!revDisabled) handleFieldKeyDown(e, job, "revenue", jobRowIdx);
                                          }}
                                          disabled={revDisabled}
                                          readOnly={revDisabled}
                                          placeholder="0.00"
                                          title={revTitle}
                                          style={{
                                            flex: 1,
                                            width: "100%",
                                            padding: "4px 6px",
                                            borderRadius: "5px",
                                            border: isDirty && draftEdits[jobKey]?.revenue !== undefined ? "1px solid #f59e0b" : "1px solid transparent",
                                            background: revDisabled ? "#f8fafc" : "transparent",
                                            fontSize: "13px",
                                            fontWeight: "600",
                                            color: revDisabled ? "#64748b" : "#0f172a",
                                            cursor: revDisabled ? "not-allowed" : "text",
                                            outline: "none",
                                            boxSizing: "border-box"
                                          }}
                                          onFocus={(e) => {
                                            if (revDisabled) return;
                                            setFocusedRevJobKey(jobKey);
                                            e.target.style.background = "#ffffff";
                                            e.target.style.borderColor = "#3b82f6";
                                          }}
                                          onBlur={(e) => {
                                            if (revDisabled) return;
                                            setFocusedRevJobKey((prev) => (prev === jobKey ? null : prev));
                                            e.target.style.background = "transparent";
                                            e.target.style.borderColor = isDirty && draftEdits[jobKey]?.revenue !== undefined ? "#f59e0b" : "transparent";
                                            if (draftEdits[jobKey]?.revenue !== undefined) {
                                              const fmt = formatCurrency(e.target.value);
                                              if (fmt && fmt !== draftEdits[jobKey].revenue) {
                                                handleDraftFieldChange(job, "revenue", fmt);
                                              }
                                            }
                                          }}
                                        />
                                        {showRevSync && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setExtLinkModalTarget({
                                                jobKey,
                                                jobUuid: job.jobUuid || parentRow.jobUuid || null,
                                                tabName,
                                                rowNum: parentRow.rowNum || job.rowNum,
                                                jobLabel: `${clientVal || job.client || ""} — ${jobNameVal || job.jobName || ""}`,
                                                fieldType: "revenue",
                                                currentLink: revExtLink,
                                              });
                                            }}
                                            style={{ padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex" }}
                                            title={
                                              revExtLinked
                                                ? (revExtLink.lastStatus === "error"
                                                  ? `Google Sheet sync failed (${revExtLink.sheetName}!${revExtLink.cellRef}): ${revExtLink.lastError}`
                                                  : `Synced with Google Sheet (${revExtLink.sheetName}!${revExtLink.cellRef}) — click to edit or remove`)
                                                : "Link revenue to external Google Sheet"
                                            }
                                          >
                                            <ExternalSheetSyncIcon
                                              size={12}
                                              status={revExtLinked ? (revExtLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                            />
                                          </button>
                                        )}
                                      </div>
                                      {focusedRevJobKey === jobKey && matchInvoicedTarget && (
                                        <div style={{ marginTop: "3px" }}>
                                          <button
                                            type="button"
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              handleDraftFieldChange(job, "revenue", formatCurrency(matchInvoicedTarget.targetRevenue));
                                            }}
                                            title={
                                              matchInvoicedTarget.rechargedExpenses > 0
                                                ? `Set fee revenue to ${formatCurrency(matchInvoicedTarget.targetRevenue)} so total billable matches ${formatCurrency(matchInvoicedTarget.realInvoiced)} invoiced (${formatCurrency(matchInvoicedTarget.rechargedExpenses)} recharged)`
                                                : `Set revenue to match ${formatCurrency(matchInvoicedTarget.realInvoiced)} invoiced so far`
                                            }
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "5px",
                                              border: "1px solid #93c5fd",
                                              background: "#eff6ff",
                                              color: "#1d4ed8",
                                              fontSize: "10px",
                                              fontWeight: "600",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            Match invoiced ({formatCurrency(matchInvoicedTarget.targetRevenue)})
                                          </button>
                                        </div>
                                      )}
                                      </>
                                    );
                                  })()}
                                  {isConfirmed && metrics.rechargedExpenses > 0 && (
                                    <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#0369a1", marginTop: "2px", paddingLeft: "4px" }}>
                                      + {formatCurrency(metrics.rechargedExpenses)} recharged
                                    </div>
                                  )}
                                  {isConfirmed && (metrics.revenue > 0 || metrics.rechargedExpenses > 0) && (
                                    metrics.leftToInvoice > 0 ? (
                                      <div style={{ marginTop: "3px" }}>
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            padding: "1px 6px",
                                            borderRadius: "6px",
                                            fontWeight: "600",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            display: "inline-block",
                                            whiteSpace: "nowrap"
                                          }}
                                          title={
                                            isRetainer
                                              ? `Prior month unbilled revenue: ${formatCurrency(metrics.leftToInvoice)} (${metrics.priorMonthsUninvoicedCount} prior month${metrics.priorMonthsUninvoicedCount === 1 ? "" : "s"} uninvoiced) · Real invoiced to date: ${formatCurrency(metrics.realInvoiced)}`
                                              : `${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · Real invoiced: ${formatCurrency(metrics.realInvoiced)} · Left to invoice: ${formatCurrency(metrics.leftToInvoice)}${metrics.draftInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.draftInvoiced)} in draft invoices` : ""}${metrics.placeholderInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderInvoiced)} in gap placeholders` : ""}`
                                          }
                                        >
                                          To inv: {formatCurrency(metrics.leftToInvoice)}
                                        </span>
                                      </div>
                                    ) : (
                                      !isRetainer && (
                                        <div style={{ marginTop: "3px" }}>
                                          <span
                                            style={{
                                              fontSize: "10px",
                                              padding: "1px 6px",
                                              borderRadius: "6px",
                                              fontWeight: "600",
                                              background: "#dcfce7",
                                              color: "#166534",
                                              border: "1px solid #bbf7d0",
                                              display: "inline-block",
                                              whiteSpace: "nowrap"
                                            }}
                                            title={`${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · Real invoiced: ${formatCurrency(metrics.realInvoiced)}`}
                                          >
                                            ✓ Invoiced
                                          </span>
                                        </div>
                                      )
                                    )
                                  )}
                                  {(() => {
                                    const commAmt = Number(commSummary?.totalUnweightedCommission) || 0;
                                    const hasComm = Boolean(commSummary && (commSummary.agreementCount > 0 || commAmt > 0));
                                    const canOpenComm = Boolean(jobDealTarget.jobId || jobDealTarget.retainerSeriesId);
                                    if (!hasComm) return null;
                                    return (
                                      <div style={{ marginTop: "3px" }}>
                                        <button
                                          type="button"
                                          disabled={!canOpenComm}
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            if (canOpenComm) setCommissionsModalDeal(jobDealTarget);
                                          }}
                                          title="View or manage job commissions"
                                          style={{
                                            padding: "1px 6px",
                                            borderRadius: "6px",
                                            border: "1px solid #c7d2fe",
                                            background: "#eef2ff",
                                            color: "#3730a3",
                                            fontSize: "10.5px",
                                            fontWeight: 600,
                                            cursor: canOpenComm ? "pointer" : "default",
                                            whiteSpace: "nowrap",
                                          }}
                                        >
                                          Comm: {formatCurrency(commAmt)}
                                        </button>
                                      </div>
                                    );
                                  })()}
                                </td>

                                {/* Direct Costs */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  {(() => {
                                    const isVarSeries = Boolean(job.isVariableRetainerSeries);
                                    const extLinks = job.externalSheetLinks || parentRow.externalSheetLinks || null;
                                    const dcExtLink = !isVarSeries ? (extLinks?.directCosts || null) : null;
                                    const dcExtLinked = Boolean(dcExtLink?.spreadsheetId);
                                    const revExtLinked = !isVarSeries && Boolean(extLinks?.revenue?.spreadsheetId);
                                    const hasSplit = String(unevenSplitVal || "").trim().toLowerCase().startsWith("[split]");
                                    const revAllowedExt = !isFieldLockedForJob(job, "revenue", false);
                                    const dcAllowedExt = !isFieldLockedForJob(job, "directCosts", false);
                                    const canShowSync = Boolean(!isVarSeries && externalSheetLinkingEnabled && !auth?.user?.isReadOnly && dcAllowedExt && !job.isJobCosting && !hasSplit);
                                    const showDcSync = canShowSync && (Boolean(externalLinkToggleByKey[jobKey]) || (revAllowedExt && revExtLinked) || dcExtLinked);
                                    const dcDisabled = Boolean(isDcFieldLocked || dcExtLinked);
                                    const dcTitle = dcExtLinked
                                      ? "Synced with Google Sheet — click the sync icon to edit or remove"
                                      : getFieldLockTitle(isDcFieldLocked);
                                    const effectiveMatchToBills = jobDraft?.matchContractorToBills !== undefined
                                      ? Boolean(jobDraft.matchContractorToBills)
                                      : Boolean(job.matchContractorToBills || parentRow.matchContractorToBills);
                                    const isVarRet = Boolean(job.isVariableRetainerSeries || job.isVariableRetainer);
                                    const matchBilledContractorTarget = effectiveIsJobCosting
                                      ? computeMatchBilledContractorCostsTarget({
                                          isConfirmed,
                                          isRetainer,
                                          isVariableRetainer: isVarRet,
                                          isJobCostingStyle: true,
                                          contractorCosts: String(jcInfo?.contractorCostsVal ?? "").trim() !== ""
                                            ? (parseFloat(String(stripCurrency(jcInfo.contractorCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0)
                                            : (jcInfo?.jcTotals?.equivContractorCosts || 0),
                                          externalCosts: jcInfo?.jcTotals?.extCostsNum || 0,
                                          legacyPropSuccFeeAmt: 0,
                                          realAttachedBills: metrics.realCostsReceived,
                                          isContractorCostsBlank: String(jcInfo?.contractorCostsVal ?? "").trim() === "",
                                          isDisabled: isFieldLockedForJob(job, "contractorCosts", isCrmUnlocked),
                                        })
                                      : null;
                                    const matchBilledDirectTarget = !effectiveIsJobCosting
                                      ? computeMatchBilledDirectCostsTarget({
                                          isConfirmed,
                                          isRetainer,
                                          isVariableRetainer: isVarRet,
                                          isJobCostingStyle: false,
                                          directCosts: parseFloat(String(stripCurrency(directCostsVal) ?? "").replace(/[£$€,\s]/g, "")) || 0,
                                          realAttachedBills: metrics.realCostsReceived,
                                          isDirectCostsBlank: String(directCostsVal ?? "").trim() === "",
                                          isDisabled: dcDisabled,
                                        })
                                      : null;
                                    return effectiveIsJobCosting ? (
                                      <>
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                        <span
                                          title="Calculated from contractor costs, external costs, and any proposal success fee"
                                          style={{
                                            fontSize: "13px",
                                            fontWeight: "600",
                                            color: "#334155",
                                            fontVariantNumeric: "tabular-nums",
                                            padding: "4px 6px",
                                            display: "inline-block"
                                          }}
                                        >
                                          {jcInfo ? jcInfo.jcTotals.totalDcFormatted : (formatCurrency(effectiveDirectCostsForDisplay) || "£0.00")}
                                        </span>
                                      </div>
                                      {isConfirmed && !isRetainer && !isVarRet && (
                                        effectiveMatchToBills ? (
                                          <div style={{ marginTop: "3px" }}>
                                            <span
                                              title={`Contractor costs automatically match attached bills (${formatCurrency(metrics.realCostsReceived)})`}
                                              style={{
                                                fontSize: "10px",
                                                padding: "1px 6px",
                                                borderRadius: "6px",
                                                fontWeight: "600",
                                                background: "#eff6ff",
                                                color: "#1d4ed8",
                                                border: "1px solid #bfdbfe",
                                                display: "inline-block",
                                                whiteSpace: "nowrap",
                                              }}
                                            >
                                              Auto-matched
                                            </span>
                                          </div>
                                        ) : matchBilledContractorTarget ? (
                                          <div style={{ marginTop: "3px" }}>
                                            <button
                                              type="button"
                                              onClick={(e) => {
                                                e.stopPropagation();
                                                handleDraftFieldChange(
                                                  job,
                                                  "contractorCosts",
                                                  formatCurrency(matchBilledContractorTarget.targetContractorCosts)
                                                );
                                              }}
                                              title={`Set contractor costs to ${formatCurrency(matchBilledContractorTarget.targetContractorCosts)} so total direct costs match ${formatCurrency(matchBilledContractorTarget.realAttachedBills)} in attached bills`}
                                              style={{
                                                padding: "2px 6px",
                                                borderRadius: "5px",
                                                border: "1px solid #93c5fd",
                                                background: "#eff6ff",
                                                color: "#1d4ed8",
                                                fontSize: "10px",
                                                fontWeight: "600",
                                                cursor: "pointer",
                                                whiteSpace: "nowrap",
                                              }}
                                            >
                                              Match billed ({formatCurrency(matchBilledContractorTarget.targetContractorCosts)})
                                            </button>
                                          </div>
                                        ) : null
                                      )}
                                      </>
                                    ) : (
                                      <>
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                        <input
                                          type="text"
                                          data-grid-id="pma-jobs"
                                          data-grid-row={jobRowIdx}
                                          data-grid-col={4}
                                          value={directCostsVal}
                                          onChange={(e) => {
                                            if (dcDisabled) return;
                                            handleDraftFieldChange(job, "directCosts", e.target.value);
                                          }}
                                          onKeyDown={(e) => {
                                            if (!dcDisabled) handleFieldKeyDown(e, job, "directCosts", jobRowIdx);
                                          }}
                                          disabled={dcDisabled}
                                          readOnly={dcDisabled}
                                          placeholder="0.00"
                                          title={dcTitle}
                                          style={{
                                            flex: 1,
                                            width: "100%",
                                            padding: "4px 6px",
                                            borderRadius: "5px",
                                            border: isDirty && draftEdits[jobKey]?.directCosts !== undefined ? "1px solid #f59e0b" : "1px solid transparent",
                                            background: dcDisabled ? "#f8fafc" : "transparent",
                                            fontSize: "13px",
                                            color: dcDisabled ? "#64748b" : "#475569",
                                            cursor: dcDisabled ? "not-allowed" : "text",
                                            outline: "none",
                                            boxSizing: "border-box"
                                          }}
                                          onFocus={(e) => {
                                            if (dcDisabled) return;
                                            setFocusedCostJobKey(jobKey);
                                            e.target.style.background = "#ffffff";
                                            e.target.style.borderColor = "#3b82f6";
                                          }}
                                          onBlur={(e) => {
                                            if (dcDisabled) return;
                                            setFocusedCostJobKey((prev) => (prev === jobKey ? null : prev));
                                            e.target.style.background = "transparent";
                                            e.target.style.borderColor = isDirty && draftEdits[jobKey]?.directCosts !== undefined ? "#f59e0b" : "transparent";
                                            if (draftEdits[jobKey]?.directCosts !== undefined) {
                                              const fmt = formatCurrency(e.target.value);
                                              if (fmt && fmt !== draftEdits[jobKey].directCosts) {
                                                handleDraftFieldChange(job, "directCosts", fmt);
                                              }
                                            }
                                          }}
                                        />
                                        {showDcSync && (
                                          <button
                                            type="button"
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              setExtLinkModalTarget({
                                                jobKey,
                                                jobUuid: job.jobUuid || parentRow.jobUuid || null,
                                                tabName,
                                                rowNum: parentRow.rowNum || job.rowNum,
                                                jobLabel: `${clientVal || job.client || ""} — ${jobNameVal || job.jobName || ""}`,
                                                fieldType: "directCosts",
                                                currentLink: dcExtLink,
                                              });
                                            }}
                                            style={{ padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex" }}
                                            title={
                                              dcExtLinked
                                                ? (dcExtLink.lastStatus === "error"
                                                  ? `Google Sheet sync failed (${dcExtLink.sheetName}!${dcExtLink.cellRef}): ${dcExtLink.lastError}`
                                                  : `Synced with Google Sheet (${dcExtLink.sheetName}!${dcExtLink.cellRef}) — click to edit or remove`)
                                                : "Link direct costs to external Google Sheet"
                                            }
                                          >
                                            <ExternalSheetSyncIcon
                                              size={12}
                                              status={dcExtLinked ? (dcExtLink.lastStatus === "error" ? "error" : "ok") : "unlinked"}
                                            />
                                          </button>
                                        )}
                                      </div>
                                      {focusedCostJobKey === jobKey && matchBilledDirectTarget && (
                                        <div style={{ marginTop: "3px" }}>
                                          <button
                                            type="button"
                                            onMouseDown={(e) => e.preventDefault()}
                                            onClick={(e) => {
                                              e.stopPropagation();
                                              handleDraftFieldChange(job, "directCosts", formatCurrency(matchBilledDirectTarget.targetDirectCosts));
                                            }}
                                            title={`Set direct costs to match ${formatCurrency(matchBilledDirectTarget.realAttachedBills)} in attached bills`}
                                            style={{
                                              padding: "2px 6px",
                                              borderRadius: "5px",
                                              border: "1px solid #93c5fd",
                                              background: "#eff6ff",
                                              color: "#1d4ed8",
                                              fontSize: "10px",
                                              fontWeight: "600",
                                              cursor: "pointer",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            Match billed ({formatCurrency(matchBilledDirectTarget.targetDirectCosts)})
                                          </button>
                                        </div>
                                      )}
                                      </>
                                    );
                                  })()}
                                  {isConfirmed && metrics.directCosts > 0 && (
                                    metrics.costsLeftToReceive > 0 ? (
                                      <div style={{ marginTop: "3px" }}>
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            padding: "1px 6px",
                                            borderRadius: "6px",
                                            fontWeight: "600",
                                            background: "#fef3c7",
                                            color: "#92400e",
                                            border: "1px solid #fde68a",
                                            display: "inline-block",
                                            whiteSpace: "nowrap"
                                          }}
                                          title={
                                            isRetainer
                                              ? `Prior month unreceived costs: ${formatCurrency(metrics.costsLeftToReceive)} (${metrics.priorMonthsUnreceivedCount} prior month${metrics.priorMonthsUnreceivedCount === 1 ? "" : "s"} unreceived) · Real costs to date: ${formatCurrency(metrics.realCostsReceived)}`
                                              : `Costs budget: ${formatCurrency(metrics.directCosts)} · Real received: ${formatCurrency(metrics.realCostsReceived)} · Left to receive: ${formatCurrency(metrics.costsLeftToReceive)}${metrics.draftCosts > 0 ? ` · Excludes ${formatCurrency(metrics.draftCosts)} in draft costs` : ""}${metrics.placeholderCosts > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderCosts)} in gap placeholders` : ""}`
                                          }
                                        >
                                          Left to rec: {formatCurrency(metrics.costsLeftToReceive)}
                                        </span>
                                      </div>
                                    ) : (
                                      !isRetainer && (
                                        <div style={{ marginTop: "3px" }}>
                                          <span
                                            style={{
                                              fontSize: "10px",
                                              padding: "1px 6px",
                                              borderRadius: "6px",
                                              fontWeight: "600",
                                              background: "#dcfce7",
                                              color: "#166534",
                                              border: "1px solid #bbf7d0",
                                              display: "inline-block",
                                              whiteSpace: "nowrap"
                                            }}
                                            title={`Costs budget: ${formatCurrency(metrics.directCosts)} · 100% received (${formatCurrency(metrics.realCostsReceived)})`}
                                          >
                                            ✓ Received
                                          </span>
                                        </div>
                                      )
                                    )
                                  )}
                                </td>

                                {/* Start Date */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  <JobDateInput
                                    data-grid-id="pma-jobs"
                                    data-grid-row={jobRowIdx}
                                    data-grid-col={5}
                                    value={startDateVal}
                                    onChange={(val) => handleDraftFieldChange(job, "startDate", val)}
                                    onKeyDown={(e) => handleFieldKeyDown(e, job, "startDate", jobRowIdx)}
                                    isDirty={isDirty && draftEdits[jobKey]?.startDate !== undefined}
                                    disabled={isStartLocked}
                                    readOnly={isStartLocked}
                                    title={getFieldLockTitle(isStartLocked)}
                                    defaultBg={isStartLocked ? "#f8fafc" : "transparent"}
                                    style={isStartLocked ? { cursor: "not-allowed", color: "#64748b" } : undefined}
                                  />
                                </td>

                                {/* End Date */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }} onClick={(e) => e.stopPropagation()}>
                                  {isNoEndDateSentinel(endDateVal) ? (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                                      <div
                                        title={isEndLocked ? getFieldLockTitle(isEndLocked) : undefined}
                                        style={{
                                          padding: "3px 6px",
                                          borderRadius: "5px",
                                          border: isDirty && draftEdits[jobKey]?.endDate !== undefined ? "1px solid #f59e0b" : "1px solid #e2e8f0",
                                          background: "#f8fafc",
                                          fontSize: "12px",
                                          color: "#64748b",
                                          fontWeight: "500",
                                          whiteSpace: "nowrap",
                                          cursor: isEndLocked ? "not-allowed" : "default"
                                        }}
                                      >
                                        No end date
                                      </div>
                                      {isRetainer && (
                                        <label
                                          title={isEndLocked ? getFieldLockTitle(isEndLocked) : undefined}
                                          style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            color: isEndLocked ? "#94a3b8" : "#475569",
                                            cursor: isEndLocked ? "not-allowed" : "pointer",
                                            userSelect: "none"
                                          }}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={true}
                                            disabled={isEndLocked}
                                            onChange={(e) => {
                                              if (isEndLocked) return;
                                              if (!e.target.checked) {
                                                handleDraftFieldChange(job, "endDate", startDateVal || "");
                                              }
                                            }}
                                            style={{ margin: 0, cursor: isEndLocked ? "not-allowed" : "pointer" }}
                                          />
                                          No end date
                                        </label>
                                      )}
                                    </div>
                                  ) : (
                                    <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                                      <JobDateInput
                                        data-grid-id="pma-jobs"
                                        data-grid-row={jobRowIdx}
                                        data-grid-col={6}
                                        value={endDateVal}
                                        onChange={(val) => handleDraftFieldChange(job, "endDate", val)}
                                        onKeyDown={(e) => handleFieldKeyDown(e, job, "endDate", jobRowIdx)}
                                        isDirty={isDirty && draftEdits[jobKey]?.endDate !== undefined}
                                        disabled={isEndLocked}
                                        readOnly={isEndLocked}
                                        title={getFieldLockTitle(isEndLocked)}
                                        defaultBg={isEndLocked ? "#f8fafc" : "transparent"}
                                        style={isEndLocked ? { cursor: "not-allowed", color: "#64748b" } : undefined}
                                      />
                                      {isRetainer && (
                                        <label
                                          title={isEndLocked ? getFieldLockTitle(isEndLocked) : undefined}
                                          style={{
                                            display: "inline-flex",
                                            alignItems: "center",
                                            gap: "4px",
                                            fontSize: "10px",
                                            fontWeight: "600",
                                            color: isEndLocked ? "#94a3b8" : "#475569",
                                            cursor: isEndLocked ? "not-allowed" : "pointer",
                                            userSelect: "none"
                                          }}
                                        >
                                          <input
                                            type="checkbox"
                                            checked={false}
                                            disabled={isEndLocked}
                                            onChange={(e) => {
                                              if (isEndLocked) return;
                                              if (e.target.checked) {
                                                handleDraftFieldChange(job, "endDate", NO_END_DATE_SHEET_VALUE);
                                              }
                                            }}
                                            style={{ margin: 0, cursor: isEndLocked ? "not-allowed" : "pointer" }}
                                          />
                                          No end date
                                        </label>
                                      )}
                                    </div>
                                  )}
                                </td>

                                {/* Likelihood (%) */}
                                <td style={{ padding: "9px 10px", verticalAlign: "middle" }}>
                                  <input
                                    type="text"
                                    data-grid-id="pma-jobs"
                                    data-grid-row={jobRowIdx}
                                    data-grid-col={7}
                                    value={likelihoodVal !== undefined && likelihoodVal !== "" ? likelihoodVal : (isConfirmed ? "100%" : "")}
                                    onChange={(e) => handleDraftFieldChange(job, "likelihood", e.target.value)}
                                    onKeyDown={(e) => handleFieldKeyDown(e, job, "likelihood", jobRowIdx)}
                                    disabled={isLikLocked}
                                    readOnly={isLikLocked}
                                    placeholder={isConfirmed ? "100%" : "50%"}
                                    title={isLikLocked ? getFieldLockTitle(isLikLocked) : (getFieldLockTitle(isLikLocked) || (isConfirmed ? "Confirmed (100%). Change to <100% and save to unconfirm." : "Pipeline likelihood. Change to 100% and save to confirm."))}
                                    style={{
                                      width: "60px",
                                      padding: "3px 5px",
                                      borderRadius: "5px",
                                      border: isDirty && draftEdits[jobKey]?.likelihood !== undefined ? "1px solid #f59e0b" : "1px solid transparent",
                                      background: isLikLocked ? "#f8fafc" : (isConfirmed && (draftEdits[jobKey]?.likelihood === undefined || draftEdits[jobKey]?.likelihood === "100%") ? "#f0fdf4" : "transparent"),
                                      fontSize: "12px",
                                      fontWeight: "600",
                                      color: isLikLocked ? "#64748b" : (isConfirmed && (draftEdits[jobKey]?.likelihood === undefined || draftEdits[jobKey]?.likelihood === "100%") ? "#15803d" : "#0369a1"),
                                      cursor: isLikLocked ? "not-allowed" : "text",
                                      outline: "none"
                                    }}
                                    onFocus={(e) => {
                                      if (isLikLocked) return;
                                      e.target.style.background = "#ffffff";
                                      e.target.style.borderColor = "#3b82f6";
                                    }}
                                    onBlur={(e) => {
                                      if (isLikLocked) return;
                                      e.target.style.background = isConfirmed && (draftEdits[jobKey]?.likelihood === undefined || draftEdits[jobKey]?.likelihood === "100%") ? "#f0fdf4" : "transparent";
                                      e.target.style.borderColor = isDirty && draftEdits[jobKey]?.likelihood !== undefined ? "#f59e0b" : "transparent";
                                      if (draftEdits[jobKey]?.likelihood !== undefined) {
                                        const fmt = normalizeLikelihoodInput(e.target.value);
                                        if (fmt && fmt !== draftEdits[jobKey].likelihood) {
                                          handleDraftFieldChange(job, "likelihood", fmt);
                                        }
                                      }
                                    }}
                                  />
                                </td>

                                {/* Date added (Date confirmed for Confirmed, Date added for Pipeline) */}
                                <td
                                  title={addedBadgeInfo.tooltip}
                                  style={{
                                    padding: "9px 6px",
                                    verticalAlign: "middle",
                                    textAlign: "center",
                                    whiteSpace: "nowrap"
                                  }}
                                >
                                  <span
                                    style={{
                                      fontSize: "11px",
                                      fontStyle: "italic",
                                      color: dateConfVal ? "#64748b" : "#94a3b8"
                                    }}
                                  >
                                    {formatCompactDateDdMmmYy(dateConfVal)}
                                  </span>
                                </td>
                              </tr>

                              {isExpanded && <JobsViewExpandedRow ctx={{ auth, canOverrideCrm, commissionsSummary: commSummary, commissionsAgreementsCount: jobAgreements.length, deletingJobKeys, draftEdits, effectiveViewMode, externalLinkToggleByKey, externalSheetLinkingEnabled, filterType, handleAddNewExpensePlaceholder, handleAddNewInvoicePlaceholder, handleConfirmJob, handleDiscardChanges, handleDraftFieldChange, handleDuplicateJobClick, handleFieldKeyDown, handleMarkAlreadyConfirmed, handleQuickResolveCrmOverride, handleRelockCrmJob, handleRenewalJobClick, handleRequestUnlockCrmJob, handleSaveJob, handleUnconfirmJob, hasAccountingIntegration, invalidateClientJobCaches, isAdmin, isFieldLockedForJob, isSysAdmin, jobsClient, jobsTab, loadJobsData, markingAlreadyConfirmedKeys, openSlotNoteModal, outgoingsPullPendingRef, rechargedToggleByKey, resolvingOverrideCode, searchQuery, searchScope: "all", setAssignModalConfig, setCommissionsModalDeal, setDeletingJob, setDirectCostsEditSlot, setExtLinkModalTarget, setExternalLinkToggleByKey, setInvoicesEditSlot, setJobsEditSplit, setRechargedToggleByKey, setRetainersEditJob, setSelectedJobForDetail, setUnlinkingExtKeys, splitEnabled, unlinkingExtKeys }} row={{ crmDisplayName, dateConfVal, effectiveCommissionsEnabled: effectiveClientCommissionsEnabled, effectiveIsJobCosting, effectiveJobForDisplay, endDateVal, isConfirmed, isConfirming, isCrmUnlocked, isDirty, isExpanded, isJobFromCrm, isJobLocked, isRetainer, isSaving, jcInfo, job, jobDealTarget, jobKey, jobOverride, leadSrcVal, likelihoodVal, lockTooltip, lsOptions, metrics, parentRow, plOptions, prodLineVal, projectCodeVal, rechVal, tabName, unevenSplitVal, vatVal }} />}
                            </React.Fragment>
                          );
                        })}
                        {hasMoreVisibleJobs && (
                          <tr ref={loadMoreJobsSentinelRef}>
                            <td colSpan={12} style={{ padding: "14px 16px", textAlign: "center", background: "#f8fafc", borderTop: "1px solid #e2e8f0" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "10px", flexWrap: "wrap", justifyContent: "center" }}>
                                <span style={{ fontSize: "12.5px", color: "#64748b" }}>
                                  Showing {visibleJobs.length} of {isDesktopTopRevealEnabled ? (processedJobs.length - topReveal.visibleStartIdx) : processedJobs.length} jobs
                                </span>
                                <button
                                  type="button"
                                  onClick={() => setVisibleJobsCount((prev) => prev + 80)}
                                  style={{
                                    padding: "5px 12px",
                                    borderRadius: "6px",
                                    border: "1px solid #cbd5e1",
                                    background: "#ffffff",
                                    color: "#1e293b",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: "pointer"
                                  }}
                                >
                                  Show {Math.min(80, remainingAfterVisibleCount)} more
                                </button>
                                <button
                                  type="button"
                                  onClick={() => setVisibleJobsCount(processedJobs.length)}
                                  style={{
                                    padding: "5px 12px",
                                    borderRadius: "6px",
                                    border: "1px solid #cbd5e1",
                                    background: "#ffffff",
                                    color: "#2563eb",
                                    fontSize: "12px",
                                    fontWeight: "600",
                                    cursor: "pointer"
                                  }}
                                >
                                  Show all {processedJobs.length}
                                </button>
                              </div>
                            </td>
                          </tr>
                        )}
                      </tbody>
                    </table>
                  </div>

                  {/* Mobile Card List (<= 768px) */}
                  <div className="pma-jobs-mobile-cards">
                    {visibleJobs.map((job) => {
                      const jobKey = getJobKey(job);
                      const isExpanded = expandedJobIds.has(jobKey);
                      const isDirty = isJobDirty(jobKey);
                      const isSaving = savingJobKeys.has(jobKey);
                      const isConfirming = confirmingJobKeys.has(jobKey);
                      const recentlySaved = recentlySavedKeys.has(jobKey);

                      const parentRow = job.rows?.[0] || {};
                      const tabName = job.tabName || parentRow.tabName || "Confirmed";
                      const isConfirmed = tabName.toLowerCase() === "confirmed";
                      const isJobFromCrm = isCrmDeal(job, crmTool, crmDrives);
                      const crmDisplayName = getCrmDisplayName(crmTool);
                      const isCrmUnlocked = isJobCrmUnlocked(job);
                      const isJobLocked = Boolean(isReadOnlyUser || (isJobFromCrm && !isCrmUnlocked));
                      const jobProjectCodeNorm = normalizeOverrideProjectCode(job.projectCode || parentRow.projectCode || "");
                      const jobOverride = (isJobFromCrm && jobProjectCodeNorm && crmOverridesByCode?.[jobProjectCodeNorm]) || null;
                      const lockTooltip = isJobLocked
                        ? (isReadOnlyUser
                          ? "Read-only session"
                          : `Locked — syncing with ${crmDisplayName}${canOverrideCrm ? ". Click Unlock to edit." : ""}`)
                        : (isJobFromCrm && isCrmUnlocked
                          ? `Manual override active (${crmDisplayName}): preserved for 14 days unless changed in ${crmDisplayName}.`
                          : undefined);
                      const addedBadgeInfo = resolveJobAddedBadgeInfo(job, { isCrmDeal: isJobFromCrm, crmDisplayName });

                      const clientVal = getJobFieldValue(job, "client");
                      const jobNameVal = getJobFieldValue(job, "jobName");
                      const typeVal = getJobFieldValue(job, "projectRetainer") || "Project";
                      const isRetainer = String(typeVal).toLowerCase().includes("retainer");
                      const revVal = getJobFieldValue(job, "revenue");
                      const directCostsVal = getJobFieldValue(job, "directCosts");
                      const startDateVal = getJobFieldValue(job, "startDate");
                      const endDateVal = getJobFieldValue(job, "endDate");
                      const likelihoodVal = getJobFieldValue(job, "likelihood");

                      const dateConfVal = getJobFieldValue(job, "dateConf");
                      const leadSrcVal = getJobFieldValue(job, "leadSrc");
                      const prodLineVal = getJobFieldValue(job, "prodLine");
                      const vatVal = getJobFieldValue(job, "vat") || "Yes";
                      const projectCodeVal = getJobFieldValue(job, "projectCode");
                      const rechVal = isConfirmed ? getJobFieldValue(job, "rechargedExpenses") : "";
                      const unevenSplitVal = getJobFieldValue(job, "unevenSplit") || parentRow.unevenSplit || "";

                      const jobDraft = isDirty ? draftEdits[jobKey] : null;
                      const effectiveIsJobCosting = Boolean(job?.isJobCosting || parentRow?.isJobCosting || clientIsJobCosting);
                      const jcInfo = effectiveIsJobCosting
                        ? computeJobsViewJobCostingInfo(parentRow, jobDraft, revVal, standardChargeOutRate, contractorDayRate)
                        : null;
                      const effectiveDirectCostsForDisplay = jcInfo ? jcInfo.jcTotals.totalDcFormatted : directCostsVal;
                      const storedDcNum = parseFloat(String(stripCurrency(parentRow?.directCosts) ?? "").replace(/[£$€,\s]/g, "")) || 0;
                      const hasJcCostMismatch = Boolean(jcInfo && Math.abs(storedDcNum - jcInfo.jcTotals.totalDcNum) >= 0.01);
                      const hasFinancialDraft = Boolean(
                        jobDraft &&
                        (jobDraft.revenue !== undefined ||
                          jobDraft.directCosts !== undefined ||
                          jobDraft.endDate !== undefined ||
                          jobDraft.rechargedExpenses !== undefined ||
                          jobDraft.contractorCosts !== undefined ||
                          jobDraft.externalCosts !== undefined ||
                          jobDraft.matchContractorToBills !== undefined)
                      );
                      const shouldProjectRetainerPreview = Boolean(
                        isRetainer &&
                        isConfirmed &&
                        isDirty &&
                        jobDraft?.endDate !== undefined
                      );
                      const effectiveJobForDisplay = shouldProjectRetainerPreview
                        ? {
                          ...job,
                          rows: projectRetainerRowsForEndDate(
                            job,
                            endDateVal,
                            jobDraft?.revenue !== undefined ? revVal : undefined
                          ),
                        }
                        : job;
                      const metrics = (hasFinancialDraft || hasJcCostMismatch)
                        ? getJobFinancialMetrics(effectiveJobForDisplay, isRetainer, isConfirmed, revVal, effectiveDirectCostsForDisplay, noEndDateRetainerMonths, endDateVal, rechVal)
                        : getJobFinancialMetrics(effectiveJobForDisplay, isRetainer, isConfirmed, undefined, undefined, noEndDateRetainerMonths);
                      const plOptions = isExpanded ? Array.from(new Set([...(productLines || []), prodLineVal].filter(Boolean))).sort() : [];
                      const lsOptions = isExpanded ? Array.from(new Set([...(leadSources || []), leadSrcVal].filter(Boolean))).sort() : [];
                      const jobDealTarget = {
                        jobId: job.jobUuid || parentRow.jobUuid || null,
                        retainerSeriesId: job.retainerSeriesId || parentRow.retainerSeriesId || null,
                        tabType: isConfirmed ? "confirmed" : "pipeline",
                        isRetainer,
                        isVariableRetainer: Boolean(job.isVariableRetainerSeries || job.isVariableRetainer),
                        customerName: clientVal || job.client || "",
                        jobName: jobNameVal || job.jobName || "",
                        projectCode: projectCodeVal || job.projectCode || "",
                        feeRevenue: metrics.revenue,
                        rechargedExpenses: metrics.rechargedExpenses || 0,
                        directCosts: metrics.directCosts,
                        externalCosts: jcInfo ? jcInfo.jcTotals.extCostsNum : 0,
                        isJobCosting: effectiveIsJobCosting,
                        likelihoodPct: isConfirmed ? 1 : (parseLikelihoodValue(likelihoodVal) || 0) / 100,
                      };
                      const commSummary = getDealCommissionSummary(jobDealTarget);
                      const jobAgreements = getDealAgreements(jobDealTarget);
                      const hasSearch = Boolean(searchQuery.trim());
                      const showCoreHighlights = hasSearch;
                      const nestedMatchSummary = hasSearch
                        ? getJobNestedMatchSummary(job, searchQuery, {
                          maxItems: 2,
                          scope: "all",
                          clientText: clientVal,
                          jobNameText: jobNameVal
                        })
                        : null;
                      const isVarSeries = Boolean(job.isVariableRetainerSeries);
                      const extLinks = job.externalSheetLinks || parentRow.externalSheetLinks || null;
                      const revExtLinked = !isVarSeries && Boolean(extLinks?.revenue?.spreadsheetId);
                      const dcExtLinked = !isVarSeries && Boolean(extLinks?.directCosts?.spreadsheetId);
                      const formattedEndDate = isNoEndDateSentinel(endDateVal)
                        ? "No end date"
                        : formatJobEndDateDisplay(endDateVal) || "—";

                      return (
                        <div
                          key={`mobile-${jobKey}`}
                          style={{
                            background: isDirty ? "#fffbeb" : "#ffffff",
                            borderRadius: "10px",
                            border: isDirty ? "1px solid #f59e0b" : "1px solid #e2e8f0",
                            borderLeft: isDirty ? "4px solid #f59e0b" : "1px solid #e2e8f0",
                            boxShadow: "0 1px 3px rgba(0,0,0,0.04)",
                            overflow: "hidden"
                          }}
                        >
                          <div
                            onClick={(e) => {
                              const tag = e.target.tagName.toLowerCase();
                              if (tag === "input" || tag === "select" || tag === "textarea" || tag === "button" || e.target.closest("button")) {
                                return;
                              }
                              toggleJobExpanded(jobKey);
                            }}
                            style={{ padding: "14px", cursor: "pointer", display: "flex", flexDirection: "column", gap: "10px" }}
                          >
                            {/* Header row: badges + note + expand chevron */}
                            <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: "8px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    padding: "2px 8px",
                                    borderRadius: "12px",
                                    fontSize: "11px",
                                    fontWeight: "600",
                                    background: isConfirmed ? "#dcfce7" : "#e0f2fe",
                                    color: isConfirmed ? "#15803d" : "#0369a1",
                                    border: isConfirmed ? "1px solid #bbf7d0" : "1px solid #bae6fd"
                                  }}
                                >
                                  {isConfirmed ? "Confirmed" : "Pipeline"}
                                </span>
                                {job.isVariableRetainerSeries || job.isVariableRetainer ? (
                                  <span
                                    title="Variable retainer"
                                    style={{
                                      display: "inline-block",
                                      padding: "2px 8px",
                                      borderRadius: "12px",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      background: "#f0f9ff",
                                      color: "#0284c7",
                                      border: "1px solid #bae6fd",
                                      whiteSpace: "nowrap"
                                    }}
                                  >
                                    Retainer (var)
                                  </span>
                                ) : (
                                  <span
                                    style={{
                                      display: "inline-block",
                                      padding: "2px 8px",
                                      borderRadius: "12px",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      background: "#f1f5f9",
                                      color: "#475569",
                                      border: "1px solid #e2e8f0"
                                    }}
                                  >
                                    {typeVal}
                                  </span>
                                )}
                                {!isConfirmed && likelihoodVal && (
                                  <span
                                    style={{
                                      display: "inline-block",
                                      padding: "2px 7px",
                                      borderRadius: "12px",
                                      fontSize: "11px",
                                      fontWeight: "600",
                                      background: "#f8fafc",
                                      color: "#334155",
                                      border: "1px solid #e2e8f0"
                                    }}
                                  >
                                    {formatLikelihood(likelihoodVal) || likelihoodVal}
                                  </span>
                                )}
                                {isJobFromCrm && <CrmSyncBadge crmDisplayName={crmDisplayName} />}
                                {(revExtLinked || dcExtLinked) && (
                                  <span
                                    title="Synced with Google Sheet"
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      padding: "2px 5px",
                                      borderRadius: "999px",
                                      background: "#f0f9ff",
                                      border: "1px solid #bae6fd"
                                    }}
                                  >
                                    <ExternalSheetSyncIcon size={11} status="ok" />
                                  </span>
                                )}
                                {jobOverride?.hasActiveOverride && (
                                  <span
                                    title={
                                      jobOverride.conflictState
                                        ? `CRM sync conflict: ${jobOverride.conflictReason || "Review required"}`
                                        : (jobOverride.stale ? "Manual override active for over 14 days" : `Manual override active (${crmDisplayName})`)
                                    }
                                    style={{
                                      display: "inline-block",
                                      padding: "1px 6px",
                                      borderRadius: "10px",
                                      fontSize: "9.5px",
                                      fontWeight: "700",
                                      background: jobOverride.conflictState ? "#fef2f2" : (jobOverride.stale ? "#fff7ed" : "#fefce8"),
                                      color: jobOverride.conflictState ? "#b91c1c" : (jobOverride.stale ? "#c2410c" : "#a16207"),
                                      border: jobOverride.conflictState ? "1px solid #fecaca" : (jobOverride.stale ? "1px solid #fed7aa" : "1px solid #fde68a"),
                                      whiteSpace: "nowrap"
                                    }}
                                  >
                                    {jobOverride.conflictState ? "Sync conflict" : (jobOverride.stale ? "Override stale" : "Overridden")}
                                  </span>
                                )}
                                {isJobFromCrm && canOverrideCrm && !isReadOnlyUser && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      if (isCrmUnlocked) {
                                        handleRelockCrmJob(job);
                                      } else {
                                        handleRequestUnlockCrmJob(job);
                                      }
                                    }}
                                    title={
                                      isCrmUnlocked
                                        ? `Manual override active for this ${crmDisplayName} deal. Click to re-lock.`
                                        : `Unlock this ${crmDisplayName} deal for manual override editing`
                                    }
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      gap: "3px",
                                      padding: "2px 7px",
                                      borderRadius: "12px",
                                      fontSize: "10px",
                                      fontWeight: "700",
                                      cursor: "pointer",
                                      background: isCrmUnlocked ? "#fef3c7" : "#f1f5f9",
                                      color: isCrmUnlocked ? "#92400e" : "#475569",
                                      border: isCrmUnlocked ? "1px solid #f59e0b" : "1px solid #cbd5e1"
                                    }}
                                  >
                                    {isCrmUnlocked ? "Unlocked" : "Unlock"}
                                  </button>
                                )}
                                {addedBadgeInfo.isNew && (
                                  <div
                                    title={addedBadgeInfo.tooltip}
                                    style={{ display: "inline-flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}
                                  >
                                    <span
                                      style={{
                                        display: "inline-block",
                                        padding: "2px 6px",
                                        borderRadius: "8px",
                                        fontSize: "10px",
                                        fontWeight: "700",
                                        background: "#eef2ff",
                                        color: "#4338ca",
                                        border: "1px solid #c7d2fe"
                                      }}
                                    >
                                      New
                                    </span>
                                    {addedBadgeInfo.sourceLabel && (
                                      <span style={{ fontSize: "10px", color: "#64748b", fontWeight: "500", whiteSpace: "nowrap" }}>
                                        {addedBadgeInfo.sourceLabel}
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
                                <NoteIndicatorButton
                                  note={job.note || parentRow.note || ""}
                                  onClick={() => openJobNoteModal(job)}
                                  title={job.note || parentRow.note ? `Job note: ${job.note || parentRow.note}` : "Add note to job"}
                                />
                                <button
                                  type="button"
                                  onClick={() => toggleJobExpanded(jobKey)}
                                  aria-label={isExpanded ? "Collapse job details" : "Expand job details"}
                                  style={{
                                    border: "1px solid #e2e8f0",
                                    background: "#f8fafc",
                                    borderRadius: "6px",
                                    width: "30px",
                                    height: "30px",
                                    display: "inline-flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    color: "#475569",
                                    cursor: "pointer"
                                  }}
                                >
                                  <span style={{ display: "inline-block", transform: isExpanded ? "rotate(90deg)" : "rotate(0deg)", transition: "transform 0.15s ease", fontSize: "11px" }}>▶</span>
                                </button>
                              </div>
                            </div>

                            {/* Client & Job Name */}
                            <div>
                              <div style={{ fontSize: "12px", fontWeight: "700", color: "#475569", marginBottom: "2px" }}>
                                <HighlightText text={clientVal || "Unnamed client"} query={showCoreHighlights ? searchQuery : ""} />
                              </div>
                              <div style={{ fontSize: "15px", fontWeight: "700", color: "#0f172a", lineHeight: "1.3", wordBreak: "break-word" }}>
                                <HighlightText text={jobNameVal || "Untitled job"} query={showCoreHighlights ? searchQuery : ""} />
                              </div>
                              {nestedMatchSummary && nestedMatchSummary.totalCount > 0 && (
                                <div style={{ display: "flex", flexWrap: "wrap", gap: "4px", marginTop: "6px" }}>
                                  {nestedMatchSummary.collapseToSummary ? (
                                    <>
                                      {nestedMatchSummary.countsBySection.expenses > 0 && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            expandAndFocusJobSection(jobKey, "expenses");
                                          }}
                                          style={{
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            color: "#854d0e",
                                            background: "#fefce8",
                                            border: "1px solid #fde68a",
                                            padding: "1px 7px",
                                            borderRadius: "999px",
                                            cursor: "pointer",
                                          }}
                                        >
                                          {nestedMatchSummary.countsBySection.expenses} matching direct {nestedMatchSummary.countsBySection.expenses === 1 ? "cost" : "costs"}
                                        </button>
                                      )}
                                      {nestedMatchSummary.countsBySection.invoices > 0 && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            expandAndFocusJobSection(jobKey, "invoices");
                                          }}
                                          style={{
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            color: "#854d0e",
                                            background: "#fefce8",
                                            border: "1px solid #fde68a",
                                            padding: "1px 7px",
                                            borderRadius: "999px",
                                            cursor: "pointer",
                                          }}
                                        >
                                          {nestedMatchSummary.countsBySection.invoices} matching {nestedMatchSummary.countsBySection.invoices === 1 ? "invoice" : "invoices"}
                                        </button>
                                      )}
                                      {nestedMatchSummary.countsBySection.details > 0 && (
                                        <button
                                          type="button"
                                          onClick={(e) => {
                                            e.stopPropagation();
                                            expandAndFocusJobSection(jobKey, "details");
                                          }}
                                          style={{
                                            fontSize: "11px",
                                            fontWeight: "600",
                                            color: "#854d0e",
                                            background: "#fefce8",
                                            border: "1px solid #fde68a",
                                            padding: "1px 7px",
                                            borderRadius: "999px",
                                            cursor: "pointer",
                                          }}
                                        >
                                          {nestedMatchSummary.countsBySection.details} matching {nestedMatchSummary.countsBySection.details === 1 ? "detail" : "details"}
                                        </button>
                                      )}
                                    </>
                                  ) : (
                                    nestedMatchSummary.items.map((m, i) => (
                                      <button
                                        key={i}
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          expandAndFocusJobSection(jobKey, m.section);
                                        }}
                                        title={m.title}
                                        style={{
                                          fontSize: "11px",
                                          background: "#fefce8",
                                          border: "1px solid #fde68a",
                                          color: "#713f12",
                                          padding: "2px 7px",
                                          borderRadius: "5px",
                                          cursor: "pointer",
                                          textAlign: "left",
                                        }}
                                      >
                                        <span style={{ fontSize: "10px", color: "#a16207", fontWeight: "700", marginRight: "4px" }}>{m.label}:</span>
                                        <HighlightText text={m.snippet} query={searchQuery} />
                                      </button>
                                    ))
                                  )}
                                </div>
                              )}
                            </div>

                            {/* 2x2 Key Metrics Grid */}
                            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "8px", padding: "10px 12px" }}>
                              <div>
                                <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Revenue</div>
                                <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                  {isRetainer ? (formatCurrency(revVal) || "£0.00") : formatCurrency(metrics.revenue)}{isRetainer ? <span style={{ fontWeight: "500", color: "#64748b", fontSize: "11px" }}>/mo</span> : null}
                                </div>
                                {isConfirmed && metrics.rechargedExpenses > 0 && (
                                  <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#0369a1", marginTop: "2px" }}>
                                    + {formatCurrency(metrics.rechargedExpenses)} recharged
                                  </div>
                                )}
                                {isConfirmed && (metrics.revenue > 0 || metrics.rechargedExpenses > 0) && (
                                  metrics.leftToInvoice > 0 ? (
                                    <div style={{ marginTop: "3px" }}>
                                      <span
                                        style={{
                                          fontSize: "10px",
                                          padding: "1px 6px",
                                          borderRadius: "6px",
                                          fontWeight: "600",
                                          background: "#fef3c7",
                                          color: "#92400e",
                                          border: "1px solid #fde68a",
                                          display: "inline-block",
                                          whiteSpace: "nowrap"
                                        }}
                                        title={
                                          isRetainer
                                            ? `Prior month unbilled revenue: ${formatCurrency(metrics.leftToInvoice)} (${metrics.priorMonthsUninvoicedCount} prior month${metrics.priorMonthsUninvoicedCount === 1 ? "" : "s"} uninvoiced) · Real invoiced to date: ${formatCurrency(metrics.realInvoiced)}`
                                            : `${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · Real invoiced: ${formatCurrency(metrics.realInvoiced)} · Left to invoice: ${formatCurrency(metrics.leftToInvoice)}${metrics.draftInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.draftInvoiced)} in draft invoices` : ""}${metrics.placeholderInvoiced > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderInvoiced)} in gap placeholders` : ""}`
                                        }
                                      >
                                        To inv: {formatCurrency(metrics.leftToInvoice)}
                                      </span>
                                    </div>
                                  ) : (
                                    !isRetainer && (
                                      <div style={{ marginTop: "3px" }}>
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            padding: "1px 6px",
                                            borderRadius: "6px",
                                            fontWeight: "600",
                                            background: "#dcfce7",
                                            color: "#166534",
                                            border: "1px solid #bbf7d0",
                                            display: "inline-block",
                                            whiteSpace: "nowrap"
                                          }}
                                          title={`${metrics.rechargedExpenses > 0 ? `Fee revenue: ${formatCurrency(metrics.revenue)} · Recharged expenses: ${formatCurrency(metrics.rechargedExpenses)} · Total billable: ${formatCurrency(metrics.totalBillable)}` : `Total revenue: ${formatCurrency(metrics.revenue)}`} · Real invoiced: ${formatCurrency(metrics.realInvoiced)}`}
                                        >
                                          ✓ Invoiced
                                        </span>
                                      </div>
                                    )
                                  )
                                )}
                                {(() => {
                                  const commAmt = Number(commSummary?.totalUnweightedCommission) || 0;
                                  const hasComm = Boolean(commSummary && (commSummary.agreementCount > 0 || commAmt > 0));
                                  const canOpenComm = Boolean(jobDealTarget.jobId || jobDealTarget.retainerSeriesId);
                                  if (!hasComm) return null;
                                  return (
                                    <div style={{ marginTop: "3px" }} onClick={(e) => e.stopPropagation()}>
                                      <button
                                        type="button"
                                        disabled={!canOpenComm}
                                        onClick={() => {
                                          if (canOpenComm) setCommissionsModalDeal(jobDealTarget);
                                        }}
                                        title="View or manage job commissions"
                                        style={{
                                          padding: "1px 6px",
                                          borderRadius: "6px",
                                          border: "1px solid #c7d2fe",
                                          background: "#eef2ff",
                                          color: "#3730a3",
                                          fontSize: "10.5px",
                                          fontWeight: 600,
                                          cursor: canOpenComm ? "pointer" : "default",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        Comm: {formatCurrency(commAmt)}
                                      </button>
                                    </div>
                                  );
                                })()}
                              </div>
                              <div>
                                <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>
                                  {effectiveIsJobCosting ? "Total direct costs" : "Direct costs"}
                                </div>
                                <div style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                                  {isRetainer ? (formatCurrency(effectiveDirectCostsForDisplay) || "£0.00") : formatCurrency(metrics.directCosts)}{isRetainer ? <span style={{ fontWeight: "500", color: "#64748b", fontSize: "11px" }}>/mo</span> : null}
                                </div>
                                {isConfirmed && metrics.directCosts > 0 && (
                                  metrics.costsLeftToReceive > 0 ? (
                                    <div style={{ marginTop: "3px" }}>
                                      <span
                                        style={{
                                          fontSize: "10px",
                                          padding: "1px 6px",
                                          borderRadius: "6px",
                                          fontWeight: "600",
                                          background: "#fef3c7",
                                          color: "#92400e",
                                          border: "1px solid #fde68a",
                                          display: "inline-block",
                                          whiteSpace: "nowrap"
                                        }}
                                        title={
                                          isRetainer
                                            ? `Prior month unreceived costs: ${formatCurrency(metrics.costsLeftToReceive)} (${metrics.priorMonthsUnreceivedCount} prior month${metrics.priorMonthsUnreceivedCount === 1 ? "" : "s"} unreceived) · Real costs to date: ${formatCurrency(metrics.realCostsReceived)}`
                                            : `Costs budget: ${formatCurrency(metrics.directCosts)} · Real received: ${formatCurrency(metrics.realCostsReceived)} · Left to receive: ${formatCurrency(metrics.costsLeftToReceive)}${metrics.draftCosts > 0 ? ` · Excludes ${formatCurrency(metrics.draftCosts)} in draft costs` : ""}${metrics.placeholderCosts > 0 ? ` · Excludes ${formatCurrency(metrics.placeholderCosts)} in gap placeholders` : ""}`
                                        }
                                      >
                                        Left to rec: {formatCurrency(metrics.costsLeftToReceive)}
                                      </span>
                                    </div>
                                  ) : (
                                    !isRetainer && (
                                      <div style={{ marginTop: "3px" }}>
                                        <span
                                          style={{
                                            fontSize: "10px",
                                            padding: "1px 6px",
                                            borderRadius: "6px",
                                            fontWeight: "600",
                                            background: "#dcfce7",
                                            color: "#166534",
                                            border: "1px solid #bbf7d0",
                                            display: "inline-block",
                                            whiteSpace: "nowrap"
                                          }}
                                          title={`Costs budget: ${formatCurrency(metrics.directCosts)} · 100% received (${formatCurrency(metrics.realCostsReceived)})`}
                                        >
                                          ✓ Received
                                        </span>
                                      </div>
                                    )
                                  )
                                )}
                              </div>
                              <div>
                                <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Dates</div>
                                <div style={{ fontSize: "12px", fontWeight: "500", color: "#334155" }}>
                                  {startDateVal || "—"} → {formattedEndDate}
                                </div>
                              </div>
                              <div title={addedBadgeInfo.tooltip}>
                                <div style={{ fontSize: "10.5px", fontWeight: "600", color: "#64748b", marginBottom: "2px" }}>Date added</div>
                                <div style={{ fontSize: "12px", fontWeight: "500", color: "#334155" }}>
                                  {formatCompactDateDdMmmYy(dateConfVal) || "—"}
                                </div>
                              </div>
                            </div>

                            {/* Footer actions */}
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                {isDirty && (
                                  <>
                                    <button
                                      type="button"
                                      onClick={() => handleSaveJob(job)}
                                      disabled={isSaving || isConfirming}
                                      style={{
                                        padding: "6px 12px",
                                        borderRadius: "6px",
                                        border: "none",
                                        background: "#16a34a",
                                        color: "#ffffff",
                                        fontSize: "12px",
                                        fontWeight: "600",
                                        cursor: isSaving || isConfirming ? "not-allowed" : "pointer",
                                        display: "inline-flex",
                                        alignItems: "center",
                                        gap: "4px"
                                      }}
                                    >
                                      {(isSaving || isConfirming) && <Spinner size={11} color="#ffffff" />}
                                      Save
                                    </button>
                                    <button
                                      type="button"
                                      onClick={() => handleDiscardChanges(job)}
                                      disabled={isSaving || isConfirming}
                                      style={{
                                        padding: "6px 10px",
                                        borderRadius: "6px",
                                        border: "1px solid #cbd5e1",
                                        background: "#ffffff",
                                        color: "#475569",
                                        fontSize: "12px",
                                        fontWeight: "600",
                                        cursor: isSaving || isConfirming ? "not-allowed" : "pointer"
                                      }}
                                    >
                                      Discard
                                    </button>
                                  </>
                                )}
                                {!isDirty && recentlySaved && (
                                  <span style={{ fontSize: "11.5px", fontWeight: "600", color: "#16a34a", background: "#f0fdf4", padding: "3px 8px", borderRadius: "8px" }}>
                                    Saved
                                  </span>
                                )}
                              </div>
                              <button
                                type="button"
                                onClick={() => {
                                  if (job.isVariableRetainerSeries) {
                                    setRetainersEditJob({
                                      ...job,
                                      rows: job.varSeriesMonths || [],
                                    });
                                    return;
                                  }
                                  setSelectedJobForDetail(
                                    buildJobDetailModalTarget(job, jobsClient, {
                                      tabName,
                                      crmTool,
                                      crmDrives,
                                      hasAccountingIntegration,
                                      splitEnabled,
                                    })
                                  );
                                }}
                                style={{
                                  padding: "7px 12px",
                                  borderRadius: "7px",
                                  border: "1px solid #bfdbfe",
                                  background: "#eff6ff",
                                  color: "#1d4ed8",
                                  fontSize: "12.5px",
                                  fontWeight: "600",
                                  cursor: "pointer"
                                }}
                              >
                                Open &amp; edit
                              </button>
                            </div>
                          </div>

                          {isExpanded && (
                            <div style={{ borderTop: "1px solid #e2e8f0", background: "#f8fafc" }}>
                              <table style={{ width: "100%", borderCollapse: "collapse", tableLayout: "fixed" }}>
                                <tbody>
                                  <JobsViewExpandedRow ctx={{ auth, canOverrideCrm, commissionsSummary: commSummary, commissionsAgreementsCount: jobAgreements.length, deletingJobKeys, draftEdits, effectiveViewMode, externalLinkToggleByKey, externalSheetLinkingEnabled, filterType, handleAddNewExpensePlaceholder, handleAddNewInvoicePlaceholder, handleConfirmJob, handleDiscardChanges, handleDraftFieldChange, handleDuplicateJobClick, handleFieldKeyDown, handleMarkAlreadyConfirmed, handleQuickResolveCrmOverride, handleRelockCrmJob, handleRenewalJobClick, handleRequestUnlockCrmJob, handleSaveJob, handleUnconfirmJob, hasAccountingIntegration, invalidateClientJobCaches, isAdmin, isFieldLockedForJob, isSysAdmin, jobsClient, jobsTab, loadJobsData, markingAlreadyConfirmedKeys, openSlotNoteModal, outgoingsPullPendingRef, rechargedToggleByKey, resolvingOverrideCode, searchQuery, searchScope: "all", setAssignModalConfig, setCommissionsModalDeal, setDeletingJob, setDirectCostsEditSlot, setExtLinkModalTarget, setExternalLinkToggleByKey, setInvoicesEditSlot, setJobsEditSplit, setRechargedToggleByKey, setRetainersEditJob, setSelectedJobForDetail, setUnlinkingExtKeys, splitEnabled, unlinkingExtKeys }} row={{ crmDisplayName, dateConfVal, effectiveCommissionsEnabled: effectiveClientCommissionsEnabled, effectiveIsJobCosting, effectiveJobForDisplay, endDateVal, isConfirmed, isConfirming, isCrmUnlocked, isDirty, isExpanded, isJobFromCrm, isJobLocked, isRetainer, isSaving, jcInfo, job, jobDealTarget, jobKey, jobOverride, leadSrcVal, likelihoodVal, lockTooltip, lsOptions, metrics, parentRow, plOptions, prodLineVal, projectCodeVal, rechVal, tabName, unevenSplitVal, vatVal }} />
                                </tbody>
                              </table>
                            </div>
                          )}
                        </div>
                      );
                    })}
                    {hasMoreVisibleJobs && (
                      <div style={{ padding: "14px 16px", textAlign: "center", background: "#f8fafc", borderRadius: "10px", border: "1px solid #e2e8f0" }}>
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "10px", flexWrap: "wrap", justifyContent: "center" }}>
                          <span style={{ fontSize: "12.5px", color: "#64748b" }}>
                            Showing {visibleJobs.length} of {processedJobs.length} jobs
                          </span>
                          <button
                            type="button"
                            onClick={() => setVisibleJobsCount((prev) => prev + 80)}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#1e293b",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            Show {Math.min(80, processedJobs.length - visibleJobs.length)} more
                          </button>
                          <button
                            type="button"
                            onClick={() => setVisibleJobsCount(processedJobs.length)}
                            style={{
                              padding: "6px 12px",
                              borderRadius: "6px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#2563eb",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer"
                            }}
                          >
                            Show all {processedJobs.length}
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                  </>
                )}
              </div>
            )}
          </>
        )}
      </div>

      <JobsViewBottomModals ctx={{ assignModalConfig, confirmingJobKeys, convertVarRetainerTarget, effectiveViewMode, extLinkModalTarget, formulaOverridePrompt, handlePullJobsFromSheet, invalidateClientJobCaches, isAdmin, isSysAdmin, jobsClient, jobsTab, loadJobsData, outgoingsPullPendingRef, pullingFromSheet, reloadCommissions, retainersEditJob, savingJobKeys, selectedJobForDetail, setAssignModalConfig, setCommissionsData, setConvertVarRetainerTarget, setDraftEdits, setExtLinkModalTarget, setFormulaOverridePrompt, setRetainersEditJob, setSelectedJobForDetail, setShowPullFromSheetConfirm, showPullFromSheetConfirm }} />
      <JobCommissionsModal
        key={jobsClientKey || "none"}
        isOpen={Boolean(commissionsModalDeal)}
        onClose={() => setCommissionsModalDeal(null)}
        surface="pma"
        clientId={jobsClient?.clientId || ""}
        clientName={jobsClient?.clientName || ""}
        deal={commissionsModalDeal}
        commissionsData={commissionsData}
        currencySymbol="£"
        thousandsSeparator=","
        isReadOnly={Boolean(auth?.user?.isReadOnly)}
        isSysAdmin={isSysAdmin}
        onSaved={(savedPayload) => {
          if (typeof setCommissionsData === "function" && Array.isArray(savedPayload?.agreements)) {
            setCommissionsData(savedPayload);
          } else {
            reloadCommissions({ silent: true });
          }
          if (jobsClient?.clientId && typeof invalidateCachedClientData === "function") {
            invalidateCachedClientData(jobsClient.clientId, COMMISSION_DOWNSTREAM_CACHE_TYPES);
          }
        }}
      />
      <style>{`
        .pma-jobs-mobile-cards {
          display: none;
          flex-direction: column;
          gap: 12px;
        }
        .jobs-expanded-subgrid > *,
        .jobs-expanded-addl-grid > * {
          min-width: 0;
        }
        @media (min-width: 769px) {
          .pma-jobs-mobile-scope-bar {
            display: none !important;
          }
        }
        @keyframes jobsTopRevealRowFlash {
          0% {
            background-color: #dbeafe;
          }
          100% {
            background-color: transparent;
          }
        }
        @keyframes jobsTopRevealRowSlide {
          0% {
            opacity: 0;
            transform: translateY(-6px);
          }
          100% {
            opacity: 1;
            transform: translateY(0);
          }
        }
        tr.jobs-top-reveal-fresh > td {
          animation: jobsTopRevealRowFlash 1.5s ease-out forwards, jobsTopRevealRowSlide 0.22s ease-out;
        }
        tr.jobs-top-reveal-fresh > td:first-child {
          box-shadow: inset 3px 0 0 #2563eb;
        }
        @media (prefers-reduced-motion: reduce) {
          tr.jobs-top-reveal-fresh > td {
            animation: jobsTopRevealRowFlash 1.5s ease-out forwards;
          }
        }
        @media (max-width: 1100px) {
          .jobs-expanded-subgrid {
            grid-template-columns: 1fr !important;
          }
        }
        @media (max-width: 768px) {
          .pma-jobs-desktop-table {
            display: none !important;
          }
          .pma-jobs-mobile-cards {
            display: flex !important;
          }
          .pma-jobs-header-card {
            padding: 12px 14px !important;
            gap: 12px !important;
            margin-bottom: 14px !important;
          }
          .pma-jobs-filter-bar {
            padding: 12px !important;
          }
          .pma-jobs-pill-scroll {
            max-width: 100%;
            overflow-x: auto;
            -webkit-overflow-scrolling: touch;
          }
          .pma-jobs-scope-wrap {
            width: 100%;
          }
          .pma-jobs-search-input {
            padding-right: 40px !important;
          }
          .jobs-expanded-panel-inner {
            padding: 12px !important;
          }
          .jobs-expanded-addl-grid {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </>
  );
}