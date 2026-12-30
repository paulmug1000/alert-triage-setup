import ToolsViewSurfaceSection from "./eom/ToolsViewSurfaceSection";
import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import dynamic from "next/dynamic";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import Skeleton from "./Skeleton";
import { useEoM } from "../hooks/useEoM";
import { useTools } from "../hooks/useTools";
import { eomWorkMonthToTargetMonth, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { createBoundedMap } from "../utils/boundedLruMap";
import { reconcileConfiguredAndSavedBankAccounts } from "../utils/bankAccountMatchHelpers";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { formatMoney } from "../utils/formatMoney";
import { useTriage } from "../contexts/TriageContext";
import { useAuth } from "../hooks/useAuth";
import { MODAL_ESCAPE_PRIORITY, useModalEscape } from "../hooks/useModalEscape";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import HelpTooltip from "./HelpTooltip";
import BankReconDetailModal, {
  BankReconStatusBadge,
  formatReconMoney,
  formatReconSignedMoney,
  formatReconDate,
} from "./BankReconDetailModal";

const PushOutgoingsTab = dynamic(() => import("./PushOutgoingsTab"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", fontSize: "13px", color: "#666" }}>Loading push outgoings...</div>,
});
const CashflowReconTab = dynamic(() => import("./CashflowReconTab"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", fontSize: "13px", color: "#666" }}>Loading cashflow reconciliation...</div>,
});
const GuidedCashflowReconView = dynamic(() => import("./cash/recon/GuidedCashflowReconView"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", fontSize: "13px", color: "#666" }}>Loading guided cashflow reconciliation...</div>,
});
const RevenueCheckTab = dynamic(() => import("./RevenueCheckTab"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", fontSize: "13px", color: "#666" }}>Loading revenue comparison...</div>,
});
const ReportingTab = dynamic(() => import("./ReportingTab"), {
  ssr: false,
  loading: () => <div style={{ padding: "24px", fontSize: "13px", color: "#666" }}>Loading reporting...</div>,
});

const _eomBootstrapCacheByMonth = createBoundedMap(12);

function getCurrentCalendarWorkMonthKey() {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
}

function getDefaultPreviousMonthKey() {
  return eomWorkMonthToTargetMonth(getCurrentCalendarWorkMonthKey());
}

function normAccountKey(s) {
  return String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
}

function formatBalanceBtnAmount(val, symbol = "£") {
  const num = Math.round((Number(val) || 0) * 100) / 100;
  const absStr = Math.abs(num).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${num < 0 ? "-" : ""}${symbol || "£"}${absStr}`;
}

function matchFetchedAccount(accountName, accountDetails = [], fetchedAccounts = []) {
  if (!accountName || !Array.isArray(fetchedAccounts) || fetchedAccounts.length === 0) return null;
  const cleanName = String(accountName || "").trim();
  const targetLower = cleanName.toLowerCase();
  const targetNorm = normAccountKey(cleanName);
  const detailMatch = (Array.isArray(accountDetails) ? accountDetails : []).find(
    (d) => String(d?.name || "").trim().toLowerCase() === targetLower
  );
  const targetId = String(detailMatch?.id || "").trim().toLowerCase();

  const ordered = [
    ...fetchedAccounts.filter((fa) => fa?.included),
    ...fetchedAccounts.filter((fa) => !fa?.included),
  ];

  if (targetId) {
    const byId = ordered.find(
      (fa) => String(fa?.accountId || "").trim().toLowerCase() === targetId
    );
    if (byId) return byId;
  }
  const byExact = ordered.find(
    (fa) => String(fa?.accountName || "").trim().toLowerCase() === targetLower
  );
  if (byExact) return byExact;
  if (targetNorm) {
    const byNorm = ordered.find((fa) => normAccountKey(fa?.accountName) === targetNorm);
    if (byNorm) return byNorm;
  }
  return null;
}

export default function ToolsView({
  allOutgoingsClients,
  allClientsLoaded,
  styles,
  managedClient,
  onClearManagedClient,
  isAdmin: isAdminProp,
  activeSubView,
  onSelectSubView
}) {
  const { sessionId, computeAlertCheckCount, isLoading, startTriage } = useTriage();
  const { allClientsMap } = useOptionalAppGlobals();
  const auth = useAuth();
  const isAdmin = isAdminProp !== undefined ? isAdminProp : (!auth?.user?.isReadOnly && !!(auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const isReadOnly = Boolean(auth?.user?.isReadOnly);
  const sanitizeErr = useCallback((raw, fallback = "Operation failed") => {
    const msg = raw || fallback;
    return isAdmin ? msg : sanitizeSpreadsheetTerms(msg);
  }, [isAdmin]);

  const [internalEomSubView, setInternalEomSubView] = useState(() => {
    if (typeof window !== "undefined") {
      const p = new URLSearchParams(window.location.search);
      const sub = p.get("subview");
      if (sub && ["overview", "payroll", "time", "cash", "cashflow_recon", "push_outgoings", "revenue_check", "cross_check", "reporting"].includes(sub)) {
        if ((sub === "reporting" || sub === "time") && !isAdmin) {
          return "overview";
        }
        return sub === "cross_check" ? "revenue_check" : sub;
      }
    }
    return "overview";
  }); // "overview" | "payroll" | "time" | "cash" | "cashflow_recon" | "push_outgoings" | "revenue_check" | "reporting"
  const eomSubView = activeSubView || internalEomSubView;
  const setEomSubView = useCallback((nextSub) => {
    setInternalEomSubView(nextSub);
    onSelectSubView?.(nextSub);
  }, [onSelectSubView]);
  const [eomPushOutgoingsClient, setEomPushOutgoingsClient] = useState(managedClient?.clientName || "");
  const [eomCashflowReconClient, setEomCashflowReconClient] = useState(managedClient?.clientName || "");
  const [eomRevenueCheckClient, setEomRevenueCheckClient] = useState(managedClient?.clientName || "");

  const {
    eomMonthKey, setEomMonthKey, eomAllTasks, setEomAllTasks, eomStatusOverrides, setEomStatusOverrides,
    eomStatusLoading, setEomStatusLoading, eomStatusError, setEomStatusError, eomDetailClient, setEomDetailClient,
    eomClientTasksLoading, setEomClientTasksLoading, eomClientTasksError, setEomClientTasksError, eomTemplates, setEomTemplates,
    eomTemplatesError, setEomTemplatesError, eomAddTaskMode, setEomAddTaskMode, eomNewTaskTemplateId, setEomNewTaskTemplateId,
    eomNewTaskName, setEomNewTaskName, eomNewTaskNotes, setEomNewTaskNotes, eomAddTaskSaving, setEomAddTaskSaving,
    eomEditingNotesFor, setEomEditingNotesFor, eomEditingNameFor, setEomEditingNameFor, eomDeactivateConfirm, setEomDeactivateConfirm,
    eomNameDraft, setEomNameDraft, eomExpandedNotesFor, setEomExpandedNotesFor, eomNotesDraft, setEomNotesDraft,
    eomEditingNotelet, setEomEditingNotelet, eomNoteletDraft, setEomNoteletDraft, eomNoteletSaving, setEomNoteletSaving,
    eomDraggedTaskId, setEomDraggedTaskId, eomShowTemplateManager, setEomShowTemplateManager, eomClientSettings, setEomClientSettings,
    eomShowExcludedManager, setEomShowExcludedManager, eomManagerTemplates, setEomManagerTemplates, eomManagerClientTasks, setEomManagerClientTasks,
    eomManagerLoading, setEomManagerLoading, eomManagerError, setEomManagerError, eomEditingTemplateId, setEomEditingTemplateId,
    eomTemplateDraft, setEomTemplateDraft, eomAddingNewTemplate, setEomAddingNewTemplate, eomNewTplName, setEomNewTplName,
    eomNewTplNotes, setEomNewTplNotes, eomNewTplLinkedFunction, setEomNewTplLinkedFunction, eomNewTplAlertCategories, setEomNewTplAlertCategories,
    eomAddingNewTemplateSaving, setEomAddingNewTemplateSaving, eomCashSubView, setEomCashSubView, eomCashMonthKey, setEomCashMonthKey,
    eomTimeMonthKey, setEomTimeMonthKey, eomTimeSourceWorkMonthKey, setEomTimeSourceWorkMonthKey,
    eomBankAccountsByClient, setEomBankAccountsByClient,
    eomBankAccountDetailsByClient, setEomBankAccountDetailsByClient,
    eomCurrencySymbolByClient, setEomCurrencySymbolByClient,
    eomBankAccountsLoadedAt, setEomBankAccountsLoadedAt, eomBankAccountsLoading, setEomBankAccountsLoading,
    eomBankAccountsLoadResult, setEomBankAccountsLoadResult, eomCashCompletedClients, setEomCashCompletedClients, eomCashProgressLoading, setEomCashProgressLoading,
    eomCashFlowQueue, setEomCashFlowQueue, eomCashFlowIndex, setEomCashFlowIndex, eomCashEntryClient, setEomCashEntryClient,
    eomCashEntryAmounts, setEomCashEntryAmounts, eomCashSaveStatus, setEomCashSaveStatus, eomCashSaveError, setEomCashSaveError,
    eomMarkActualRunning, setEomMarkActualRunning, eomBackupRunning, setEomBackupRunning, eomAlertDataReady, setEomAlertDataReady,
    eomStatusQueueRef, eomStatusTimerRef, eomCashPendingClient, setEomCashPendingClient, eomDragOverTaskId, setEomDragOverTaskId,
    eomDraggedTemplateId, setEomDraggedTemplateId, eomDraggedClientName, setEomDraggedClientName, eomDragOverClientName, setEomDragOverClientName,
    eomDragOverTemplateId, setEomDragOverTemplateId, eomCreatingNewTemplate, setEomCreatingNewTemplate, eomNewTemplateName, setEomNewTemplateName,
    eomShowDefaultTasksManager, setEomShowDefaultTasksManager, eomDefaultTasks, setEomDefaultTasks,
    eomDefaultTasksLoading, setEomDefaultTasksLoading, eomDefaultTasksError, setEomDefaultTasksError,
    eomEditingDefaultTaskId, setEomEditingDefaultTaskId, eomDefaultTaskDraft, setEomDefaultTaskDraft,
    eomAddingDefaultTask, setEomAddingDefaultTask, eomNewDefaultTaskMode, setEomNewDefaultTaskMode,
    eomNewDefaultTaskTemplateId, setEomNewDefaultTaskTemplateId, eomNewDefaultTaskName, setEomNewDefaultTaskName,
    eomNewDefaultTaskNotes, setEomNewDefaultTaskNotes, eomAddingDefaultTaskSaving, setEomAddingDefaultTaskSaving,
    eomDraggedDefaultTaskId, setEomDraggedDefaultTaskId, eomDragOverDefaultTaskId, setEomDragOverDefaultTaskId,
    eomClientTasks
  } = useEoM(sessionId);

  const prevManagedClientNameRef = useRef(managedClient?.clientName || null);

  useEffect(() => {
    const nextName = managedClient?.clientName || null;
    const prevName = prevManagedClientNameRef.current;
    prevManagedClientNameRef.current = nextName;
    if (nextName) {
      setEomDetailClient(nextName);
      if (prevName !== null && prevName !== nextName) {
        setEomSubView("overview");
      }
      setEomPushOutgoingsClient(nextName);
      setEomCashflowReconClient(nextName);
      setEomRevenueCheckClient(nextName);
    } else {
      setEomDetailClient(null);
    }
  }, [managedClient, setEomDetailClient, setEomSubView]);

  useEffect(() => {
    if ((eomSubView === "reporting" || eomSubView === "time") && !isAdmin) {
      setEomSubView("overview");
    }
  }, [eomSubView, isAdmin, setEomSubView]);

  const [eomNbExcludeModal, setEomNbExcludeModal] = useState(null); // { taskId, clientName, clientId }
  const [eomNbExcludeMode, setEomNbExcludeMode] = useState("target"); // "target" | "both"
  const [eomIsTransfersModeByClient, setEomIsTransfersModeByClient] = useState({});
  const [reconWorkflowMode, setReconWorkflowMode] = useState(() => {
    if (typeof window === "undefined") return "classic";
    try {
      const saved = window.localStorage.getItem("pulse_cashflow_recon_workflow_mode");
      return saved === "guided" ? "guided" : "classic";
    } catch {
      return "classic";
    }
  });
  const [activeReconClient, setActiveReconClient] = useState("");
  const handleSelectReconWorkflowMode = useCallback((mode) => {
    const next = mode === "guided" ? "guided" : "classic";
    setReconWorkflowMode(next);
    if (typeof window !== "undefined") {
      try {
        window.localStorage.setItem("pulse_cashflow_recon_workflow_mode", next);
      } catch {
        // Ignore storage quota issues
      }
    }
  }, []);
  const [eomCashAutofetching, setEomCashAutofetching] = useState(false);
  const [eomCashAutofetchResults, setEomCashAutofetchResults] = useState({});
  const [eomCashAutofetchError, setEomCashAutofetchError] = useState("");
  const [eomCashBatchSaving, setEomCashBatchSaving] = useState(false);
  const [eomCashAccountsReady, setEomCashAccountsReady] = useState(false);
  const [eomCashClientFetching, setEomCashClientFetching] = useState({});
  const [eomSavedBreakdownsByMonth, setEomSavedBreakdownsByMonth] = useState({});
  const [eomCashLegacyAccountMeta, setEomCashLegacyAccountMeta] = useState({});
  const eomCashEntryDirtyRef = useRef(false);
  const eomCashInFlightRef = useRef(new Set());
  const eomCashMonthRef = useRef(eomCashMonthKey);

  // Bank reconciliation status state shared across EoM Overview & Cash balances
  const [eomBankReconByMonth, setEomBankReconByMonth] = useState({});
  const [eomBankReconChecking, setEomBankReconChecking] = useState(false);
  const [eomBankReconError, setEomBankReconError] = useState("");
  const [eomBankReconClientLoading, setEomBankReconClientLoading] = useState({});
  const [eomBankReconFilter, setEomBankReconFilter] = useState("all"); // "all" | "attention"
  const [bankReconModalCtx, setBankReconModalCtx] = useState(null); // { clientName, monthKey }
  const eomBankReconInFlightRef = useRef(new Set());
  const eomDetailReconAutoTriedRef = useRef(new Set());

  const overviewReconTargetMonthKey = useMemo(() => {
    return eomWorkMonthToTargetMonth(eomMonthKey) || eomMonthKey;
  }, [eomMonthKey]);

  const overviewReconTargetShortLabel = useMemo(() => {
    if (!overviewReconTargetMonthKey || !/^\d{4}-\d{2}$/.test(overviewReconTargetMonthKey)) return "";
    const [ry, rm] = overviewReconTargetMonthKey.split("-").map(Number);
    return new Date(ry, rm - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" });
  }, [overviewReconTargetMonthKey]);

  useEffect(() => {
    eomCashMonthRef.current = eomCashMonthKey;
  }, [eomCashMonthKey]);

  useEffect(() => {
    setEomCashAutofetchResults({});
    setEomCashAutofetchError("");
    setEomCashClientFetching({});
    eomCashInFlightRef.current.clear();
  }, [eomCashMonthKey]);
  const [eomNbExcludeRunning, setEomNbExcludeRunning] = useState(false);
  const [eomNbExcludeError, setEomNbExcludeError] = useState("");
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [eomActionBusy, setEomActionBusy] = useState("");
  const noteletBaselineRef = useRef("");
  const prevNoteletOpenRef = useRef(false);

  useEffect(() => {
    if (eomEditingNotelet && !prevNoteletOpenRef.current) {
      noteletBaselineRef.current = eomNoteletDraft || "";
    }
    prevNoteletOpenRef.current = Boolean(eomEditingNotelet);
  }, [eomEditingNotelet, eomNoteletDraft]);

  useModalEscape(Boolean(eomEditingNotelet), () => setEomEditingNotelet(null), {
    isSaving: Boolean(eomNoteletSaving),
    hasUnsavedChanges: () => Boolean(eomEditingNotelet && (eomNoteletDraft || "") !== noteletBaselineRef.current),
  });

  useModalEscape(Boolean(eomDeactivateConfirm), () => setEomDeactivateConfirm(null), {
    isSaving: Boolean(eomActionBusy),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  useModalEscape(Boolean(eomNbExcludeModal), () => setEomNbExcludeModal(null), {
    isSaving: Boolean(eomNbExcludeRunning),
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });

  const timeImportEntryRef = useRef(null); // "task_list" | "default" | null

  const openTimeImportFromTaskList = useCallback((workMonthKey) => {
    timeImportEntryRef.current = "task_list";
    const targetKey = eomWorkMonthToTargetMonth(workMonthKey) || getDefaultPreviousMonthKey();
    setEomTimeMonthKey(targetKey);
    setEomTimeSourceWorkMonthKey(workMonthKey || "");
    setEomSubView("time");
  }, [setEomSubView, setEomTimeMonthKey, setEomTimeSourceWorkMonthKey]);

  const openTimeImportDefault = useCallback(() => {
    timeImportEntryRef.current = "default";
    setEomTimeMonthKey(getDefaultPreviousMonthKey());
    setEomTimeSourceWorkMonthKey("");
    setEomSubView("time");
  }, [setEomSubView, setEomTimeMonthKey, setEomTimeSourceWorkMonthKey]);

  useEffect(() => {
    if (eomSubView !== "time") {
      timeImportEntryRef.current = null;
      return;
    }
    if (timeImportEntryRef.current === null) {
      setEomTimeMonthKey(getDefaultPreviousMonthKey());
      setEomTimeSourceWorkMonthKey("");
    }
  }, [eomSubView, setEomTimeMonthKey, setEomTimeSourceWorkMonthKey]);

  const {
    toolsScriptsLoaded,
    toolsFiles,
    toolsBatchRunning,
    handleToolsFilesSelect,
    startToolsBatch,
    updateToolsFile,
    processOneToolsFile,
    resolvePayrollForecastEmployee,
    applyPayrollProfitShareRelease,
    dismissPayrollProfitSharePrompt,
    applyPayrollEaActual,
    dismissPayrollEaPrompt,
    reconcilePayrollCommissions,
    dismissPayrollCommissionsPrompt,
    toolsFileStats
  } = useTools({
    allOutgoingsClients,
    eomMonthKey,
    timeTargetMonthKey: eomTimeMonthKey,
    setEomStatusOverrides
  });

  const [forecastStartDates, setForecastStartDates] = useState({});
  const [resolvingForecastKey, setResolvingForecastKey] = useState(null);
  const [forecastResolveErrors, setForecastResolveErrors] = useState({});
  const [psReleaseInputs, setPsReleaseInputs] = useState({});
  const [applyingPsReleaseId, setApplyingPsReleaseId] = useState(null);
  const [psReleaseErrors, setPsReleaseErrors] = useState({});
  const [eaInputs, setEaInputs] = useState({});
  const [applyingEaId, setApplyingEaId] = useState(null);
  const [eaErrors, setEaErrors] = useState({});
  const [reconcilingCommKey, setReconcilingCommKey] = useState(null);
  const [commPromptErrors, setCommPromptErrors] = useState({});
  const [eomPayableCommissionsByClient, setEomPayableCommissionsByClient] = useState({});

  const categoryLabels = {
    grossPay: "Gross pay", eeNic: "Ee NIC", erNic: "Er NIC",
    studLoan: "Student loan", eePension: "Ee pension", erPension: "Er pension", paye: "PAYE",
  };

  const isTaskInDefaultList = useCallback((task, defaults) => {
    if (!defaults || !Array.isArray(defaults) || defaults.length === 0) return false;
    const taskTplId = task?.templateId || "";
    const taskNameNorm = (task?.name || task?.taskName || "").trim().toLowerCase();
    return defaults.some(dt => {
      if (dt.active === false) return false;
      if (taskTplId && dt.templateId && taskTplId === dt.templateId) return true;
      const dtNameNorm = (dt.name || dt.taskName || "").trim().toLowerCase();
      if (taskNameNorm && dtNameNorm && taskNameNorm === dtNameNorm) return true;
      return false;
    });
  }, []);

  // --- EOM DATA LOADING & EFFECTS ---
  const userEmailKey = String(auth?.user?.email || "anon").toLowerCase();

  useEffect(() => {
    let cancelled = false;
    const bootstrapKey = `${userEmailKey}::default::${eomMonthKey || ""}`;
    const cached = _eomBootstrapCacheByMonth.get(bootstrapKey);

    if (cached) {
      setEomAllTasks(cached.tasks || []);
      setEomStatusOverrides(cached.statusOverrides || []);
      setEomDefaultTasks(cached.defaultTasks || []);
      setEomClientSettings(cached.excludedClients || []);
      setEomTemplates(cached.templates || []);
      setEomPayableCommissionsByClient(cached.payableCommissionsByClient || {});
      setEomStatusLoading(false);
    } else {
      setEomStatusLoading(true);
    }
    setEomStatusError("");

    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_get_overview_bootstrap",
        monthKey: eomMonthKey,
      }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (cancelled) return;
        if (d.success) {
          const nextTasks = d.tasks || [];
          const nextStatuses = d.statusOverrides || [];
          const nextDefaults = d.defaultTasks || [];
          const nextExcluded = d.excludedClients || [];
          const nextTemplates = d.templates || [];
          const nextPayableComm = d.payableCommissionsByClient || {};
          setEomAllTasks(nextTasks);
          setEomStatusOverrides(nextStatuses);
          setEomDefaultTasks(nextDefaults);
          setEomClientSettings(nextExcluded);
          setEomTemplates(nextTemplates);
          setEomPayableCommissionsByClient(nextPayableComm);
          _eomBootstrapCacheByMonth.set(bootstrapKey, {
            tasks: nextTasks,
            statusOverrides: nextStatuses,
            defaultTasks: nextDefaults,
            excludedClients: nextExcluded,
            templates: nextTemplates,
            payableCommissionsByClient: nextPayableComm,
            cachedAt: Date.now(),
          });
        } else if (!cached) {
          const msg = d.error || "Failed to load EoM data";
          setEomStatusError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        }
      })
      .catch((e) => {
        if (!cancelled && !cached) setEomStatusError(isAdmin ? e.message : sanitizeSpreadsheetTerms(e.message));
      })
      .finally(() => {
        if (!cancelled) setEomStatusLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    userEmailKey,
    eomMonthKey,
    isAdmin,
    setEomAllTasks,
    setEomClientSettings,
    setEomDefaultTasks,
    setEomStatusError,
    setEomStatusLoading,
    setEomStatusOverrides,
    setEomTemplates,
  ]);

  useEffect(() => {
    if (eomStatusLoading) return;
    if (eomClientSettings === null || eomTemplates === null || eomDefaultTasks === null) return;
    const bootstrapKey = `${userEmailKey}::default::${eomMonthKey || ""}`;
    const prevBoot = _eomBootstrapCacheByMonth.get(bootstrapKey);
    _eomBootstrapCacheByMonth.set(bootstrapKey, {
      ...(prevBoot && typeof prevBoot === "object" ? prevBoot : {}),
      tasks: eomAllTasks || [],
      statusOverrides: eomStatusOverrides || [],
      defaultTasks: eomDefaultTasks || [],
      excludedClients: eomClientSettings || [],
      templates: eomTemplates || [],
      cachedAt: Date.now(),
    });
  }, [
    userEmailKey,
    eomAllTasks,
    eomClientSettings,
    eomDefaultTasks,
    eomMonthKey,
    eomStatusLoading,
    eomStatusOverrides,
    eomTemplates,
  ]);

  // Template loading effects moved below useCallback definitions

  const bankAccountsSeqRef = useRef(0);
  const bankAccountsAbortRef = useRef(null);

  useEffect(() => () => {
    if (bankAccountsAbortRef.current) bankAccountsAbortRef.current.abort();
  }, []);

  const fetchLiveBankAccounts = useCallback(async ({ showLoading = false } = {}) => {
    const seq = ++bankAccountsSeqRef.current;
    if (bankAccountsAbortRef.current) bankAccountsAbortRef.current.abort();
    const controller = new AbortController();
    bankAccountsAbortRef.current = controller;
    if (showLoading) {
      setEomBankAccountsLoading(true);
      setEomBankAccountsLoadResult(null);
    }
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ action: "eom_get_bank_accounts" }),
      });
      const d = await resp.json().catch(() => ({}));
      if (bankAccountsSeqRef.current !== seq) return;
      if (d.success) {
        const map = d.accountsByClient || {};
        setEomBankAccountsByClient(map);
        setEomBankAccountDetailsByClient(d.accountDetailsByClient || {});
        setEomCurrencySymbolByClient(d.currencySymbolByClient || {});
        setEomIsTransfersModeByClient(d.isTransfersModeByClient || {});
        setEomBankAccountsLoadedAt(d.loadedAt || "");
        if (showLoading) {
          const clientsProcessed = Object.keys(map).length;
          const accountsLoaded = Object.values(map).reduce(
            (sum, arr) => sum + (Array.isArray(arr) ? arr.length : 0),
            0
          );
          setEomBankAccountsLoadResult({
            success: true,
            clientsProcessed,
            accountsLoaded,
            failedClients: [],
          });
        }
      } else if (showLoading) {
        setEomBankAccountsLoadResult({ error: sanitizeErr(d.error, "Failed to refresh bank accounts") });
      }
    } catch (e) {
      if (e?.name === "AbortError" || bankAccountsSeqRef.current !== seq) return;
      console.error("eom_get_bank_accounts error:", e);
      if (showLoading) {
        setEomBankAccountsLoadResult({ error: sanitizeErr(e?.message, "Failed to refresh bank accounts") });
      }
    } finally {
      if (showLoading && bankAccountsSeqRef.current === seq) setEomBankAccountsLoading(false);
    }
  }, [
    setEomBankAccountDetailsByClient,
    setEomBankAccountsByClient,
    setEomBankAccountsLoadResult,
    setEomBankAccountsLoadedAt,
    setEomBankAccountsLoading,
    setEomCurrencySymbolByClient,
    sanitizeErr,
  ]);

  const isCashViewActive = eomSubView === "cash" || Boolean(eomCashPendingClient);
  useEffect(() => {
    if (!isCashViewActive) {
      setEomCashAccountsReady(false);
      return;
    }
    let cancelled = false;
    fetchLiveBankAccounts().finally(() => {
      if (!cancelled) setEomCashAccountsReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [isCashViewActive, fetchLiveBankAccounts]);

  useEffect(() => {
    if (!(eomSubView === "cash" || eomCashPendingClient)) return;
    const targetMonthKey = eomCashMonthKey;
    let cancelled = false;
    const controller = new AbortController();
    setEomCashProgressLoading(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({ action: "eom_get_cash_balance_progress", monthKey: targetMonthKey })
    })
      .then(r => r.json())
      .then(d => {
        if (cancelled) return;
        if (d.success) {
          setEomCashCompletedClients(d.completedClients || []);
          if (d.savedBreakdownsByClient && typeof d.savedBreakdownsByClient === "object") {
            setEomSavedBreakdownsByMonth((prev) => ({
              ...prev,
              [targetMonthKey]: d.savedBreakdownsByClient,
            }));
          }
        }
      })
      .catch(e => {
        if (e?.name === "AbortError") return;
        console.error("eom_get_cash_balance_progress error:", e);
      })
      .finally(() => {
        if (!cancelled) setEomCashProgressLoading(false);
      });
    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [eomCashMonthKey, eomCashPendingClient, eomSubView, setEomCashCompletedClients, setEomCashProgressLoading]);

  // Cash client effect moved below useCallback definitions

  useEffect(() => {
    if (sessionId) { setEomAlertDataReady(true); return; }
    const hasAlertCheckTask = (eomAllTasks || []).some(t => t.linkedFunction === "alert_check");
    if (!hasAlertCheckTask || isLoading) return;
    let cancelled = false;
    startTriage().finally(() => {
      if (!cancelled) setEomAlertDataReady(true);
    });
    return () => {
      cancelled = true;
    };
  }, [eomAllTasks, isLoading, sessionId, setEomAlertDataReady, startTriage]);

  const eomCashEligibleClients = useMemo(() => {
    const excludedNames = new Set((eomClientSettings || []).filter(c => c.excluded).map(c => c.clientName));
    const cashLinkedClientNames = new Set(
      (eomAllTasks || []).filter(t => t.active && t.linkedFunction === "cash_balance").map(t => t.clientName)
    );
    const managedLower = String(managedClient?.clientName || "").trim().toLowerCase();
    return (allOutgoingsClients || []).filter(c => {
      if (excludedNames.has(c.clientName) || !cashLinkedClientNames.has(c.clientName)) return false;
      if (managedLower && String(c.clientName || "").trim().toLowerCase() !== managedLower) return false;
      return true;
    });
  }, [allOutgoingsClients, eomClientSettings, eomAllTasks, managedClient]);

  // --- EOM HANDLERS ---
  const handleEomToggleClientExcluded = (clientName, excluded) => {
    setEomClientSettings(prev => {
      const list = prev || [];
      const existing = list.find(c => c.clientName === clientName);
      if (existing) return list.map(c => c.clientName === clientName ? { ...c, excluded } : c);
      return [...list, { clientName, excluded, sortOrder: null }];
    });
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_toggle_client_excluded", clientName, excluded })
    })
      .catch(e => console.error("eom_toggle_client_excluded error:", e));
  };

  const persistEomClientOrder = (draggedClientName, targetClientName, orderedClientList) => {
    if (!draggedClientName || draggedClientName === targetClientName) return;
    const fromIdx = orderedClientList.indexOf(draggedClientName);
    const toIdx = orderedClientList.indexOf(targetClientName);
    if (fromIdx === -1 || toIdx === -1) return;

    const reordered = [...orderedClientList];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);

    setEomClientSettings(prev => {
      const list = prev || [];
      return reordered.map((clientName, i) => {
        const existing = list.find(c => c.clientName === clientName);
        return { clientName, excluded: existing?.excluded || false, sortOrder: (i + 1) * 10 };
      });
    });

    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_reorder_clients", orderedClientNames: reordered })
    })
      .catch(e => console.error("eom_reorder_clients error:", e));
  };

  const reloadEomClientTasks = () => {
    setEomClientTasksLoading(true);
    setEomClientTasksError("");
    return Promise.all([
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_get_client_tasks" })
      }).then(r => r.json()),
      eomDefaultTasks === null
        ? fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "eom_get_default_tasks" })
        }).then(r => r.json())
        : Promise.resolve(null)
    ])
      .then(([tasksD, defaultD]) => {
        if (tasksD.success) setEomAllTasks(tasksD.tasks || []);
        else setEomClientTasksError(sanitizeErr(tasksD.error, "Failed to load tasks"));
        if (defaultD && defaultD.success) setEomDefaultTasks(defaultD.defaultTasks || []);
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to load tasks")))
      .finally(() => setEomClientTasksLoading(false));
  };

  const reloadEomTemplatesForPicker = useCallback(() => {
    setEomTemplatesError("");
    return fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_get_templates" })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) setEomTemplates(d.templates || []);
        else setEomTemplatesError(sanitizeErr(d.error, "Failed to load templates"));
      })
      .catch(e => setEomTemplatesError(sanitizeErr(e?.message, "Failed to load templates")));
  }, [setEomTemplates, setEomTemplatesError, sanitizeErr]);

  const reloadEomTemplateManager = useCallback(() => {
    setEomManagerLoading(true);
    setEomManagerError("");
    Promise.all([
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_get_templates" })
      }).then(r => r.json()),
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_get_client_tasks" })
      }).then(r => r.json()),
    ])
      .then(([templatesD, tasksD]) => {
        if (templatesD.success) setEomManagerTemplates(templatesD.templates || []);
        else setEomManagerError(templatesD.error || "Failed to load templates");
        if (tasksD.success) setEomManagerClientTasks(tasksD.tasks || []);
      })
      .catch(e => setEomManagerError(sanitizeErr(e?.message, "Failed to load templates")))
      .finally(() => setEomManagerLoading(false));
  }, [setEomManagerClientTasks, setEomManagerError, setEomManagerLoading, setEomManagerTemplates, sanitizeErr]);

  const handleLoadBankAccounts = () => {
    fetchLiveBankAccounts({ showLoading: true });
  };

  const buildInitialEomCashEntryAmounts = useCallback((clientName, monthKey) => {
    const rawDetails = (eomBankAccountDetailsByClient && eomBankAccountDetailsByClient[clientName]) || [];
    const accountNames = (eomBankAccountsByClient && eomBankAccountsByClient[clientName]) || [];
    const fetched = eomCashAutofetchResults?.[clientName] || null;
    const fetchedAccounts = Array.isArray(fetched?.accounts) ? fetched.accounts.filter((a) => a.included) : [];
    const configuredDetails =
      rawDetails.length > 0
        ? rawDetails
        : accountNames.length > 0
          ? accountNames.map((n) => ({ name: n, id: "" }))
          : fetchedAccounts.map((fa) => ({ name: fa.accountName || "Balance", id: fa.accountId || "" }));

    const savedEntry = eomSavedBreakdownsByMonth?.[monthKey]?.[clientName] || null;
    const savedAccounts =
      Array.isArray(savedEntry?.accounts) && savedEntry.accounts.length > 0
        ? savedEntry.accounts
        : Array.isArray(fetched?.pulseAccounts) && fetched.pulseAccounts.length > 0
          ? fetched.pulseAccounts
          : [];
    const fallbackNum =
      savedEntry?.fallbackCellNumericValue !== null && savedEntry?.fallbackCellNumericValue !== undefined
        ? savedEntry.fallbackCellNumericValue
        : fetched?.hasPulseClosingBalance && fetched?.pulseClosingTotal !== null && fetched?.pulseClosingTotal !== undefined
          ? fetched.pulseClosingTotal
          : null;

    const initial = {};
    const legacyMeta = {};
    if (configuredDetails.length > 0) {
      const rec = reconcileConfiguredAndSavedBankAccounts({
        configuredAccounts: configuredDetails,
        savedAccounts,
        singleCellFallbackAmount: fallbackNum,
      });
      rec.matchedRows.forEach((row) => {
        initial[row.name] =
          row.hasSavedAmount && row.amount !== null && row.amount !== undefined
            ? String(row.amount)
            : "";
      });
      rec.unmatchedSavedRows.forEach((legacyRow) => {
        initial[legacyRow.name] = String(legacyRow.amount ?? "");
        legacyMeta[legacyRow.name] = {
          accountId: legacyRow.accountId || "",
          accountRole: legacyRow.accountRole || "operating",
          isLegacyUnmatched: true,
        };
      });
    } else if (savedAccounts.length > 0) {
      savedAccounts.forEach((sa) => {
        const nm = String(sa?.name || "Balance").trim() || "Balance";
        initial[nm] = sa?.amount !== null && sa?.amount !== undefined ? String(sa.amount) : "";
        legacyMeta[nm] = {
          accountId: sa?.accountId || "",
          accountRole: sa?.accountRole || "operating",
          isLegacyUnmatched: true,
        };
      });
    } else {
      initial["Balance"] = fallbackNum !== null && fallbackNum !== undefined ? String(fallbackNum) : "";
    }
    return { initial, legacyMeta };
  }, [eomBankAccountDetailsByClient, eomBankAccountsByClient, eomCashAutofetchResults, eomSavedBreakdownsByMonth]);

  const setupEntryForClient = useCallback((clientName) => {
    setEomCashEntryClient(clientName);
    eomCashEntryDirtyRef.current = false;
    const { initial, legacyMeta } = buildInitialEomCashEntryAmounts(clientName, eomCashMonthKey);
    setEomCashEntryAmounts(initial);
    setEomCashLegacyAccountMeta(legacyMeta);
    setEomCashSaveStatus("idle");
    setEomCashSaveError("");
  }, [buildInitialEomCashEntryAmounts, eomCashMonthKey, setEomCashEntryAmounts, setEomCashEntryClient, setEomCashSaveError, setEomCashSaveStatus]);

  const fetchSingleClientCashBalance = useCallback(async (clientName, monthKey, { force = false } = {}) => {
    if (!clientName || !monthKey || isReadOnly) return;
    const clientObj = (allOutgoingsClients || []).find((c) => c.clientName === clientName);
    if (!clientObj || (!clientObj.clientId && !clientObj.clientName)) return;
    const reqKey = `${monthKey}::${clientName}`;
    if (!force && (eomCashAutofetchResults?.[clientName]?.monthKey === monthKey || eomCashInFlightRef.current.has(reqKey))) {
      return;
    }
    eomCashInFlightRef.current.add(reqKey);
    setEomCashClientFetching((prev) => ({ ...prev, [reqKey]: true }));
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_autofetch_cash_balances",
          monthKey,
          clients: [{
            ...(clientObj.clientId ? { clientId: clientObj.clientId } : {}),
            clientName: clientObj.clientName,
          }],
        }),
      });
      const d = await resp.json().catch(() => ({}));
      if (eomCashMonthRef.current !== monthKey) return;
      if (resp.ok && d?.success && Array.isArray(d.results) && d.results[0]) {
        const resItem = d.results[0];
        setEomCashAutofetchResults((prev) => ({ ...prev, [clientName]: resItem }));
        setEomBankReconByMonth((prev) => ({
          ...prev,
          [monthKey]: { ...(prev[monthKey] || {}), [clientName]: resItem },
        }));
      } else if (resp.status !== 403) {
        setEomCashAutofetchResults((prev) => ({
          ...prev,
          [clientName]: {
            clientName,
            monthKey,
            accountingTool: "None",
            status: "error",
            accounts: [],
            note: d?.error || "Could not fetch accounting balances.",
          },
        }));
      }
    } catch (err) {
      if (eomCashMonthRef.current === monthKey) {
        setEomCashAutofetchResults((prev) => ({
          ...prev,
          [clientName]: {
            clientName,
            monthKey,
            accountingTool: "None",
            status: "error",
            accounts: [],
            note: err?.message || "Could not fetch accounting balances.",
          },
        }));
      }
    } finally {
      eomCashInFlightRef.current.delete(reqKey);
      setEomCashClientFetching((prev) => {
        if (!prev[reqKey]) return prev;
        const next = { ...prev };
        delete next[reqKey];
        return next;
      });
    }
  }, [allOutgoingsClients, eomCashAutofetchResults, isReadOnly]);

  const handleAutofetchCashBalances = async () => {
    if (isReadOnly || !eomCashEligibleClients.length || !eomCashMonthKey) return;
    setEomCashAutofetching(true);
    setEomCashAutofetchError("");
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_autofetch_cash_balances",
          monthKey: eomCashMonthKey,
          forceRefresh: true,
          clients: eomCashEligibleClients.map((c) => ({
            ...(c.clientId ? { clientId: c.clientId } : {}),
            clientName: c.clientName,
          })),
        }),
      });
      const d = await resp.json().catch(() => ({}));
      if (!resp.ok || !d?.success) {
        setEomCashAutofetchError(sanitizeErr(d?.error, "Failed to auto-fetch bank balances"));
        return;
      }
      const nextMap = {};
      (d.results || []).forEach((r) => {
        if (r?.clientName) nextMap[r.clientName] = r;
      });
      setEomCashAutofetchResults(nextMap);
      setEomBankReconByMonth((prev) => ({
        ...prev,
        [eomCashMonthKey]: { ...(prev[eomCashMonthKey] || {}), ...nextMap },
      }));
    } catch (err) {
      setEomCashAutofetchError(sanitizeErr(err?.message, "Failed to auto-fetch bank balances"));
    } finally {
      setEomCashAutofetching(false);
    }
  };

  const fetchBankReconForClients = useCallback(async (clientsList = [], targetMonthKey, { forceRefresh = false } = {}) => {
    if (!targetMonthKey || isReadOnly) return;
    const validClients = (clientsList || [])
      .map((item) => {
        const name = typeof item === "string" ? item : item?.clientName;
        if (!name) return null;
        const matched = (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === String(name).trim().toLowerCase()
        );
        return {
          ...(matched?.clientId ? { clientId: matched.clientId } : (item?.clientId ? { clientId: item.clientId } : {})),
          clientName: matched?.clientName || name,
        };
      })
      .filter(Boolean);
    if (validClients.length === 0) return;

    const isBulk = validClients.length > 1;
    const singleKey = !isBulk ? `${targetMonthKey}::${validClients[0].clientName}` : "";
    if (!forceRefresh && singleKey && eomBankReconInFlightRef.current.has(singleKey)) {
      return;
    }

    if (isBulk) {
      setEomBankReconChecking(true);
      setEomBankReconError("");
    } else if (singleKey) {
      eomBankReconInFlightRef.current.add(singleKey);
      setEomBankReconClientLoading((prev) => ({ ...prev, [singleKey]: true }));
    }

    try {
      const chunks = [];
      for (let i = 0; i < validClients.length; i += 60) {
        chunks.push(validClients.slice(i, i + 60));
      }
      const aggregated = {};
      for (const chunk of chunks) {
        const resp = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "eom_get_bank_recon_status",
            monthKey: targetMonthKey,
            forceRefresh: Boolean(forceRefresh),
            clients: chunk,
          }),
        });
        const d = await resp.json().catch(() => ({}));
        if (!resp.ok || !d?.success) {
          throw new Error(d?.error || "Failed to check bank reconciliation status");
        }
        (d.results || []).forEach((r) => {
          if (r?.clientName) aggregated[r.clientName] = r;
        });
      }

      setEomBankReconByMonth((prev) => ({
        ...prev,
        [targetMonthKey]: { ...(prev[targetMonthKey] || {}), ...aggregated },
      }));
      if (targetMonthKey === eomCashMonthRef.current) {
        setEomCashAutofetchResults((prev) => ({ ...prev, ...aggregated }));
      }
    } catch (err) {
      if (isBulk) {
        setEomBankReconError(sanitizeErr(err?.message, "Failed to check bank reconciliation status"));
      }
    } finally {
      if (isBulk) {
        setEomBankReconChecking(false);
      } else if (singleKey) {
        eomBankReconInFlightRef.current.delete(singleKey);
        setEomBankReconClientLoading((prev) => {
          if (!prev[singleKey]) return prev;
          const next = { ...prev };
          delete next[singleKey];
          return next;
        });
      }
    }
  }, [allOutgoingsClients, isReadOnly, sanitizeErr]);

  const handleApproveAllCleanCashBalances = async () => {
    if (isReadOnly) return;
    const cleanQueue = eomCashEligibleClients.filter((c) => {
      if ((eomCashCompletedClients || []).includes(c.clientName)) return false;
      const fetched = eomCashAutofetchResults?.[c.clientName];
      return fetched?.status === "reconciled" && Array.isArray(fetched.accounts) && fetched.accounts.some((a) => a.included);
    });
    if (cleanQueue.length === 0) return;

    setEomCashBatchSaving(true);
    setEomCashAutofetchError("");
    try {
      for (const client of cleanQueue) {
        const fetched = eomCashAutofetchResults[client.clientName];
        const cfgDetails = (eomBankAccountDetailsByClient && eomBankAccountDetailsByClient[client.clientName]) || [];
        const taxReserveCfg = cfgDetails.filter((d) => d?.accountRole === "tax_reserve");
        const normMatchKey = (s) => String(s || "").trim().toLowerCase().replace(/[^a-z0-9]/g, "");
        const isTaxReserveFetched = (a) => {
          if (a?.accountRole === "tax_reserve") return true;
          const aid = String(a?.accountId || "").trim().toLowerCase();
          const anm = normMatchKey(a?.accountName);
          return taxReserveCfg.some(
            (tr) => (aid && tr?.id && String(tr.id).trim().toLowerCase() === aid) || (anm && normMatchKey(tr?.name) === anm)
          );
        };
        const selectedForSave = [];
        const seenKeys = new Set();
        for (const a of fetched.accounts || []) {
          const isTr = isTaxReserveFetched(a);
          if (!a.included && !isTr) continue;
          const dedupeKey = String(a.accountId || "").trim().toLowerCase() || normMatchKey(a.accountName);
          if (dedupeKey && seenKeys.has(dedupeKey)) continue;
          if (dedupeKey) seenKeys.add(dedupeKey);
          const role = isTr ? "tax_reserve" : (a.accountRole === "savings" ? "savings" : "operating");
          selectedForSave.push({
            name: a.accountName,
            ...(a.accountId ? { accountId: a.accountId } : {}),
            accountRole: role,
            amount: Math.round(Number(a.hasStatementBalance ? a.statementBalance : a.closingXeroBalance || 0) * 100) / 100,
          });
        }
        const bankBreakdown = selectedForSave;
        const amounts = bankBreakdown.map((b) => b.amount);
        const r = await fetch("/api/triage", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "eom_save_cash_balance",
            ...(client.clientId ? { clientId: client.clientId } : {}),
            clientName: client.clientName,
            monthKey: eomCashMonthKey,
            amounts,
            bankBreakdown,
          }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok || !d?.success) {
          setEomCashAutofetchError(`Failed saving ${client.clientName}: ${sanitizeErr(d?.error, "Unknown error")}`);
          break;
        }
        setEomCashCompletedClients((prev) => Array.from(new Set([...(prev || []), client.clientName])));
        setEomSavedBreakdownsByMonth((prev) => ({
          ...prev,
          [eomCashMonthKey]: {
            ...(prev[eomCashMonthKey] || {}),
            [client.clientName]: {
              monthKey: eomCashMonthKey,
              total: bankBreakdown.reduce((s, b) => s + (Number(b.amount) || 0), 0),
              accounts: bankBreakdown,
              source: "eom_cash_balance",
              updatedAt: new Date().toISOString(),
              fallbackCellNumericValue: null,
            },
          },
        }));
        const completedTaskId = d.completedTaskId;
        setEomStatusOverrides((prev) => {
          const matchingTasks = (eomAllTasks || []).filter(
            (t) => t.clientName === client.clientName && (
              t.linkedFunction === "cash_balance" ||
              (completedTaskId && t.taskId === completedTaskId) ||
              (t.name && t.name.toLowerCase().includes("closing balance"))
            )
          );
          const taskIds = new Set(matchingTasks.map((t) => t.taskId));
          if (completedTaskId) taskIds.add(completedTaskId);
          const withoutThese = (prev || []).filter((s) => !(s.clientName === client.clientName && taskIds.has(s.taskId)));
          const newOverrides = Array.from(taskIds).map((tId) => ({ clientName: client.clientName, taskId: tId, status: "done" }));
          return [...withoutThese, ...newOverrides];
        });
      }
    } finally {
      setEomCashBatchSaving(false);
    }
  };

  const startCashFlow = () => {
    const allClientNames = eomCashEligibleClients.map(c => c.clientName);
    const queue = allClientNames.filter(name => !(eomCashCompletedClients || []).includes(name));
    if (queue.length === 0) return;
    setEomCashFlowQueue(queue);
    setEomCashFlowIndex(0);
    setupEntryForClient(queue[0]);
    setEomCashSubView("flow");
  };

  const selectSingleCashClient = useCallback((clientName) => {
    setupEntryForClient(clientName);
    setEomCashSubView("single");
  }, [setEomCashSubView, setupEntryForClient]);

  // --- EFFECTS THAT DEPEND ON CALLBACKS ---

  useEffect(() => {
    if (!eomShowTemplateManager) return;
    reloadEomTemplateManager();
  }, [eomShowTemplateManager, reloadEomTemplateManager]);

  useEffect(() => {
    if (!eomCashPendingClient || !eomCashAccountsReady) return;
    selectSingleCashClient(eomCashPendingClient);
    setEomCashPendingClient("");
  }, [eomCashAccountsReady, eomCashPendingClient, selectSingleCashClient, setEomCashPendingClient]);

  useEffect(() => {
    if (eomSubView !== "overview" || !eomDetailClient || !overviewReconTargetMonthKey || isReadOnly) return;
    if (eomShowTemplateManager || eomShowExcludedManager || eomShowDefaultTasksManager) return;
    const autoKey = `${overviewReconTargetMonthKey}::${eomDetailClient}`;
    if (eomBankReconByMonth?.[overviewReconTargetMonthKey]?.[eomDetailClient]) return;
    if (eomDetailReconAutoTriedRef.current.has(autoKey)) return;
    eomDetailReconAutoTriedRef.current.add(autoKey);
    fetchBankReconForClients([eomDetailClient], overviewReconTargetMonthKey, { forceRefresh: false });
  }, [
    eomBankReconByMonth,
    eomDetailClient,
    eomShowDefaultTasksManager,
    eomShowExcludedManager,
    eomShowTemplateManager,
    eomSubView,
    fetchBankReconForClients,
    isReadOnly,
    overviewReconTargetMonthKey,
  ]);

  useEffect(() => {
    if (eomSubView !== "cash") return;
    if (eomCashSubView !== "single" && eomCashSubView !== "flow") return;
    if (!eomCashEntryClient || !eomCashMonthKey) return;
    fetchSingleClientCashBalance(eomCashEntryClient, eomCashMonthKey);
  }, [eomSubView, eomCashSubView, eomCashEntryClient, eomCashMonthKey, fetchSingleClientCashBalance]);

  useEffect(() => {
    if (eomSubView !== "cash") return;
    if (eomCashSubView !== "single" && eomCashSubView !== "flow") return;
    if (!eomCashEntryClient || eomCashEntryDirtyRef.current) return;
    const savedEntry = eomSavedBreakdownsByMonth?.[eomCashMonthKey]?.[eomCashEntryClient] || null;
    const fetched = eomCashAutofetchResults?.[eomCashEntryClient] || null;
    const hasSavedAccounts = Array.isArray(savedEntry?.accounts) && savedEntry.accounts.length > 0;
    const hasPulseAccounts = Array.isArray(fetched?.pulseAccounts) && fetched.pulseAccounts.length > 0;
    const hasFallbackVal =
      (savedEntry?.fallbackCellNumericValue !== null && savedEntry?.fallbackCellNumericValue !== undefined) ||
      Boolean(fetched?.hasPulseClosingBalance && fetched?.pulseClosingTotal !== null && fetched?.pulseClosingTotal !== undefined);
    const hasAnyEntered = Object.values(eomCashEntryAmounts || {}).some((v) => String(v ?? "").trim() !== "");
    if (!hasAnyEntered && (hasSavedAccounts || hasPulseAccounts || hasFallbackVal)) {
      const { initial, legacyMeta } = buildInitialEomCashEntryAmounts(eomCashEntryClient, eomCashMonthKey);
      setEomCashEntryAmounts(initial);
      setEomCashLegacyAccountMeta(legacyMeta);
      return;
    }
    const configured = (eomBankAccountsByClient && eomBankAccountsByClient[eomCashEntryClient]) || [];
    if (configured.length > 0) return;
    const keys = Object.keys(eomCashEntryAmounts || {});
    if (!(keys.length === 1 && keys[0] === "Balance" && eomCashEntryAmounts.Balance === "")) return;
    const included = Array.isArray(fetched?.accounts) ? fetched.accounts.filter((a) => a.included) : [];
    if (included.length === 0) return;
    const nextBlank = {};
    included.forEach((fa) => {
      nextBlank[fa.accountName || "Balance"] = "";
    });
    setEomCashEntryAmounts(nextBlank);
  }, [
    buildInitialEomCashEntryAmounts,
    eomBankAccountsByClient,
    eomCashAutofetchResults,
    eomCashEntryAmounts,
    eomCashEntryClient,
    eomCashMonthKey,
    eomCashSubView,
    eomSavedBreakdownsByMonth,
    eomSubView,
    setEomCashEntryAmounts,
  ]);

  const handleCashSkip = () => {
    const nextIndex = eomCashFlowIndex + 1;
    if (nextIndex >= eomCashFlowQueue.length) { setEomCashSubView("list"); return; }
    setEomCashFlowIndex(nextIndex);
    setupEntryForClient(eomCashFlowQueue[nextIndex]);
  };

  const handleCashSave = () => {
    if (isReadOnly) return;
    const client = (allOutgoingsClients || []).find(c => c.clientName === eomCashEntryClient);
    if (!client) return;
    const amounts = Object.values(eomCashEntryAmounts);
    const detailsForClient = (eomBankAccountDetailsByClient && eomBankAccountDetailsByClient[eomCashEntryClient]) || [];
    const fetchedForSave = eomCashAutofetchResults?.[eomCashEntryClient] || null;
    const fetchedAccountsForSave = Array.isArray(fetchedForSave?.accounts) ? fetchedForSave.accounts : [];
    const bankBreakdown = Object.entries(eomCashEntryAmounts).map(([name, val]) => {
      const detailMatch = detailsForClient.find(
        (d) => String(d?.name || "").trim().toLowerCase() === String(name || "").trim().toLowerCase()
      );
      const legacyInfo = eomCashLegacyAccountMeta?.[name] || null;
      const fetchedMatch = matchFetchedAccount(name, detailsForClient, fetchedAccountsForSave);
      const resolvedAccountId =
        String(detailMatch?.id || detailMatch?.accountId || legacyInfo?.accountId || fetchedMatch?.accountId || "").trim();
      const resolvedRole = detailMatch?.accountRole || legacyInfo?.accountRole || "";
      return {
        name,
        ...(resolvedAccountId ? { accountId: resolvedAccountId } : {}),
        ...(resolvedRole ? { accountRole: resolvedRole } : {}),
        amount: val === "" || val === null || val === undefined ? 0 : parseFloat(val) || 0,
      };
    });
    const savedClientName = eomCashEntryClient;
    const savedMonthKey = eomCashMonthKey;
    setEomCashSaveStatus("saving");
    setEomCashSaveError("");
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_cash_balance",
        ...(client.clientId ? { clientId: client.clientId } : {}),
        clientName: savedClientName, monthKey: savedMonthKey, amounts, bankBreakdown
      })
    })
      .then(r => r.json())
      .then(d => {
        if (!d.success) { setEomCashSaveStatus("error"); setEomCashSaveError(isAdmin ? (d.error || "Failed to save") : sanitizeSpreadsheetTerms(d.error || "Failed to save")); return; }
        eomCashEntryDirtyRef.current = false;
        setEomCashCompletedClients(prev => Array.from(new Set([...(prev || []), savedClientName])));
        setEomSavedBreakdownsByMonth((prev) => ({
          ...prev,
          [savedMonthKey]: {
            ...(prev[savedMonthKey] || {}),
            [savedClientName]: {
              monthKey: savedMonthKey,
              total: bankBreakdown.reduce((s, b) => s + (Number(b.amount) || 0), 0),
              accounts: bankBreakdown,
              source: "eom_cash_balance",
              updatedAt: new Date().toISOString(),
              fallbackCellNumericValue: null,
            },
          },
        }));

        // Optimistically mark the task as done for this client in eomStatusOverrides
        const completedTaskId = d.completedTaskId;
        setEomStatusOverrides(prev => {
          const matchingTasks = (eomAllTasks || []).filter(
            t => t.clientName === savedClientName && (
              t.linkedFunction === "cash_balance" ||
              (completedTaskId && t.taskId === completedTaskId) ||
              (t.name && t.name.toLowerCase().includes("closing balance"))
            )
          );
          const taskIds = new Set(matchingTasks.map(t => t.taskId));
          if (completedTaskId) taskIds.add(completedTaskId);
          const withoutThese = (prev || []).filter(s => !(s.clientName === savedClientName && taskIds.has(s.taskId)));
          const newOverrides = Array.from(taskIds).map(tId => ({ clientName: savedClientName, taskId: tId, status: "done" }));
          return [...withoutThese, ...newOverrides];
        });

        fetchSingleClientCashBalance(savedClientName, savedMonthKey, { force: true });

        if (eomCashSubView === "flow") handleCashSkip();
        else setEomCashSubView("list");
      })
      .catch(e => { setEomCashSaveStatus("error"); setEomCashSaveError(isAdmin ? e.message : sanitizeSpreadsheetTerms(e.message)); });
  };

  const handleEomCreateBackup = (taskId, targetClientName = eomDetailClient) => {
    if (isReadOnly) return;
    const client = (allOutgoingsClients || []).find(c => c.clientName === targetClientName);
    if (!client) return;
    setEomBackupRunning(taskId);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_create_dashboard_backup",
        ...(client.clientId ? { clientId: client.clientId } : {}),
        clientName: targetClientName,
        workMonthKey: eomMonthKey
      })
    })
      .then(r => r.json())
      .then(d => {
        if (!d.success) { setEomClientTasksError(sanitizeErr(d.error, "Failed to create backup")); return; }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === targetClientName && s.taskId === taskId));
          return [...withoutThis, { clientName: targetClientName, taskId, status: "done" }];
        });
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to create backup")))
      .finally(() => setEomBackupRunning(""));
  };

  const handlePushOutgoingsTaskDone = (clientName, taskId) => {
    const targetClient = typeof clientName === "object" ? clientName.clientName : clientName;
    const targetTaskId = typeof clientName === "object" ? clientName.taskId : taskId;
    if (!targetClient || !targetTaskId) return;
    setEomStatusOverrides(prev => {
      const withoutThis = (prev || []).filter(s => !(s.clientName === targetClient && s.taskId === targetTaskId));
      return [...withoutThis, { clientName: targetClient, taskId: targetTaskId, status: "done" }];
    });
  };

  const handleCashflowReconTaskDone = (clientName, taskId) => {
    const targetClient = typeof clientName === "object" ? clientName.clientName : clientName;
    const targetTaskId = typeof clientName === "object" ? clientName.taskId : taskId;
    if (!targetClient || !targetTaskId) return;
    handleEomStatusChange(targetTaskId, "done", targetClient);
  };

  const handleRevenueCheckTaskDone = (clientName, taskId) => {
    const targetClient = typeof clientName === "object" ? clientName.clientName : clientName;
    if (!targetClient) return;
    const rawTaskId = typeof clientName === "object" ? clientName.taskId : taskId;
    const passedTaskId = rawTaskId && rawTaskId !== "revenue_check" ? rawTaskId : "";
    const linkedTask = (eomAllTasks || []).find(t =>
      t.clientName === targetClient &&
      t.active !== false &&
      (t.linkedFunction === "revenue_check" ||
        String(t.name || "").toLowerCase().includes("compare dashboard month") ||
        String(t.name || "").toLowerCase().includes("revenue comparison"))
    );
    const targetTaskId = passedTaskId || linkedTask?.taskId;
    if (!targetTaskId) return;
    handleEomStatusChange(targetTaskId, "done", targetClient);
  };

  const handleEomMarkActual = (taskId, targetClientName = eomDetailClient, confirmFormulaOverride = false) => {
    if (isReadOnly) return;
    const client = (allOutgoingsClients || []).find(c => c.clientName === targetClientName);
    if (!client) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    setEomMarkActualRunning(taskId);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_mark_month_actual",
        ...(client.clientId ? { clientId: client.clientId } : {}),
        clientName: targetClientName,
        workMonthKey: eomMonthKey,
        ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d?.requiresFormulaOverride) {
          setFormulaOverridePrompt({
            conflicts: d.formulaConflicts || [],
            message: sanitizeErr(d.error, ""),
            onConfirmAction: () => handleEomMarkActual(taskId, targetClientName, true),
          });
          return;
        }
        if (!d.success) { setEomClientTasksError(sanitizeErr(d.error, "Failed to mark month actual")); return; }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === targetClientName && s.taskId === taskId));
          return [...withoutThis, { clientName: targetClientName, taskId, status: "done" }];
        });
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to mark month actual")))
      .finally(() => setEomMarkActualRunning(""));
  };

  const handleOpenNbExcludeModal = (taskId, targetClientName = eomDetailClient) => {
    const client = (allOutgoingsClients || []).find(c => c.clientName === targetClientName);
    if (!client) {
      setEomClientTasksError(isAdmin ? `Client sheet not found for ${targetClientName}` : `Client configuration not found for ${targetClientName}`);
      return;
    }
    setEomNbExcludeError("");
    setEomNbExcludeMode("target");
    setEomNbExcludeModal({
      taskId,
      clientName: targetClientName,
      clientId: client.clientId || "",
    });
  };

  const handleConfirmNbExclude = () => {
    if (isReadOnly || !eomNbExcludeModal) return;
    const { taskId, clientName, clientId } = eomNbExcludeModal;
    setEomNbExcludeRunning(true);
    setEomNbExcludeError("");

    fetch("/api/triage", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_mark_nb_exclude",
        ...(clientId ? { clientId } : {}),
        clientName,
        workMonthKey: eomMonthKey,
        mode: eomNbExcludeMode,
      })
    })
      .then(r => r.json())
      .then(d => {
        if (!d.success) {
          setEomNbExcludeError(sanitizeErr(d.error, "Failed to mark month to not include new business to find"));
          return;
        }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === clientName && s.taskId === taskId));
          return [...withoutThis, { clientName, taskId, status: "done" }];
        });
        setEomNbExcludeModal(null);
      })
      .catch(e => setEomNbExcludeError(sanitizeErr(e?.message, "Failed to mark month to not include new business to find")))
      .finally(() => setEomNbExcludeRunning(false));
  };

  const handleEomStatusChange = (taskId, newStatus, targetClientName = eomDetailClient) => {
    if (isReadOnly) return;
    setEomStatusOverrides(prev => {
      const withoutThis = (prev || []).filter(s => !(s.clientName === targetClientName && s.taskId === taskId));
      return [...withoutThis, { clientName: targetClientName, taskId, status: newStatus }];
    });

    const existingIdx = eomStatusQueueRef.current.findIndex(u => u.clientName === targetClientName && u.taskId === taskId && u.monthKey === eomMonthKey);
    if (existingIdx !== -1) {
      eomStatusQueueRef.current[existingIdx].status = newStatus;
    } else {
      eomStatusQueueRef.current.push({ clientName: targetClientName, taskId, monthKey: eomMonthKey, status: newStatus });
    }

    if (eomStatusTimerRef.current) clearTimeout(eomStatusTimerRef.current);

    eomStatusTimerRef.current = setTimeout(() => {
      const updates = [...eomStatusQueueRef.current];
      eomStatusQueueRef.current = [];

      if (updates.length > 0) {
        fetch("/api/triage", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action: "eom_update_task_status_batch", updates })
        })
          .then(r => r.json())
          .then(d => {
            if (!d.success) setEomClientTasksError(sanitizeErr(d.error, "Failed to save status batch"));
          })
          .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to save status batch")));
      }
    }, 1000);
  };

  const handleEomAddTask = () => {
    if (eomAddTaskMode === "template" && !eomCreatingNewTemplate && !eomNewTaskTemplateId) return;
    if (eomAddTaskMode === "template" && eomCreatingNewTemplate && !eomNewTemplateName.trim()) return;
    if (eomAddTaskMode === "custom" && !eomNewTaskName.trim()) return;
    setEomAddTaskSaving(true);

    let templateIdToSave = eomNewTaskTemplateId;
    let customNameToSave = eomAddTaskMode === "custom" ? eomNewTaskName.trim() : undefined;

    if (eomAddTaskMode === "template" && eomNewTaskTemplateId.startsWith("custom_def:")) {
      const defId = eomNewTaskTemplateId.replace("custom_def:", "");
      const defTask = (eomDefaultTasks || []).find(t => t.defaultTaskId === defId);
      templateIdToSave = undefined;
      customNameToSave = defTask?.taskName || defTask?.name || "";
    }

    const finishAdd = (templateId) => {
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "eom_save_client_task", clientName: eomDetailClient,
          templateId: eomAddTaskMode === "template" && !customNameToSave ? templateId : undefined,
          taskName: customNameToSave,
          clientNotes: eomNewTaskNotes.trim()
        })
      })
        .then(r => r.json())
        .then(d => {
          if (d.success) {
            const createdNewTemplate = eomCreatingNewTemplate;
            setEomAddTaskMode(""); setEomNewTaskTemplateId(""); setEomNewTaskName(""); setEomNewTaskNotes("");
            setEomCreatingNewTemplate(false); setEomNewTemplateName("");
            if (createdNewTemplate) reloadEomTemplatesForPicker();
            reloadEomClientTasks();
          } else {
            setEomClientTasksError(sanitizeErr(d.error, "Failed to add task"));
          }
        })
        .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to add task")))
        .finally(() => setEomAddTaskSaving(false));
    };

    if (eomAddTaskMode === "template" && eomCreatingNewTemplate) {
      fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_save_template", name: eomNewTemplateName.trim() })
      })
        .then(r => r.json())
        .then(d => { if (d.success) finishAdd(d.templateId); else setEomAddTaskSaving(false); })
        .catch(e => { console.error("eom_save_template error:", e); setEomAddTaskSaving(false); });
    } else {
      finishAdd(templateIdToSave);
    }
  };

  const handleEomSaveNotes = (task, targetClientName = eomDetailClient) => {
    setEomActionBusy(`notes_${task.taskId}`);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_client_task", taskId: task.taskId, clientName: targetClientName,
        templateId: task.templateId || undefined, taskName: task.templateId ? undefined : task.name,
        clientNotes: eomNotesDraft, active: true
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) { setEomEditingNotesFor(""); reloadEomClientTasks(); }
        else setEomClientTasksError(d.error || "Failed to save notes");
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to save notes")))
      .finally(() => setEomActionBusy(""));
  };

  const handleEomSaveName = (task, targetClientName = eomDetailClient) => {
    if (!eomNameDraft.trim()) return;
    setEomActionBusy(`name_${task.taskId}`);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_client_task", taskId: task.taskId, clientName: targetClientName,
        taskName: eomNameDraft.trim(), clientNotes: task.clientNotes, active: true
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) { setEomEditingNameFor(""); reloadEomClientTasks(); }
        else setEomClientTasksError(d.error || "Failed to save name");
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to save name")))
      .finally(() => setEomActionBusy(""));
  };

  const handleEomSaveNotelet = async () => {
    if (!eomEditingNotelet) return;
    setEomNoteletSaving(true);
    const { taskId, clientName } = eomEditingNotelet;
    const newText = eomNoteletDraft.trim();

    setEomStatusOverrides(prev => {
      const list = prev || [];
      const existing = list.find(s => s.clientName === clientName && s.taskId === taskId);
      const withoutThis = list.filter(s => !(s.clientName === clientName && s.taskId === taskId));
      return [...withoutThis, { clientName, taskId, status: existing?.status || "pending", notelet: newText }];
    });

    try {
      await fetch("/api/triage", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_update_task_notelet", clientName, taskId, monthKey: eomMonthKey, notelet: newText })
      });
    } catch (e) { console.error(e); }
    finally {
      setEomNoteletSaving(false);
      setEomEditingNotelet(null);
    }
  };

  const handleEomToggleTaskActive = (task) => {
    setEomActionBusy(`toggle_${task.taskId}`);
    return fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_client_task", taskId: task.taskId, clientName: eomDetailClient,
        templateId: task.templateId || undefined, taskName: task.templateId ? undefined : task.name,
        clientNotes: task.clientNotes, active: !task.active
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) reloadEomClientTasks();
        else setEomClientTasksError(d.error || "Failed to update task");
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to update task")))
      .finally(() => {
        setEomActionBusy("");
        setEomDeactivateConfirm(null);
      });
  };

  const persistEomTaskOrder = (draggedTaskId, targetTaskId, targetClientName = eomDetailClient) => {
    if (!draggedTaskId || draggedTaskId === targetTaskId) return;
    const active = (eomAllTasks || []).filter(t => t.clientName === targetClientName && t.active).sort((a, b) => a.sortOrder - b.sortOrder);
    const fromIdx = active.findIndex(t => t.taskId === draggedTaskId);
    const toIdx = active.findIndex(t => t.taskId === targetTaskId);
    if (fromIdx === -1 || toIdx === -1) return;

    const reordered = [...active];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    const orderedTaskIds = reordered.map(t => t.taskId);

    setEomAllTasks(prev => (prev || []).map(t => {
      const newIdx = orderedTaskIds.indexOf(t.taskId);
      return newIdx === -1 ? t : { ...t, sortOrder: (newIdx + 1) * 10 };
    }));

    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_reorder_tasks", clientName: targetClientName, orderedTaskIds })
    })
      .catch(e => console.error("eom_reorder_tasks error:", e));
  };

  const persistEomTemplateOrder = (draggedTemplateId, targetTemplateId) => {
    if (!draggedTemplateId || draggedTemplateId === targetTemplateId) return;
    const ordered = (eomManagerTemplates || []).slice().sort((a, b) => a.sortOrder - b.sortOrder);
    const fromIdx = ordered.findIndex(t => t.templateId === draggedTemplateId);
    const toIdx = ordered.findIndex(t => t.templateId === targetTemplateId);
    if (fromIdx === -1 || toIdx === -1) return;

    const reordered = [...ordered];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    const orderedTemplateIds = reordered.map(t => t.templateId);

    const applyNewOrder = (list) => (list || []).map(t => {
      const newIdx = orderedTemplateIds.indexOf(t.templateId);
      return newIdx === -1 ? t : { ...t, sortOrder: (newIdx + 1) * 10 };
    });
    setEomManagerTemplates(prev => applyNewOrder(prev));
    setEomTemplates(prev => prev ? applyNewOrder(prev) : prev);

    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_reorder_templates", orderedTemplateIds })
    })
      .catch(e => console.error("eom_reorder_templates error:", e));
  };

  const handleEomSaveTemplateEdit = (templateId) => {
    if (!eomTemplateDraft.name.trim()) return;
    setEomActionBusy(`tpl_${templateId}`);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_template", templateId, name: eomTemplateDraft.name.trim(),
        defaultNotes: eomTemplateDraft.defaultNotes.trim(), linkedFunction: eomTemplateDraft.linkedFunction,
        active: eomTemplateDraft.active, alertCategories: eomTemplateDraft.alertCategories || ""
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEomEditingTemplateId("");
          reloadEomTemplatesForPicker();
          reloadEomTemplateManager();
        }
      })
      .catch(e => console.error("eom_save_template error:", e))
      .finally(() => setEomActionBusy(""));
  };

  const handleEomCreateTemplate = () => {
    if (!eomNewTplName.trim()) return;
    setEomAddingNewTemplateSaving(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_template", name: eomNewTplName.trim(),
        defaultNotes: eomNewTplNotes.trim(), linkedFunction: eomNewTplLinkedFunction,
        alertCategories: eomNewTplAlertCategories
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEomAddingNewTemplate(false); setEomNewTplName(""); setEomNewTplNotes(""); setEomNewTplLinkedFunction(""); setEomNewTplAlertCategories("");
          reloadEomTemplatesForPicker();
          reloadEomTemplateManager();
        }
      })
      .catch(e => console.error("eom_save_template error:", e))
      .finally(() => setEomAddingNewTemplateSaving(false));
  };

  const loadDefaultTasks = () => {
    setEomDefaultTasksLoading(true);
    setEomDefaultTasksError("");
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_get_default_tasks" })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) setEomDefaultTasks(d.defaultTasks || []);
        else setEomDefaultTasksError(d.error || "Failed to load default tasks");
      })
      .catch(e => setEomDefaultTasksError(sanitizeErr(e?.message, "Failed to load default tasks")))
      .finally(() => setEomDefaultTasksLoading(false));
  };

  const handleSaveDefaultTaskEdit = (defaultTaskId) => {
    setEomActionBusy(`deftask_${defaultTaskId}`);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_default_task",
        defaultTaskId,
        templateId: eomDefaultTaskDraft.templateId || "",
        taskName: eomDefaultTaskDraft.taskName || "",
        defaultNotes: eomDefaultTaskDraft.defaultNotes || "",
        active: eomDefaultTaskDraft.active,
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEomEditingDefaultTaskId("");
          loadDefaultTasks();
        } else {
          setEomDefaultTasksError(d.error || "Failed to save default task");
        }
      })
      .catch(e => setEomDefaultTasksError(sanitizeErr(e?.message, "Failed to save default task")))
      .finally(() => setEomActionBusy(""));
  };

  const handleDeleteDefaultTask = (defaultTaskId) => {
    if (!confirm("Are you sure you want to remove this task from the default EoM tasks list?")) return;
    setEomActionBusy(`deldef_${defaultTaskId}`);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_delete_default_task",
        defaultTaskId
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) loadDefaultTasks();
        else setEomDefaultTasksError(d.error || "Failed to delete default task");
      })
      .catch(e => setEomDefaultTasksError(sanitizeErr(e?.message, "Failed to delete default task")))
      .finally(() => setEomActionBusy(""));
  };

  const handleAddNewDefaultTask = () => {
    const isTemplate = eomNewDefaultTaskMode === "template";
    if (isTemplate && !eomNewDefaultTaskTemplateId) return;
    if (!isTemplate && !eomNewDefaultTaskName.trim()) return;

    setEomAddingDefaultTaskSaving(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        action: "eom_save_default_task",
        templateId: isTemplate ? eomNewDefaultTaskTemplateId : "",
        taskName: isTemplate ? "" : eomNewDefaultTaskName.trim(),
        defaultNotes: eomNewDefaultTaskNotes.trim(),
        active: true,
      })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEomAddingDefaultTask(false);
          setEomNewDefaultTaskTemplateId("");
          setEomNewDefaultTaskName("");
          setEomNewDefaultTaskNotes("");
          loadDefaultTasks();
        } else {
          setEomDefaultTasksError(d.error || "Failed to add default task");
        }
      })
      .catch(e => setEomDefaultTasksError(sanitizeErr(e?.message, "Failed to add default task")))
      .finally(() => setEomAddingDefaultTaskSaving(false));
  };

  const handleSeedDefaultTasks = () => {
    setEomDefaultTasksLoading(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_seed_default_tasks" })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) loadDefaultTasks();
        else setEomDefaultTasksError(d.error || "Failed to seed default tasks");
      })
      .catch(e => setEomDefaultTasksError(sanitizeErr(e?.message, "Failed to seed default tasks")))
      .finally(() => setEomDefaultTasksLoading(false));
  };

  const persistDefaultTaskOrder = (draggedId, targetId) => {
    if (!draggedId || draggedId === targetId) return;
    const ordered = (eomDefaultTasks || []).slice().sort((a, b) => a.sortOrder - b.sortOrder);
    const fromIdx = ordered.findIndex(t => t.defaultTaskId === draggedId);
    const toIdx = ordered.findIndex(t => t.defaultTaskId === targetId);
    if (fromIdx === -1 || toIdx === -1) return;

    const reordered = [...ordered];
    const [moved] = reordered.splice(fromIdx, 1);
    reordered.splice(toIdx, 0, moved);
    const orderedDefaultTaskIds = reordered.map(t => t.defaultTaskId);

    setEomDefaultTasks(reordered.map((t, idx) => ({ ...t, sortOrder: (idx + 1) * 10 })));

    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_reorder_default_tasks", orderedDefaultTaskIds })
    })
      .catch(e => console.error("eom_reorder_default_tasks error:", e));
  };

  const handleApplyDefaultTasksToClient = (clientName) => {
    if (!confirm(`Apply all default EoM tasks to ${clientName}? Any tasks already assigned will not be duplicated.`)) return;
    setEomClientTasksLoading(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_apply_default_tasks", clientName })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          reloadEomClientTasks();
        } else {
          setEomClientTasksError(d.error || "Failed to apply default tasks");
        }
      })
      .catch(e => setEomClientTasksError(sanitizeErr(e?.message, "Failed to apply default tasks")))
      .finally(() => setEomClientTasksLoading(false));
  };

  const activeCurrencyClientName = eomDetailClient || eomCashflowReconClient || activeReconClient || managedClient?.clientName || "";
  const activeCurrencyClientMeta = activeCurrencyClientName && allClientsMap
    ? (allClientsMap[activeCurrencyClientName] || Object.values(allClientsMap).find((c) => String(c?.clientName || "").trim().toLowerCase() === String(activeCurrencyClientName).trim().toLowerCase()))
    : null;
  const activeCurrencySymbol =
    (activeCurrencyClientName && eomCurrencySymbolByClient?.[activeCurrencyClientName]) ||
    activeCurrencyClientMeta?.currencySymbol ||
    managedClient?.currencySymbol ||
    "£";
  const activeThousandsSeparator =
    activeCurrencyClientMeta?.thousandsSeparator ||
    managedClient?.thousandsSeparator ||
    (activeCurrencySymbol === "€" ? "." : ",");
  const fmtCurrency = (val) => {
    if (val === null || val === undefined || isNaN(val)) {
      return formatMoney(0, 2, activeCurrencySymbol, activeThousandsSeparator);
    }
    return formatMoney(Number(val), 2, activeCurrencySymbol, activeThousandsSeparator);
  };

  return (
    <ToolsViewSurfaceSection
      CashflowReconTab={CashflowReconTab}
      GuidedCashflowReconView={GuidedCashflowReconView}
      PushOutgoingsTab={PushOutgoingsTab}
      ReportingTab={ReportingTab}
      RevenueCheckTab={RevenueCheckTab}
      activeReconClient={activeReconClient}
      allClientsLoaded={allClientsLoaded}
      allOutgoingsClients={allOutgoingsClients}
      applyPayrollEaActual={applyPayrollEaActual}
      applyPayrollProfitShareRelease={applyPayrollProfitShareRelease}
      applyingEaId={applyingEaId}
      applyingPsReleaseId={applyingPsReleaseId}
      bankReconModalCtx={bankReconModalCtx}
      commPromptErrors={commPromptErrors}
      computeAlertCheckCount={computeAlertCheckCount}
      dismissPayrollCommissionsPrompt={dismissPayrollCommissionsPrompt}
      dismissPayrollEaPrompt={dismissPayrollEaPrompt}
      dismissPayrollProfitSharePrompt={dismissPayrollProfitSharePrompt}
      eaErrors={eaErrors}
      eaInputs={eaInputs}
      eomActionBusy={eomActionBusy}
      eomAddTaskMode={eomAddTaskMode}
      eomAddTaskSaving={eomAddTaskSaving}
      eomAddingDefaultTask={eomAddingDefaultTask}
      eomAddingDefaultTaskSaving={eomAddingDefaultTaskSaving}
      eomAddingNewTemplate={eomAddingNewTemplate}
      eomAddingNewTemplateSaving={eomAddingNewTemplateSaving}
      eomAlertDataReady={eomAlertDataReady}
      eomAllTasks={eomAllTasks}
      eomBackupRunning={eomBackupRunning}
      eomBankAccountDetailsByClient={eomBankAccountDetailsByClient}
      eomBankAccountsLoadResult={eomBankAccountsLoadResult}
      eomBankAccountsLoadedAt={eomBankAccountsLoadedAt}
      eomBankAccountsLoading={eomBankAccountsLoading}
      eomBankReconByMonth={eomBankReconByMonth}
      eomBankReconChecking={eomBankReconChecking}
      eomBankReconClientLoading={eomBankReconClientLoading}
      eomBankReconError={eomBankReconError}
      eomBankReconFilter={eomBankReconFilter}
      eomCashAutofetchError={eomCashAutofetchError}
      eomCashAutofetchResults={eomCashAutofetchResults}
      eomCashAutofetching={eomCashAutofetching}
      eomCashBatchSaving={eomCashBatchSaving}
      eomCashClientFetching={eomCashClientFetching}
      eomCashCompletedClients={eomCashCompletedClients}
      eomCashEligibleClients={eomCashEligibleClients}
      eomCashEntryAmounts={eomCashEntryAmounts}
      eomCashEntryClient={eomCashEntryClient}
      eomCashEntryDirtyRef={eomCashEntryDirtyRef}
      eomCashFlowIndex={eomCashFlowIndex}
      eomCashFlowQueue={eomCashFlowQueue}
      eomCashLegacyAccountMeta={eomCashLegacyAccountMeta}
      eomCashMonthKey={eomCashMonthKey}
      eomCashProgressLoading={eomCashProgressLoading}
      eomCashSaveError={eomCashSaveError}
      eomCashSaveStatus={eomCashSaveStatus}
      eomCashSubView={eomCashSubView}
      eomCashflowReconClient={eomCashflowReconClient}
      eomClientSettings={eomClientSettings}
      eomClientTasks={eomClientTasks}
      eomClientTasksError={eomClientTasksError}
      eomClientTasksLoading={eomClientTasksLoading}
      eomCreatingNewTemplate={eomCreatingNewTemplate}
      eomCurrencySymbolByClient={eomCurrencySymbolByClient}
      eomDeactivateConfirm={eomDeactivateConfirm}
      eomDefaultTaskDraft={eomDefaultTaskDraft}
      eomDefaultTasks={eomDefaultTasks}
      eomDefaultTasksError={eomDefaultTasksError}
      eomDefaultTasksLoading={eomDefaultTasksLoading}
      eomDetailClient={eomDetailClient}
      eomDragOverClientName={eomDragOverClientName}
      eomDragOverDefaultTaskId={eomDragOverDefaultTaskId}
      eomDragOverTaskId={eomDragOverTaskId}
      eomDragOverTemplateId={eomDragOverTemplateId}
      eomDraggedClientName={eomDraggedClientName}
      eomDraggedDefaultTaskId={eomDraggedDefaultTaskId}
      eomDraggedTaskId={eomDraggedTaskId}
      eomDraggedTemplateId={eomDraggedTemplateId}
      eomEditingDefaultTaskId={eomEditingDefaultTaskId}
      eomEditingNameFor={eomEditingNameFor}
      eomEditingNotelet={eomEditingNotelet}
      eomEditingNotesFor={eomEditingNotesFor}
      eomEditingTemplateId={eomEditingTemplateId}
      eomExpandedNotesFor={eomExpandedNotesFor}
      eomIsTransfersModeByClient={eomIsTransfersModeByClient}
      eomManagerClientTasks={eomManagerClientTasks}
      eomManagerError={eomManagerError}
      eomManagerLoading={eomManagerLoading}
      eomManagerTemplates={eomManagerTemplates}
      eomMarkActualRunning={eomMarkActualRunning}
      eomMonthKey={eomMonthKey}
      eomNameDraft={eomNameDraft}
      eomNbExcludeError={eomNbExcludeError}
      eomNbExcludeModal={eomNbExcludeModal}
      eomNbExcludeMode={eomNbExcludeMode}
      eomNbExcludeRunning={eomNbExcludeRunning}
      eomNewDefaultTaskMode={eomNewDefaultTaskMode}
      eomNewDefaultTaskName={eomNewDefaultTaskName}
      eomNewDefaultTaskNotes={eomNewDefaultTaskNotes}
      eomNewDefaultTaskTemplateId={eomNewDefaultTaskTemplateId}
      eomNewTaskName={eomNewTaskName}
      eomNewTaskNotes={eomNewTaskNotes}
      eomNewTaskTemplateId={eomNewTaskTemplateId}
      eomNewTemplateName={eomNewTemplateName}
      eomNewTplAlertCategories={eomNewTplAlertCategories}
      eomNewTplLinkedFunction={eomNewTplLinkedFunction}
      eomNewTplName={eomNewTplName}
      eomNewTplNotes={eomNewTplNotes}
      eomNoteletDraft={eomNoteletDraft}
      eomNoteletSaving={eomNoteletSaving}
      eomNotesDraft={eomNotesDraft}
      eomPayableCommissionsByClient={eomPayableCommissionsByClient}
      eomPushOutgoingsClient={eomPushOutgoingsClient}
      eomRevenueCheckClient={eomRevenueCheckClient}
      eomShowDefaultTasksManager={eomShowDefaultTasksManager}
      eomShowExcludedManager={eomShowExcludedManager}
      eomShowTemplateManager={eomShowTemplateManager}
      eomStatusError={eomStatusError}
      eomStatusLoading={eomStatusLoading}
      eomStatusOverrides={eomStatusOverrides}
      eomSubView={eomSubView}
      eomTemplateDraft={eomTemplateDraft}
      eomTemplates={eomTemplates}
      eomTemplatesError={eomTemplatesError}
      eomTimeMonthKey={eomTimeMonthKey}
      eomTimeSourceWorkMonthKey={eomTimeSourceWorkMonthKey}
      fetchBankReconForClients={fetchBankReconForClients}
      fetchSingleClientCashBalance={fetchSingleClientCashBalance}
      fmtCurrency={fmtCurrency}
      forecastResolveErrors={forecastResolveErrors}
      forecastStartDates={forecastStartDates}
      formatBalanceBtnAmount={formatBalanceBtnAmount}
      formulaOverridePrompt={formulaOverridePrompt}
      getCurrentCalendarWorkMonthKey={getCurrentCalendarWorkMonthKey}
      getDefaultPreviousMonthKey={getDefaultPreviousMonthKey}
      handleAddNewDefaultTask={handleAddNewDefaultTask}
      handleApplyDefaultTasksToClient={handleApplyDefaultTasksToClient}
      handleApproveAllCleanCashBalances={handleApproveAllCleanCashBalances}
      handleAutofetchCashBalances={handleAutofetchCashBalances}
      handleCashSave={handleCashSave}
      handleCashSkip={handleCashSkip}
      handleCashflowReconTaskDone={handleCashflowReconTaskDone}
      handleConfirmNbExclude={handleConfirmNbExclude}
      handleDeleteDefaultTask={handleDeleteDefaultTask}
      handleEomAddTask={handleEomAddTask}
      handleEomCreateBackup={handleEomCreateBackup}
      handleEomCreateTemplate={handleEomCreateTemplate}
      handleEomMarkActual={handleEomMarkActual}
      handleEomSaveName={handleEomSaveName}
      handleEomSaveNotelet={handleEomSaveNotelet}
      handleEomSaveNotes={handleEomSaveNotes}
      handleEomSaveTemplateEdit={handleEomSaveTemplateEdit}
      handleEomStatusChange={handleEomStatusChange}
      handleEomToggleClientExcluded={handleEomToggleClientExcluded}
      handleEomToggleTaskActive={handleEomToggleTaskActive}
      handleLoadBankAccounts={handleLoadBankAccounts}
      handleOpenNbExcludeModal={handleOpenNbExcludeModal}
      handlePushOutgoingsTaskDone={handlePushOutgoingsTaskDone}
      handleRevenueCheckTaskDone={handleRevenueCheckTaskDone}
      handleSaveDefaultTaskEdit={handleSaveDefaultTaskEdit}
      handleSeedDefaultTasks={handleSeedDefaultTasks}
      handleSelectReconWorkflowMode={handleSelectReconWorkflowMode}
      handleToolsFilesSelect={handleToolsFilesSelect}
      isAdmin={isAdmin}
      isReadOnly={isReadOnly}
      loadDefaultTasks={loadDefaultTasks}
      managedClient={managedClient}
      matchFetchedAccount={matchFetchedAccount}
      onClearManagedClient={onClearManagedClient}
      openTimeImportDefault={openTimeImportDefault}
      openTimeImportFromTaskList={openTimeImportFromTaskList}
      overviewReconTargetMonthKey={overviewReconTargetMonthKey}
      overviewReconTargetShortLabel={overviewReconTargetShortLabel}
      persistDefaultTaskOrder={persistDefaultTaskOrder}
      persistEomClientOrder={persistEomClientOrder}
      persistEomTaskOrder={persistEomTaskOrder}
      persistEomTemplateOrder={persistEomTemplateOrder}
      processOneToolsFile={processOneToolsFile}
      psReleaseErrors={psReleaseErrors}
      psReleaseInputs={psReleaseInputs}
      reconWorkflowMode={reconWorkflowMode}
      reconcilePayrollCommissions={reconcilePayrollCommissions}
      reconcilingCommKey={reconcilingCommKey}
      reloadEomTemplatesForPicker={reloadEomTemplatesForPicker}
      resolvePayrollForecastEmployee={resolvePayrollForecastEmployee}
      resolvingForecastKey={resolvingForecastKey}
      selectSingleCashClient={selectSingleCashClient}
      setActiveReconClient={setActiveReconClient}
      setApplyingEaId={setApplyingEaId}
      setApplyingPsReleaseId={setApplyingPsReleaseId}
      setBankReconModalCtx={setBankReconModalCtx}
      setCommPromptErrors={setCommPromptErrors}
      setEaErrors={setEaErrors}
      setEaInputs={setEaInputs}
      setEomAddTaskMode={setEomAddTaskMode}
      setEomAddingDefaultTask={setEomAddingDefaultTask}
      setEomAddingNewTemplate={setEomAddingNewTemplate}
      setEomBankReconFilter={setEomBankReconFilter}
      setEomCashEntryAmounts={setEomCashEntryAmounts}
      setEomCashLegacyAccountMeta={setEomCashLegacyAccountMeta}
      setEomCashMonthKey={setEomCashMonthKey}
      setEomCashPendingClient={setEomCashPendingClient}
      setEomCashSubView={setEomCashSubView}
      setEomCashflowReconClient={setEomCashflowReconClient}
      setEomCreatingNewTemplate={setEomCreatingNewTemplate}
      setEomDeactivateConfirm={setEomDeactivateConfirm}
      setEomDefaultTaskDraft={setEomDefaultTaskDraft}
      setEomDetailClient={setEomDetailClient}
      setEomDragOverClientName={setEomDragOverClientName}
      setEomDragOverDefaultTaskId={setEomDragOverDefaultTaskId}
      setEomDragOverTaskId={setEomDragOverTaskId}
      setEomDragOverTemplateId={setEomDragOverTemplateId}
      setEomDraggedClientName={setEomDraggedClientName}
      setEomDraggedDefaultTaskId={setEomDraggedDefaultTaskId}
      setEomDraggedTaskId={setEomDraggedTaskId}
      setEomDraggedTemplateId={setEomDraggedTemplateId}
      setEomEditingDefaultTaskId={setEomEditingDefaultTaskId}
      setEomEditingNameFor={setEomEditingNameFor}
      setEomEditingNotelet={setEomEditingNotelet}
      setEomEditingNotesFor={setEomEditingNotesFor}
      setEomEditingTemplateId={setEomEditingTemplateId}
      setEomExpandedNotesFor={setEomExpandedNotesFor}
      setEomMonthKey={setEomMonthKey}
      setEomNameDraft={setEomNameDraft}
      setEomNbExcludeModal={setEomNbExcludeModal}
      setEomNbExcludeMode={setEomNbExcludeMode}
      setEomNewDefaultTaskMode={setEomNewDefaultTaskMode}
      setEomNewDefaultTaskName={setEomNewDefaultTaskName}
      setEomNewDefaultTaskNotes={setEomNewDefaultTaskNotes}
      setEomNewDefaultTaskTemplateId={setEomNewDefaultTaskTemplateId}
      setEomNewTaskName={setEomNewTaskName}
      setEomNewTaskNotes={setEomNewTaskNotes}
      setEomNewTaskTemplateId={setEomNewTaskTemplateId}
      setEomNewTemplateName={setEomNewTemplateName}
      setEomNewTplAlertCategories={setEomNewTplAlertCategories}
      setEomNewTplLinkedFunction={setEomNewTplLinkedFunction}
      setEomNewTplName={setEomNewTplName}
      setEomNewTplNotes={setEomNewTplNotes}
      setEomNoteletDraft={setEomNoteletDraft}
      setEomNotesDraft={setEomNotesDraft}
      setEomPushOutgoingsClient={setEomPushOutgoingsClient}
      setEomRevenueCheckClient={setEomRevenueCheckClient}
      setEomShowDefaultTasksManager={setEomShowDefaultTasksManager}
      setEomShowExcludedManager={setEomShowExcludedManager}
      setEomShowTemplateManager={setEomShowTemplateManager}
      setEomSubView={setEomSubView}
      setEomTemplateDraft={setEomTemplateDraft}
      setEomTimeMonthKey={setEomTimeMonthKey}
      setEomTimeSourceWorkMonthKey={setEomTimeSourceWorkMonthKey}
      setForecastResolveErrors={setForecastResolveErrors}
      setForecastStartDates={setForecastStartDates}
      setFormulaOverridePrompt={setFormulaOverridePrompt}
      setPsReleaseErrors={setPsReleaseErrors}
      setPsReleaseInputs={setPsReleaseInputs}
      setReconcilingCommKey={setReconcilingCommKey}
      setResolvingForecastKey={setResolvingForecastKey}
      startCashFlow={startCashFlow}
      startToolsBatch={startToolsBatch}
      styles={styles}
      toolsBatchRunning={toolsBatchRunning}
      toolsFileStats={toolsFileStats}
      updateToolsFile={updateToolsFile}
    />
  );
}