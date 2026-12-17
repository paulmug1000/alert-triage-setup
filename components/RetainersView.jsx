import React, { useState, useEffect, useRef, useMemo, useCallback } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { PmaRetainersTableSkeleton } from "./Skeleton";
import RetainersEditModal from "./RetainersEditModal";
import CreateRetainerModal from "./CreateRetainerModal";
import RetainerChangeSendDatesModal from "./RetainerChangeSendDatesModal";
import InvoicesEditModal from "./InvoicesEditModal";
import DirectCostsEditModal from "./DirectCostsEditModal";
import AssignAccountingItemsModal from "./AssignAccountingItemsModal";
import JobDetailModal from "./JobDetailModal";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import EditClientSelector from "./EditClientSelector";
import RetainerExpandedPanel from "./RetainerExpandedPanel";
import JobCommissionsModal from "./JobCommissionsModal";
import { useClientCommissions, COMMISSION_DOWNSTREAM_CACHE_TYPES } from "../hooks/useClientCommissions";
import PulseNoteTrigger from "./portal/PulseNoteTrigger";
import { PulseNotesProvider, usePulseNotes } from "../contexts/PulseNotesContext";
import { useRetainers } from "../hooks/useRetainers";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import {
  formatJobEndDateDisplay,
  stripCurrency,
  generateRenewalJobName,
  calculateRenewalDates,
  getTodayLocalIsoDate,
  sanitizeSpreadsheetTerms,
} from "../utils/helpers";
import { buildJobNoteKey, buildJobNoteLabel } from "../utils/pulseNotesKeys";
import {
  getRetainerKey,
  parseRetainerDate,
  formatRetainerDate,
  formatRetainerMoney,
  parseRetainerMoneyNumber,
  detectRetainerCadence,
  evaluateRetainerStatus,
  computeRetainerBillingHealth,
  matchRetainerRenewals,
  buildRetainersCsv,
} from "../utils/retainersHelpers";

const FILTER_OPTIONS = [
  { id: "all_active", label: "All active" },
  { id: "fixed", label: "Fixed" },
  { id: "variable", label: "Variable" },
  { id: "no_end_date", label: "No end date" },
  { id: "ending_soon", label: "Ending soon" },
  { id: "needs_attention", label: "Needs attention" },
  { id: "no_renewal", label: "No renewal" },
  { id: "completed", label: "Completed" },
];

const RENEWAL_SORT_RANK = {
  missing: 0,
  in_pipeline: 1,
  confirmed_renewal: 2,
  ongoing: 3,
};

function SortGlyph({ active, dir }) {
  if (!active) {
    return (
      <span style={{ opacity: 0.45, marginLeft: "4px", fontSize: "10px" }} aria-hidden="true">
        ↕
      </span>
    );
  }
  return (
    <span style={{ marginLeft: "4px", fontSize: "10px" }} aria-hidden="true">
      {dir === "asc" ? "▲" : "▼"}
    </span>
  );
}

function RetainersViewContent({
  allOutgoingsClients,
  styles,
  isSysAdmin,
  isReadOnly,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  retainersClient,
  setRetainersClient,
  retainersJobs,
  setRetainersJobs,
  retainersMeta,
  setRetainersMeta,
  retainersJobsLoading,
  setRetainersJobsLoading,
  loadRetainersJobs,
}) {
  const { invalidateCachedClientData } = useAppGlobals();
  const { openNotes, openAllNotes, getEntitySummary, getParentSummary } = usePulseNotes();

  const [showCreateRetainerModal, setShowCreateRetainerModal] = useState(false);
  const [retainersEditJob, setRetainersEditJob] = useState(null);
  const [invoicesEditSlot, setInvoicesEditSlot] = useState(null);
  const [directCostsEditSlot, setDirectCostsEditSlot] = useState(null);
  const [changeSendDatesTarget, setChangeSendDatesTarget] = useState(null);
  const [assignModalConfig, setAssignModalConfig] = useState(null);
  const [selectedJobForDetail, setSelectedJobForDetail] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [savingVarMonthRow, setSavingVarMonthRow] = useState(null);

  const [expandedRetainerJobs, setExpandedRetainerJobs] = useState(() => new Set());
  const [searchQuery, setSearchQuery] = useState("");
  const [activeFilter, setActiveFilter] = useState("all_active");
  const [sortBy, setSortBy] = useState("client_asc");

  const [addingRenewalKey, setAddingRenewalKey] = useState(null);
  const [bannerState, setBannerState] = useState(null); // { type: "success"|"error", message, newPipelineJob? }
  const [commissionsModalDeal, setCommissionsModalDeal] = useState(null);

  const {
    data: commissionsData,
    setData: setCommissionsData,
    reload: reloadCommissions,
    getDealCommissionSummary,
    getDealAgreements,
  } = useClientCommissions({
    clientId: retainersClient?.clientId || "",
    clientName: retainersClient?.clientName || "",
    surface: "pma",
    enabled: Boolean(retainersClient?.clientId),
  });

  const buildRetainerDealTarget = (jobObj) => {
    const firstR = jobObj?.rows?.[0] || {};
    const revN = parseRetainerMoneyNumber(jobObj?.isVariableRetainer ? jobObj?.baseRevenue ?? jobObj?.revenue : jobObj?.revenue);
    const dcN = parseRetainerMoneyNumber(jobObj?.isVariableRetainer ? jobObj?.baseDirectCosts ?? jobObj?.directCosts : (jobObj?.directCosts ?? firstR.directCosts));
    return {
      jobId: jobObj?.jobUuid || firstR.jobUuid || null,
      retainerSeriesId: jobObj?.retainerSeriesId || null,
      tabType: "confirmed",
      isRetainer: true,
      isVariableRetainer: Boolean(jobObj?.isVariableRetainer),
      customerName: jobObj?.client || "",
      jobName: jobObj?.isVariableRetainer ? jobObj?.jobName : (firstR.jobName || jobObj?.jobName || ""),
      projectCode: jobObj?.projectCode || "",
      feeRevenue: revN,
      rechargedExpenses: 0,
      directCosts: dcN,
      likelihoodPct: 1,
    };
  };

  const currencySymbol = retainersMeta?.currencySymbol || "£";
  const thousandsSeparator = retainersMeta?.thousandsSeparator || ",";
  const hasAccountingIntegration = Boolean(retainersMeta?.hasAccountingIntegration);
  const defaultVat = retainersMeta?.defaultVat || "Yes";

  const fmtErr = useCallback(
    (msg) => (isSysAdmin ? String(msg || "An error occurred.") : sanitizeSpreadsheetTerms(String(msg || "An error occurred."))),
    [isSysAdmin]
  );

  // Enrich retainers with status, cadence, billing health & Pipeline renewal match
  const enrichedRetainers = useMemo(() => {
    if (!Array.isArray(retainersJobs)) return [];
    const renewalMap = matchRetainerRenewals(retainersJobs, retainersMeta?.pipelineJobs || []);
    return retainersJobs.map((job) => {
      const key = getRetainerKey(job);
      const statusInfo = evaluateRetainerStatus(job);
      const cadence = detectRetainerCadence(job);
      const billing = computeRetainerBillingHealth(job);
      const renewal = renewalMap.get(key) || {
        status: statusInfo.isNoEndDate ? "ongoing" : "missing",
        expectedStartDate: "",
        expectedStartISO: "",
        matchedJob: null,
        matchTab: null,
      };
      return { key, job, statusInfo, cadence, billing, renewal };
    });
  }, [retainersJobs, retainersMeta?.pipelineJobs]);

  // Filter pill counts
  const filterCounts = useMemo(() => {
    const counts = {
      all_active: 0,
      fixed: 0,
      variable: 0,
      no_end_date: 0,
      ending_soon: 0,
      needs_attention: 0,
      no_renewal: 0,
      completed: 0,
    };
    for (const item of enrichedRetainers) {
      if (item.statusInfo.isCompleted) {
        counts.completed++;
        continue;
      }
      counts.all_active++;
      if (item.job.isVariableRetainer) counts.variable++;
      else counts.fixed++;
      if (item.statusInfo.isNoEndDate) counts.no_end_date++;
      if (item.statusInfo.isEndingSoon) counts.ending_soon++;
      if (item.billing.needsAttention) counts.needs_attention++;
      if (item.renewal.status === "missing") counts.no_renewal++;
    }
    return counts;
  }, [enrichedRetainers]);

  const filteredAndSortedItems = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const filtered = enrichedRetainers.filter((item) => {
      const { job, statusInfo, billing, renewal } = item;
      if (activeFilter === "completed") {
        if (!statusInfo.isCompleted) return false;
      } else {
        if (statusInfo.isCompleted) return false;
        if (activeFilter === "fixed" && job.isVariableRetainer) return false;
        if (activeFilter === "variable" && !job.isVariableRetainer) return false;
        if (activeFilter === "no_end_date" && !statusInfo.isNoEndDate) return false;
        if (activeFilter === "ending_soon" && !statusInfo.isEndingSoon) return false;
        if (activeFilter === "needs_attention" && !billing.needsAttention) return false;
        if (activeFilter === "no_renewal" && renewal.status !== "missing") return false;
      }

      if (!q) return true;
      if (
        String(job.client || "").toLowerCase().includes(q) ||
        String(job.jobName || "").toLowerCase().includes(q) ||
        String(job.projectCode || "").toLowerCase().includes(q)
      ) {
        return true;
      }
      return (job.rows || []).some((r) => {
        const hasInv = (r.invoiceSlots || []).some((s) => String(s.ref || "").toLowerCase().includes(q));
        if (hasInv) return true;
        return (r.expenseSlots || []).some(
          (es) =>
            String(es.description || "").toLowerCase().includes(q) ||
            String(es.transactionId || "").toLowerCase().includes(q)
        );
      });
    });

    return [...filtered].sort((a, b) => {
      if (sortBy === "client_desc") {
        const cmp = String(b.job.client || "").localeCompare(String(a.job.client || ""), undefined, { sensitivity: "base" });
        if (cmp !== 0) return cmp;
      } else if (sortBy === "job_asc" || sortBy === "job_desc") {
        const cmp = String(a.job.jobName || "").localeCompare(String(b.job.jobName || ""), undefined, { sensitivity: "base" });
        if (cmp !== 0) return sortBy === "job_asc" ? cmp : -cmp;
      } else if (sortBy === "rev_asc" || sortBy === "rev_desc") {
        const ra = parseRetainerMoneyNumber(a.job.revenue);
        const rb = parseRetainerMoneyNumber(b.job.revenue);
        if (ra !== rb) return sortBy === "rev_asc" ? ra - rb : rb - ra;
      } else if (sortBy === "dc_asc" || sortBy === "dc_desc") {
        const da = parseRetainerMoneyNumber(a.job.isVariableRetainer ? a.job.directCosts : (a.job.directCosts ?? a.job.rows?.[0]?.directCosts));
        const db = parseRetainerMoneyNumber(b.job.isVariableRetainer ? b.job.directCosts : (b.job.directCosts ?? b.job.rows?.[0]?.directCosts));
        if (da !== db) return sortBy === "dc_asc" ? da - db : db - da;
      } else if (sortBy === "start_asc" || sortBy === "start_desc") {
        const ta = a.statusInfo.startDateObj ? a.statusInfo.startDateObj.getTime() : 0;
        const tb = b.statusInfo.startDateObj ? b.statusInfo.startDateObj.getTime() : 0;
        if (ta !== tb) return sortBy === "start_asc" ? ta - tb : tb - ta;
      } else if (sortBy === "end_asc" || sortBy === "end_desc") {
        const farFuture = new Date(2099, 0, 1).getTime();
        const ta = a.statusInfo.isNoEndDate ? farFuture : (a.statusInfo.endDateObj ? a.statusInfo.endDateObj.getTime() : farFuture);
        const tb = b.statusInfo.isNoEndDate ? farFuture : (b.statusInfo.endDateObj ? b.statusInfo.endDateObj.getTime() : farFuture);
        if (ta !== tb) return sortBy === "end_asc" ? ta - tb : tb - ta;
      } else if (sortBy === "renewal_asc" || sortBy === "renewal_desc") {
        const ra = RENEWAL_SORT_RANK[a.renewal.status] ?? 9;
        const rb = RENEWAL_SORT_RANK[b.renewal.status] ?? 9;
        if (ra !== rb) return sortBy === "renewal_asc" ? ra - rb : rb - ra;
      }
      const ca = String(a.job.client || "").toLowerCase();
      const cb = String(b.job.client || "").toLowerCase();
      if (ca !== cb) return ca.localeCompare(cb);
      return String(a.job.jobName || "").toLowerCase().localeCompare(String(b.job.jobName || "").toLowerCase());
    });
  }, [enrichedRetainers, searchQuery, activeFilter, sortBy]);

  const toggleSortColumn = (col) => {
    const ascKey = `${col}_asc`;
    const descKey = `${col}_desc`;
    setSortBy((prev) => (prev === ascKey ? descKey : ascKey));
  };

  const toggleExpandRow = (key) => {
    setExpandedRetainerJobs((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const allVisibleExpanded = useMemo(() => {
    if (filteredAndSortedItems.length === 0) return false;
    return filteredAndSortedItems.every((item) => expandedRetainerJobs.has(item.key));
  }, [filteredAndSortedItems, expandedRetainerJobs]);

  const toggleExpandAll = () => {
    if (allVisibleExpanded) {
      setExpandedRetainerJobs(new Set());
    } else {
      setExpandedRetainerJobs(new Set(filteredAndSortedItems.map((i) => i.key)));
    }
  };

  const prevInitialClientRef = useRef(null);
  const prevManagedClientRef = useRef(null);
  useEffect(() => {
    if (managedClient) {
      const currentName = managedClient.clientName?.toLowerCase();
      const hasFullClient = Boolean(retainersClient?.clientId);
      const clientWithId =
        (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === currentName && c.clientId) ||
        (managedClient.clientId ? managedClient : null);
      if (prevManagedClientRef.current !== currentName || (!hasFullClient && clientWithId)) {
        prevManagedClientRef.current = currentName;
        const clientObj =
          clientWithId ||
          (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === currentName) ||
          managedClient;
        setRetainersClient(clientObj);
        if (clientObj?.clientId) {
          loadRetainersJobs(clientObj);
        } else {
          setRetainersJobsLoading(true);
        }
      }
    } else if (initialClient && (initialClient !== prevInitialClientRef.current || (!retainersClient?.clientId && initialClient?.clientId))) {
      prevInitialClientRef.current = initialClient;
      const initName = (typeof initialClient === "string" ? initialClient : initialClient?.clientName)?.trim()?.toLowerCase();
      const matched = initName
        ? (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === initName)
        : null;
      const fallbackObj =
        typeof initialClient === "string"
          ? initName
            ? { clientName: initialClient.trim() }
            : null
          : initialClient;
      const clientObj = matched || fallbackObj;
      setRetainersClient(clientObj);
      if (clientObj?.clientId) {
        loadRetainersJobs(clientObj);
      } else if (clientObj) {
        setRetainersJobsLoading(true);
      }
    } else if (prevManagedClientRef.current) {
      prevManagedClientRef.current = null;
      setRetainersClient(null);
      setRetainersJobs(null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [managedClient, initialClient, allOutgoingsClients, retainersClient?.clientId]);

  const noRetClient = !retainersClient && !managedClient;

  useFocusRevalidate({
    enabled: Boolean(retainersClient?.clientId),
    resetKey: retainersClient?.clientId || "",
    canRevalidate: () =>
      !retainersJobsLoading &&
      !showCreateRetainerModal &&
      !retainersEditJob &&
      !invoicesEditSlot &&
      !directCostsEditSlot &&
      !changeSendDatesTarget &&
      !assignModalConfig &&
      !selectedJobForDetail,
    onRevalidate: () => {
      if (retainersClient?.clientId) {
        loadRetainersJobs(retainersClient, true, true);
      }
    },
  });

  const refreshAfterMutation = useCallback(() => {
    if (retainersClient?.clientId) {
      invalidateCachedClientData?.(retainersClient.clientId);
      loadRetainersJobs(retainersClient, true, true);
    }
  }, [retainersClient, invalidateCachedClientData, loadRetainersJobs]);

  const openJobDetailModalFor = useCallback(
    (jobObj, tabName = "Confirmed") => {
      if (!jobObj || !retainersClient?.clientId) return;
      const rawCode = String(jobObj.projectCode || "").trim();
      const cleanCode = ["-", "n/a", "none"].includes(rawCode.toLowerCase()) ? "" : rawCode;
      setSelectedJobForDetail({
        client: jobObj.client,
        endClientName: jobObj.client,
        jobName: jobObj.jobName,
        projectCode: cleanCode,
        jobUuid: jobObj.jobUuid || null,
        rowNum: jobObj.rowNum || jobObj.parentRowNum || null,
        tabName,
        clientId: retainersClient.clientId,
        clientName: retainersClient.clientName || "",
        crmTool: retainersClient.crmTool,
        crmDrives: retainersClient.crmDrives,
      });
    },
    [retainersClient]
  );

  const openChangeSendDatesModalFor = useCallback(
    (job) => {
      if (!job || isReadOnly) return;
      setChangeSendDatesTarget({
        clientId: retainersClient?.clientId,
        clientName: retainersClient?.clientName || "",
        endClientName: job.client,
        client: job.client,
        jobName: job.jobName,
        confirmedRow: job.parentRowNum || job.rows?.[0]?.rowNum,
        rowNum: job.parentRowNum || job.rows?.[0]?.rowNum,
        jobUuid: job.jobUuid || null,
        retainerSeriesId: job.retainerSeriesId || null,
        retainerPeriodId: job.retainerPeriodId || null,
      });
    },
    [retainersClient, isReadOnly]
  );

  // Variable retainer invoice & direct cost slot openers (keep mrJobObj shape verbatim for cat76)
  const handleOpenVarInvoiceSlot = useCallback((job, mr, s, isPlace) => {
    const mrJobObj = {
      ...mr,
      client: mr.client || job.client,
      jobName: mr.jobName || job.jobName,
      rows: [mr],
    };
    setInvoicesEditSlot({
      rowNum: s.rowNum || mr.rowNum,
      slotNum: s.slotNum,
      slot: s,
      jobUuid: mr.jobUuid || null,
      invoiceUuid: s.invoiceUuid || null,
      jobClient: mr.client || job.client,
      jobName: mr.jobName || job.jobName,
      slotLabel: s.ref ? `#${s.ref}` : isPlace ? "Placeholder" : "Invoice",
      tabName: "Confirmed",
      job: mrJobObj,
    });
  }, []);

  const handleOpenVarDirectCostSlot = useCallback((job, mr, es, billLabel) => {
    const mrJobObj = {
      ...mr,
      client: mr.client || job.client,
      jobName: mr.jobName || job.jobName,
      rows: [mr],
    };
    setDirectCostsEditSlot({
      rowNum: es.rowNum || mr.rowNum,
      slotNum: es.slotNum,
      slot: es,
      jobClient: mr.client || job.client,
      jobName: mr.jobName || job.jobName,
      slotLabel: billLabel,
      tabName: "Confirmed",
      jobUuid: mr.jobUuid || null,
      expenseUuid: es.expenseUuid || null,
      job: mrJobObj,
    });
  }, []);

  const handleOpenFixedInvoiceSlot = useCallback((job, targetSlotItem, label) => {
    setInvoicesEditSlot({
      rowNum: targetSlotItem.rowNum,
      slotNum: targetSlotItem.slotNum,
      slot: targetSlotItem.slot,
      jobUuid: job.jobUuid || null,
      invoiceUuid: targetSlotItem.slot?.invoiceUuid || null,
      jobClient: targetSlotItem.row?.client || job.client,
      jobName: targetSlotItem.row?.jobName || job.jobName,
      slotLabel: label,
      tabName: "Confirmed",
      job,
    });
  }, []);

  const handleOpenFixedDirectCostSlot = useCallback((job, row, es, billLabel) => {
    setDirectCostsEditSlot({
      rowNum: es.rowNum || row.rowNum,
      slotNum: es.slotNum,
      slot: es,
      jobClient: row.client || job.client,
      jobName: row.jobName || job.jobName,
      slotLabel: billLabel,
      tabName: "Confirmed",
      jobUuid: job.jobUuid || null,
      expenseUuid: es.expenseUuid || null,
      job,
    });
  }, []);

  // Inline Variable retainer month save handler
  const handleSaveVariableMonth = useCallback(
    async (job, mr, { revenue, directCosts, resetToBase = false }, confirmFormulaOverride = false) => {
      if (!retainersClient?.clientId || isReadOnly) return;
      const revVal = parseFloat(revenue);
      const dcVal = parseFloat(directCosts);
      if (!resetToBase && (isNaN(revVal) || revVal < 0 || isNaN(dcVal) || dcVal < 0)) {
        setBannerState({ type: "error", message: "Monthly revenue and direct costs must be zero or greater." });
        return;
      }

      setSavingVarMonthRow(mr.rowNum);
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "update_variable_retainer_month",
            clientName: retainersClient.clientName || "",
            clientId: retainersClient.clientId,
            rowNum: mr.rowNum,
            ...(mr.jobUuid || job.jobUuid ? { jobUuid: mr.jobUuid || job.jobUuid } : {}),
            ...(mr.retainerSeriesId || job.retainerSeriesId ? { retainerSeriesId: mr.retainerSeriesId || job.retainerSeriesId } : {}),
            ...(mr.retainerPeriodId ? { retainerPeriodId: mr.retainerPeriodId } : {}),
            revenue: resetToBase ? undefined : revVal,
            directCosts: resetToBase ? undefined : dcVal,
            resetToBase: Boolean(resetToBase),
            ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (data?.requiresFormulaOverride) {
          setFormulaOverridePrompt({
            conflicts: data.formulaConflicts || [],
            message: fmtErr(data.error || ""),
            job,
            mr,
            revenue,
            directCosts,
            resetToBase,
          });
          return;
        }
        if (!res.ok || !data?.success) {
          setBannerState({ type: "error", message: fmtErr(data?.error || "Failed to update month.") });
          return;
        }
        refreshAfterMutation();
      } catch (e) {
        setBannerState({ type: "error", message: fmtErr(e.message) });
      } finally {
        setSavingVarMonthRow(null);
      }
    },
    [retainersClient, isReadOnly, fmtErr, refreshAfterMutation]
  );

  // One-click "Add renewal to pipeline"
  const handleAddRenewalToPipeline = useCallback(
    async (job, renewalInfo) => {
      if (!retainersClient?.clientId || isReadOnly || addingRenewalKey) return;
      const key = getRetainerKey(job);
      const rawStart = job.startDate || job.rows?.[0]?.startDate || "";
      const rawEnd = job.endDate || job.rows?.[0]?.endDate || "";
      const dates = calculateRenewalDates(rawStart, rawEnd);
      if (!dates) {
        setBannerState({
          type: "error",
          message: "Cannot calculate renewal dates for a retainer without a valid end date.",
        });
        return;
      }

      const renewalName = generateRenewalJobName(job.jobName, dates.renewalStartDate);
      const revNum = parseRetainerMoneyNumber(job.revenue);
      const dcNum = parseRetainerMoneyNumber(job.isVariableRetainer ? job.directCosts : (job.directCosts ?? job.rows?.[0]?.directCosts));
      const todayISO = getTodayLocalIsoDate();

      setAddingRenewalKey(key);
      setBannerState(null);
      try {
        const res = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "add_new_job",
            clientId: retainersClient.clientId,
            clientName: retainersClient.clientName || "",
            tabName: "Pipeline",
            jobData: {
              client: job.client || "",
              jobName: renewalName,
              projectCode: "",
              projectRetainer: "Retainer",
              status: "Pipeline",
              likelihood: "50%",
              revenue: String(revNum),
              directCosts: String(dcNum),
              vat: job.vat || defaultVat || "Yes",
              dateConfirmed: todayISO,
              dateAdded: todayISO,
              startDate: dates.startDateISO,
              endDate: dates.endDateISO,
              noEndDate: false,
              productLine: job.prodLine || "",
              leadSource: job.leadSrc || "",
              invoices: [],
              expenses: [],
              unevenSplit: "",
              creationOrigin: "renewal",
            },
          }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed to add renewal to pipeline.");
        }

        const newPipeEntry = {
          rowNum: data.targetRow || data.newJob?.rowNum || null,
          ...(data.jobUuid ? { jobUuid: data.jobUuid } : {}),
          client: job.client || "",
          jobName: renewalName,
          projectCode: data.newJob?.projectCode || "",
          revenue: String(revNum),
          directCosts: String(dcNum),
          vat: job.vat || defaultVat || "Yes",
          projectRetainer: "Retainer",
          prodLine: job.prodLine || "",
          leadSrc: job.leadSrc || "",
          startDate: dates.startDateSheet || dates.startDateISO,
          endDate: dates.endDateSheet || dates.endDateISO,
          likelihood: "50%",
          copiedToConf: false,
        };

        setRetainersMeta((prev) => ({
          ...prev,
          pipelineJobs: [...(prev?.pipelineJobs || []), newPipeEntry],
        }));

        setBannerState({
          type: "success",
          message: `Added renewal "${renewalName}" to pipeline starting ${renewalInfo?.expectedStartDate || dates.startDateSheet}.`,
          newPipelineJob: newPipeEntry,
        });
        invalidateCachedClientData?.(retainersClient.clientId);
        loadRetainersJobs(retainersClient, true, true);
      } catch (err) {
        setBannerState({
          type: "error",
          message: fmtErr(err?.message || "Failed to add renewal to pipeline."),
        });
      } finally {
        setAddingRenewalKey(null);
      }
    },
    [retainersClient, isReadOnly, addingRenewalKey, defaultVat, fmtErr, setRetainersMeta, invalidateCachedClientData, loadRetainersJobs]
  );

  const handleDownloadCsv = () => {
    if (typeof window === "undefined" || filteredAndSortedItems.length === 0) return;
    const csv = buildRetainersCsv(filteredAndSortedItems, { currencySymbol, thousandsSeparator });
    const blob = new Blob([csv], { type: "text/csv;charset=utf-8;" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = String(retainersClient?.clientName || "retainers")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    a.href = url;
    a.download = `${slug || "client"}-retainers.csv`;
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const renderRenewalCell = (item) => {
    const { key, job, renewal } = item;
    if (renewal.status === "ongoing") {
      return <span style={{ fontSize: "11.5px", color: "#64748b" }}>Ongoing</span>;
    }
    if (renewal.status === "confirmed_renewal") {
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (renewal.matchedJob) openJobDetailModalFor(renewal.matchedJob, "Confirmed");
          }}
          title={renewal.matchedJob ? `Renewed: ${renewal.matchedJob.jobName}` : "Renewed in confirmed"}
          style={{
            display: "inline-flex",
            flexDirection: "column",
            alignItems: "flex-start",
            gap: "2px",
            background: "transparent",
            border: "none",
            padding: 0,
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span
            style={{
              fontSize: "11px",
              padding: "2px 8px",
              borderRadius: "999px",
              background: "#dcfce7",
              color: "#166534",
              border: "1px solid #bbf7d0",
              fontWeight: "600",
            }}
          >
            Renewed
          </span>
          {renewal.matchedJob?.startDate && (
            <span style={{ fontSize: "10.5px", color: "#64748b" }}>
              From {formatRetainerDate(renewal.matchedJob.startDate)}
            </span>
          )}
        </button>
      );
    }
    if (renewal.status === "in_pipeline") {
      const lik = renewal.matchedJob?.likelihood || "50%";
      return (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            if (renewal.matchedJob) openJobDetailModalFor(renewal.matchedJob, "Pipeline");
          }}
          title={renewal.matchedJob ? `Open pipeline renewal: ${renewal.matchedJob.jobName}` : "Open pipeline renewal"}
          style={{
            display: "inline-flex",
            flexDirection: "column",
            alignItems: "flex-start",
            gap: "2px",
            background: "transparent",
            border: "none",
            padding: 0,
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span
            style={{
              fontSize: "11px",
              padding: "2px 8px",
              borderRadius: "999px",
              background: "#eff6ff",
              color: "#1d4ed8",
              border: "1px solid #bfdbfe",
              fontWeight: "600",
            }}
          >
            In pipeline ({lik})
          </span>
          {renewal.matchedJob?.startDate && (
            <span style={{ fontSize: "10.5px", color: "#64748b" }}>
              Starts {formatRetainerDate(renewal.matchedJob.startDate)}
            </span>
          )}
        </button>
      );
    }

    const isAdding = addingRenewalKey === key;
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px" }}>
        <span
          style={{
            fontSize: "11px",
            padding: "2px 7px",
            borderRadius: "999px",
            background: "#fff7ed",
            color: "#9a3412",
            border: "1px solid #fed7aa",
            fontWeight: "600",
          }}
        >
          No renewal
        </span>
        {!isReadOnly && (
          <button
            type="button"
            disabled={Boolean(addingRenewalKey)}
            onClick={(e) => {
              e.stopPropagation();
              handleAddRenewalToPipeline(job, renewal);
            }}
            style={{
              fontSize: "11px",
              padding: "3px 8px",
              borderRadius: "5px",
              border: "1px solid #0047AB",
              background: "#ffffff",
              color: "#0047AB",
              fontWeight: "600",
              cursor: isAdding ? "wait" : addingRenewalKey ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "4px",
              whiteSpace: "nowrap",
            }}
          >
            {isAdding ? <Spinner size={10} color="#0047AB" /> : "+"}
            <span>Add renewal to pipeline</span>
          </button>
        )}
      </div>
    );
  };

  const renderBillingCell = (billing) => {
    return (
      <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
        {billing.overdueCount > 0 && (
          <span
            style={{
              fontSize: "11px",
              padding: "2px 7px",
              borderRadius: "999px",
              background: "#fef2f2",
              color: "#991b1b",
              border: "1px solid #fecaca",
              fontWeight: "600",
            }}
          >
            {billing.overdueCount} overdue
          </span>
        )}
        {billing.overdueToSendCount > 0 && (
          <span
            style={{
              fontSize: "11px",
              padding: "2px 7px",
              borderRadius: "999px",
              background: "#fef3c7",
              color: "#92400e",
              border: "1px solid #fde68a",
              fontWeight: "600",
            }}
          >
            {billing.overdueToSendCount} due to send
          </span>
        )}
        {!billing.needsAttention && (
          <span style={{ fontSize: "11.5px", color: "#475569" }}>
            {billing.nextExpectedDate
              ? `Next: ${billing.nextExpectedDate}`
              : billing.realCount > 0
                ? `${billing.realCount} invoiced`
                : "Up to date"}
          </span>
        )}
        {billing.needsAttention && billing.nextExpectedDate && (
          <span style={{ fontSize: "10.5px", color: "#64748b" }}>Next: {billing.nextExpectedDate}</span>
        )}
      </div>
    );
  };

  const colCount = isSysAdmin ? 11 : 10;

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
      <style>{`
        .pma-retainers-mobile-cards { display: none; }
        @media (max-width: 768px) {
          .pma-retainers-desktop-table { display: none; }
          .pma-retainers-mobile-cards { display: flex; flex-direction: column; gap: 12px; }
        }
      `}</style>

      {/* Modals */}
      {retainersEditJob && (
        <RetainersEditModal
          key={retainersEditJob.retainerSeriesId || retainersEditJob.jobUuid || retainersEditJob.parentRowNum}
          job={retainersEditJob}
          clientName={retainersClient?.clientName}
          clientId={retainersClient?.clientId}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onOpenChangeSendDates={(targetJob) => {
            setRetainersEditJob(null);
            openChangeSendDatesModalFor(targetJob);
          }}
          onClose={() => setRetainersEditJob(null)}
          onRenamedInPlace={(newJobName) => {
            if (retainersClient?.clientId) {
              invalidateCachedClientData?.(retainersClient.clientId);
            }
            const editedKey = retainersEditJob.retainerSeriesId || retainersEditJob.jobUuid || retainersEditJob.parentRowNum;
            setRetainersJobs(
              (prev) =>
                prev &&
                prev.map((j) =>
                  (j.retainerSeriesId || j.jobUuid || j.parentRowNum) !== editedKey
                    ? j
                    : { ...j, jobName: newJobName, rows: j.rows.map((r) => ({ ...r, jobName: newJobName })) }
                )
            );
          }}
          onNeedsReload={refreshAfterMutation}
        />
      )}
      {showCreateRetainerModal && (
        <CreateRetainerModal
          clientName={retainersClient?.clientName}
          clientId={retainersClient?.clientId}
          currencySymbol={currencySymbol}
          defaultVat={defaultVat}
          existingClients={retainersMeta?.existingClients || []}
          onClose={() => setShowCreateRetainerModal(false)}
          onCreated={(resData) => {
            refreshAfterMutation();
            if (resData?.backgroundProvisioning) {
              setTimeout(() => loadRetainersJobs(retainersClient, true, true), 4000);
              setTimeout(() => loadRetainersJobs(retainersClient, true, true), 8000);
            }
          }}
        />
      )}
      {changeSendDatesTarget && (
        <RetainerChangeSendDatesModal
          isOpen={Boolean(changeSendDatesTarget)}
          target={changeSendDatesTarget}
          clientId={retainersClient?.clientId || ""}
          onClose={() => setChangeSendDatesTarget(null)}
          onUpdated={refreshAfterMutation}
        />
      )}
      {assignModalConfig && (
        <AssignAccountingItemsModal
          isOpen={Boolean(assignModalConfig)}
          onClose={() => setAssignModalConfig(null)}
          itemType={assignModalConfig.itemType || "invoice"}
          surface="pma"
          clientName={retainersClient?.clientName || ""}
          clientId={retainersClient?.clientId || ""}
          targetJob={assignModalConfig.targetJob}
          currencySymbol={currencySymbol}
          isAdmin={isSysAdmin}
          onCompleted={refreshAfterMutation}
        />
      )}
      {selectedJobForDetail && (
        <JobDetailModal
          isOpen={Boolean(selectedJobForDetail)}
          target={selectedJobForDetail}
          isAdmin={isSysAdmin}
          onClose={(saved) => {
            setSelectedJobForDetail(null);
            if (saved) refreshAfterMutation();
          }}
          onJobSaved={(info) => {
            if (info?.commissionsOnly) {
              if (typeof setCommissionsData === "function" && Array.isArray(info?.commissionsPayload?.agreements)) {
                setCommissionsData(info.commissionsPayload);
              } else {
                reloadCommissions({ silent: true });
              }
              if (retainersClient?.clientId) {
                invalidateCachedClientData?.(retainersClient.clientId, COMMISSION_DOWNSTREAM_CACHE_TYPES);
              }
              return;
            }
            refreshAfterMutation();
          }}
          onJobDeleted={refreshAfterMutation}
        />
      )}
      {invoicesEditSlot && (
        <InvoicesEditModal
          editSlot={invoicesEditSlot}
          invoicesClient={retainersClient}
          availableJobs={retainersJobs}
          isAdmin={isSysAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setInvoicesEditSlot(null)}
          onInvoiceMoved={refreshAfterMutation}
          onInvoiceDeleted={refreshAfterMutation}
          onUpdateInvoiceJobs={(rNum, sNum, newData, resData) => {
            if (retainersClient?.clientId) {
              invalidateCachedClientData?.(retainersClient.clientId);
            }
            if (invoicesEditSlot?.createNewRow) {
              loadRetainersJobs(retainersClient, true);
              return;
            }
            setRetainersJobs(
              (prev) =>
                prev &&
                prev.map((j) => {
                  const hasRow = j.rows?.some((r) => r.rowNum === rNum);
                  const restored = hasRow ? resData?.restoredPlaceholderSlot : null;
                  return {
                    ...j,
                    rows: j.rows.map((r) => {
                      const matchesEditedRow = r.rowNum === rNum;
                      const matchesRestoredRow = restored && Number(r.rowNum) === Number(restored.rowNum);
                      if (!matchesEditedRow && !matchesRestoredRow) return r;
                      return {
                        ...r,
                        invoiceSlots: r.invoiceSlots.map((sl) => {
                          if (matchesEditedRow && sl.slotNum === sNum) return { ...sl, ...newData };
                          if (
                            matchesRestoredRow &&
                            Number(sl.slotNum) === Number(restored.slotNum || 1) &&
                            !(matchesEditedRow && Number(sNum) === Number(restored.slotNum || 1))
                          ) {
                            return {
                              ...sl,
                              ref: restored.ref || "",
                              amount: restored.amount || "",
                              sentDate: restored.sentDate || "",
                              daysToPay: restored.daysToPay || "",
                              status: restored.status || "",
                            };
                          }
                          return sl;
                        }),
                      };
                    }),
                  };
                })
            );
          }}
        />
      )}
      {directCostsEditSlot && (
        <DirectCostsEditModal
          editSlot={directCostsEditSlot}
          client={retainersClient}
          isAdmin={isSysAdmin}
          hasAccountingIntegration={hasAccountingIntegration}
          onClose={() => setDirectCostsEditSlot(null)}
          onExpenseMoved={refreshAfterMutation}
          onExpenseDeleted={refreshAfterMutation}
          onUpdateJobs={refreshAfterMutation}
        />
      )}
      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingVarMonthRow !== null}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const prompt = formulaOverridePrompt;
          setFormulaOverridePrompt(null);
          if (prompt?.job && prompt?.mr) {
            handleSaveVariableMonth(
              prompt.job,
              prompt.mr,
              { revenue: prompt.revenue, directCosts: prompt.directCosts, resetToBase: prompt.resetToBase },
              true
            );
          }
        }}
      />
      <JobCommissionsModal
        isOpen={Boolean(commissionsModalDeal)}
        onClose={() => setCommissionsModalDeal(null)}
        surface="pma"
        clientId={retainersClient?.clientId || ""}
        clientName={retainersClient?.clientName || ""}
        deal={commissionsModalDeal}
        commissionsData={commissionsData}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isReadOnly={isReadOnly}
        isSysAdmin={isSysAdmin}
        onSaved={(savedPayload) => {
          if (typeof setCommissionsData === "function" && Array.isArray(savedPayload?.agreements)) {
            setCommissionsData(savedPayload);
          } else {
            reloadCommissions({ silent: true });
          }
          if (retainersClient?.clientId) {
            invalidateCachedClientData?.(retainersClient.clientId, COMMISSION_DOWNSTREAM_CACHE_TYPES);
          }
        }}
      />

      {/* Header */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "16px",
          marginBottom: "16px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
          border: "1px solid #e2e8f0",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
          {retainersClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
            <button
              type="button"
              onClick={() => {
                if (managedClient && onClearManagedClient) {
                  onClearManagedClient();
                } else {
                  setRetainersClient(null);
                  setRetainersJobs(null);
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
                boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
              }}
              title="Back to client list"
            >
              ←
            </button>
          )}
          <div>
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Retainers</span>
              {Array.isArray(retainersJobs) && (
                <span
                  style={{
                    fontSize: "12px",
                    fontWeight: "600",
                    padding: "2px 8px",
                    borderRadius: "999px",
                    background: "#f1f5f9",
                    color: "#475569",
                  }}
                >
                  {filterCounts.all_active} active
                </span>
              )}
            </h1>
            {retainersClient && (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {retainersClient.clientName}
              </div>
            )}
          </div>
        </div>

        {retainersClient && (
          <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
            <PulseNoteTrigger
              variant="toolbar"
              title="Retainer notes"
              onClick={() => openAllNotes({ entityType: "job" })}
            />
            <button
              type="button"
              onClick={handleDownloadCsv}
              disabled={filteredAndSortedItems.length === 0}
              title="Download CSV"
              style={{
                background: "transparent",
                border: "none",
                cursor: filteredAndSortedItems.length === 0 ? "default" : "pointer",
                padding: "6px",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                color: filteredAndSortedItems.length === 0 ? "#94a3b8" : "#0047AB",
                borderRadius: "50%",
              }}
            >
              <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                <polyline points="7 10 12 15 17 10" />
                <line x1="12" y1="15" x2="12" y2="3" />
              </svg>
            </button>
            <button
              type="button"
              className="triage-btn"
              onClick={() => loadRetainersJobs(retainersClient, true)}
              disabled={retainersJobsLoading}
              style={{ ...styles.buttonSecondary, fontSize: "12px", padding: "6px 12px", display: "inline-flex", alignItems: "center", gap: "6px", opacity: retainersJobsLoading ? 0.7 : 1 }}
              title="Refresh retainers"
            >
              {retainersJobsLoading ? (
                <>
                  <Spinner size={12} color="#475569" />
                  <span>Refreshing...</span>
                </>
              ) : (
                <span>Refresh</span>
              )}
            </button>
            {!isReadOnly && (
              <button
                type="button"
                className="triage-btn"
                onClick={() => setShowCreateRetainerModal(true)}
                style={{ ...styles.button, fontSize: "12px", padding: "6px 14px" }}
              >
                + Create retainer
              </button>
            )}
          </div>
        )}
      </div>

      {/* Inline banner for renewal creation / action feedback */}
      {bannerState && (
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            marginBottom: "14px",
            padding: "10px 14px",
            borderRadius: "8px",
            background: bannerState.type === "error" ? "#fef2f2" : "#f0fdf4",
            border: `1px solid ${bannerState.type === "error" ? "#fecaca" : "#bbf7d0"}`,
            color: bannerState.type === "error" ? "#991b1b" : "#166534",
            fontSize: "13px",
            fontWeight: "500",
          }}
        >
          <span>{bannerState.message}</span>
          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
            {bannerState.newPipelineJob && (
              <button
                type="button"
                onClick={() => openJobDetailModalFor(bannerState.newPipelineJob, "Pipeline")}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #16a34a",
                  background: "#ffffff",
                  color: "#15803d",
                  fontSize: "12px",
                  fontWeight: "600",
                  cursor: "pointer",
                }}
              >
                Edit in pipeline
              </button>
            )}
            <button
              type="button"
              onClick={() => setBannerState(null)}
              style={{
                background: "none",
                border: "none",
                cursor: "pointer",
                fontSize: "16px",
                lineHeight: 1,
                color: "inherit",
                padding: "2px 4px",
              }}
              aria-label="Dismiss message"
            >
              ×
            </button>
          </div>
        </div>
      )}

      {noRetClient && (
        <EditClientSelector
          clients={allOutgoingsClients || []}
          onSelectClient={(c) => {
            const targetName = String(c?.clientName || c?.name || "").trim().toLowerCase();
            const fullC =
              (allOutgoingsClients || []).find((item) => String(item.clientName || "").trim().toLowerCase() === targetName && item.clientId) ||
              c;
            prevInitialClientRef.current = fullC;
            setRetainersClient(fullC);
            setRetainersJobs(null);
            setRetainersJobsLoading(true);
            onSelectClient?.(fullC);
            if (fullC.clientId) {
              loadRetainersJobs(fullC);
            }
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to manage retainer jobs:"
        />
      )}

      {!noRetClient && (
        <>
          {retainersJobs && (
            <div
              style={{
                display: "flex",
                flexDirection: "column",
                gap: "10px",
                marginBottom: "14px",
                padding: "12px 16px",
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
              }}
            >
              {/* Search + Sort + Expand all */}
              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "space-between", gap: "10px" }}>
                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "10px", flex: "1 1 320px" }}>
                  <DeferredSearchInput
                    type="text"
                    placeholder="Search client, job name, project code, or invoice..."
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    showClearButton
                    style={{
                      padding: "7px 12px",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      flex: "1 1 260px",
                      maxWidth: "380px",
                    }}
                  />
                  <select
                    value={sortBy}
                    onChange={(e) => setSortBy(e.target.value)}
                    aria-label="Sort retainers"
                    style={{
                      padding: "7px 10px",
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      fontSize: "13px",
                      background: "#ffffff",
                      color: "#334155",
                    }}
                  >
                    <option value="client_asc">Sort: Client (A–Z)</option>
                    <option value="client_desc">Sort: Client (Z–A)</option>
                    <option value="job_asc">Sort: Job name (A–Z)</option>
                    <option value="rev_desc">Sort: Monthly revenue (high–low)</option>
                    <option value="rev_asc">Sort: Monthly revenue (low–high)</option>
                    <option value="end_asc">Sort: End date (soonest first)</option>
                    <option value="start_asc">Sort: Start date (earliest)</option>
                    <option value="start_desc">Sort: Start date (latest)</option>
                    <option value="renewal_asc">Sort: Renewal needed first</option>
                  </select>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={toggleExpandAll}
                    disabled={filteredAndSortedItems.length === 0}
                    style={{
                      padding: "6px 11px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      color: "#334155",
                      fontSize: "12px",
                      fontWeight: "600",
                      cursor: filteredAndSortedItems.length === 0 ? "default" : "pointer",
                    }}
                  >
                    {allVisibleExpanded ? "Collapse all" : "Expand all"}
                  </button>
                  <div style={{ fontSize: "12px", color: "#64748b", fontWeight: "500" }}>
                    Showing <strong>{filteredAndSortedItems.length}</strong> retainer{filteredAndSortedItems.length === 1 ? "" : "s"}
                  </div>
                </div>
              </div>

              {/* Filter pills */}
              <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                {FILTER_OPTIONS.map((opt) => {
                  const count = filterCounts[opt.id] ?? 0;
                  const isActive = activeFilter === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setActiveFilter(opt.id)}
                      style={{
                        padding: "4px 10px",
                        borderRadius: "999px",
                        fontSize: "12px",
                        fontWeight: isActive ? "700" : "500",
                        border: isActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                        background: isActive ? "#0047AB" : "#ffffff",
                        color: isActive ? "#ffffff" : "#475569",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>{opt.label}</span>
                      <span
                        style={{
                          fontSize: "11px",
                          padding: "0 5px",
                          borderRadius: "999px",
                          background: isActive ? "rgba(255,255,255,0.22)" : "#f1f5f9",
                          color: isActive ? "#ffffff" : "#64748b",
                          fontWeight: "600",
                        }}
                      >
                        {count}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          {retainersJobsLoading || !retainersJobs ? (
            <PmaRetainersTableSkeleton rows={6} />
          ) : filteredAndSortedItems.length === 0 ? (
            <div style={{ textAlign: "center", padding: "48px 20px", background: "#ffffff", borderRadius: "8px", border: "1px solid #e2e8f0", color: "#64748b" }}>
              {retainersJobs.length === 0
                ? "No retainers found for this client."
                : "No retainers match your current filter or search criteria."}
            </div>
          ) : (
            <>
              {/* Desktop Table */}
              <div
                className="pma-retainers-desktop-table"
                style={{ background: "#ffffff", borderRadius: "8px", boxShadow: "0 1px 3px rgba(0,0,0,0.08)", border: "1px solid #e2e8f0", overflowX: "auto" }}
              >
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "13px" }}>
                  <thead>
                    <tr style={{ background: "#0047AB", color: "#ffffff", textAlign: "left" }}>
                      <th style={{ padding: "11px 10px", width: "32px" }} />
                      {isSysAdmin && <th style={{ padding: "11px 8px", fontWeight: "700", fontSize: "12px", width: "52px" }}>Row</th>}
                      <th
                        onClick={() => toggleSortColumn("client")}
                        style={{ padding: "11px 12px", fontWeight: "700", fontSize: "12px", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Client
                        <SortGlyph active={sortBy.startsWith("client_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th
                        onClick={() => toggleSortColumn("job")}
                        style={{ padding: "11px 12px", fontWeight: "700", fontSize: "12px", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Job name
                        <SortGlyph active={sortBy.startsWith("job_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", whiteSpace: "nowrap" }}>Type</th>
                      <th
                        onClick={() => toggleSortColumn("rev")}
                        style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", textAlign: "right", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Monthly rev
                        <SortGlyph active={sortBy.startsWith("rev_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th
                        onClick={() => toggleSortColumn("dc")}
                        style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", textAlign: "right", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Direct costs
                        <SortGlyph active={sortBy.startsWith("dc_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th
                        onClick={() => toggleSortColumn("end")}
                        style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Dates
                        <SortGlyph active={sortBy.startsWith("end_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", whiteSpace: "nowrap" }}>Billing</th>
                      <th
                        onClick={() => toggleSortColumn("renewal")}
                        style={{ padding: "11px 10px", fontWeight: "700", fontSize: "12px", cursor: "pointer", whiteSpace: "nowrap" }}
                      >
                        Renewal
                        <SortGlyph active={sortBy.startsWith("renewal_")} dir={sortBy.endsWith("_asc") ? "asc" : "desc"} />
                      </th>
                      <th style={{ padding: "11px 12px", fontWeight: "700", fontSize: "12px", textAlign: "right", whiteSpace: "nowrap" }}>Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredAndSortedItems.map((item) => {
                      const { key, job, cadence, statusInfo, billing } = item;
                      const rowKey = String(job.retainerSeriesId || job.jobUuid || key);
                      const isExpanded = expandedRetainerJobs.has(rowKey);
                      const isVarRet = Boolean(job.isVariableRetainer);
                      const jr = job.rows?.[0] || {};
                      const revNum = parseRetainerMoneyNumber(job.revenue);
                      const dcNum = parseRetainerMoneyNumber(isVarRet ? job.directCosts : (job.directCosts ?? jr.directCosts));
                      const retDealTarget = buildRetainerDealTarget(job);
                      const commSummary = getDealCommissionSummary(retDealTarget);
                      const commAgreements = getDealAgreements(retDealTarget);

                      const noteKey = buildJobNoteKey(job);
                      const jSum = getEntitySummary(noteKey);
                      const pSum = getParentSummary(noteKey);
                      const noteCount = (jSum?.count || 0) + (pSum?.count || 0);
                      const noteOpenCount = (jSum?.openNotifyCount || 0) + (pSum?.openNotifyCount || 0);
                      const noteUnreadCount = (jSum?.unreadReplyCount || 0) + (pSum?.unreadReplyCount || 0);

                      return (
                        <React.Fragment key={rowKey}>
                          <tr
                            className="pulse-note-row"
                            onClick={() => toggleExpandRow(rowKey)}
                            style={{
                              borderBottom: isExpanded ? "none" : "1px solid #e2e8f0",
                              background: isExpanded ? "#f0f7ff" : "#ffffff",
                              cursor: "pointer",
                              opacity: statusInfo.isCompleted ? 0.72 : 1,
                            }}
                          >
                            <td style={{ padding: "10px", textAlign: "center", fontWeight: "700", color: "#0047AB" }}>
                              {isExpanded ? "▾" : "▸"}
                            </td>
                            {isSysAdmin && (
                              <td style={{ padding: "10px 8px", color: "#64748b", fontSize: "12px" }}>
                                #{job.parentRowNum}
                              </td>
                            )}
                            <td style={{ padding: "10px 12px", fontWeight: "600", color: "#0f172a" }}>
                              {job.client}
                            </td>
                            <td style={{ padding: "10px 12px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                <span style={{ fontWeight: "600", color: "#1e293b" }}>
                                  {isVarRet ? job.jobName : (jr.jobName || job.jobName)}
                                </span>
                                {job.projectCode && (
                                  <span
                                    style={{
                                      fontSize: "10.5px",
                                      padding: "1px 6px",
                                      borderRadius: "4px",
                                      background: "#f1f5f9",
                                      color: "#475569",
                                      fontWeight: "600",
                                    }}
                                  >
                                    {job.projectCode}
                                  </span>
                                )}
                                <PulseNoteTrigger
                                  variant="row"
                                  count={noteCount}
                                  openNotifyCount={noteOpenCount}
                                  unreadReplyCount={noteUnreadCount}
                                  latestSnippet={jSum?.latestSnippet || pSum?.latestSnippet || ""}
                                  onClick={() =>
                                    openNotes({
                                      scopeType: "entity",
                                      entityType: "job",
                                      entityKey: noteKey,
                                      parentEntityKey: noteKey,
                                      includeChildren: true,
                                      entityLabel: buildJobNoteLabel(job),
                                      drawerTitle: "Retainer notes",
                                      contextMeta: {
                                        jobKey: noteKey,
                                        projectCode: job.projectCode || "",
                                        tabType: "Confirmed",
                                      },
                                    })
                                  }
                                />
                              </div>
                            </td>
                            <td style={{ padding: "10px", whiteSpace: "nowrap" }}>
                              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                                <span
                                  style={{
                                    fontSize: "11px",
                                    padding: "2px 7px",
                                    borderRadius: "999px",
                                    background: isVarRet ? "#e0f2fe" : "#f1f5f9",
                                    color: isVarRet ? "#0369a1" : "#334155",
                                    border: isVarRet ? "1px solid #bae6fd" : "1px solid #e2e8f0",
                                    fontWeight: "600",
                                  }}
                                >
                                  {isVarRet ? "Variable" : `Fixed · ${cadence.label}`}
                                </span>
                                {statusInfo.isNoEndDate && (
                                  <span style={{ fontSize: "10.5px", color: "#64748b" }}>No end date</span>
                                )}
                              </div>
                            </td>
                            <td style={{ padding: "10px", textAlign: "right", fontVariantNumeric: "tabular-nums", fontWeight: "600", color: "#0f172a", whiteSpace: "nowrap" }}>
                              <div>{formatRetainerMoney(revNum, currencySymbol, thousandsSeparator)}</div>
                              {isVarRet && (
                                <div style={{ fontSize: "10.5px", fontWeight: "500", color: "#64748b" }}>Base forecast</div>
                              )}
                              {commSummary && (commSummary.agreementCount > 0 || commSummary.totalUnweightedCommission > 0) && (
                                <div style={{ marginTop: "3px" }}>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      setCommissionsModalDeal(retDealTarget);
                                    }}
                                    style={{
                                      padding: "1px 6px",
                                      borderRadius: "6px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      fontSize: "10.5px",
                                      fontWeight: "600",
                                      cursor: "pointer",
                                    }}
                                    title="View or manage retainer commissions"
                                  >
                                    Comm: {formatRetainerMoney(commSummary.totalUnweightedCommission, currencySymbol, thousandsSeparator)}
                                  </button>
                                </div>
                              )}
                            </td>
                            <td style={{ padding: "10px", textAlign: "right", fontVariantNumeric: "tabular-nums", color: "#334155", whiteSpace: "nowrap" }}>
                              <div>{formatRetainerMoney(dcNum, currencySymbol, thousandsSeparator)}</div>
                            </td>
                            <td style={{ padding: "10px", whiteSpace: "nowrap" }}>
                              <div style={{ fontSize: "12px", color: "#334155" }}>
                                {formatRetainerDate(statusInfo.rawStart)} –{" "}
                                {statusInfo.isNoEndDate
                                  ? "No end date"
                                  : formatJobEndDateDisplay(statusInfo.rawEnd, "") || formatRetainerDate(statusInfo.rawEnd)}
                              </div>
                              {statusInfo.isEndingSoon && (
                                <span
                                  style={{
                                    display: "inline-block",
                                    marginTop: "3px",
                                    fontSize: "10.5px",
                                    padding: "1px 6px",
                                    borderRadius: "999px",
                                    background: "#fef3c7",
                                    color: "#92400e",
                                    border: "1px solid #fde68a",
                                    fontWeight: "600",
                                  }}
                                >
                                  Ending soon ({statusInfo.daysUntilEnd}d)
                                </span>
                              )}
                              {statusInfo.isCompleted && (
                                <span
                                  style={{
                                    display: "inline-block",
                                    marginTop: "3px",
                                    fontSize: "10.5px",
                                    padding: "1px 6px",
                                    borderRadius: "999px",
                                    background: "#f1f5f9",
                                    color: "#64748b",
                                    border: "1px solid #cbd5e1",
                                    fontWeight: "600",
                                  }}
                                >
                                  Completed
                                </span>
                              )}
                            </td>
                            <td style={{ padding: "10px" }}>{renderBillingCell(billing)}</td>
                            <td style={{ padding: "10px" }}>{renderRenewalCell(item)}</td>
                            <td style={{ padding: "10px 12px", textAlign: "right", whiteSpace: "nowrap" }} onClick={(e) => e.stopPropagation()}>
                              <div style={{ display: "inline-flex", gap: "5px", alignItems: "center" }}>
                                {!isReadOnly && (
                                  <button
                                    type="button"
                                    onClick={() => setRetainersEditJob(job)}
                                    style={{
                                      padding: "4px 8px",
                                      borderRadius: "5px",
                                      border: "1px solid #cbd5e1",
                                      background: "#ffffff",
                                      color: "#334155",
                                      fontSize: "11.5px",
                                      fontWeight: "600",
                                      cursor: "pointer",
                                    }}
                                  >
                                    Edit
                                  </button>
                                )}
                                {!isVarRet && !isReadOnly && (
                                  <button
                                    type="button"
                                    onClick={() => openChangeSendDatesModalFor(job)}
                                    style={{
                                      padding: "4px 8px",
                                      borderRadius: "5px",
                                      border: "1px solid #cbd5e1",
                                      background: "#ffffff",
                                      color: "#334155",
                                      fontSize: "11.5px",
                                      fontWeight: "600",
                                      cursor: "pointer",
                                    }}
                                  >
                                    Send dates
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => openJobDetailModalFor(job, "Confirmed")}
                                  style={{
                                    padding: "4px 8px",
                                    borderRadius: "5px",
                                    border: "1px solid #bfdbfe",
                                    background: "#eff6ff",
                                    color: "#0047AB",
                                    fontSize: "11.5px",
                                    fontWeight: "600",
                                    cursor: "pointer",
                                  }}
                                >
                                  Open job
                                </button>
                              </div>
                            </td>
                          </tr>

                          {isExpanded && (
                            <tr style={{ background: "#f8fafc" }}>
                              <td colSpan={colCount} style={{ padding: "12px 18px 18px 28px", borderBottom: "2px solid #cbd5e1" }}>
                                <RetainerExpandedPanel
                                  job={job}
                                  enrichedItem={item}
                                  isSysAdmin={isSysAdmin}
                                  isReadOnly={isReadOnly}
                                  currencySymbol={currencySymbol}
                                  thousandsSeparator={thousandsSeparator}
                                  hasAccountingIntegration={hasAccountingIntegration}
                                  addingRenewalKey={addingRenewalKey}
                                  savingVarMonthRow={savingVarMonthRow}
                                  commissionsSummary={commSummary}
                                  commissionsAgreementsCount={commAgreements.length}
                                  onOpenCommissions={() => setCommissionsModalDeal(retDealTarget)}
                                  onAddRenewal={handleAddRenewalToPipeline}
                                  onOpenRenewalJob={(targetJob, tab) => openJobDetailModalFor(targetJob, tab)}
                                  onEditRetainer={(j) => setRetainersEditJob(j)}
                                  onOpenSendDates={(j) => openChangeSendDatesModalFor(j)}
                                  onOpenJobDetail={(j, tab) => openJobDetailModalFor(j, tab)}
                                  onOpenAssignModal={(itemType, targetJob) => setAssignModalConfig({ itemType, targetJob })}
                                  onOpenFixedInvoiceSlot={handleOpenFixedInvoiceSlot}
                                  onOpenFixedDirectCostSlot={handleOpenFixedDirectCostSlot}
                                  onOpenVarInvoiceSlot={handleOpenVarInvoiceSlot}
                                  onOpenVarDirectCostSlot={handleOpenVarDirectCostSlot}
                                  onSaveVariableMonth={handleSaveVariableMonth}
                                />
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              {/* Mobile Cards */}
              <div className="pma-retainers-mobile-cards">
                {filteredAndSortedItems.map((item) => {
                  const { key, job, cadence, statusInfo, billing } = item;
                  const isExpanded = expandedRetainerJobs.has(key);
                  const isVarRet = Boolean(job.isVariableRetainer);
                  const jr = job.rows?.[0] || {};
                  const revNum = parseRetainerMoneyNumber(job.revenue);
                  const dcNum = parseRetainerMoneyNumber(isVarRet ? job.directCosts : (job.directCosts ?? jr.directCosts));
                  const mobDealTarget = buildRetainerDealTarget(job);
                  const mobCommSummary = getDealCommissionSummary(mobDealTarget);
                  const mobCommAgreements = getDealAgreements(mobDealTarget);

                  return (
                    <div
                      key={`mob_${key}`}
                      style={{
                        background: "#ffffff",
                        borderRadius: "8px",
                        border: "1px solid #e2e8f0",
                        padding: "14px",
                        boxShadow: "0 1px 2px rgba(0,0,0,0.04)",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "8px", marginBottom: "8px" }}>
                        <div>
                          <div style={{ fontSize: "12px", fontWeight: "700", color: "#0047AB" }}>{job.client}</div>
                          <div style={{ fontSize: "14px", fontWeight: "700", color: "#0f172a" }}>
                            {isVarRet ? job.jobName : (jr.jobName || job.jobName)}
                          </div>
                        </div>
                        <span
                          style={{
                            fontSize: "11px",
                            padding: "2px 7px",
                            borderRadius: "999px",
                            background: isVarRet ? "#e0f2fe" : "#f1f5f9",
                            color: isVarRet ? "#0369a1" : "#334155",
                            fontWeight: "600",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {isVarRet ? "Variable" : `Fixed · ${cadence.label}`}
                        </span>
                      </div>

                      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", fontSize: "12px", marginBottom: "10px" }}>
                        <div>
                          <div style={{ color: "#64748b", fontSize: "11px" }}>Monthly rev</div>
                          <div style={{ fontWeight: "700", color: "#0f172a" }}>{formatRetainerMoney(revNum, currencySymbol, thousandsSeparator)}</div>
                          {mobCommSummary && (mobCommSummary.agreementCount > 0 || mobCommSummary.totalUnweightedCommission > 0) && (
                            <div style={{ marginTop: "3px" }}>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setCommissionsModalDeal(mobDealTarget);
                                }}
                                style={{
                                  padding: "1px 6px",
                                  borderRadius: "6px",
                                  border: "1px solid #c7d2fe",
                                  background: "#eef2ff",
                                  color: "#3730a3",
                                  fontSize: "10.5px",
                                  fontWeight: "600",
                                  cursor: "pointer",
                                }}
                                title="View or manage retainer commissions"
                              >
                                Comm: {formatRetainerMoney(mobCommSummary.totalUnweightedCommission, currencySymbol, thousandsSeparator)}
                              </button>
                            </div>
                          )}
                        </div>
                        <div>
                          <div style={{ color: "#64748b", fontSize: "11px" }}>Direct costs</div>
                          <div style={{ fontWeight: "600", color: "#334155" }}>{formatRetainerMoney(dcNum, currencySymbol, thousandsSeparator)}</div>
                        </div>
                        <div>
                          <div style={{ color: "#64748b", fontSize: "11px" }}>Dates</div>
                          <div style={{ color: "#334155" }}>
                            {formatRetainerDate(statusInfo.rawStart)} – {statusInfo.isNoEndDate ? "No end date" : formatRetainerDate(statusInfo.rawEnd)}
                          </div>
                        </div>
                        <div>
                          <div style={{ color: "#64748b", fontSize: "11px" }}>Billing</div>
                          {renderBillingCell(billing)}
                        </div>
                      </div>

                      <div style={{ paddingTop: "8px", borderTop: "1px solid #f1f5f9", marginBottom: "10px" }}>
                        <div style={{ color: "#64748b", fontSize: "11px", marginBottom: "4px" }}>Pipeline renewal</div>
                        {renderRenewalCell(item)}
                      </div>

                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        <button
                          type="button"
                          onClick={() => toggleExpandRow(key)}
                          style={{
                            padding: "5px 10px",
                            borderRadius: "5px",
                            border: "1px solid #cbd5e1",
                            background: isExpanded ? "#eff6ff" : "#f8fafc",
                            color: "#0047AB",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: "pointer",
                          }}
                        >
                          {isExpanded ? "Hide schedule" : "Show schedule"}
                        </button>
                        {!isReadOnly && (
                          <button
                            type="button"
                            onClick={() => setRetainersEditJob(job)}
                            style={{
                              padding: "5px 10px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              background: "#ffffff",
                              color: "#334155",
                              fontSize: "12px",
                              fontWeight: "600",
                              cursor: "pointer",
                            }}
                          >
                            Edit
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => openJobDetailModalFor(job, "Confirmed")}
                          style={{
                            padding: "5px 10px",
                            borderRadius: "5px",
                            border: "1px solid #bfdbfe",
                            background: "#eff6ff",
                            color: "#0047AB",
                            fontSize: "12px",
                            fontWeight: "600",
                            cursor: "pointer",
                          }}
                        >
                          Open job
                        </button>
                      </div>

                      {isExpanded && (
                        <div style={{ marginTop: "12px" }}>
                          <RetainerExpandedPanel
                            job={job}
                            enrichedItem={item}
                            isSysAdmin={isSysAdmin}
                            isReadOnly={isReadOnly}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                            hasAccountingIntegration={hasAccountingIntegration}
                            addingRenewalKey={addingRenewalKey}
                            savingVarMonthRow={savingVarMonthRow}
                            commissionsSummary={mobCommSummary}
                            commissionsAgreementsCount={mobCommAgreements.length}
                            onOpenCommissions={() => setCommissionsModalDeal(mobDealTarget)}
                            onAddRenewal={handleAddRenewalToPipeline}
                            onOpenRenewalJob={(targetJob, tab) => openJobDetailModalFor(targetJob, tab)}
                            onEditRetainer={(j) => setRetainersEditJob(j)}
                            onOpenSendDates={(j) => openChangeSendDatesModalFor(j)}
                            onOpenJobDetail={(j, tab) => openJobDetailModalFor(j, tab)}
                            onOpenAssignModal={(itemType, targetJob) => setAssignModalConfig({ itemType, targetJob })}
                            onOpenFixedInvoiceSlot={handleOpenFixedInvoiceSlot}
                            onOpenFixedDirectCostSlot={handleOpenFixedDirectCostSlot}
                            onOpenVarInvoiceSlot={handleOpenVarInvoiceSlot}
                            onOpenVarDirectCostSlot={handleOpenVarDirectCostSlot}
                            onSaveVariableMonth={handleSaveVariableMonth}
                          />
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </>
          )}
        </>
      )}
    </div>
  );
}

export default function RetainersView({
  allOutgoingsClients,
  styles,
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const auth = useAuth();
  const isReadOnly = Boolean(auth.user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (auth.user?.isAdmin || auth.user?.role === "Admin"));
  const {
    retainersClient,
    setRetainersClient,
    retainersJobs,
    setRetainersJobs,
    retainersMeta,
    setRetainersMeta,
    retainersJobsLoading,
    setRetainersJobsLoading,
    loadRetainersJobs,
  } = useRetainers(managedClient || initialClient);

  return (
    <PulseNotesProvider
      key={`ret-notes-${retainersClient?.clientId || retainersClient?.clientName || "none"}`}
      clientName={retainersClient?.clientName || ""}
      clientId={retainersClient?.clientId || ""}
      user={auth.user}
      isReadOnly={isReadOnly}
      onNavigateToView={null}
    >
      <RetainersViewContent
        allOutgoingsClients={allOutgoingsClients}
        styles={styles}
        isSysAdmin={isSysAdmin}
        isReadOnly={isReadOnly}
        managedClient={managedClient}
        onClearManagedClient={onClearManagedClient}
        initialClient={initialClient}
        onSelectClient={onSelectClient}
        retainersClient={retainersClient}
        setRetainersClient={setRetainersClient}
        retainersJobs={retainersJobs}
        setRetainersJobs={setRetainersJobs}
        retainersMeta={retainersMeta}
        setRetainersMeta={setRetainersMeta}
        retainersJobsLoading={retainersJobsLoading}
        setRetainersJobsLoading={setRetainersJobsLoading}
        loadRetainersJobs={loadRetainersJobs}
      />
    </PulseNotesProvider>
  );
}
