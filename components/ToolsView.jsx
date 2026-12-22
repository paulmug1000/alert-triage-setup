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
import { useAppGlobals } from "../hooks/useAppGlobals";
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
  const auth = useAuth();
  const isAdmin = isAdminProp !== undefined ? isAdminProp : (!auth?.user?.isReadOnly && !!(auth?.user?.isAdmin || auth?.user?.role === "Admin"));
  const isReadOnly = Boolean(auth?.user?.isReadOnly);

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

  useEffect(() => {
    let cancelled = false;
    const bootstrapKey = `default::${eomMonthKey || ""}`;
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
          setEomStatusError(d.error || "Failed to load EoM data");
        }
      })
      .catch((e) => {
        if (!cancelled && !cached) setEomStatusError(e.message);
      })
      .finally(() => {
        if (!cancelled) setEomStatusLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [
    eomMonthKey,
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
    const bootstrapKey = `default::${eomMonthKey || ""}`;
    _eomBootstrapCacheByMonth.set(bootstrapKey, {
      tasks: eomAllTasks || [],
      statusOverrides: eomStatusOverrides || [],
      defaultTasks: eomDefaultTasks || [],
      excludedClients: eomClientSettings || [],
      templates: eomTemplates || [],
      cachedAt: Date.now(),
    });
  }, [
    eomAllTasks,
    eomClientSettings,
    eomDefaultTasks,
    eomMonthKey,
    eomStatusLoading,
    eomStatusOverrides,
    eomTemplates,
  ]);

  // Template loading effects moved below useCallback definitions

  const fetchLiveBankAccounts = useCallback(async ({ showLoading = false } = {}) => {
    if (showLoading) {
      setEomBankAccountsLoading(true);
      setEomBankAccountsLoadResult(null);
    }
    try {
      const resp = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "eom_get_bank_accounts" }),
      });
      const d = await resp.json().catch(() => ({}));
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
        setEomBankAccountsLoadResult({ error: d.error || "Failed to refresh bank accounts" });
      }
    } catch (e) {
      console.error("eom_get_bank_accounts error:", e);
      if (showLoading) {
        setEomBankAccountsLoadResult({ error: e?.message || "Failed to refresh bank accounts" });
      }
    } finally {
      if (showLoading) setEomBankAccountsLoading(false);
    }
  }, [
    setEomBankAccountDetailsByClient,
    setEomBankAccountsByClient,
    setEomBankAccountsLoadResult,
    setEomBankAccountsLoadedAt,
    setEomBankAccountsLoading,
    setEomCurrencySymbolByClient,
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
    setEomCashProgressLoading(true);
    fetch("/api/triage", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ action: "eom_get_cash_balance_progress", monthKey: eomCashMonthKey })
    })
      .then(r => r.json())
      .then(d => {
        if (d.success) {
          setEomCashCompletedClients(d.completedClients || []);
          if (d.savedBreakdownsByClient && typeof d.savedBreakdownsByClient === "object") {
            setEomSavedBreakdownsByMonth((prev) => ({
              ...prev,
              [eomCashMonthKey]: d.savedBreakdownsByClient,
            }));
          }
        }
      })
      .catch(e => console.error("eom_get_cash_balance_progress error:", e))
      .finally(() => setEomCashProgressLoading(false));
  }, [eomCashMonthKey, eomCashPendingClient, eomSubView, setEomCashCompletedClients, setEomCashProgressLoading]);

  // Cash client effect moved below useCallback definitions

  useEffect(() => {
    if (sessionId) { setEomAlertDataReady(true); return; }
    const hasAlertCheckTask = (eomAllTasks || []).some(t => t.linkedFunction === "alert_check");
    if (!hasAlertCheckTask || isLoading) return;
    startTriage().finally(() => setEomAlertDataReady(true));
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
        else setEomClientTasksError(tasksD.error || "Failed to load tasks");
        if (defaultD && defaultD.success) setEomDefaultTasks(defaultD.defaultTasks || []);
      })
      .catch(e => setEomClientTasksError(e.message))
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
        else setEomTemplatesError(d.error || "Failed to load templates");
      })
      .catch(e => setEomTemplatesError(e.message));
  }, [setEomTemplates, setEomTemplatesError]);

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
      .catch(e => setEomManagerError(e.message))
      .finally(() => setEomManagerLoading(false));
  }, [setEomManagerClientTasks, setEomManagerError, setEomManagerLoading, setEomManagerTemplates]);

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
    if (!eomCashEligibleClients.length || !eomCashMonthKey) return;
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
        setEomCashAutofetchError(d?.error || "Failed to auto-fetch bank balances");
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
      setEomCashAutofetchError(err?.message || "Failed to auto-fetch bank balances");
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
        setEomBankReconError(err?.message || "Failed to check bank reconciliation status");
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
  }, [allOutgoingsClients, isReadOnly]);

  const handleApproveAllCleanCashBalances = async () => {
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
          setEomCashAutofetchError(`Failed saving ${client.clientName}: ${d?.error || "Unknown error"}`);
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
        if (!d.success) { setEomCashSaveStatus("error"); setEomCashSaveError(d.error || "Failed to save"); return; }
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
      .catch(e => { setEomCashSaveStatus("error"); setEomCashSaveError(e.message); });
  };

  const handleEomCreateBackup = (taskId, targetClientName = eomDetailClient) => {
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
        if (!d.success) { setEomClientTasksError(d.error || "Failed to create backup"); return; }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === targetClientName && s.taskId === taskId));
          return [...withoutThis, { clientName: targetClientName, taskId, status: "done" }];
        });
      })
      .catch(e => setEomClientTasksError(e.message))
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
            message: d.error || "",
            onConfirmAction: () => handleEomMarkActual(taskId, targetClientName, true),
          });
          return;
        }
        if (!d.success) { setEomClientTasksError(d.error || "Failed to mark month actual"); return; }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === targetClientName && s.taskId === taskId));
          return [...withoutThis, { clientName: targetClientName, taskId, status: "done" }];
        });
      })
      .catch(e => setEomClientTasksError(e.message))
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
    if (!eomNbExcludeModal) return;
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
          setEomNbExcludeError(d.error || "Failed to mark month to not include new business to find");
          return;
        }
        setEomStatusOverrides(prev => {
          const withoutThis = (prev || []).filter(s => !(s.clientName === clientName && s.taskId === taskId));
          return [...withoutThis, { clientName, taskId, status: "done" }];
        });
        setEomNbExcludeModal(null);
      })
      .catch(e => setEomNbExcludeError(e.message))
      .finally(() => setEomNbExcludeRunning(false));
  };

  const handleEomStatusChange = (taskId, newStatus, targetClientName = eomDetailClient) => {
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
            if (!d.success) setEomClientTasksError(d.error || "Failed to save status batch");
          })
          .catch(e => setEomClientTasksError(e.message));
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
            setEomClientTasksError(d.error || "Failed to add task");
          }
        })
        .catch(e => setEomClientTasksError(e.message))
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
      .catch(e => setEomClientTasksError(e.message))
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
      .catch(e => setEomClientTasksError(e.message))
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
      .catch(e => setEomClientTasksError(e.message))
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
      .catch(e => setEomDefaultTasksError(e.message))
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
      .catch(e => setEomDefaultTasksError(e.message))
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
      .catch(e => setEomDefaultTasksError(e.message))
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
      .catch(e => setEomDefaultTasksError(e.message))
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
      .catch(e => setEomDefaultTasksError(e.message))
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
      .catch(e => setEomClientTasksError(e.message))
      .finally(() => setEomClientTasksLoading(false));
  };

  const fmtCurrency = (val) => {
    if (val === null || val === undefined || isNaN(val)) return "£0.00";
    const num = Number(val);
    return `${num < 0 ? "-" : ""}£${Math.abs(num).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
  };

  return (
    <div className="pma-page-container" style={{ padding: "20px 32px 60px", width: "100%", maxWidth: "100%", margin: "0 auto", boxSizing: "border-box" }}>
      {eomEditingNotelet && (() => {
        const [y, m] = eomMonthKey.split("-").map(Number);
        const monthLabel = new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
        return (
          <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget) setEomEditingNotelet(null); }}>
            <div style={styles.modalCard}>
              <h3 style={styles.modalTitle}>Month-specific note</h3>
              <p style={styles.modalSubtitle}>Applies only to {eomEditingNotelet.clientName} for {monthLabel}.</p>
              <textarea value={eomNoteletDraft} onChange={e => setEomNoteletDraft(e.target.value)}
                placeholder="e.g. Waiting on client for X..." style={styles.modalTextarea} autoFocus />
              <div style={styles.modalButtons}>
                <button className="triage-btn" onClick={() => setEomEditingNotelet(null)} disabled={eomNoteletSaving} style={styles.buttonSecondary}>Cancel</button>
                <button className="triage-btn" onClick={handleEomSaveNotelet} disabled={eomNoteletSaving}
                  style={{ background: "#0066cc", color: "white", border: "none", borderRadius: "6px", padding: "9px 18px", fontWeight: "600", fontSize: "13px", cursor: eomNoteletSaving ? "default" : "pointer", opacity: eomNoteletSaving ? 0.7 : 1, display: "inline-flex", alignItems: "center", gap: "6px" }}>
                  {eomNoteletSaving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save note"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {eomDeactivateConfirm && (
        <div style={styles.modalOverlay} onClick={e => { if (e.target === e.currentTarget && !eomActionBusy) setEomDeactivateConfirm(null); }}>
          <div style={styles.modalCard}>
            <h3 style={styles.modalTitle}>Stop tracking this task?</h3>
            <p style={styles.modalSubtitle}>
              &quot;{eomDeactivateConfirm.name}&quot; will stop appearing on {eomDetailClient}&apos;s checklist. It won&apos;t be deleted - you can reactivate it later from the inactive tasks list.
            </p>
            <div style={{ display: "flex", gap: "10px", marginTop: "14px" }}>
              <button disabled={eomActionBusy === `toggle_${eomDeactivateConfirm.taskId}`} onClick={() => handleEomToggleTaskActive(eomDeactivateConfirm)}
                style={{ padding: "8px 16px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "6px", cursor: eomActionBusy === `toggle_${eomDeactivateConfirm.taskId}` ? "default" : "pointer", opacity: eomActionBusy === `toggle_${eomDeactivateConfirm.taskId}` ? 0.7 : 1, fontSize: "13px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px" }}>
                {eomActionBusy === `toggle_${eomDeactivateConfirm.taskId}` ? <><Spinner size={12} color="#fff" /> Stopping...</> : "Stop tracking"}
              </button>
              <button disabled={eomActionBusy === `toggle_${eomDeactivateConfirm.taskId}`} onClick={() => setEomDeactivateConfirm(null)}
                style={{ padding: "8px 16px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      <div
        style={{
          marginBottom: "20px",
          background: "#ffffff",
          padding: "16px 20px",
          borderRadius: "10px",
          border: "1px solid #e2e8f0",
          boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "12px"
        }}
      >
        <div>
          <h1 style={{ margin: "0 0 4px 0", fontSize: "20px", fontWeight: "700", color: "#0f172a", display: "flex", alignItems: "center", gap: "8px" }}>
            <span>EoM{managedClient ? ` — ${managedClient.clientName}` : ""}</span>
            <HelpTooltip helpKey="pma.eom.workflow" />
          </h1>
          <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>
            End-of-month checklists, payroll imports, cashflow reconciliations etc
          </p>
        </div>
      </div>

      <div className="eom-subview-tabs">
        {[
          ["overview", "Overview"],
          ["payroll", "Payroll import"],
          ...(isAdmin ? [["time", "Time import"]] : []),
          ["cash", "Cash balances"],
          ["cashflow_recon", "Cashflow recon"],
          ["push_outgoings", "Push outgoings"],
          ["revenue_check", "Cross check"],
          ...(isAdmin ? [["reporting", "Reporting"]] : [])
        ].map(([key, label]) => {
          const clientQuery = managedClient?.clientName ? `&client=${encodeURIComponent(managedClient.clientName)}` : "";
          const href = key === "overview" ? `/pma?nav=tools${clientQuery}` : `/pma?nav=tools&subview=${key}${clientQuery}`;
          return (
            <a
              key={key}
              href={href}
              onClick={(e) => {
                if (!e.ctrlKey && !e.metaKey && !e.shiftKey && !e.altKey && e.button === 0) {
                  e.preventDefault();
                  if (key === "time") {
                    openTimeImportDefault();
                  } else {
                    if (key === "overview" && managedClient?.clientName) {
                      setEomDetailClient(managedClient.clientName);
                    }
                    setEomSubView(key);
                  }
                }
              }}
              style={{
                padding: "8px 16px",
                background: "none",
                border: "none",
                borderBottom: eomSubView === key ? "2px solid #0066cc" : "2px solid transparent",
                color: eomSubView === key ? "#0066cc" : "#666",
                fontWeight: eomSubView === key ? "600" : "400",
                fontSize: "13px",
                cursor: "pointer",
                flexShrink: 0,
                textDecoration: "none",
                display: "inline-block",
                boxSizing: "border-box"
              }}
            >
              {label}
            </a>
          );
        })}
      </div>

      {eomSubView === "overview" && !eomDetailClient && (!isAdmin || (!eomShowTemplateManager && !eomShowExcludedManager && !eomShowDefaultTasksManager)) && (() => {
        const [y, m] = eomMonthKey.split("-").map(Number);
        const monthLabel = new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
        const shiftMonth = (delta) => {
          const d = new Date(y, m - 1 + delta, 1);
          setEomMonthKey(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
        };
        const overrideByKey = {};
        (eomStatusOverrides || []).forEach(s => { overrideByKey[`${s.clientName}|||${s.taskId}`] = s.status; });
        const byClient = {};
        (eomAllTasks || []).filter(t => t.active).forEach(t => {
          if (!byClient[t.clientName]) {
            byClient[t.clientName] = { total: 0, done: 0, pendingAlertChecks: [] };
          }
          if (t.linkedFunction === "alert_check") {
            const count = computeAlertCheckCount(t.clientName, t.alertCategories);
            if (eomAlertDataReady && count > 0) {
              byClient[t.clientName].pendingAlertChecks.push({
                taskId: t.taskId,
                name: t.name,
                count,
                categories: t.alertCategories
              });
            }
            // Alert check tasks are NOT counted in the overview total or done counts
            return;
          }

          const status = overrideByKey[`${t.clientName}|||${t.taskId}`] || "pending";
          if (status === "not_applicable") return;
          byClient[t.clientName].total++;
          if (status === "done") byClient[t.clientName].done++;
        });
        const settingsByClient = {};
        (eomClientSettings || []).forEach(c => { settingsByClient[c.clientName] = c; });
        const alphabeticalNames = (allOutgoingsClients || []).map(c => c.clientName).slice().sort((a, b) => a.localeCompare(b));
        const clientRows = (allOutgoingsClients || [])
          .filter(c => !settingsByClient[c.clientName]?.excluded)
          .map(c => {
            const counts = byClient[c.clientName] || { total: 0, done: 0, pendingAlertChecks: [] };
            const pendingAlertChecks = counts.pendingAlertChecks || [];
            const pct = counts.total > 0 ? counts.done / counts.total : null;
            const explicitOrder = settingsByClient[c.clientName]?.sortOrder;
            const sortOrder = explicitOrder != null ? explicitOrder : 1000000 + alphabeticalNames.indexOf(c.clientName);
            return { clientName: c.clientName, ...counts, pendingAlertChecks, pct, sortOrder };
          }).sort((a, b) => a.sortOrder - b.sortOrder);

        const overviewReconMap = eomBankReconByMonth?.[overviewReconTargetMonthKey] || {};
        const overviewReconValues = clientRows
          .map((c) => overviewReconMap[c.clientName])
          .filter(Boolean);
        const overviewReconCounts = {
          reconciled: overviewReconValues.filter((r) => (r.reconStatus || r.status) === "reconciled").length,
          ledgerClean: overviewReconValues.filter((r) => (r.reconStatus || r.status) === "ledger_clean").length,
          attention: overviewReconValues.filter((r) => {
            const st = r.reconStatus || r.status;
            return st === "unreconciled" || st === "error";
          }).length,
        };
        const displayedOverviewRows = eomBankReconFilter === "attention" && overviewReconValues.length > 0
          ? clientRows.filter((c) => {
              const st = overviewReconMap[c.clientName]?.reconStatus || overviewReconMap[c.clientName]?.status;
              return st === "unreconciled" || st === "error";
            })
          : clientRows;

        return (
          <div>
            <div className="eom-month-bar" style={{ flexWrap: "wrap" }}>
              <button onClick={() => shiftMonth(-1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>‹</button>
              <div style={{ fontSize: "15px", fontWeight: "700", minWidth: "140px", textAlign: "center" }}>{monthLabel}</div>
              <button onClick={() => shiftMonth(1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>›</button>
              {eomStatusLoading && <Spinner />}
              {!isReadOnly && clientRows.length > 0 && (
                <button
                  type="button"
                  onClick={() => fetchBankReconForClients(clientRows, overviewReconTargetMonthKey, { forceRefresh: true })}
                  disabled={eomBankReconChecking}
                  style={{
                    marginLeft: "auto",
                    padding: "5px 12px",
                    background: "#eff6ff",
                    border: "1px solid #bfdbfe",
                    borderRadius: "6px",
                    color: "#1d4ed8",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: eomBankReconChecking ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {eomBankReconChecking ? (
                    <>
                      <Spinner size={12} color="#1d4ed8" />
                      <span>Checking bank recon ({overviewReconTargetShortLabel})...</span>
                    </>
                  ) : (
                    <span>Check bank recon ({overviewReconTargetShortLabel})</span>
                  )}
                </button>
              )}
            </div>

            {eomStatusError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "14px" }}>{eomStatusError}</div>}
            {eomBankReconError && <div style={{ color: "#dc2626", fontSize: "12.5px", marginBottom: "12px" }}>{eomBankReconError}</div>}

            {overviewReconValues.length > 0 && (
              <div
                style={{
                  marginBottom: "12px",
                  padding: "8px 14px",
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "8px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: "10px",
                  flexWrap: "wrap",
                  fontSize: "12px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", color: "#334155" }}>
                  <span style={{ fontWeight: 700, color: "#0f172a" }}>{overviewReconTargetShortLabel} bank recon:</span>
                  <span style={{ color: "#166534", fontWeight: 600 }}>{overviewReconCounts.reconciled} reconciled</span>
                  <span>·</span>
                  <span style={{ color: "#0369a1", fontWeight: 600 }}>{overviewReconCounts.ledgerClean} ledger clean</span>
                  <span>·</span>
                  <span style={{ color: overviewReconCounts.attention > 0 ? "#b45309" : "#64748b", fontWeight: 600 }}>
                    {overviewReconCounts.attention} needs attention
                  </span>
                </div>
                <div style={{ display: "inline-flex", gap: "6px" }}>
                  {[
                    ["all", "All"],
                    ["attention", `Needs attention (${overviewReconCounts.attention})`],
                  ].map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setEomBankReconFilter(val)}
                      style={{
                        padding: "3px 9px",
                        borderRadius: "999px",
                        fontSize: "11px",
                        fontWeight: 600,
                        cursor: "pointer",
                        border: `1px solid ${eomBankReconFilter === val ? "#1d4ed8" : "#cbd5e1"}`,
                        background: eomBankReconFilter === val ? "#eff6ff" : "#ffffff",
                        color: eomBankReconFilter === val ? "#1d4ed8" : "#475569",
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", overflow: "hidden" }}>
              {displayedOverviewRows.map((c, i) => {
                const reconRes = overviewReconMap[c.clientName] || null;
                return (
                  <div key={c.clientName} onClick={() => setEomDetailClient(c.clientName)}
                    className="eom-client-row"
                    style={{ borderTop: i > 0 ? "1px solid #f0f0f0" : "none" }}>
                    <div className="eom-client-name" style={{ flex: "0 0 200px", fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>{c.clientName}</div>
                    {(reconRes || eomBankReconChecking) && (
                      <div style={{ flex: "0 0 auto" }}>
                        <BankReconStatusBadge
                          result={reconRes}
                          loading={Boolean(eomBankReconChecking && !reconRes)}
                          compact
                          onClick={(e) => {
                            e.stopPropagation();
                            setBankReconModalCtx({ clientName: c.clientName, monthKey: overviewReconTargetMonthKey });
                          }}
                        />
                      </div>
                    )}
                    {c.total === 0 ? (
                      <div style={{ fontSize: "12px", color: "#aaa", display: "flex", alignItems: "center", gap: "6px" }}>
                        <span>No tasks assigned yet</span>
                        {c.pendingAlertChecks && c.pendingAlertChecks.length > 0 && (
                          <span
                            title={c.pendingAlertChecks.map(t => `${t.name || "Alert check"}: ${t.count} active alert${t.count !== 1 ? "s" : ""}`).join("\n")}
                            style={{
                              color: "#d97706",
                              fontWeight: "700",
                              fontSize: "15px",
                              lineHeight: 1,
                              cursor: "help"
                            }}>
                            *
                          </span>
                        )}
                      </div>
                    ) : (
                      <>
                        <div className="eom-client-progress" style={{ flex: 1, height: "8px", background: "#f0f0f0", borderRadius: "4px", overflow: "hidden" }}>
                          <div style={{
                            width: `${c.pct * 100}%`, height: "100%",
                            background: c.pct === 1 ? "#16a34a" : c.pct === 0 ? "#dc2626" : "#f59e0b"
                          }} />
                        </div>
                        <div className="eom-client-counts" style={{
                          flex: "0 0 85px", fontSize: "12px", color: "#666", textAlign: "right",
                          display: "flex", alignItems: "center", justifyContent: "flex-end", gap: "4px"
                        }}>
                          <span>{c.done} of {c.total}</span>
                          {c.pendingAlertChecks && c.pendingAlertChecks.length > 0 && (
                            <span
                              title={c.pendingAlertChecks.map(t => `${t.name || "Alert check"}: ${t.count} active alert${t.count !== 1 ? "s" : ""}`).join("\n")}
                              style={{
                                color: "#d97706",
                                fontWeight: "700",
                                fontSize: "15px",
                                lineHeight: 1,
                                cursor: "help",
                                display: "inline-block",
                                marginLeft: "1px"
                              }}>
                              *
                            </span>
                          )}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
              {displayedOverviewRows.length === 0 && (
                <div style={{ padding: "40px 20px", fontSize: "14px", color: "#666", textAlign: "center" }}>
                  {!allClientsLoaded || eomStatusLoading ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                      {Array.from({ length: 5 }).map((_, r) => (
                        <div key={r} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", padding: "10px 14px", border: "1px solid #f1f5f9", borderRadius: "6px", background: "#ffffff" }}>
                          <Skeleton width={`${120 + ((r * 29) % 60)}px`} height="14px" />
                          <div style={{ display: "flex", gap: "10px" }}>
                            <Skeleton width="60px" height="18px" borderRadius="10px" />
                            <Skeleton width="70px" height="18px" borderRadius="10px" />
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    eomBankReconFilter === "attention" && clientRows.length > 0
                      ? "No clients needing bank reconciliation attention."
                      : "No clients found."
                  )}
                </div>
              )}
            </div>

            {isAdmin && (
              <div style={{ marginTop: "16px", display: "flex", gap: "10px" }}>
                <button onClick={() => setEomShowTemplateManager(true)}
                  style={{ padding: "6px 14px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px", color: "#666" }}>
                  Manage templates
                </button>
                <button onClick={() => { setEomShowDefaultTasksManager(true); loadDefaultTasks(); }}
                  style={{ padding: "6px 14px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px", color: "#666" }}>
                  Default EoM tasks
                </button>
                <button onClick={() => setEomShowExcludedManager(true)}
                  style={{ padding: "6px 14px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px", color: "#666" }}>
                  Manage clients
                </button>
              </div>
            )}

            <div style={{ marginTop: "32px" }}>
              {clientRows.map((c) => {
                const cTasks = (eomAllTasks || []).filter(t => {
                  if (t.clientName !== c.clientName || !t.active) return false;
                  return true;
                }).sort((a, b) => a.sortOrder - b.sortOrder);
                if (cTasks.length === 0) return null;

                const statusByTaskId = {};
                const noteletByTaskId = {};
                (eomStatusOverrides || []).forEach(s => { if (s.clientName === c.clientName) { statusByTaskId[s.taskId] = s.status; noteletByTaskId[s.taskId] = s.notelet; } });

                const statePill = (taskId, current, noteletText) => {
                  const options = [["pending", "Pending", "#f59e0b"], ["done", "Done", "#16a34a"], ["not_applicable", "N/A", "#999"]];
                  const hasNotelet = !!noteletText;
                  return (
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <button
                        onClick={() => { setEomEditingNotelet({ taskId, clientName: c.clientName }); setEomNoteletDraft(noteletText || ""); }}
                        title={hasNotelet ? noteletText : "Add month-specific note"}
                        style={{
                          background: hasNotelet ? "#ffeb3b" : "none",
                          border: hasNotelet ? "1px solid #fbc02d" : "1px solid transparent",
                          borderRadius: "6px", cursor: "pointer", padding: "4px 6px", fontSize: "15px",
                          opacity: hasNotelet ? 1 : 0.4, color: hasNotelet ? "#f57f17" : "#999",
                          boxShadow: hasNotelet ? "0 2px 4px rgba(0,0,0,0.15)" : "none",
                          transition: "all 0.2s"
                        }}>
                        {hasNotelet ? "💬" : "🗨️"}
                      </button>
                      <div style={{ display: "flex", gap: "4px" }}>
                        {options.map(([val, label, color]) => (
                          <button key={val} onClick={() => handleEomStatusChange(taskId, val, c.clientName)}
                            style={{
                              padding: "3px 9px", fontSize: "11px", borderRadius: "5px", cursor: "pointer",
                              border: `1px solid ${current === val ? color : "#ddd"}`,
                              background: current === val ? color : "#fff",
                              color: current === val ? "#fff" : "#666", fontWeight: current === val ? "600" : "400"
                            }}>
                            {label}
                          </button>
                        ))}
                      </div>
                    </div>
                  );
                };

                const alertCheckPill = (categoriesStr) => {
                  if (!eomAlertDataReady) return <span style={{ fontSize: "11px", color: "#999", padding: "3px 9px" }}><Spinner /> Checking...</span>;
                  const count = computeAlertCheckCount(c.clientName, categoriesStr);
                  const isDone = count === 0;
                  return (
                    <span title={isDone ? "No active alerts in the selected categories" : `${count} active alert${count !== 1 ? "s" : ""} in the selected categories`}
                      style={{
                        padding: "3px 9px", fontSize: "11px", borderRadius: "5px", fontWeight: "600",
                        border: `1px solid ${isDone ? "#16a34a" : "#f59e0b"}`, background: isDone ? "#16a34a" : "#f59e0b", color: "#fff"
                      }}>
                      {isDone ? "Done" : `Pending (${count})`}
                    </span>
                  );
                };

                const inlineReconRes = overviewReconMap[c.clientName] || null;
                return (
                  <div key={c.clientName} style={{ marginBottom: "24px" }}>
                    <h3 style={{ fontSize: "16px", fontWeight: "700", color: "#1a1a1a", marginBottom: "12px", borderBottom: "2px solid #e0e0e0", paddingBottom: "6px", display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      <span>{c.clientName}</span>
                      {inlineReconRes && (
                        <BankReconStatusBadge
                          result={inlineReconRes}
                          compact
                          onClick={() => setBankReconModalCtx({ clientName: c.clientName, monthKey: overviewReconTargetMonthKey })}
                        />
                      )}
                    </h3>
                    <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0" }}>
                      {cTasks.map((t, i) => (
                        <div key={t.taskId}
                          draggable
                          onDragStart={() => setEomDraggedTaskId(t.taskId)}
                          onDragOver={e => { e.preventDefault(); if (eomDragOverTaskId !== t.taskId) setEomDragOverTaskId(t.taskId); }}
                          onDragLeave={() => setEomDragOverTaskId(prev => prev === t.taskId ? null : prev)}
                          onDrop={e => { e.preventDefault(); persistEomTaskOrder(eomDraggedTaskId, t.taskId, c.clientName); setEomDraggedTaskId(null); setEomDragOverTaskId(null); }}
                          onDragEnd={() => { setEomDraggedTaskId(null); setEomDragOverTaskId(null); }}
                          style={{
                            padding: "8px 18px", borderTop: i > 0 ? "1px solid #f0f0f0" : "none",
                            background: eomDragOverTaskId === t.taskId ? "#f0f7ff" : "transparent",
                            opacity: eomDraggedTaskId === t.taskId ? 0.4 : 1
                          }}>
                          <div className="eom-task-row" style={{ display: "flex", alignItems: "flex-start", gap: "14px" }}>
                            <div title="Drag to reorder" style={{ cursor: "grab", color: "#ccc", fontSize: "14px", lineHeight: "20px", userSelect: "none" }}>⠿</div>
                            <div className="eom-task-main" style={{ flex: 1, fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>
                              {eomEditingNameFor === t.taskId ? (
                                <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                                  <input value={eomNameDraft} onChange={e => setEomNameDraft(e.target.value)} autoFocus
                                    style={{ flex: 1, padding: "4px 7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "13px", fontWeight: "600" }} />
                                  <button onClick={() => handleEomSaveName(t, c.clientName)} style={{ padding: "4px 9px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: "pointer", fontSize: "11px", fontWeight: "600" }}>Save</button>
                                  <button onClick={() => setEomEditingNameFor("")} style={{ padding: "4px 9px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "11px" }}>Cancel</button>
                                </div>
                              ) : (
                                <span onClick={t.templateId ? undefined : () => { setEomEditingNameFor(t.taskId); setEomNameDraft(t.name); }}
                                  title={t.templateId ? (isAdmin ? "Shared template - edit via Manage templates" : "Shared task") : "Click to rename"}
                                  style={{ cursor: t.templateId ? "default" : "pointer" }}>
                                  {isAdmin ? t.name : sanitizeSpreadsheetTerms(t.name)}
                                </span>
                              )}
                              {t.templateId && <span style={{ marginLeft: "6px", fontSize: "10px", color: "#888", fontWeight: "400" }}>(shared)</span>}
                              {t.linkedFunction === "salaries" && (
                                <>
                                  <button onClick={() => setEomSubView("payroll")}
                                    className="eom-task-action-btn"
                                    style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                    Import payroll →
                                  </button>
                                  {eomPayableCommissionsByClient[c.clientName]?.count > 0 && (
                                    <button
                                      type="button"
                                      onClick={() => setEomSubView("payroll")}
                                      className="eom-task-action-btn"
                                      title="Employee commissions payable for this payroll period — reconcile during payroll import"
                                      style={{
                                        marginLeft: "6px",
                                        padding: "2px 8px",
                                        background: "#eef2ff",
                                        border: "1px solid #c7d2fe",
                                        borderRadius: "10px",
                                        color: "#3730a3",
                                        cursor: "pointer",
                                        fontSize: "10px",
                                        fontWeight: "600",
                                      }}
                                    >
                                      Commissions payable: {fmtCurrency(eomPayableCommissionsByClient[c.clientName].totalAmount)} ({eomPayableCommissionsByClient[c.clientName].count})
                                    </button>
                                  )}
                                </>
                              )}
                              {t.linkedFunction === "time_import" && isAdmin && (
                                <button onClick={() => openTimeImportFromTaskList(eomMonthKey)}
                                  className="eom-task-action-btn"
                                  style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                  Import time →
                                </button>
                              )}
                              {t.linkedFunction === "mark_actual" && (() => {
                                const targetKey = eomWorkMonthToTargetMonth(eomMonthKey);
                                const [ty, tm] = (targetKey || "").split("-").map(Number);
                                const targetLabel = ty ? new Date(ty, tm - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "";
                                return (
                                  <button onClick={() => handleEomMarkActual(t.taskId, c.clientName)} disabled={eomMarkActualRunning === t.taskId}
                                    title={isAdmin ? `Writes "Actual" to the ${targetLabel} column on the Performance tab` : `Marks ${targetLabel} as Actual in Performance`}
                                    className="eom-task-action-btn"
                                    style={{
                                      marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                                      color: "#0066cc", cursor: eomMarkActualRunning === t.taskId ? "default" : "pointer", fontSize: "10px", fontWeight: "600"
                                    }}>
                                    {eomMarkActualRunning === t.taskId ? "Marking..." : `Mark ${targetLabel} Actual`}
                                  </button>
                                );
                              })()}
                              {t.linkedFunction === "mark_nb_exclude" && (
                                <button onClick={() => handleOpenNbExcludeModal(t.taskId, c.clientName)}
                                  title={isAdmin ? "Mark month(s) to NOT include new business to find on the NBtoFind tab" : "Mark month(s) to exclude new business to find"}
                                  className="eom-task-action-btn"
                                  style={{
                                    marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                                    color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600"
                                  }}>
                                  Exclude NB to find
                                </button>
                              )}
                              {t.linkedFunction === "create_backup" && (
                                <button onClick={() => handleEomCreateBackup(t.taskId, c.clientName)} disabled={eomBackupRunning === t.taskId}
                                  title={isAdmin ? `Makes a full backup of the current snapshot` : `Creates a snapshot backup of the current Dashboard`}
                                  className="eom-task-action-btn"
                                  style={{
                                    marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                                    color: "#0066cc", cursor: eomBackupRunning === t.taskId ? "default" : "pointer", fontSize: "10px", fontWeight: "600"
                                  }}>
                                  {eomBackupRunning === t.taskId ? "Creating..." : `Create Backup`}
                                </button>
                              )}
                              {t.linkedFunction === "cash_balance" && (
                                <button onClick={() => { setEomCashPendingClient(c.clientName); setEomSubView("cash"); }}
                                  className="eom-task-action-btn"
                                  style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                  Enter Cash Balance →
                                </button>
                              )}
                              {(t.linkedFunction === "cashflow_recon" || (!t.linkedFunction && t.name && t.name.toLowerCase().includes("reconcile cashflow forecast against actual"))) && (
                                <button onClick={() => { setEomCashflowReconClient(c.clientName); setEomSubView("cashflow_recon"); }}
                                  className="eom-task-action-btn"
                                  style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                  Reconcile Cashflow →
                                </button>
                              )}
                              {(t.linkedFunction === "push_outgoings" || (!t.linkedFunction && t.name && t.name.toLowerCase().includes("plcomp"))) && (
                                <button onClick={() => { setEomPushOutgoingsClient(c.clientName); setEomSubView("push_outgoings"); }}
                                  className="eom-task-action-btn"
                                  style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                  Push Outgoings →
                                </button>
                              )}
                              {(t.linkedFunction === "revenue_check" || (!t.linkedFunction && t.name && (t.name.toLowerCase().includes("compare dashboard month to xero") || t.name.toLowerCase().includes("revenue comparison")))) && (
                                <button onClick={() => { setEomRevenueCheckClient(c.clientName); setEomSubView("revenue_check"); }}
                                  className="eom-task-action-btn"
                                  style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                                  Cross check →
                                </button>
                              )}
                              {t.linkedFunction === "alert_check" && (
                                <span style={{ marginLeft: "8px", fontSize: "10px", color: "#888" }}>
                                  ({(t.alertCategories || "").split(",").filter(Boolean).map(cat => (isAdmin ? { invoice: "InvComp", expense: "DirComp", crm: "CRMComp" }[cat] : { invoice: "Invoices", expense: "Expenses", crm: "CRM" }[cat])).join(", ") || "no categories set"})
                                </span>
                              )}
                            </div>
                            <div className="eom-task-actions">
                              {t.linkedFunction === "alert_check" ? alertCheckPill(t.alertCategories) : statePill(t.taskId, statusByTaskId[t.taskId] || "pending", noteletByTaskId[t.taskId])}
                              <button onClick={() => setEomExpandedNotesFor(prev => {
                                const next = new Set(prev);
                                if (next.has(t.taskId)) next.delete(t.taskId); else next.add(t.taskId);
                                return next;
                              })}
                                title={t.clientNotes ? "Show/hide note" : "Add note"}
                                style={{
                                  background: "none", border: "none", cursor: "pointer", fontSize: "13px", padding: "3px",
                                  color: t.clientNotes ? "#0066cc" : "#bbb", fontWeight: t.clientNotes ? "700" : "400"
                                }}>
                                {eomExpandedNotesFor.has(t.taskId) ? "−" : "+"}
                              </button>
                            </div>
                          </div>
                          {(eomExpandedNotesFor.has(t.taskId) || eomEditingNotesFor === t.taskId) && (
                            eomEditingNotesFor === t.taskId ? (
                              <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
                                <input value={eomNotesDraft} onChange={e => setEomNotesDraft(e.target.value)} placeholder="Client-specific notes..."
                                  style={{ flex: 1, padding: "5px 8px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "12px" }} />
                                <button onClick={() => handleEomSaveNotes(t, c.clientName)} style={{ padding: "5px 10px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: "pointer", fontSize: "11px" }}>Save</button>
                                <button onClick={() => setEomEditingNotesFor("")} style={{ padding: "5px 10px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "11px" }}>Cancel</button>
                              </div>
                            ) : (
                              <div onClick={() => { setEomEditingNotesFor(t.taskId); setEomNotesDraft(t.clientNotes || ""); }}
                                style={{ marginTop: "6px", fontSize: "12px", color: t.clientNotes ? "#666" : "#bbb", cursor: "pointer" }}>
                                {t.clientNotes || "+ add note"}
                              </div>
                            )
                          )}
                        </div>
                      ))}
                    </div>
                  </div>
                );
              })}
            </div>
          </div>
        );
      })()}

      {eomSubView === "overview" && isAdmin && eomShowExcludedManager && (() => {
        const settingsByClient = {};
        (eomClientSettings || []).forEach(c => { settingsByClient[c.clientName] = c; });
        const alphabeticalNames = (allOutgoingsClients || []).map(c => c.clientName).slice().sort((a, b) => a.localeCompare(b));
        const orderedClients = (allOutgoingsClients || []).map(c => {
          const explicitOrder = settingsByClient[c.clientName]?.sortOrder;
          const sortOrder = explicitOrder != null ? explicitOrder : 1000000 + alphabeticalNames.indexOf(c.clientName);
          return { clientName: c.clientName, excluded: settingsByClient[c.clientName]?.excluded || false, sortOrder };
        }).sort((a, b) => a.sortOrder - b.sortOrder);
        const orderedClientNames = orderedClients.map(c => c.clientName);

        return (
          <div>
            <button onClick={() => setEomShowExcludedManager(false)}
              style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "13px", padding: "0 0 12px", display: "block" }}>
              ‹ Back to overview
            </button>
            <h3 style={{ margin: "0 0 6px", fontSize: "16px", fontWeight: "700" }}>Manage clients</h3>
            <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#666" }}>
              Drag to set the order clients appear in on the EoM overview. Excluded clients won&apos;t appear there at all - for clients that don&apos;t have any monthly tasks to complete.
            </p>
            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", overflow: "hidden" }}>
              {orderedClients.map((c, i) => (
                <div key={c.clientName}
                  draggable
                  onDragStart={() => setEomDraggedClientName(c.clientName)}
                  onDragOver={e => { e.preventDefault(); if (eomDragOverClientName !== c.clientName) setEomDragOverClientName(c.clientName); }}
                  onDragLeave={() => setEomDragOverClientName(prev => prev === c.clientName ? null : prev)}
                  onDrop={e => { e.preventDefault(); persistEomClientOrder(eomDraggedClientName, c.clientName, orderedClientNames); setEomDraggedClientName(null); setEomDragOverClientName(null); }}
                  onDragEnd={() => { setEomDraggedClientName(null); setEomDragOverClientName(null); }}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "space-between", padding: "10px 18px",
                    borderTop: i > 0 ? "1px solid #f0f0f0" : "none",
                    background: eomDragOverClientName === c.clientName ? "#f0f7ff" : "transparent",
                    opacity: eomDraggedClientName === c.clientName ? 0.4 : 1
                  }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "10px" }}>
                    <div title="Drag to reorder" style={{ cursor: "grab", color: "#ccc", fontSize: "14px", userSelect: "none" }}>⠿</div>
                    <div style={{ fontSize: "13px", color: c.excluded ? "#999" : "#1a1a1a", fontWeight: "600" }}>{c.clientName}</div>
                  </div>
                  <label style={{ fontSize: "12px", color: "#666", display: "flex", alignItems: "center", gap: "6px", cursor: "pointer" }}>
                    <input type="checkbox" checked={c.excluded} onChange={e => handleEomToggleClientExcluded(c.clientName, e.target.checked)} />
                    Excluded from EoM
                  </label>
                </div>
              ))}
              {orderedClients.length === 0 && (
                <div style={{ padding: "20px", fontSize: "13px", color: "#999", textAlign: "center" }}>No clients found.</div>
              )}
            </div>
          </div>
        );
      })()}

      {eomSubView === "overview" && isAdmin && eomShowTemplateManager && !eomShowExcludedManager && (() => {
        const usageCount = {};
        (eomManagerClientTasks || []).forEach(t => {
          if (t.templateId && t.active) usageCount[t.templateId] = (usageCount[t.templateId] || 0) + 1;
        });

        const startEditingTemplate = (tpl) => {
          setEomEditingTemplateId(tpl.templateId);
          setEomTemplateDraft({ name: tpl.name, defaultNotes: tpl.defaultNotes || "", linkedFunction: tpl.linkedFunction || "", active: tpl.active, alertCategories: tpl.alertCategories || "" });
        };

        return (
          <div>
            <button onClick={() => { setEomShowTemplateManager(false); setEomEditingTemplateId(""); setEomAddingNewTemplate(false); }}
              style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "13px", padding: "0 0 12px", display: "block" }}>
              ‹ Back to overview
            </button>

            <h3 style={{ margin: "0 0 14px", fontSize: "16px", fontWeight: "700" }}>Manage templates</h3>

            {eomManagerLoading && <div style={{ fontSize: "13px", color: "#666", marginBottom: "14px" }}><Spinner /> Loading...</div>}
            {eomManagerError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "14px" }}>{eomManagerError}</div>}

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", marginBottom: "16px" }}>
              {(eomManagerTemplates || []).slice().sort((a, b) => a.sortOrder - b.sortOrder).map((tpl, i) => (
                <div key={tpl.templateId}
                  draggable
                  onDragStart={() => setEomDraggedTemplateId(tpl.templateId)}
                  onDragOver={e => { e.preventDefault(); if (eomDragOverTemplateId !== tpl.templateId) setEomDragOverTemplateId(tpl.templateId); }}
                  onDragLeave={() => setEomDragOverTemplateId(prev => prev === tpl.templateId ? null : prev)}
                  onDrop={e => { e.preventDefault(); persistEomTemplateOrder(eomDraggedTemplateId, tpl.templateId); setEomDraggedTemplateId(null); setEomDragOverTemplateId(null); }}
                  onDragEnd={() => { setEomDraggedTemplateId(null); setEomDragOverTemplateId(null); }}
                  style={{
                    padding: "12px 18px", borderTop: i > 0 ? "1px solid #f0f0f0" : "none", opacity: tpl.active ? (eomDraggedTemplateId === tpl.templateId ? 0.4 : 1) : 0.55,
                    background: eomDragOverTemplateId === tpl.templateId ? "#f0f7ff" : "transparent"
                  }}>
                  {eomEditingTemplateId === tpl.templateId ? (
                    <div>
                      <input value={eomTemplateDraft.name} onChange={e => setEomTemplateDraft(d => ({ ...d, name: e.target.value }))} placeholder="Template name"
                        style={{ width: "100%", padding: "6px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "13px", marginBottom: "6px", boxSizing: "border-box", fontWeight: "600" }} />
                      <input value={eomTemplateDraft.defaultNotes} onChange={e => setEomTemplateDraft(d => ({ ...d, defaultNotes: e.target.value }))} placeholder="Default notes (optional)"
                        style={{ width: "100%", padding: "6px 9px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "12px", marginBottom: "6px", boxSizing: "border-box" }} />
                      <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "8px" }}>
                        <label style={{ fontSize: "12px", color: "#666" }}>Linked function:</label>
                        <select value={eomTemplateDraft.linkedFunction} onChange={e => setEomTemplateDraft(d => ({ ...d, linkedFunction: e.target.value }))}
                          style={{ padding: "4px 8px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "12px" }}>
                          <option value="">None</option>
                          <option value="salaries">Salaries</option>
                          <option value="cash_balance">Cash Balance</option>
                          <option value="mark_actual">Mark Month Actual</option>
                          <option value="mark_nb_exclude">Exclude new business to find</option>
                          <option value="create_backup">Create Dashboard Backup</option>
                          <option value="time_import">Time Report Import</option>
                          <option value="alert_check">Alert Check (InvComp/DirComp/CRMComp)</option>
                          <option value="push_outgoings">Push Outgoings</option>
                          <option value="cashflow_recon">Cashflow Recon</option>
                          <option value="revenue_check">Cross check</option>
                        </select>
                        <label style={{ fontSize: "12px", color: "#666", display: "flex", alignItems: "center", gap: "4px", marginLeft: "10px" }}>
                          <input type="checkbox" checked={eomTemplateDraft.active} onChange={e => setEomTemplateDraft(d => ({ ...d, active: e.target.checked }))} />
                          Active
                        </label>
                      </div>
                      {eomTemplateDraft.linkedFunction === "alert_check" && (
                        <div style={{ display: "flex", gap: "12px", marginBottom: "8px", paddingLeft: "2px" }}>
                          {[["invoice", "InvComp"], ["expense", "DirComp"], ["crm", "CRMComp"]].map(([val, label]) => {
                            const cats = (eomTemplateDraft.alertCategories || "").split(",").filter(Boolean);
                            const checked = cats.includes(val);
                            return (
                              <label key={val} style={{ fontSize: "12px", color: "#666", display: "flex", alignItems: "center", gap: "4px" }}>
                                <input type="checkbox" checked={checked} onChange={e => {
                                  const next = e.target.checked ? [...cats, val] : cats.filter(c => c !== val);
                                  setEomTemplateDraft(d => ({ ...d, alertCategories: next.join(",") }));
                                }} />
                                {label}
                              </label>
                            );
                          })}
                        </div>
                      )}
                      <div style={{ display: "flex", gap: "8px" }}>
                        <button disabled={eomActionBusy === `tpl_${tpl.templateId}`} onClick={() => handleEomSaveTemplateEdit(tpl.templateId)}
                          style={{ padding: "5px 12px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: eomActionBusy === `tpl_${tpl.templateId}` ? "default" : "pointer", opacity: eomActionBusy === `tpl_${tpl.templateId}` ? 0.7 : 1, fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                          {eomActionBusy === `tpl_${tpl.templateId}` ? <><Spinner size={11} color="#fff" /> Saving...</> : "Save"}
                        </button>
                        <button disabled={eomActionBusy === `tpl_${tpl.templateId}`} onClick={() => setEomEditingTemplateId("")}
                          style={{ padding: "5px 12px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "12px" }}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div onClick={() => startEditingTemplate(tpl)} style={{ cursor: "pointer", display: "flex", alignItems: "flex-start", gap: "10px" }}>
                      <div onClick={e => e.stopPropagation()} title="Drag to reorder" style={{ cursor: "grab", color: "#ccc", fontSize: "14px", lineHeight: "20px", userSelect: "none" }}>⠿</div>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>
                          {tpl.name}
                          {!tpl.active && <span style={{ marginLeft: "6px", fontSize: "10px", color: "#b45309" }}>(inactive)</span>}
                          {tpl.linkedFunction && (
                            <span style={{ marginLeft: "6px", fontSize: "10px", color: "#0066cc" }}>
                              (linked: {({ salaries: "salaries", cash_balance: "cash balance", mark_actual: "mark actual", mark_nb_exclude: "exclude new business to find", create_backup: "create backup", alert_check: "alert check", time_import: "time import", push_outgoings: "push outgoings", cashflow_recon: "cashflow recon", revenue_check: "cross check" }[tpl.linkedFunction]) || tpl.linkedFunction})
                            </span>
                          )}
                        </div>
                        {tpl.defaultNotes && <div style={{ fontSize: "12px", color: "#888", marginTop: "2px" }}>{tpl.defaultNotes}</div>}
                      </div>
                      <div style={{ fontSize: "11px", color: "#999", whiteSpace: "nowrap" }}>
                        used by {usageCount[tpl.templateId] || 0} client{(usageCount[tpl.templateId] || 0) !== 1 ? "s" : ""}
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {(eomManagerTemplates || []).length === 0 && !eomManagerLoading && (
                <div style={{ padding: "20px", fontSize: "13px", color: "#999", textAlign: "center" }}>No templates yet.</div>
              )}
            </div>

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "14px 18px" }}>
              {!eomAddingNewTemplate ? (
                <button onClick={() => setEomAddingNewTemplate(true)}
                  style={{ padding: "6px 12px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                  + Add new template
                </button>
              ) : (
                <div>
                  <input value={eomNewTplName} onChange={e => setEomNewTplName(e.target.value)} placeholder="Template name"
                    style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "8px", boxSizing: "border-box" }} />
                  <input value={eomNewTplNotes} onChange={e => setEomNewTplNotes(e.target.value)} placeholder="Default notes (optional)"
                    style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "8px", boxSizing: "border-box" }} />
                  <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "10px" }}>
                    <label style={{ fontSize: "12px", color: "#666" }}>Linked function:</label>
                    <select value={eomNewTplLinkedFunction} onChange={e => setEomNewTplLinkedFunction(e.target.value)}
                      style={{ padding: "5px 8px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "12px" }}>
                      <option value="">None</option>
                      <option value="salaries">Salaries</option>
                      <option value="cash_balance">Cash Balance</option>
                      <option value="mark_actual">Mark Month Actual</option>
                      <option value="mark_nb_exclude">Exclude new business to find</option>
                      <option value="create_backup">Create Dashboard Backup</option>
                      <option value="time_import">Time Report Import</option>
                      <option value="alert_check">Alert Check (InvComp/DirComp/CRMComp)</option>
                      <option value="push_outgoings">Push Outgoings</option>
                      <option value="cashflow_recon">Cashflow Recon</option>
                      <option value="revenue_check">Cross check</option>
                    </select>
                  </div>
                  {eomNewTplLinkedFunction === "alert_check" && (
                    <div style={{ display: "flex", gap: "12px", marginBottom: "10px", paddingLeft: "2px" }}>
                      {[["invoice", "InvComp"], ["expense", "DirComp"], ["crm", "CRMComp"]].map(([val, label]) => {
                        const cats = eomNewTplAlertCategories.split(",").filter(Boolean);
                        const checked = cats.includes(val);
                        return (
                          <label key={val} style={{ fontSize: "12px", color: "#666", display: "flex", alignItems: "center", gap: "4px" }}>
                            <input type="checkbox" checked={checked} onChange={e => {
                              const next = e.target.checked ? [...cats, val] : cats.filter(c => c !== val);
                              setEomNewTplAlertCategories(next.join(","));
                            }} />
                            {label}
                          </label>
                        );
                      })}
                    </div>
                  )}
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button disabled={eomAddingNewTemplateSaving} onClick={handleEomCreateTemplate}
                      style={{ padding: "6px 14px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: eomAddingNewTemplateSaving ? "default" : "pointer", opacity: eomAddingNewTemplateSaving ? 0.7 : 1, fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                      {eomAddingNewTemplateSaving ? <><Spinner size={11} color="#fff" /> Saving...</> : "Add"}
                    </button>
                    <button disabled={eomAddingNewTemplateSaving} onClick={() => { setEomAddingNewTemplate(false); setEomNewTplName(""); setEomNewTplNotes(""); setEomNewTplLinkedFunction(""); setEomNewTplAlertCategories(""); }}
                      style={{ padding: "6px 14px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {eomSubView === "overview" && isAdmin && eomShowDefaultTasksManager && !eomShowTemplateManager && !eomShowExcludedManager && (() => {
        const startEditingDefaultTask = (task) => {
          setEomEditingDefaultTaskId(task.defaultTaskId);
          setEomDefaultTaskDraft({
            templateId: task.templateId || "",
            taskName: task.taskName || "",
            defaultNotes: task.defaultNotes || "",
            active: task.active,
          });
        };

        return (
          <div>
            <button onClick={() => { setEomShowDefaultTasksManager(false); setEomEditingDefaultTaskId(""); setEomAddingDefaultTask(false); }}
              style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "13px", padding: "0 0 12px", display: "block" }}>
              ‹ Back to overview
            </button>

            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px", flexWrap: "wrap", gap: "10px" }}>
              <div>
                <h3 style={{ margin: "0 0 4px", fontSize: "16px", fontWeight: "700", color: "#0f172a" }}>Default EoM tasks</h3>
                <p style={{ margin: 0, fontSize: "13px", color: "#64748b" }}>
                  These tasks form the initial starting point automatically seeded for every new client during onboarding and setup.
                </p>
              </div>
              {(eomDefaultTasks || []).length === 0 && !eomDefaultTasksLoading && (
                <button
                  onClick={handleSeedDefaultTasks}
                  style={{ padding: "6px 14px", background: "#f0fdf4", border: "1px solid #bbf7d0", color: "#166534", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}
                >
                  🌱 Pre-populate from Active Templates
                </button>
              )}
            </div>

            {eomDefaultTasksLoading && <div style={{ fontSize: "13px", color: "#666", marginBottom: "14px" }}><Spinner /> Loading default tasks...</div>}
            {eomDefaultTasksError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "14px" }}>{eomDefaultTasksError}</div>}

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", marginBottom: "16px" }}>
              {(eomDefaultTasks || []).slice().sort((a, b) => a.sortOrder - b.sortOrder).map((task, i) => (
                <div key={task.defaultTaskId}
                  draggable
                  onDragStart={() => setEomDraggedDefaultTaskId(task.defaultTaskId)}
                  onDragOver={e => { e.preventDefault(); if (eomDragOverDefaultTaskId !== task.defaultTaskId) setEomDragOverDefaultTaskId(task.defaultTaskId); }}
                  onDragLeave={() => setEomDragOverDefaultTaskId(prev => prev === task.defaultTaskId ? null : prev)}
                  onDrop={e => { e.preventDefault(); persistDefaultTaskOrder(eomDraggedDefaultTaskId, task.defaultTaskId); setEomDraggedDefaultTaskId(null); setEomDragOverDefaultTaskId(null); }}
                  onDragEnd={() => { setEomDraggedDefaultTaskId(null); setEomDragOverDefaultTaskId(null); }}
                  style={{
                    padding: "12px 18px", borderTop: i > 0 ? "1px solid #f0f0f0" : "none",
                    opacity: task.active ? (eomDraggedDefaultTaskId === task.defaultTaskId ? 0.4 : 1) : 0.55,
                    background: eomDragOverDefaultTaskId === task.defaultTaskId ? "#f0f7ff" : "transparent"
                  }}>
                  {eomEditingDefaultTaskId === task.defaultTaskId ? (
                    <div>
                      <div style={{ marginBottom: "8px" }}>
                        <label style={{ fontSize: "11px", fontWeight: "700", color: "#64748b", display: "block", marginBottom: "4px" }}>
                          Source / Task Type
                        </label>
                        <select
                          value={eomDefaultTaskDraft.templateId ? "template" : "custom"}
                          onChange={e => {
                            if (e.target.value === "template") {
                              const firstTpl = (eomTemplates || []).find(t => t.active);
                              setEomDefaultTaskDraft(d => ({ ...d, templateId: firstTpl?.templateId || "", taskName: "" }));
                            } else {
                              setEomDefaultTaskDraft(d => ({ ...d, templateId: "", taskName: task.taskName || task.name || "" }));
                            }
                          }}
                          style={{ padding: "5px 8px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "12px", marginBottom: "8px" }}
                        >
                          <option value="template">Linked Template Library</option>
                          <option value="custom">Custom Task Name</option>
                        </select>
                      </div>

                      {eomDefaultTaskDraft.templateId ? (
                        <select
                          value={eomDefaultTaskDraft.templateId}
                          onChange={e => setEomDefaultTaskDraft(d => ({ ...d, templateId: e.target.value }))}
                          style={{ width: "100%", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px", marginBottom: "8px" }}
                        >
                          {(eomTemplates || []).filter(t => t.active).map(t => (
                            <option key={t.templateId} value={t.templateId}>{t.name}</option>
                          ))}
                        </select>
                      ) : (
                        <input
                          value={eomDefaultTaskDraft.taskName}
                          onChange={e => setEomDefaultTaskDraft(d => ({ ...d, taskName: e.target.value }))}
                          placeholder="Task name"
                          style={{ width: "100%", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "13px", marginBottom: "8px", boxSizing: "border-box" }}
                        />
                      )}

                      <input
                        value={eomDefaultTaskDraft.defaultNotes}
                        onChange={e => setEomDefaultTaskDraft(d => ({ ...d, defaultNotes: e.target.value }))}
                        placeholder="Default notes (prefilled for new clients)"
                        style={{ width: "100%", padding: "7px 10px", border: "1px solid #cbd5e1", borderRadius: "6px", fontSize: "12px", marginBottom: "8px", boxSizing: "border-box" }}
                      />

                      <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "10px" }}>
                        <label style={{ fontSize: "12px", color: "#475569", display: "flex", alignItems: "center", gap: "6px" }}>
                          <input
                            type="checkbox"
                            checked={eomDefaultTaskDraft.active}
                            onChange={e => setEomDefaultTaskDraft(d => ({ ...d, active: e.target.checked }))}
                          />
                          Active (Include in starting point for new clients)
                        </label>
                      </div>

                      <div style={{ display: "flex", gap: "8px" }}>
                        <button disabled={eomActionBusy === `deftask_${task.defaultTaskId}`} onClick={() => handleSaveDefaultTaskEdit(task.defaultTaskId)}
                          style={{ padding: "6px 14px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: eomActionBusy === `deftask_${task.defaultTaskId}` ? "default" : "pointer", opacity: eomActionBusy === `deftask_${task.defaultTaskId}` ? 0.7 : 1, fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                          {eomActionBusy === `deftask_${task.defaultTaskId}` ? <><Spinner size={11} color="#fff" /> Saving...</> : "Save"}
                        </button>
                        <button disabled={eomActionBusy === `deftask_${task.defaultTaskId}`} onClick={() => setEomEditingDefaultTaskId("")}
                          style={{ padding: "6px 14px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "12px" }}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  ) : (
                    <div onClick={() => startEditingDefaultTask(task)} style={{ cursor: "pointer", display: "flex", alignItems: "flex-start", gap: "10px" }}>
                      <div onClick={e => e.stopPropagation()} title="Drag to reorder" style={{ cursor: "grab", color: "#ccc", fontSize: "14px", lineHeight: "20px", userSelect: "none" }}>⠿</div>
                      <div style={{ flex: 1 }}>
                        <div style={{ fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>
                          {task.name}
                          {!task.active && <span style={{ marginLeft: "6px", fontSize: "10px", color: "#b45309" }}>(inactive)</span>}
                          {task.linkedFunction && (
                            <span style={{ marginLeft: "6px", fontSize: "10px", color: "#0066cc" }}>
                              (linked: {task.linkedFunction})
                            </span>
                          )}
                        </div>
                        {task.defaultNotes && <div style={{ fontSize: "12px", color: "#888", marginTop: "2px" }}>{task.defaultNotes}</div>}
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }} onClick={e => e.stopPropagation()}>
                        <button
                          disabled={eomActionBusy === `deldef_${task.defaultTaskId}`}
                          onClick={() => handleDeleteDefaultTask(task.defaultTaskId)}
                          title="Remove this default task"
                          style={{ background: "none", border: "none", color: "#94a3b8", cursor: eomActionBusy === `deldef_${task.defaultTaskId}` ? "default" : "pointer", fontSize: "14px", padding: "2px 6px", display: "inline-flex", alignItems: "center" }}
                        >
                          {eomActionBusy === `deldef_${task.defaultTaskId}` ? <Spinner size={11} /> : "✕"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              ))}
              {(eomDefaultTasks || []).length === 0 && !eomDefaultTasksLoading && (
                <div style={{ padding: "24px 20px", fontSize: "13px", color: "#94a3b8", textAlign: "center" }}>
                  No default EoM tasks configured yet. Pre-populate from templates above or add one below.
                </div>
              )}
            </div>

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "14px 18px" }}>
              {!eomAddingDefaultTask ? (
                <button onClick={() => setEomAddingDefaultTask(true)}
                  style={{ padding: "6px 14px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                  + Add default task
                </button>
              ) : (
                <div>
                  <div style={{ display: "flex", gap: "10px", marginBottom: "10px" }}>
                    <button
                      type="button"
                      onClick={() => setEomNewDefaultTaskMode("template")}
                      style={{
                        padding: "5px 12px", borderRadius: "5px", fontSize: "12px", cursor: "pointer",
                        border: eomNewDefaultTaskMode === "template" ? "1px solid #0066cc" : "1px solid #ddd",
                        background: eomNewDefaultTaskMode === "template" ? "#eef4ff" : "#fff",
                        color: eomNewDefaultTaskMode === "template" ? "#0066cc" : "#666", fontWeight: "600"
                      }}>
                      From Template Library
                    </button>
                    <button
                      type="button"
                      onClick={() => setEomNewDefaultTaskMode("custom")}
                      style={{
                        padding: "5px 12px", borderRadius: "5px", fontSize: "12px", cursor: "pointer",
                        border: eomNewDefaultTaskMode === "custom" ? "1px solid #0066cc" : "1px solid #ddd",
                        background: eomNewDefaultTaskMode === "custom" ? "#eef4ff" : "#fff",
                        color: eomNewDefaultTaskMode === "custom" ? "#0066cc" : "#666", fontWeight: "600"
                      }}>
                      Custom Task
                    </button>
                  </div>

                  {eomNewDefaultTaskMode === "template" ? (
                    <div style={{ marginBottom: "8px" }}>
                      <select
                        value={eomNewDefaultTaskTemplateId}
                        onChange={e => setEomNewDefaultTaskTemplateId(e.target.value)}
                        style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px" }}
                      >
                        <option value="">Select a template...</option>
                        {(eomTemplates || []).filter(t => t.active).map(t => (
                          <option key={t.templateId} value={t.templateId}>{t.name}</option>
                        ))}
                      </select>
                    </div>
                  ) : (
                    <input
                      value={eomNewDefaultTaskName}
                      onChange={e => setEomNewDefaultTaskName(e.target.value)}
                      placeholder="Default task name"
                      style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "8px", boxSizing: "border-box" }}
                    />
                  )}

                  <input
                    value={eomNewDefaultTaskNotes}
                    onChange={e => setEomNewDefaultTaskNotes(e.target.value)}
                    placeholder="Default notes (optional)"
                    style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "10px", boxSizing: "border-box" }}
                  />

                  <div style={{ display: "flex", gap: "8px" }}>
                    <button
                      disabled={eomAddingDefaultTaskSaving}
                      onClick={handleAddNewDefaultTask}
                      style={{ padding: "6px 14px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: eomAddingDefaultTaskSaving ? "default" : "pointer", opacity: eomAddingDefaultTaskSaving ? 0.7 : 1, fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}
                    >
                      {eomAddingDefaultTaskSaving ? <><Spinner size={11} color="#fff" /> Saving...</> : "Add to defaults"}
                    </button>
                    <button
                      disabled={eomAddingDefaultTaskSaving}
                      onClick={() => { setEomAddingDefaultTask(false); setEomNewDefaultTaskTemplateId(""); setEomNewDefaultTaskName(""); setEomNewDefaultTaskNotes(""); }}
                      style={{ padding: "6px 14px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {eomSubView === "overview" && eomDetailClient && !eomShowTemplateManager && !eomShowExcludedManager && !eomShowDefaultTasksManager && (() => {
        const [y, m] = eomMonthKey.split("-").map(Number);
        const monthLabel = new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
        const shiftMonth = (delta) => {
          const d = new Date(y, m - 1 + delta, 1);
          setEomMonthKey(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
        };
        const statusByTaskId = {};
        const noteletByTaskId = {};
        (eomStatusOverrides || []).forEach(s => { if (s.clientName === eomDetailClient) { statusByTaskId[s.taskId] = s.status; noteletByTaskId[s.taskId] = s.notelet; } });
        const visibleTasks = eomClientTasks || [];
        const activeTasks = visibleTasks.filter(t => t.active).sort((a, b) => a.sortOrder - b.sortOrder);
        const inactiveTasks = visibleTasks.filter(t => !t.active);
        const statePill = (taskId, current, noteletText) => {
          const options = [["pending", "Pending", "#f59e0b"], ["done", "Done", "#16a34a"], ["not_applicable", "N/A", "#999"]];
          const hasNotelet = !!noteletText;
          return (
            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              <button
                onClick={() => { setEomEditingNotelet({ taskId, clientName: eomDetailClient }); setEomNoteletDraft(noteletText || ""); }}
                title={hasNotelet ? noteletText : "Add month-specific note"}
                style={{
                  background: hasNotelet ? "#ffeb3b" : "none",
                  border: hasNotelet ? "1px solid #fbc02d" : "1px solid transparent",
                  borderRadius: "6px", cursor: "pointer", padding: "4px 6px", fontSize: "15px",
                  opacity: hasNotelet ? 1 : 0.4, color: hasNotelet ? "#f57f17" : "#999",
                  boxShadow: hasNotelet ? "0 2px 4px rgba(0,0,0,0.15)" : "none",
                  transition: "all 0.2s"
                }}>
                {hasNotelet ? "💬" : "🗨️"}
              </button>
              <div style={{ display: "flex", gap: "4px" }}>
                {options.map(([val, label, color]) => (
                  <button key={val} onClick={() => handleEomStatusChange(taskId, val)}
                    style={{
                      padding: "3px 9px", fontSize: "11px", borderRadius: "5px", cursor: "pointer",
                      border: `1px solid ${current === val ? color : "#ddd"}`,
                      background: current === val ? color : "#fff",
                      color: current === val ? "#fff" : "#666", fontWeight: current === val ? "600" : "400"
                    }}>
                    {label}
                  </button>
                ))}
              </div>
            </div>
          );
        };

        const alertCheckPill = (categoriesStr) => {
          if (!eomAlertDataReady) {
            return <span style={{ fontSize: "11px", color: "#999", padding: "3px 9px" }}><Spinner /> Checking...</span>;
          }
          const count = computeAlertCheckCount(eomDetailClient, categoriesStr);
          const isDone = count === 0;
          return (
            <span title={isDone ? "No active alerts in the selected categories" : `${count} active alert${count !== 1 ? "s" : ""} in the selected categories`}
              style={{
                padding: "3px 9px", fontSize: "11px", borderRadius: "5px", fontWeight: "600",
                border: `1px solid ${isDone ? "#16a34a" : "#f59e0b"}`, background: isDone ? "#16a34a" : "#f59e0b", color: "#fff"
              }}>
              {isDone ? "Done" : `Pending (${count})`}
            </span>
          );
        };

        return (
          <div>
            {!managedClient && (allOutgoingsClients || []).length > 1 && (
              <button onClick={() => {
                setEomDetailClient(null);
                setEomAddTaskMode("");
                setEomEditingNotesFor("");
              }}
                style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "13px", padding: "0 0 12px", display: "block" }}>
                ‹ Back to overview
              </button>
            )}

            <div className="eom-detail-header" style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "12px" }}>
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700" }}>{eomDetailClient}</h3>
              <div style={{ flex: 1 }} />
              <button onClick={() => shiftMonth(-1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>‹</button>
              <div style={{ fontSize: "14px", fontWeight: "600", minWidth: "130px", textAlign: "center" }}>{monthLabel}</div>
              <button onClick={() => shiftMonth(1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>›</button>
              {(eomStatusLoading || eomClientTasksLoading) && <Spinner />}
            </div>

            {(() => {
              const detailRecon = eomBankReconByMonth?.[overviewReconTargetMonthKey]?.[eomDetailClient] || null;
              const detailReconLoading = Boolean(eomBankReconClientLoading[`${overviewReconTargetMonthKey}::${eomDetailClient}`]);
              return (
                <div
                  style={{
                    marginBottom: "14px",
                    padding: "8px 14px",
                    borderRadius: "8px",
                    border: "1px solid #e2e8f0",
                    background: "#f8fafc",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                    fontSize: "12px",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 700, color: "#334155" }}>{overviewReconTargetShortLabel} bank recon:</span>
                    <BankReconStatusBadge
                      result={detailRecon}
                      loading={detailReconLoading && !detailRecon}
                      onClick={detailRecon ? () => setBankReconModalCtx({ clientName: eomDetailClient, monthKey: overviewReconTargetMonthKey }) : null}
                    />
                    {detailRecon?.accountingTool && detailRecon.accountingTool !== "None" && (
                      <span style={{ color: "#64748b", fontSize: "11.5px" }}>
                        {detailRecon.accountingTool}
                        {detailRecon.lockDate ? ` · Locked to ${formatReconDate(detailRecon.lockDate)}` : " · Not locked"}
                      </span>
                    )}
                  </div>
                  {!isReadOnly && (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                      {detailRecon && (
                        <button
                          type="button"
                          onClick={() => setBankReconModalCtx({ clientName: eomDetailClient, monthKey: overviewReconTargetMonthKey })}
                          style={{
                            padding: "3px 9px",
                            background: "#ffffff",
                            border: "1px solid #cbd5e1",
                            borderRadius: "6px",
                            fontSize: "11px",
                            fontWeight: 600,
                            color: "#334155",
                            cursor: "pointer",
                          }}
                        >
                          View details
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={detailReconLoading}
                        onClick={() => fetchBankReconForClients([eomDetailClient], overviewReconTargetMonthKey, { forceRefresh: true })}
                        style={{
                          padding: "3px 9px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "11px",
                          fontWeight: 600,
                          color: "#1d4ed8",
                          cursor: detailReconLoading ? "wait" : "pointer",
                        }}
                      >
                        {detailReconLoading ? "Refreshing..." : "Refresh"}
                      </button>
                    </div>
                  )}
                </div>
              );
            })()}

            {eomStatusError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "14px" }}>{eomStatusError}</div>}
            {eomClientTasksError && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "14px" }}>{eomClientTasksError}</div>}

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", marginBottom: "16px" }}>
              {activeTasks.map((t, i) => (
                <div key={t.taskId}
                  draggable
                  onDragStart={() => setEomDraggedTaskId(t.taskId)}
                  onDragOver={e => { e.preventDefault(); if (eomDragOverTaskId !== t.taskId) setEomDragOverTaskId(t.taskId); }}
                  onDragLeave={() => setEomDragOverTaskId(prev => prev === t.taskId ? null : prev)}
                  onDrop={e => { e.preventDefault(); persistEomTaskOrder(eomDraggedTaskId, t.taskId); setEomDraggedTaskId(null); setEomDragOverTaskId(null); }}
                  onDragEnd={() => { setEomDraggedTaskId(null); setEomDragOverTaskId(null); }}
                  style={{
                    padding: "8px 18px", borderTop: i > 0 ? "1px solid #f0f0f0" : "none",
                    background: eomDragOverTaskId === t.taskId ? "#f0f7ff" : "transparent",
                    opacity: eomDraggedTaskId === t.taskId ? 0.4 : 1
                  }}>
                  <div className="eom-task-row" style={{ display: "flex", alignItems: "flex-start", gap: "14px" }}>
                    <div title="Drag to reorder" style={{ cursor: "grab", color: "#ccc", fontSize: "14px", lineHeight: "20px", userSelect: "none" }}>⠿</div>
                    <div className="eom-task-main" style={{ flex: 1, fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>
                      {eomEditingNameFor === t.taskId ? (
                        <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                          <input value={eomNameDraft} onChange={e => setEomNameDraft(e.target.value)} autoFocus
                            style={{ flex: 1, padding: "4px 7px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "13px", fontWeight: "600" }} />
                          <button disabled={eomActionBusy === `name_${t.taskId}`} onClick={() => handleEomSaveName(t)} style={{ padding: "4px 9px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: eomActionBusy === `name_${t.taskId}` ? "default" : "pointer", opacity: eomActionBusy === `name_${t.taskId}` ? 0.7 : 1, fontSize: "11px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                            {eomActionBusy === `name_${t.taskId}` ? <><Spinner size={10} color="#fff" /> Saving...</> : "Save"}
                          </button>
                          <button disabled={eomActionBusy === `name_${t.taskId}`} onClick={() => setEomEditingNameFor("")} style={{ padding: "4px 9px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "11px" }}>Cancel</button>
                        </div>
                      ) : (
                        <span onClick={t.templateId ? undefined : () => { setEomEditingNameFor(t.taskId); setEomNameDraft(t.name); }}
                          title={t.templateId ? (isAdmin ? "Shared template - edit via Manage templates" : "Shared task") : "Click to rename"}
                          style={{ cursor: t.templateId ? "default" : "pointer" }}>
                          {isAdmin ? t.name : sanitizeSpreadsheetTerms(t.name)}
                        </span>
                      )}
                      {t.templateId && <span style={{ marginLeft: "6px", fontSize: "10px", color: "#888", fontWeight: "400" }}>(shared)</span>}
                      {t.linkedFunction === "salaries" && (
                        <>
                          <button onClick={() => setEomSubView("payroll")}
                            className="eom-task-action-btn"
                            style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                            Import payroll →
                          </button>
                          {eomPayableCommissionsByClient[eomDetailClient]?.count > 0 && (
                            <button
                              type="button"
                              onClick={() => setEomSubView("payroll")}
                              className="eom-task-action-btn"
                              title="Employee commissions payable for this payroll period — reconcile during payroll import"
                              style={{
                                marginLeft: "6px",
                                padding: "2px 8px",
                                background: "#eef2ff",
                                border: "1px solid #c7d2fe",
                                borderRadius: "10px",
                                color: "#3730a3",
                                cursor: "pointer",
                                fontSize: "10px",
                                fontWeight: "600",
                              }}
                            >
                              Commissions payable: {fmtCurrency(eomPayableCommissionsByClient[eomDetailClient].totalAmount)} ({eomPayableCommissionsByClient[eomDetailClient].count})
                            </button>
                          )}
                        </>
                      )}
                      {t.linkedFunction === "time_import" && isAdmin && (
                        <button onClick={() => openTimeImportFromTaskList(eomMonthKey)}
                          className="eom-task-action-btn"
                          style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                          Import time →
                        </button>
                      )}
                      {t.linkedFunction === "mark_actual" && (() => {
                        const targetKey = eomWorkMonthToTargetMonth(eomMonthKey);
                        const [ty, tm] = (targetKey || "").split("-").map(Number);
                        const targetLabel = ty ? new Date(ty, tm - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "";
                        return (
                          <button onClick={() => handleEomMarkActual(t.taskId)} disabled={eomMarkActualRunning === t.taskId}
                            title={isAdmin ? `Writes "Actual" to the ${targetLabel} column on the Performance tab` : `Marks ${targetLabel} as Actual in Performance`}
                            className="eom-task-action-btn"
                            style={{
                              marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                              color: "#0066cc", cursor: eomMarkActualRunning === t.taskId ? "default" : "pointer", fontSize: "10px", fontWeight: "600"
                            }}>
                            {eomMarkActualRunning === t.taskId ? "Marking..." : `Mark ${targetLabel} Actual`}
                          </button>
                        );
                      })()}
                      {t.linkedFunction === "mark_nb_exclude" && (
                        <button onClick={() => handleOpenNbExcludeModal(t.taskId, eomDetailClient)}
                          title={isAdmin ? "Mark month(s) to NOT include new business to find on the NBtoFind tab" : "Mark month(s) to exclude new business to find"}
                          className="eom-task-action-btn"
                          style={{
                            marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                            color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600"
                          }}>
                          Exclude NB to find
                        </button>
                      )}
                      {t.linkedFunction === "create_backup" && (
                        <button onClick={() => handleEomCreateBackup(t.taskId)} disabled={eomBackupRunning === t.taskId}
                          title={isAdmin ? `Makes a full backup of the current snapshot` : "Creates a snapshot backup of the client dashboard"}
                          className="eom-task-action-btn"
                          style={{
                            marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px",
                            color: "#0066cc", cursor: eomBackupRunning === t.taskId ? "default" : "pointer", fontSize: "10px", fontWeight: "600"
                          }}>
                          {eomBackupRunning === t.taskId ? "Creating..." : `Create Backup`}
                        </button>
                      )}
                      {t.linkedFunction === "cash_balance" && (
                        <button onClick={() => { setEomCashPendingClient(eomDetailClient); setEomSubView("cash"); }}
                          className="eom-task-action-btn"
                          style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                          Enter Cash Balance →
                        </button>
                      )}
                      {(t.linkedFunction === "cashflow_recon" || (!t.linkedFunction && t.name && t.name.toLowerCase().includes("reconcile cashflow forecast against actual"))) && (
                        <button onClick={() => { setEomCashflowReconClient(eomDetailClient); setEomSubView("cashflow_recon"); }}
                          className="eom-task-action-btn"
                          style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                          Reconcile Cashflow →
                        </button>
                      )}
                      {(t.linkedFunction === "push_outgoings" || (!t.linkedFunction && t.name && t.name.toLowerCase().includes("plcomp"))) && (
                        <button onClick={() => { setEomPushOutgoingsClient(eomDetailClient); setEomSubView("push_outgoings"); }}
                          className="eom-task-action-btn"
                          style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                          Push Outgoings →
                        </button>
                      )}
                      {(t.linkedFunction === "revenue_check" || (!t.linkedFunction && t.name && (t.name.toLowerCase().includes("compare dashboard month to xero") || t.name.toLowerCase().includes("revenue comparison")))) && (
                        <button onClick={() => { setEomRevenueCheckClient(eomDetailClient); setEomSubView("revenue_check"); }}
                          className="eom-task-action-btn"
                          style={{ marginLeft: "8px", padding: "2px 8px", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", color: "#0066cc", cursor: "pointer", fontSize: "10px", fontWeight: "600" }}>
                          Cross check →
                        </button>
                      )}
                      {t.linkedFunction === "alert_check" && (
                        <span style={{ marginLeft: "8px", fontSize: "10px", color: "#888" }}>
                          ({(t.alertCategories || "").split(",").filter(Boolean).map(c => (isAdmin ? { invoice: "InvComp", expense: "DirComp", crm: "CRMComp" } : { invoice: "Invoices", expense: "Direct costs", crm: "CRM" })[c]).join(", ") || "no categories set"})
                        </span>
                      )}
                    </div>
                    <div className="eom-task-actions">
                      {t.linkedFunction === "alert_check" ? alertCheckPill(t.alertCategories) : statePill(t.taskId, statusByTaskId[t.taskId] || "pending", noteletByTaskId[t.taskId])}
                      <button onClick={() => setEomExpandedNotesFor(prev => {
                        const next = new Set(prev);
                        if (next.has(t.taskId)) next.delete(t.taskId); else next.add(t.taskId);
                        return next;
                      })}
                        title={t.clientNotes ? "Show/hide note" : "Add note"}
                        style={{
                          background: "none", border: "none", cursor: "pointer", fontSize: "13px", padding: "3px",
                          color: t.clientNotes ? "#0066cc" : "#bbb", fontWeight: t.clientNotes ? "700" : "400"
                        }}>
                        {eomExpandedNotesFor.has(t.taskId) ? "−" : "+"}
                      </button>
                      <button onClick={() => setEomDeactivateConfirm(t)} title="Stop tracking this task for this client"
                        style={{ background: "none", border: "none", color: "#bbb", cursor: "pointer", fontSize: "12px", padding: "3px" }}>✕</button>
                    </div>
                  </div>
                  {(eomExpandedNotesFor.has(t.taskId) || eomEditingNotesFor === t.taskId) && (
                    eomEditingNotesFor === t.taskId ? (
                      <div style={{ marginTop: "8px", display: "flex", gap: "8px" }}>
                        <input value={eomNotesDraft} onChange={e => setEomNotesDraft(e.target.value)} placeholder="Client-specific notes..."
                          style={{ flex: 1, padding: "5px 8px", border: "1px solid #ddd", borderRadius: "5px", fontSize: "12px" }} />
                        <button disabled={eomActionBusy === `notes_${t.taskId}`} onClick={() => handleEomSaveNotes(t)} style={{ padding: "5px 10px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "5px", cursor: eomActionBusy === `notes_${t.taskId}` ? "default" : "pointer", opacity: eomActionBusy === `notes_${t.taskId}` ? 0.7 : 1, fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                          {eomActionBusy === `notes_${t.taskId}` ? <><Spinner size={10} color="#fff" /> Saving...</> : "Save"}
                        </button>
                        <button disabled={eomActionBusy === `notes_${t.taskId}`} onClick={() => setEomEditingNotesFor("")} style={{ padding: "5px 10px", background: "none", border: "1px solid #ddd", borderRadius: "5px", cursor: "pointer", fontSize: "11px" }}>Cancel</button>
                      </div>
                    ) : (
                      <div onClick={() => { setEomEditingNotesFor(t.taskId); setEomNotesDraft(t.clientNotes || ""); }}
                        style={{ marginTop: "6px", fontSize: "12px", color: t.clientNotes ? "#666" : "#bbb", cursor: "pointer" }}>
                        {t.clientNotes || "+ add note"}
                      </div>
                    )
                  )}
                </div>
              ))}
              {activeTasks.length === 0 && !eomClientTasksLoading && (
                <div style={{ padding: "24px 20px", fontSize: "13px", color: "#666", textAlign: "center" }}>
                  <div style={{ marginBottom: "10px" }}>No tasks assigned yet for {eomDetailClient}.</div>
                  <button
                    onClick={() => handleApplyDefaultTasksToClient(eomDetailClient)}
                    style={{ padding: "6px 14px", background: "#f0fdf4", border: "1px solid #bbf7d0", color: "#166534", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}
                  >
                    📋 Apply default EoM tasks
                  </button>
                </div>
              )}
            </div>

            {inactiveTasks.length > 0 && (
              <details style={{ marginBottom: "16px", fontSize: "12px" }}>
                <summary style={{ cursor: "pointer", color: "#888" }}>{inactiveTasks.length} inactive task{inactiveTasks.length !== 1 ? "s" : ""}</summary>
                {inactiveTasks.map(t => (
                  <div key={t.taskId} style={{ display: "flex", justifyContent: "space-between", padding: "6px 0", color: "#aaa" }}>
                    <span>{isAdmin ? t.name : sanitizeSpreadsheetTerms(t.name)}</span>
                    <button disabled={eomActionBusy === `toggle_${t.taskId}`} onClick={() => handleEomToggleTaskActive(t)} style={{ background: "none", border: "none", color: "#0066cc", cursor: eomActionBusy === `toggle_${t.taskId}` ? "default" : "pointer", fontSize: "11px", display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      {eomActionBusy === `toggle_${t.taskId}` ? <><Spinner size={10} /> Reactivating...</> : "Reactivate"}
                    </button>
                  </div>
                ))}
              </details>
            )}

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "14px 18px" }}>
              {!eomAddTaskMode ? (
                <div style={{ display: "flex", gap: "8px" }}>
                  <button onClick={() => setEomAddTaskMode("template")} style={{ padding: "6px 12px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                    {isAdmin ? "+ Add from template library" : "+ Add from default tasks"}
                  </button>
                  {isAdmin && (
                    <button onClick={() => setEomAddTaskMode("custom")} style={{ padding: "6px 12px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                      + Add custom task
                    </button>
                  )}
                </div>
              ) : (
                <div>
                  {eomAddTaskMode === "template" ? (
                    eomCreatingNewTemplate && isAdmin ? (
                      <div style={{ display: "flex", gap: "8px", marginBottom: "8px" }}>
                        <input value={eomNewTemplateName} onChange={e => setEomNewTemplateName(e.target.value)} placeholder="New template name"
                          style={{ flex: 1, padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", boxSizing: "border-box" }} />
                        <button onClick={() => { setEomCreatingNewTemplate(false); setEomNewTemplateName(""); }}
                          style={{ padding: "7px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                          Pick existing instead
                        </button>
                      </div>
                    ) : (
                      <div style={{ marginBottom: "8px" }}>
                        <select value={eomNewTaskTemplateId} onChange={e => {
                          const val = e.target.value;
                          if (val === "__new__" && isAdmin) {
                            setEomCreatingNewTemplate(true);
                            setEomNewTaskTemplateId("");
                          } else {
                            setEomNewTaskTemplateId(val);
                            if (!isAdmin) {
                              const defTask = (eomDefaultTasks || []).find(t => (t.templateId && t.templateId === val) || (`custom_def:${t.defaultTaskId}` === val));
                              if (defTask?.defaultNotes) {
                                setEomNewTaskNotes(defTask.defaultNotes);
                              }
                            }
                          }
                        }}
                          style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px" }}>
                          <option value="">{isAdmin ? (eomTemplates === null ? "Loading templates..." : "Select a template...") : (eomDefaultTasks === null ? "Loading default tasks..." : "Select a default task...")}</option>
                          {isAdmin ? (
                            (eomTemplates || []).filter(t => t.active).map(t => (
                              <option key={t.templateId} value={t.templateId}>{t.name}</option>
                            ))
                          ) : (
                            (eomDefaultTasks || []).filter(t => t.active).map(t => (
                              <option key={t.defaultTaskId} value={t.templateId || `custom_def:${t.defaultTaskId}`}>{sanitizeSpreadsheetTerms(t.name)}</option>
                            ))
                          )}
                          {isAdmin && <option value="__new__">+ Create new template...</option>}
                        </select>
                        {isAdmin && eomTemplatesError && (
                          <div style={{ fontSize: "11px", color: "#dc2626", marginTop: "4px" }}>
                            {eomTemplatesError} - <button onClick={reloadEomTemplatesForPicker} style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "11px", padding: 0, textDecoration: "underline" }}>retry</button>
                          </div>
                        )}
                        {!isAdmin && eomDefaultTasksError && (
                          <div style={{ fontSize: "11px", color: "#dc2626", marginTop: "4px" }}>
                            {eomDefaultTasksError} - <button onClick={loadDefaultTasks} style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "11px", padding: 0, textDecoration: "underline" }}>retry</button>
                          </div>
                        )}
                      </div>
                    )
                  ) : (
                    isAdmin && (
                      <input value={eomNewTaskName} onChange={e => setEomNewTaskName(e.target.value)} placeholder="Task name"
                        style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "8px", boxSizing: "border-box" }} />
                    )
                  )}
                  <input value={eomNewTaskNotes} onChange={e => setEomNewTaskNotes(e.target.value)} placeholder="Notes (optional)"
                    style={{ width: "100%", padding: "7px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "13px", marginBottom: "10px", boxSizing: "border-box" }} />
                  <div style={{ display: "flex", gap: "8px" }}>
                    <button disabled={eomAddTaskSaving} onClick={handleEomAddTask}
                      style={{ padding: "6px 14px", background: "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: eomAddTaskSaving ? "default" : "pointer", opacity: eomAddTaskSaving ? 0.7 : 1, fontSize: "12px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "5px" }}>
                      {eomAddTaskSaving ? <><Spinner size={11} color="#fff" /> Saving...</> : "Add"}
                    </button>
                    <button disabled={eomAddTaskSaving} onClick={() => { setEomAddTaskMode(""); setEomNewTaskTemplateId(""); setEomNewTaskName(""); setEomNewTaskNotes(""); setEomCreatingNewTemplate(false); setEomNewTemplateName(""); }}
                      style={{ padding: "6px 14px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "12px" }}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
            </div>
          </div>
        );
      })()}

      {eomSubView === "payroll" && (() => {
        const { files: payrollFiles, stillResolving, readyToStart, completeCount, actionRequiredCount, errorCount } = toolsFileStats("payroll");
        return (<>
          <p style={{ margin: "0 0 20px", fontSize: "13px", color: "#666" }}>
            Payroll import - upload several clients&apos; payroll documents at once (PDF, image, or Excel). Each one is matched to a client automatically; anything it can&apos;t work out is flagged for you to assign.
          </p>

          <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
            <h3 style={{ margin: "0 0 14px", fontSize: "15px", fontWeight: "700" }}>Import payroll</h3>

            <div style={{ marginBottom: "14px" }}>
              <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "4px", fontWeight: "600" }}>Payroll documents</label>
              <input type="file" multiple accept=".pdf,image/*,.xlsx,.xls,.csv"
                onChange={e => { handleToolsFilesSelect(e.target.files, "payroll"); e.target.value = ""; }}
                style={{ width: "100%", fontSize: "13px" }} />
            </div>

            {payrollFiles.length > 0 && (
              <div style={{ display: "flex", gap: "10px", alignItems: "center", marginBottom: "6px", flexWrap: "wrap" }}>
                <button
                  disabled={!readyToStart || toolsBatchRunning}
                  onClick={startToolsBatch}
                  style={{
                    padding: "8px 20px", background: (!readyToStart || toolsBatchRunning) ? "#ccc" : "#0066cc",
                    color: "#fff", border: "none", borderRadius: "6px",
                    cursor: (!readyToStart || toolsBatchRunning) ? "default" : "pointer", fontSize: "13px", fontWeight: "600"
                  }}>
                  {toolsBatchRunning ? <><Spinner color="#fff" /> Processing...</> : "Process All"}
                </button>
                <span style={{ fontSize: "12px", color: "#888" }}>
                  {completeCount} of {payrollFiles.length} complete
                  {actionRequiredCount > 0 ? ` · ${actionRequiredCount} action required` : ""}
                  {errorCount > 0 ? ` · ${errorCount} error${errorCount !== 1 ? "s" : ""}` : ""}
                </span>
                {stillResolving.length > 0 && (
                  <span style={{ fontSize: "12px", color: "#b45309" }}>
                    Waiting on {stillResolving.length} file{stillResolving.length !== 1 ? "s" : ""} to finish identifying before this can start
                  </span>
                )}
              </div>
            )}
          </div>

          {payrollFiles.map(f => (
            <div key={f.id} style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "14px 18px", marginBottom: "14px" }}>
              <div style={{ fontSize: "14px", fontWeight: "700", color: "#1a1a1a", marginBottom: "8px" }}>{f.fileName}</div>

              {(f.convertStatus === "converting" || f.convertStatus === "pending") && (
                <div style={{ fontSize: "13px", color: "#666" }}><Spinner /> {f.convertMsg || "Preparing..."}</div>
              )}
              {f.convertStatus === "error" && (
                <div style={{ fontSize: "13px", color: "#dc2626" }}>{f.convertMsg}</div>
              )}

              {f.convertStatus === "ready" && (
                <>
                  {f.detectStatus === "detecting" && (
                    <div style={{ fontSize: "13px", color: "#666", marginBottom: "8px" }}><Spinner /> Working out which client this belongs to...</div>
                  )}
                  {f.detectStatus === "matched" && f.processStatus === "pending" && (
                    <div style={{ fontSize: "13px", color: "#166534", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", padding: "6px 10px", marginBottom: "8px" }}>
                      ✓ Detected client: <strong>{f.client}</strong>
                      {" "}<span style={{ color: "#888" }}>
                        ({f.detectMethod === "filename" ? "matched by filename" : f.detectMethod === "document_name" ? "matched by name on document" : "matched by employee names"})
                      </span>
                    </div>
                  )}
                  {f.detectStatus === "ambiguous" && f.processStatus === "pending" && (
                    <div style={{ fontSize: "13px", color: "#b45309", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "6px 10px", marginBottom: "8px" }}>
                      ⚠️ Couldn&apos;t work out the client automatically{f.ambiguousInfo?.error ? ` (${f.ambiguousInfo.error})` : ""} - please select it below.
                      {f.ambiguousInfo?.candidateScores?.length > 0 && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "#92400e" }}>
                          Closest guesses: {f.ambiguousInfo.candidateScores.map(s => `${s.clientName} (${s.overlap} matching name${s.overlap !== 1 ? "s" : ""})`).join(", ")}
                        </div>
                      )}
                    </div>
                  )}

                  {f.processStatus === "pending" && (
                    <div style={{ marginBottom: "6px" }}>
                      <select value={f.client} onChange={e => updateToolsFile(f.id, { client: e.target.value })}
                        style={{ width: "100%", padding: "7px 10px", border: `1px solid ${f.detectStatus === "ambiguous" && !f.client ? "#fbbf24" : "#ddd"}`, borderRadius: "6px", fontSize: "13px", boxSizing: "border-box" }}>
                        <option value="">Select a client...</option>
                        {(allOutgoingsClients || []).map(c => (
                          <option key={c.clientName} value={c.clientName}>{c.clientName}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {f.processStatus === "processing" && (
                    <div style={{ fontSize: "13px", color: "#666" }}><Spinner /> {f.processMsg}</div>
                  )}

                  {f.processStatus === "confirm_period" && f.pendingConfirm && (
                    <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "10px 12px" }}>
                      <div style={{ fontSize: "13px", fontWeight: "700", color: "#664d03", marginBottom: "6px" }}>Date not found</div>
                      <div style={{ fontSize: "13px", color: "#664d03", marginBottom: "10px" }}>
                        Would you like to apply this data to the most recent period: <strong>{f.pendingConfirm.fallback}</strong>?
                      </div>
                      <div style={{ display: "flex", gap: "10px" }}>
                        <button onClick={() => processOneToolsFile(f.id, f.pendingConfirm.fallback)}
                          style={{ padding: "6px 14px", background: "#198754", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>
                          Yes, apply
                        </button>
                        <button onClick={() => updateToolsFile(f.id, { processStatus: "error", pendingConfirm: null, processMsg: "Cancelled - please check the document and try again." })}
                          style={{ padding: "6px 14px", background: "#dc3545", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {f.processStatus === "error" && (
                    <div style={{ fontSize: "13px", color: "#dc2626" }}>{f.processMsg}</div>
                  )}

                  {(f.processStatus === "complete" || f.processStatus === "action_required") && f.result && (() => {
                    const blockingWarnings = (f.result.validationWarnings || []).filter(w => w.severity === "blocking");
                    const advisoryWarnings = (f.result.validationWarnings || []).filter(w => w.severity !== "blocking");
                    const hasDocTotalsRow = f.result.totalsSource === "document" && f.result.columnsSummary?.some(c => c.documentTotal !== undefined && c.documentTotal !== null);
                    const hasAnyIssues = Boolean(
                      f.result.newStarters?.length ||
                      f.result.unmatched?.length ||
                      (f.result.inactiveMissingFromDoc ?? f.result.missingFromDoc)?.length ||
                      f.result.blockingForecastEmployees?.length ||
                      blockingWarnings.length ||
                      advisoryWarnings.length ||
                      f.result.allMatch === false
                    );
                    return (
                      <div>
                        {f.processStatus === "action_required" ? (
                          <div style={{ fontSize: "13px", color: "#92400e", background: "#fffbeb", border: "1px solid #fcd34d", borderRadius: "6px", padding: "8px 12px", marginBottom: "12px" }}>
                            <strong>Action required before completing:</strong> {f.client} updated {f.result.updateCount} {isAdmin ? `row${f.result.updateCount !== 1 ? "s" : ""} in column ${f.result.startCol}` : `record${f.result.updateCount !== 1 ? "s" : ""}`} for {f.result.targetMonthStr}
                            {f.result.blockingForecastEmployees?.length > 0 && blockingWarnings.length > 0 ? (
                              <>
                                , but {(f.result.blockingForecastEmployees || []).length} employee{(f.result.blockingForecastEmployees || []).length !== 1 ? "s" : ""} missing from the document still have a non-zero forecast and {blockingWarnings.length} validation issue{blockingWarnings.length !== 1 ? "s were" : " was"} detected. Review the details below before marking the End of Month task complete.
                              </>
                            ) : f.result.blockingForecastEmployees?.length > 0 ? (
                              <>
                                , but {(f.result.blockingForecastEmployees || []).length} employee{(f.result.blockingForecastEmployees || []).length !== 1 ? "s" : ""} missing from the document still {(f.result.blockingForecastEmployees || []).length !== 1 ? "have" : "has"} a non-zero forecast for {f.result.targetMonthStr}. Choose an action for each person below to complete the import.
                              </>
                            ) : (
                              <>
                                , but {blockingWarnings.length} validation issue{blockingWarnings.length !== 1 ? "s require" : " requires"} review below. The linked End of Month salaries task was not auto-completed.
                              </>
                            )}
                          </div>
                        ) : (
                          <div style={{ fontSize: "13px", color: "#166534", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", padding: "6px 10px", marginBottom: "12px" }}>
                            ✓ {f.client} - updated {f.result.updateCount} {isAdmin ? `row${f.result.updateCount !== 1 ? "s" : ""} in column ${f.result.startCol}` : `record${f.result.updateCount !== 1 ? "s" : ""}`} for {f.result.targetMonthStr}{f.result.extractionRetryImproved ? " (verified on second pass)" : ""}
                          </div>
                        )}

                        {f.result.profitSharePrompt && !f.result.profitSharePrompt.dismissed && (() => {
                          const psp = f.result.profitSharePrompt;
                          const isApplied = (Number(psp.releasedInMonth) || 0) > 0;
                          const rawInput = psReleaseInputs[f.id] !== undefined
                            ? psReleaseInputs[f.id]
                            : String(psp.releasedInMonth > 0 ? psp.releasedInMonth : (psp.suggestedReleaseAmount || 0));
                          const isBusy = applyingPsReleaseId === f.id;
                          const errText = psReleaseErrors[f.id];
                          const runPsRelease = async ({ clear = false } = {}) => {
                            setApplyingPsReleaseId(f.id);
                            setPsReleaseErrors(prev => ({ ...prev, [f.id]: "" }));
                            try {
                              await applyPayrollProfitShareRelease(f.id, rawInput, { clear });
                            } catch (err) {
                              setPsReleaseErrors(prev => ({ ...prev, [f.id]: err.message || "Failed to update." }));
                            } finally {
                              setApplyingPsReleaseId(null);
                            }
                          };
                          return (
                            <div style={{ marginBottom: "14px", background: isApplied ? "#f0fdf4" : "#eef2ff", border: `1px solid ${isApplied ? "#bbf7d0" : "#c7d2fe"}`, borderRadius: "8px", padding: "11px 14px" }}>
                              <div style={{ fontSize: "13px", fontWeight: "700", color: isApplied ? "#166534" : "#3730a3", marginBottom: "4px" }}>
                                {isApplied ? "Profit share accrual release applied" : "Profit share payout month detected"}
                              </div>
                              <div style={{ fontSize: "12px", color: "#334155", lineHeight: "1.45", marginBottom: "9px" }}>
                                This is a scheduled profit share payout month for <strong>{f.client}</strong>. Accrued {psp.sourceFyLabel || "prior year"} profit share is{" "}
                                <strong>{fmtCurrency(psp.priorFyAccruedTotal)}</strong>. If this payroll includes actual profit share bonus payments, apply an accrual release so P&amp;L profit and cashflow are not double-counted.
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff", overflow: "hidden" }}>
                                  <span style={{ padding: "4px 8px", fontSize: "12px", fontWeight: "600", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>£</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={rawInput}
                                    disabled={isBusy}
                                    onChange={(e) => setPsReleaseInputs(prev => ({ ...prev, [f.id]: e.target.value }))}
                                    style={{ width: "120px", padding: "4px 8px", border: "none", fontSize: "12px", fontWeight: "600", color: "#0f172a", outline: "none" }}
                                  />
                                </div>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => runPsRelease({ clear: false })}
                                  style={{ padding: "5px 12px", background: "#2563eb", color: "#fff", border: "none", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                >
                                  {isBusy ? "Saving..." : (isApplied ? "Update release" : "Apply accrual release")}
                                </button>
                                {isApplied && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => runPsRelease({ clear: true })}
                                    style={{ padding: "5px 10px", background: "#fff", color: "#b91c1c", border: "1px solid #fca5a5", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                  >
                                    Remove
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => dismissPayrollProfitSharePrompt(f.id)}
                                  style={{ padding: "5px 10px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                >
                                  Skip
                                </button>
                                {errText && <span style={{ fontSize: "12px", color: "#dc2626", fontWeight: "600" }}>{errText}</span>}
                              </div>
                            </div>
                          );
                        })()}

                        {f.result.eaPrompt && !f.result.eaPrompt.dismissed && (() => {
                          const eap = f.result.eaPrompt;
                          const isApplied = Boolean(eap.applied);
                          const defaultSeed = isApplied && eap.amount !== null && eap.amount !== undefined
                            ? Number(eap.amount)
                            : Number(eap.modelledAmount ?? 0);
                          const rawInput = eaInputs[f.id] !== undefined
                            ? eaInputs[f.id]
                            : (Number.isFinite(defaultSeed) ? defaultSeed.toFixed(2) : "0.00");
                          const isBusy = applyingEaId === f.id;
                          const errText = eaErrors[f.id];
                          const runEaSave = async (val, { clear = false } = {}) => {
                            setApplyingEaId(f.id);
                            setEaErrors(prev => ({ ...prev, [f.id]: "" }));
                            try {
                              await applyPayrollEaActual(f.id, val, { clear });
                            } catch (err) {
                              setEaErrors(prev => ({ ...prev, [f.id]: err.message || "Failed to update actual Employment Allowance." }));
                            } finally {
                              setApplyingEaId(null);
                            }
                          };
                          return (
                            <div style={{ marginBottom: "14px", background: isApplied ? "#f0fdf4" : "#f8fafc", border: `1px solid ${isApplied ? "#bbf7d0" : "#cbd5e1"}`, borderRadius: "8px", padding: "11px 14px" }}>
                              <div style={{ fontSize: "13px", fontWeight: "700", color: isApplied ? "#166534" : "#0f172a", marginBottom: "4px" }}>
                                {isApplied
                                  ? `Employment Allowance actual applied (${fmtCurrency(eap.amount)})`
                                  : "Employment Allowance not found on document"}
                              </div>
                              <div style={{ fontSize: "12px", color: "#334155", lineHeight: "1.45", marginBottom: "9px" }}>
                                {isApplied ? (
                                  <>
                                    Actual Employment Allowance claimed for <strong>{eap.monthLabel || eap.monthKey}</strong> is set to{" "}
                                    <strong>{fmtCurrency(eap.amount)}</strong>
                                    {eap.source ? ` (${eap.source})` : ""}. Pulse modelled figure:{" "}
                                    <strong>{fmtCurrency(eap.modelledAmount ?? 0)}</strong>.
                                  </>
                                ) : (
                                  <>
                                    Actual Employment Allowance could not be extracted from this payroll document for{" "}
                                    <strong>{eap.monthLabel || eap.monthKey}</strong>. Pulse currently models{" "}
                                    <strong>{fmtCurrency(eap.modelledAmount ?? 0)}</strong>. Enter the actual amount claimed below, set to £0 if not claimed, or keep the modelled figure.
                                  </>
                                )}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "5px", background: "#ffffff", overflow: "hidden" }}>
                                  <span style={{ padding: "4px 8px", fontSize: "12px", fontWeight: "600", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>£</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={rawInput}
                                    disabled={isBusy}
                                    onChange={(e) => setEaInputs(prev => ({ ...prev, [f.id]: e.target.value }))}
                                    style={{ width: "120px", padding: "4px 8px", border: "none", fontSize: "12px", fontWeight: "600", color: "#0f172a", outline: "none" }}
                                  />
                                </div>
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => runEaSave(rawInput, { clear: false })}
                                  style={{ padding: "5px 12px", background: "#2563eb", color: "#fff", border: "none", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                >
                                  {isBusy ? "Saving..." : (isApplied ? "Update" : "Save actual EA")}
                                </button>
                                {!isApplied && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => {
                                      setEaInputs(prev => ({ ...prev, [f.id]: "0.00" }));
                                      runEaSave(0, { clear: false });
                                    }}
                                    style={{ padding: "5px 10px", background: "#fff", color: "#0f172a", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                  >
                                    Set to £0 (not claimed)
                                  </button>
                                )}
                                {isApplied && (
                                  <button
                                    type="button"
                                    disabled={isBusy}
                                    onClick={() => runEaSave(0, { clear: true })}
                                    style={{ padding: "5px 10px", background: "#fff", color: "#b91c1c", border: "1px solid #fca5a5", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                  >
                                    Revert to modelled
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={isBusy}
                                  onClick={() => dismissPayrollEaPrompt(f.id)}
                                  style={{ padding: "5px 10px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                >
                                  {isApplied ? "Dismiss" : "Keep modelled"}
                                </button>
                                {errText && <span style={{ fontSize: "12px", color: "#dc2626", fontWeight: "600" }}>{errText}</span>}
                              </div>
                            </div>
                          );
                        })()}

                        {f.result.commissionsPrompt && !f.result.commissionsPrompt.dismissed && (() => {
                          const cp = f.result.commissionsPrompt;
                          const allUnsettledIds = (cp.employees || []).flatMap(emp =>
                            (emp.instalments || [])
                              .filter(i => i.status === "payable" || i.status === "scheduled")
                              .map(i => i.id)
                          );
                          const errText = commPromptErrors[f.id] || "";
                          const runCommAction = async (keySuffix, payload) => {
                            const opKey = `${f.id}:${keySuffix}`;
                            setReconcilingCommKey(opKey);
                            setCommPromptErrors(prev => ({ ...prev, [f.id]: "" }));
                            try {
                              await reconcilePayrollCommissions(f.id, payload);
                            } catch (err) {
                              setCommPromptErrors(prev => ({ ...prev, [f.id]: err?.message || "Failed to update commission status." }));
                            } finally {
                              setReconcilingCommKey(null);
                            }
                          };
                          return (
                            <div style={{ marginBottom: "14px", background: cp.allSettled ? "#f0fdf4" : "#eef2ff", border: `1px solid ${cp.allSettled ? "#bbf7d0" : "#c7d2fe"}`, borderRadius: "8px", padding: "11px 14px" }}>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", marginBottom: "6px" }}>
                                <div style={{ fontSize: "13px", fontWeight: "700", color: cp.allSettled ? "#166534" : "#3730a3" }}>
                                  {cp.allSettled
                                    ? `Employee commissions reconciled for ${cp.monthLabel || f.result.targetMonthStr}`
                                    : `Employee commissions payable this month (${fmtCurrency(cp.totalPayableAmount)})`}
                                </div>
                                {cp.totalPaidAmount > 0 && (
                                  <span style={{ fontSize: "11.5px", fontWeight: "600", color: "#15803d" }}>
                                    Paid: {fmtCurrency(cp.totalPaidAmount)}
                                  </span>
                                )}
                              </div>
                              <div style={{ fontSize: "12px", color: "#334155", lineHeight: "1.45", marginBottom: "10px" }}>
                                {cp.allSettled
                                  ? `All scheduled employee commission payouts for ${f.client} (${cp.monthLabel || f.result.targetMonthStr}) have been settled or deferred.`
                                  : `Confirm which due employee commissions were paid in ${cp.monthLabel || f.result.targetMonthStr} payroll, or defer any unpaid amounts to ${cp.nextMonthLabel}.`}
                              </div>
                              <div style={{ display: "flex", flexDirection: "column", gap: "8px", marginBottom: "10px" }}>
                                {(cp.employees || []).map(emp => (
                                  <div key={emp.employeeId} style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "6px", padding: "8px 10px" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", flexWrap: "wrap", gap: "6px", marginBottom: "6px" }}>
                                      <strong style={{ fontSize: "12.5px", color: "#0f172a" }}>{emp.employeeName}</strong>
                                      <span style={{ fontSize: "11.5px", color: "#475569" }}>
                                        {emp.importedGrossPay !== null && emp.importedGrossPay !== undefined
                                          ? `Imported gross: ${fmtCurrency(emp.importedGrossPay)} · `
                                          : ""}
                                        Expected base {fmtCurrency(emp.baseSalaryForecast)} + commission {fmtCurrency((emp.unsettledTotal || 0) + (emp.paidTotal || 0))}
                                      </span>
                                    </div>
                                    <div style={{ display: "flex", flexDirection: "column", gap: "5px" }}>
                                      {(emp.instalments || []).map(inst => {
                                        const isSettled = inst.status === "paid" || inst.status === "deferred";
                                        const isInstBusy = reconcilingCommKey === `${f.id}:${inst.id}` || reconcilingCommKey === `${f.id}:bulk`;
                                        const badgeBg = inst.status === "paid" ? "#dcfce7" : inst.status === "deferred" ? "#f1f5f9" : inst.status === "payable" ? "#fef3c7" : "#e0f2fe";
                                        const badgeColor = inst.status === "paid" ? "#166534" : inst.status === "deferred" ? "#475569" : inst.status === "payable" ? "#92400e" : "#0369a1";
                                        const badgeLabel =
                                          inst.status === "paid"
                                            ? "Paid"
                                            : inst.status === "deferred"
                                              ? `Deferred to ${cp.nextMonthLabel}`
                                              : inst.isCarryForward
                                                ? `Carry-forward (${inst.scheduledLabel})`
                                                : inst.status === "payable"
                                                  ? "Payable now"
                                                  : "Scheduled";
                                        return (
                                          <div key={inst.id} style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "12px", paddingTop: "4px", borderTop: "1px dashed #e2e8f0" }}>
                                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                                              <span style={{ fontWeight: "600", color: "#1e293b" }}>{fmtCurrency(inst.amount)}</span>
                                              <span style={{ color: "#475569" }}>
                                                {[inst.customerName, inst.jobName].filter(Boolean).join(" — ") || inst.description || "Job commission"}
                                              </span>
                                              <span style={{ padding: "1px 6px", borderRadius: "999px", fontSize: "10.5px", fontWeight: "600", background: badgeBg, color: badgeColor }}>
                                                {badgeLabel}
                                              </span>
                                            </div>
                                            {!isSettled && (
                                              <div style={{ display: "flex", gap: "6px", alignItems: "center" }}>
                                                <button
                                                  type="button"
                                                  disabled={Boolean(reconcilingCommKey)}
                                                  onClick={() => runCommAction(inst.id, { markPaidIds: [inst.id] })}
                                                  style={{ padding: "3px 9px", background: "#16a34a", color: "#fff", border: "none", borderRadius: "5px", cursor: reconcilingCommKey ? "default" : "pointer", fontSize: "11px", fontWeight: "600", opacity: isInstBusy ? 0.65 : 1 }}
                                                >
                                                  Mark paid
                                                </button>
                                                <button
                                                  type="button"
                                                  disabled={Boolean(reconcilingCommKey)}
                                                  onClick={() => runCommAction(inst.id, { deferIds: [inst.id], deferToYm: cp.nextMonthYm })}
                                                  style={{ padding: "3px 9px", background: "#ffffff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: reconcilingCommKey ? "default" : "pointer", fontSize: "11px", fontWeight: "600", opacity: isInstBusy ? 0.65 : 1 }}
                                                >
                                                  Defer to {cp.nextMonthLabel}
                                                </button>
                                              </div>
                                            )}
                                          </div>
                                        );
                                      })}
                                    </div>
                                  </div>
                                ))}
                              </div>
                              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                                {allUnsettledIds.length > 0 && (
                                  <button
                                    type="button"
                                    disabled={Boolean(reconcilingCommKey)}
                                    onClick={() => runCommAction("bulk", { markPaidIds: allUnsettledIds })}
                                    style={{ padding: "5px 12px", background: "#2563eb", color: "#fff", border: "none", borderRadius: "5px", cursor: reconcilingCommKey ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: reconcilingCommKey === `${f.id}:bulk` ? 0.65 : 1 }}
                                  >
                                    {reconcilingCommKey === `${f.id}:bulk` ? "Updating..." : "Mark all paid"}
                                  </button>
                                )}
                                {allUnsettledIds.length > 1 && (
                                  <button
                                    type="button"
                                    disabled={Boolean(reconcilingCommKey)}
                                    onClick={() => runCommAction("bulk", { deferIds: allUnsettledIds, deferToYm: cp.nextMonthYm })}
                                    style={{ padding: "5px 10px", background: "#fff", color: "#334155", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: reconcilingCommKey ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                  >
                                    Defer all unpaid to {cp.nextMonthLabel}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={Boolean(reconcilingCommKey)}
                                  onClick={() => dismissPayrollCommissionsPrompt(f.id)}
                                  style={{ padding: "5px 10px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: reconcilingCommKey ? "default" : "pointer", fontSize: "12px", fontWeight: "600" }}
                                >
                                  Skip
                                </button>
                                {errText && <span style={{ fontSize: "12px", color: "#dc2626", fontWeight: "600" }}>{errText}</span>}
                              </div>
                            </div>
                          );
                        })()}

                        {blockingWarnings.length > 0 && (
                          <div style={{ marginBottom: "14px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "10px 14px" }}>
                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#991b1b", marginBottom: "6px" }}>
                              Validation issues requiring review ({blockingWarnings.length})
                            </div>
                            <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "4px" }}>
                              {blockingWarnings.map((w, idx) => (
                                <li key={idx} style={{ fontSize: "12px", color: "#7f1d1d" }}>{w.message}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {advisoryWarnings.length > 0 && (
                          <div style={{ marginBottom: "14px", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "8px", padding: "10px 14px" }}>
                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#92400e", marginBottom: "6px" }}>
                              Checks to note ({advisoryWarnings.length})
                            </div>
                            <ul style={{ margin: 0, paddingLeft: "18px", display: "flex", flexDirection: "column", gap: "4px" }}>
                              {advisoryWarnings.map((w, idx) => (
                                <li key={idx} style={{ fontSize: "12px", color: "#78350f" }}>{w.message}</li>
                              ))}
                            </ul>
                          </div>
                        )}

                        {f.result.blockingForecastEmployees?.length > 0 && (
                          <div style={{ marginBottom: "16px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "8px", padding: "12px 14px" }}>
                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#991b1b", marginBottom: "8px" }}>
                              Employees missing from payroll document but still counted in {f.result.targetMonthStr} forecast ({f.result.blockingForecastEmployees.length})
                            </div>
                            <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                              {f.result.blockingForecastEmployees.map((emp, idx) => {
                                const empIdKey = emp.employeeUuid || emp.sheetRow || emp.name || `emp-${idx}`;
                                const empKey = `${f.id}:${empIdKey}`;
                                const isBusy = resolvingForecastKey === empKey;
                                const chosenStart = forecastStartDates[empKey] ?? emp.suggestedNextStartIso ?? "";
                                const errText = forecastResolveErrors[empKey];
                                const runResolve = async (actionType) => {
                                  setResolvingForecastKey(empKey);
                                  setForecastResolveErrors(prev => ({ ...prev, [empKey]: "" }));
                                  try {
                                    await resolvePayrollForecastEmployee(f.id, emp, actionType, chosenStart);
                                  } catch (err) {
                                    setForecastResolveErrors(prev => ({ ...prev, [empKey]: err.message || "Failed to update." }));
                                  } finally {
                                    setResolvingForecastKey(null);
                                  }
                                };
                                return (
                                  <div key={empIdKey} style={{ background: "#fff", border: "1px solid #fca5a5", borderRadius: "6px", padding: "10px 12px" }}>
                                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: "10px", flexWrap: "wrap", marginBottom: "6px" }}>
                                      <div>
                                        <span style={{ fontSize: "13px", fontWeight: "700", color: "#0f172a" }}>{emp.name}</span>
                                        {emp.role && <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "6px" }}>({emp.role})</span>}
                                        {emp.startDate && <span style={{ fontSize: "11px", color: "#64748b", marginLeft: "8px" }}>Start date: {emp.startDate}</span>}
                                        {emp.contractorAmount > 0 && (
                                          <span style={{ marginLeft: "8px", fontSize: "11px", padding: "1px 7px", borderRadius: "10px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontWeight: "700" }}>
                                            Also in Contractors: {fmtCurrency(emp.contractorAmount)}
                                          </span>
                                        )}
                                      </div>
                                      <div style={{ fontSize: "12px", fontWeight: "700", color: "#b91c1c" }}>
                                        Forecast cost: {fmtCurrency(emp.forecastEmployerCost)}
                                        <span style={{ fontWeight: "400", color: "#64748b", marginLeft: "6px" }}>
                                          (Salary {fmtCurrency(emp.forecastSalary)} + Er NICs {fmtCurrency(emp.forecastErNic)} + Er pension {fmtCurrency(emp.forecastErPen)})
                                        </span>
                                      </div>
                                    </div>
                                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginTop: "8px" }}>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => runResolve("zero_out")}
                                        style={{ padding: "5px 11px", background: "#dc2626", color: "#fff", border: "none", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                      >
                                        {isBusy ? "Saving..." : `Zero out for ${f.result.targetMonthStr}`}
                                      </button>
                                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                                        <DateInput
                                          outputFormat="iso"
                                          value={chosenStart}
                                          disabled={isBusy}
                                          onChange={e => setForecastStartDates(prev => ({ ...prev, [empKey]: e.target.value }))}
                                          style={{ width: "auto", padding: "4px 6px", border: "1px solid #cbd5e1", borderRadius: "5px", fontSize: "12px", color: "#1e293b" }}
                                        />
                                        <button
                                          type="button"
                                          disabled={isBusy || !chosenStart}
                                          onClick={() => runResolve("update_start_date")}
                                          style={{ padding: "5px 11px", background: "#0369a1", color: "#fff", border: "none", borderRadius: "5px", cursor: (isBusy || !chosenStart) ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: (isBusy || !chosenStart) ? 0.65 : 1 }}
                                        >
                                          Move start date
                                        </button>
                                      </div>
                                      <button
                                        type="button"
                                        disabled={isBusy}
                                        onClick={() => runResolve("keep_forecast")}
                                        style={{ padding: "5px 11px", background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "5px", cursor: isBusy ? "default" : "pointer", fontSize: "12px", fontWeight: "600", opacity: isBusy ? 0.65 : 1 }}
                                      >
                                        Keep on forecast
                                      </button>
                                      {errText && <span style={{ fontSize: "12px", color: "#dc2626", fontWeight: "600" }}>{errText}</span>}
                                    </div>
                                  </div>
                                );
                              })}
                            </div>
                          </div>
                        )}

                        {f.result.resolvedForecastEmployees?.length > 0 && (
                          <div style={{ marginBottom: "12px", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", padding: "8px 12px" }}>
                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#166534", marginBottom: "4px" }}>
                              Resolved forecast items
                            </div>
                            {f.result.resolvedForecastEmployees.map((r, idx) => (
                              <div key={idx} style={{ fontSize: "12px", color: "#166534" }}>
                                ✓ <strong>{r.name}</strong>: {r.resolutionSummary}
                              </div>
                            ))}
                          </div>
                        )}

                        {f.result.importedEmployees && f.result.importedEmployees.length > 0 && (
                          <div style={{ marginBottom: "16px", overflowX: "auto" }}>
                            <div style={{ fontSize: "13px", fontWeight: "700", color: "#1e293b", marginBottom: "8px" }}>
                              Imported employee data ({f.result.importedEmployees.length} employee{f.result.importedEmployees.length !== 1 ? "s" : ""})
                            </div>
                            <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", border: "1px solid #e2e8f0", borderRadius: "8px", overflow: "hidden", background: "#fff" }}>
                              <thead>
                                <tr style={{ background: "#f8fafc", borderBottom: "2px solid #e2e8f0" }}>
                                  <th style={{ padding: "8px 10px", textAlign: "left", fontWeight: "700", color: "#475569" }}>Employee</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Salary</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Ee NICs</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Er NICs</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Student Loan</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Er Pension</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>Ee Pension</th>
                                  <th style={{ padding: "8px 10px", textAlign: "right", fontWeight: "700", color: "#475569" }}>PAYE</th>
                                </tr>
                              </thead>
                              <tbody>
                                {f.result.importedEmployees.map((emp, idx) => {
                                  const hasNetMismatch = emp.netPayDiff !== null && emp.netPayDiff !== undefined && Math.abs(emp.netPayDiff) > 1.0 && emp.netPayReconciled === false;
                                  const flagZeroEePension = emp.written && (Number(emp.eePension) || 0) === 0 && (Number(emp.erPension) || 0) > 0.01;
                                  return (
                                    <tr key={idx} style={{ borderBottom: "1px solid #f1f5f9", background: idx % 2 === 0 ? "#ffffff" : "#fafafa" }}>
                                      <td style={{ padding: "6px 10px", fontWeight: 600, color: "#1e293b" }}>
                                        <div style={{ whiteSpace: "nowrap" }}>
                                          {emp.name}
                                          {emp.status === "new_starter" && (
                                            <span style={{ marginLeft: "6px", fontSize: "10px", padding: "1px 6px", borderRadius: "10px", background: "#fef2f2", color: "#dc2626", fontWeight: 700 }}>
                                              New Starter
                                            </span>
                                          )}
                                          {emp.status === "unmatched" && (
                                            <span style={{ marginLeft: "6px", fontSize: "10px", padding: "1px 6px", borderRadius: "10px", background: "#fffbeb", color: "#b45309", fontWeight: 700 }}>
                                              Unmatched
                                            </span>
                                          )}
                                        </div>
                                        {hasNetMismatch && (
                                          <div style={{ marginTop: "2px", fontSize: "11px", fontWeight: 600, color: "#b91c1c" }}>
                                            Net pay differs from document take-home pay by {fmtCurrency(Math.abs(emp.netPayDiff))}
                                          </div>
                                        )}
                                      </td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#0f172a", fontFamily: "monospace" }}>{fmtCurrency(emp.salary)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#475569", fontFamily: "monospace" }}>{fmtCurrency(emp.eeNic)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#475569", fontFamily: "monospace" }}>{fmtCurrency(emp.erNic)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#475569", fontFamily: "monospace" }}>{fmtCurrency(emp.studLoan)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#475569", fontFamily: "monospace" }}>{fmtCurrency(emp.erPension)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: flagZeroEePension ? "#b45309" : "#475569", background: flagZeroEePension ? "#fffbeb" : undefined, fontWeight: flagZeroEePension ? 700 : undefined, fontFamily: "monospace" }}>{fmtCurrency(emp.eePension)}</td>
                                      <td style={{ padding: "6px 10px", textAlign: "right", color: "#475569", fontFamily: "monospace" }}>{fmtCurrency(emp.paye)}</td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                              <tfoot>
                                <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", fontWeight: 700 }}>
                                  <td style={{ padding: "8px 10px", color: "#0f172a" }}>Total imported</td>
                                  {f.result.columnsSummary ? (
                                    f.result.columnsSummary.map(col => (
                                      <td key={col.key} style={{ padding: "8px 10px", textAlign: "right", color: "#0f172a", fontFamily: "monospace" }}>
                                        {fmtCurrency(col.importedTotal)}
                                      </td>
                                    ))
                                  ) : (
                                    <td colSpan={7} />
                                  )}
                                </tr>
                                <tr style={{ background: "#f1f5f9", fontWeight: 700 }}>
                                  <td style={{ padding: "8px 10px", color: "#334155" }}>{isAdmin ? "Sheet total (Row 55)" : "Pulse total"}</td>
                                  {f.result.columnsSummary ? (
                                    f.result.columnsSummary.map(col => (
                                      <td key={col.key} style={{ padding: "8px 10px", textAlign: "right", color: "#334155", fontFamily: "monospace" }}>
                                        {col.sheetFormatted || fmtCurrency(col.sheetTotal)}
                                      </td>
                                    ))
                                  ) : (
                                    <td colSpan={7} />
                                  )}
                                </tr>
                                <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0", fontWeight: 700 }}>
                                  <td style={{ padding: "8px 10px", color: "#475569" }}>{isAdmin ? "Difference vs Pulse" : "Difference vs Pulse"}</td>
                                  {f.result.columnsSummary ? (
                                    f.result.columnsSummary.map(col => {
                                      const diffVal = Math.round((col.importedTotal - col.sheetTotal) * 100) / 100;
                                      const matches = Math.abs(diffVal) <= 0.01;
                                      return (
                                        <td key={col.key} style={{
                                          padding: "8px 10px",
                                          textAlign: "right",
                                          fontFamily: "monospace",
                                          color: matches ? "#166534" : "#dc2626",
                                          background: matches ? "#f0fdf4" : "#fef2f2"
                                        }}>
                                          {matches ? "✓ £0.00" : `⚠️ ${diffVal > 0 ? "+" : ""}${fmtCurrency(diffVal)}`}
                                        </td>
                                      );
                                    })
                                  ) : (
                                    <td colSpan={7} />
                                  )}
                                </tr>
                                {hasDocTotalsRow && (
                                  <>
                                    <tr style={{ background: "#f8fafc", borderTop: "1px solid #cbd5e1", fontWeight: 700 }}>
                                      <td style={{ padding: "8px 10px", color: "#334155" }}>Document total</td>
                                      {f.result.columnsSummary.map(col => (
                                        <td key={col.key} style={{ padding: "8px 10px", textAlign: "right", color: "#334155", fontFamily: "monospace" }}>
                                          {col.documentTotal !== undefined && col.documentTotal !== null ? fmtCurrency(col.documentTotal) : "-"}
                                        </td>
                                      ))}
                                    </tr>
                                    <tr style={{ background: "#f8fafc", borderTop: "1px solid #e2e8f0", fontWeight: 700 }}>
                                      <td style={{ padding: "8px 10px", color: "#475569" }}>Difference vs document</td>
                                      {f.result.columnsSummary.map(col => {
                                        const diffVal = Math.round(((col.documentDiff ?? (col.importedTotal - (col.documentTotal || 0))) || 0) * 100) / 100;
                                        const matches = col.documentReconciled ?? (Math.abs(diffVal) <= 1.0);
                                        return (
                                          <td key={col.key} style={{
                                            padding: "8px 10px",
                                            textAlign: "right",
                                            fontFamily: "monospace",
                                            color: matches ? "#166534" : "#dc2626",
                                            background: matches ? "#f0fdf4" : "#fef2f2"
                                          }}>
                                            {Math.abs(diffVal) <= 0.01 ? "£0.00" : `${diffVal > 0 ? "+" : ""}${fmtCurrency(diffVal)}`}
                                          </td>
                                        );
                                      })}
                                    </tr>
                                  </>
                                )}
                              </tfoot>
                            </table>
                          </div>
                        )}

                        {f.result.newStarters?.length > 0 && (
                          <div style={{ marginBottom: "8px" }}>
                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#dc2626", marginBottom: "4px" }}>🔴 {isAdmin ? "In document, not in sheet:" : "In document, not in Pulse:"}</div>
                            {f.result.newStarters.map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                          </div>
                        )}
                        {f.result.unmatched?.length > 0 && (
                          <div style={{ marginBottom: "8px" }}>
                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#b45309", marginBottom: "4px" }}>⚠️ Unmatched:</div>
                            {f.result.unmatched.map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                          </div>
                        )}
                        {(f.result.inactiveMissingFromDoc ?? f.result.missingFromDoc)?.length > 0 && (
                          <div>
                            <div style={{ fontSize: "12px", fontWeight: "700", color: "#888", marginBottom: "4px" }}>Inactive or £0 forecast in {f.result.targetMonthStr}, missing from document:</div>
                            {(f.result.inactiveMissingFromDoc ?? f.result.missingFromDoc).map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                          </div>
                        )}
                        {!hasAnyIssues && (
                          <div style={{ fontSize: "12px", color: "#166534" }}>✓ Every employee matched cleanly - no discrepancies.</div>
                        )}
                      </div>
                    );
                  })()}
                </>
              )}
            </div>
          ))}
        </>);
      })()}

      {eomSubView === "time" && isAdmin && (() => {
        const { files: timeFiles, stillResolving, readyToStart, completeCount, errorCount } = toolsFileStats("time");
        const defaultPrevMonthKey = getDefaultPreviousMonthKey();
        const currentCalendarWorkMonthKey = getCurrentCalendarWorkMonthKey();
        const effectiveTimeMonthKey = eomTimeMonthKey || defaultPrevMonthKey;
        const [ty, tm] = effectiveTimeMonthKey.split("-").map(Number);
        const timeMonthLabel = ty && tm ? new Date(ty, tm - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" }) : effectiveTimeMonthKey;
        const shiftTimeMonth = (delta) => {
          const d = new Date(ty, tm - 1 + delta, 1);
          setEomTimeMonthKey(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
          setEomTimeSourceWorkMonthKey("");
        };
        let sourceMonthLabel = "";
        if (eomTimeSourceWorkMonthKey && eomTimeSourceWorkMonthKey !== currentCalendarWorkMonthKey) {
          const [sy, sm] = eomTimeSourceWorkMonthKey.split("-").map(Number);
          if (sy && sm) {
            sourceMonthLabel = new Date(sy, sm - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
          }
        }
        return (<>
          <p style={{ margin: "0 0 20px", fontSize: "13px", color: "#666" }}>
            Time report import - upload several clients&apos; time tracking documents at once (PDF, image, or Excel). Each one is matched to a client automatically; anything it can&apos;t work out is flagged for you to assign.
          </p>

          <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "20px" }}>
            <h3 style={{ margin: "0 0 14px", fontSize: "15px", fontWeight: "700" }}>Import time reports</h3>

            <div style={{ marginBottom: "14px" }}>
              <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "6px", fontWeight: "600" }}>Import period</label>
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <button type="button" onClick={() => shiftTimeMonth(-1)} aria-label="Previous month" style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>‹</button>
                <div style={{ fontSize: "14px", fontWeight: "700", minWidth: "135px", textAlign: "center", color: "#1a1a1a" }}>{timeMonthLabel}</div>
                <button type="button" onClick={() => shiftTimeMonth(1)} aria-label="Next month" style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>›</button>
                {sourceMonthLabel ? (
                  <span style={{ fontSize: "12px", color: "#0066cc", background: "#eef4ff", border: "1px solid #cfe0ff", borderRadius: "10px", padding: "2px 8px", fontWeight: "600" }}>
                    From {sourceMonthLabel} task list
                  </span>
                ) : effectiveTimeMonthKey === defaultPrevMonthKey ? (
                  <span style={{ fontSize: "12px", color: "#666" }}>Default: previous month</span>
                ) : null}
                {effectiveTimeMonthKey !== defaultPrevMonthKey && (
                  <button
                    type="button"
                    onClick={() => { setEomTimeMonthKey(defaultPrevMonthKey); setEomTimeSourceWorkMonthKey(""); }}
                    style={{ background: "none", border: "none", padding: 0, color: "#0066cc", cursor: "pointer", fontSize: "12px", textDecoration: "underline" }}
                  >
                    Reset to previous month
                  </button>
                )}
              </div>
            </div>

            <div style={{ marginBottom: "14px" }}>
              <label style={{ fontSize: "12px", color: "#666", display: "block", marginBottom: "4px", fontWeight: "600" }}>Time report documents</label>
              <input type="file" multiple accept=".pdf,image/*,.xlsx,.xls,.csv"
                onChange={e => { handleToolsFilesSelect(e.target.files, "time"); e.target.value = ""; }}
                style={{ width: "100%", fontSize: "13px" }} />
            </div>

            {timeFiles.length > 0 && (
              <div style={{ display: "flex", gap: "10px", alignItems: "center", marginBottom: "6px", flexWrap: "wrap" }}>
                <button
                  disabled={!readyToStart || toolsBatchRunning}
                  onClick={startToolsBatch}
                  style={{
                    padding: "8px 20px", background: (!readyToStart || toolsBatchRunning) ? "#ccc" : "#0066cc",
                    color: "#fff", border: "none", borderRadius: "6px",
                    cursor: (!readyToStart || toolsBatchRunning) ? "default" : "pointer", fontSize: "13px", fontWeight: "600"
                  }}>
                  {toolsBatchRunning ? <><Spinner color="#fff" /> Processing...</> : "Process all"}
                </button>
                <span style={{ fontSize: "12px", color: "#888" }}>
                  {completeCount} of {timeFiles.length} complete{errorCount > 0 ? ` · ${errorCount} error${errorCount !== 1 ? "s" : ""}` : ""}
                </span>
                {stillResolving.length > 0 && (
                  <span style={{ fontSize: "12px", color: "#b45309" }}>
                    Waiting on {stillResolving.length} file{stillResolving.length !== 1 ? "s" : ""} to finish identifying before this can start
                  </span>
                )}
              </div>
            )}
          </div>

          {timeFiles.map(f => (
            <div key={f.id} style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "14px 18px", marginBottom: "14px" }}>
              <div style={{ fontSize: "14px", fontWeight: "700", color: "#1a1a1a", marginBottom: "8px" }}>{f.fileName}</div>

              {(f.convertStatus === "converting" || f.convertStatus === "pending") && (
                <div style={{ fontSize: "13px", color: "#666" }}><Spinner /> {f.convertMsg || "Preparing..."}</div>
              )}
              {f.convertStatus === "error" && (
                <div style={{ fontSize: "13px", color: "#dc2626" }}>{f.convertMsg}</div>
              )}

              {f.convertStatus === "ready" && (
                <>
                  {f.detectStatus === "detecting" && (
                    <div style={{ fontSize: "13px", color: "#666", marginBottom: "8px" }}><Spinner /> Working out which client this belongs to...</div>
                  )}
                  {f.detectStatus === "matched" && f.processStatus === "pending" && (
                    <div style={{ fontSize: "13px", color: "#166534", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", padding: "6px 10px", marginBottom: "8px" }}>
                      ✓ Detected client: <strong>{f.client}</strong>
                      {" "}<span style={{ color: "#888" }}>
                        ({f.detectMethod === "filename" ? "matched by filename" : f.detectMethod === "document_name" ? "matched by name on document" : "matched by employee names"})
                      </span>
                    </div>
                  )}
                  {f.detectStatus === "ambiguous" && f.processStatus === "pending" && (
                    <div style={{ fontSize: "13px", color: "#b45309", background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "6px 10px", marginBottom: "8px" }}>
                      ⚠️ Couldn&apos;t work out the client automatically{f.ambiguousInfo?.error ? ` (${f.ambiguousInfo.error})` : ""} - please select it below.
                      {f.ambiguousInfo?.candidateScores?.length > 0 && (
                        <div style={{ marginTop: "4px", fontSize: "12px", color: "#92400e" }}>
                          Closest guesses: {f.ambiguousInfo.candidateScores.map(s => `${s.clientName} (${s.overlap} matching name${s.overlap !== 1 ? "s" : ""})`).join(", ")}
                        </div>
                      )}
                    </div>
                  )}

                  {f.processStatus === "pending" && (
                    <div style={{ marginBottom: "6px" }}>
                      <select value={f.client} onChange={e => updateToolsFile(f.id, { client: e.target.value })}
                        style={{ width: "100%", padding: "7px 10px", border: `1px solid ${f.detectStatus === "ambiguous" && !f.client ? "#fbbf24" : "#ddd"}`, borderRadius: "6px", fontSize: "13px", boxSizing: "border-box" }}>
                        <option value="">Select a client...</option>
                        {(allOutgoingsClients || []).map(c => (
                          <option key={c.clientName} value={c.clientName}>{c.clientName}</option>
                        ))}
                      </select>
                    </div>
                  )}

                  {f.processStatus === "processing" && (
                    <div style={{ fontSize: "13px", color: "#666" }}><Spinner /> {f.processMsg}</div>
                  )}

                  {f.processStatus === "confirm_period" && f.pendingConfirm && (
                    <div style={{ background: "#fffbeb", border: "1px solid #fde68a", borderRadius: "6px", padding: "10px 12px" }}>
                      <div style={{ fontSize: "13px", fontWeight: "700", color: "#664d03", marginBottom: "6px" }}>Date not found</div>
                      <div style={{ fontSize: "13px", color: "#664d03", marginBottom: "10px" }}>
                        Would you like to apply this data to the most recent period: <strong>{f.pendingConfirm.fallback}</strong>?
                      </div>
                      <div style={{ display: "flex", gap: "10px" }}>
                        <button onClick={() => processOneToolsFile(f.id, f.pendingConfirm.fallback)}
                          style={{ padding: "6px 14px", background: "#198754", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>
                          Yes, apply
                        </button>
                        <button onClick={() => updateToolsFile(f.id, { processStatus: "error", pendingConfirm: null, processMsg: "Cancelled - please check the document and try again." })}
                          style={{ padding: "6px 14px", background: "#dc3545", color: "#fff", border: "none", borderRadius: "6px", cursor: "pointer", fontSize: "12px", fontWeight: "600" }}>
                          Cancel
                        </button>
                      </div>
                    </div>
                  )}

                  {f.processStatus === "error" && (
                    <div style={{ fontSize: "13px", color: "#dc2626" }}>{f.processMsg}</div>
                  )}

                  {f.processStatus === "complete" && f.result && (
                    <div>
                      <div style={{ fontSize: "13px", color: "#166534", background: "#f0fdf4", border: "1px solid #bbf7d0", borderRadius: "6px", padding: "6px 10px", marginBottom: "12px" }}>
                        ✓ {f.client} - updated {f.result.updateCount} {isAdmin ? `row${f.result.updateCount !== 1 ? "s" : ""} in column ${f.result.startCol}` : `record${f.result.updateCount !== 1 ? "s" : ""}`} for {f.result.targetMonthStr}
                      </div>

                      {f.result.newStarters?.length > 0 && (
                        <div style={{ marginBottom: "8px" }}>
                          <div style={{ fontSize: "12px", fontWeight: "700", color: "#dc2626", marginBottom: "4px" }}>🔴 {isAdmin ? "In document, not in sheet:" : "In document, not in Pulse:"}</div>
                          {f.result.newStarters.map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                        </div>
                      )}
                      {f.result.unmatched?.length > 0 && (
                        <div style={{ marginBottom: "8px" }}>
                          <div style={{ fontSize: "12px", fontWeight: "700", color: "#b45309", marginBottom: "4px" }}>⚠️ Unmatched:</div>
                          {f.result.unmatched.map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                        </div>
                      )}
                      {f.result.missingFromDoc?.length > 0 && (
                        <div>
                          <div style={{ fontSize: "12px", fontWeight: "700", color: "#888", marginBottom: "4px" }}>⚪ In Pulse, missing from document:</div>
                          {f.result.missingFromDoc.map((n, i) => <div key={i} style={{ fontSize: "12px", color: "#555" }}>{n}</div>)}
                        </div>
                      )}
                      {!f.result.newStarters?.length && !f.result.unmatched?.length && !f.result.missingFromDoc?.length && (
                        <div style={{ fontSize: "12px", color: "#166534" }}>✓ Every employee matched cleanly - no discrepancies.</div>
                      )}
                    </div>
                  )}
                </>
              )}
            </div>
          ))}
        </>);
      })()}

      {eomSubView === "cash" && (() => {
        const [y, m] = eomCashMonthKey.split("-").map(Number);
        const monthLabel = new Date(y, m - 1, 1).toLocaleDateString("en-GB", { month: "long", year: "numeric" });
        const shiftCashMonth = (delta) => {
          const d = new Date(y, m - 1 + delta, 1);
          setEomCashMonthKey(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
        };

        if (eomCashSubView === "list") {
          const remaining = eomCashEligibleClients.filter(c => !(eomCashCompletedClients || []).includes(c.clientName)).length;
          const cleanPendingCount = eomCashEligibleClients.filter((c) => {
            if ((eomCashCompletedClients || []).includes(c.clientName)) return false;
            const fetched = eomCashAutofetchResults?.[c.clientName];
            return fetched?.status === "reconciled" && Array.isArray(fetched.accounts) && fetched.accounts.some((a) => a.included);
          }).length;
          return (
            <div>
              <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#666" }}>
                Enter each client&apos;s closing cash balance for the selected month. Bank accounts are loaded automatically from Client settings.
              </p>

              <div style={{ marginBottom: "16px", display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <button onClick={handleLoadBankAccounts} disabled={eomBankAccountsLoading || eomCashAutofetching}
                  style={{ padding: "6px 14px", background: "#fff", border: "1px solid #ddd", borderRadius: "6px", cursor: eomBankAccountsLoading ? "default" : "pointer", fontSize: "12px", color: "#666" }}>
                  {eomBankAccountsLoading ? <><Spinner /> Refreshing...</> : "Refresh bank accounts"}
                </button>
                <button
                  type="button"
                  onClick={handleAutofetchCashBalances}
                  disabled={eomCashAutofetching || eomCashBatchSaving || eomCashEligibleClients.length === 0}
                  style={{ padding: "6px 14px", background: "#eff6ff", border: "1px solid #bfdbfe", borderRadius: "6px", cursor: eomCashAutofetching ? "wait" : "pointer", fontSize: "12px", fontWeight: "600", color: "#1d4ed8", display: "inline-flex", alignItems: "center", gap: "6px" }}
                >
                  {eomCashAutofetching ? <><Spinner size={12} color="#1d4ed8" /> Auto-fetching balances...</> : "Auto-fetch balances"}
                </button>
                {eomBankAccountsLoadedAt && (
                  <span style={{ marginLeft: "4px", fontSize: "11px", color: "#999" }}>
                    Last updated {new Date(eomBankAccountsLoadedAt).toLocaleString("en-GB", { dateStyle: "medium", timeStyle: "short" })}
                  </span>
                )}
              </div>
              {eomCashAutofetchError && (
                <div style={{ marginBottom: "12px", fontSize: "12px", color: "#dc2626" }}>{eomCashAutofetchError}</div>
              )}
              {eomBankAccountsLoadResult && (
                eomBankAccountsLoadResult.error ? (
                  <div style={{ marginBottom: "12px", fontSize: "12px", color: "#dc2626" }}>Refresh failed: {eomBankAccountsLoadResult.error}</div>
                ) : (
                  <div style={{ marginBottom: "12px", fontSize: "12px", color: "#166534" }}>
                    Loaded {eomBankAccountsLoadResult.accountsLoaded} account{eomBankAccountsLoadResult.accountsLoaded !== 1 ? "s" : ""} across {eomBankAccountsLoadResult.clientsProcessed} client{eomBankAccountsLoadResult.clientsProcessed !== 1 ? "s" : ""}
                    {eomBankAccountsLoadResult.failedClients?.length > 0 && (
                      <span style={{ color: "#b45309" }}> - couldn&apos;t read: {eomBankAccountsLoadResult.failedClients.join(", ")}</span>
                    )}
                  </div>
                )
              )}

              <div style={{ display: "flex", alignItems: "center", gap: "12px", marginBottom: "16px" }}>
                <button onClick={() => shiftCashMonth(-1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>‹</button>
                <div style={{ fontSize: "15px", fontWeight: "700", minWidth: "140px", textAlign: "center" }}>{monthLabel}</div>
                <button onClick={() => shiftCashMonth(1)} style={{ padding: "4px 10px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>›</button>
                {eomCashProgressLoading && <Spinner />}
              </div>

              <div style={{ marginBottom: "16px", display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <button onClick={startCashFlow} disabled={remaining === 0 || eomCashBatchSaving}
                  style={{ padding: "8px 20px", background: remaining === 0 ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: remaining === 0 ? "default" : "pointer", fontSize: "13px", fontWeight: "600" }}>
                  {remaining === 0 ? "All clients entered" : `Start entry (${remaining} remaining)`}
                </button>
                {cleanPendingCount > 0 && (
                  <button
                    type="button"
                    onClick={handleApproveAllCleanCashBalances}
                    disabled={eomCashBatchSaving}
                    style={{ padding: "8px 16px", background: "#16a34a", color: "#fff", border: "none", borderRadius: "6px", cursor: eomCashBatchSaving ? "wait" : "pointer", fontSize: "13px", fontWeight: "600", display: "inline-flex", alignItems: "center", gap: "6px" }}
                  >
                    {eomCashBatchSaving ? <><Spinner size={12} color="#fff" /> Saving...</> : `Approve all clean balances (${cleanPendingCount})`}
                  </button>
                )}
              </div>

              <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", overflow: "hidden" }}>
                {eomCashEligibleClients.map((c, i) => {
                  const done = (eomCashCompletedClients || []).includes(c.clientName);
                  const fetched = eomCashAutofetchResults?.[c.clientName];
                  return (
                    <div key={c.clientName} onClick={() => selectSingleCashClient(c.clientName)}
                      style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "10px", padding: "10px 18px", borderTop: i > 0 ? "1px solid #f0f0f0" : "none", cursor: "pointer", flexWrap: "wrap" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        <span style={{ fontSize: "13px", fontWeight: "600", color: "#1a1a1a" }}>{c.clientName}</span>
                        {fetched && (
                          <BankReconStatusBadge
                            result={fetched}
                            showAmount
                            onClick={(e) => {
                              e.stopPropagation();
                              setBankReconModalCtx({ clientName: c.clientName, monthKey: eomCashMonthKey });
                            }}
                          />
                        )}
                      </div>
                      <div style={{ fontSize: "12px", color: done ? "#166534" : "#999" }}>{done ? "✓ Entered" : "Not yet entered"}</div>
                    </div>
                  );
                })}
                {eomCashEligibleClients.length === 0 && (
                  <div style={{ padding: "20px", fontSize: "13px", color: "#999", textAlign: "center" }}>No clients with an active &quot;Cash Balance&quot; task found.</div>
                )}
              </div>
            </div>
          );
        }

        const accounts = Object.keys(eomCashEntryAmounts);
        const isFlow = eomCashSubView === "flow";
        const clientFetched = eomCashAutofetchResults?.[eomCashEntryClient] || null;
        const isClientFetching = Boolean(eomCashClientFetching[`${eomCashMonthKey}::${eomCashEntryClient}`]);
        const toolLabel = clientFetched?.accountingTool && clientFetched.accountingTool !== "None"
          ? clientFetched.accountingTool
          : "";
        const currencySymbol = eomCurrencySymbolByClient?.[eomCashEntryClient] || clientFetched?.currencySymbol || "£";
        const accountDetails = (eomBankAccountDetailsByClient && eomBankAccountDetailsByClient[eomCashEntryClient]) || [];
        const fetchedAccounts = Array.isArray(clientFetched?.accounts) ? clientFetched.accounts : [];

        const matchedByAccount = {};
        accounts.forEach((accountName) => {
          const match = matchFetchedAccount(accountName, accountDetails, fetchedAccounts);
          if (!match) return;
          const rawPrimary = match.hasStatementBalance ? match.statementBalance : match.closingXeroBalance;
          if (!Number.isFinite(Number(rawPrimary))) return;
          const primaryVal = Math.round(Number(rawPrimary) * 100) / 100;
          const hasDiffLedger = Boolean(
            match.hasStatementBalance &&
            !match.isReconciled &&
            Math.abs(Number(match.difference || 0)) > 0.01 &&
            Number.isFinite(Number(match.closingXeroBalance))
          );
          const ledgerVal = hasDiffLedger ? Math.round(Number(match.closingXeroBalance) * 100) / 100 : null;
          const isVerifiedReconciled = Boolean(match.hasStatementBalance && match.isReconciled);
          matchedByAccount[accountName] = {
            match,
            primaryVal,
            hasDiffLedger,
            ledgerVal,
            isVerifiedReconciled,
          };
        });

        const matchedCount = Object.keys(matchedByAccount).length;
        const verifiedMatchedCount = Object.values(matchedByAccount).filter((info) => info.isVerifiedReconciled).length;
        const unverifiedMatchedCount = matchedCount - verifiedMatchedCount;
        const handleApplyAllFromAccounting = () => {
          eomCashEntryDirtyRef.current = true;
          setEomCashEntryAmounts((prev) => {
            const next = { ...prev };
            Object.entries(matchedByAccount).forEach(([accName, info]) => {
              if (info.isVerifiedReconciled) {
                next[accName] = String(info.primaryVal);
              }
            });
            return next;
          });
        };
        const liveTotal = Math.round(
          accounts.reduce((sum, accountName) => {
            const parsed = parseFloat(eomCashEntryAmounts[accountName]);
            return sum + (Number.isFinite(parsed) ? parsed : 0);
          }, 0) * 100
        ) / 100;
        const isTaxReserveAccountName = (accountName) => {
          const dm = accountDetails.find(
            (d) => String(d?.name || "").trim().toLowerCase() === String(accountName || "").trim().toLowerCase()
          );
          return dm?.accountRole === "tax_reserve";
        };
        const hasTaxReserveRow = accounts.some(isTaxReserveAccountName);
        const isTransfersForClient = Boolean(eomIsTransfersModeByClient?.[eomCashEntryClient]);
        const operatingTotal = Math.round(
          accounts.reduce((sum, accountName) => {
            if (isTaxReserveAccountName(accountName)) return sum;
            const parsed = parseFloat(eomCashEntryAmounts[accountName]);
            return sum + (Number.isFinite(parsed) ? parsed : 0);
          }, 0) * 100
        ) / 100;
        const taxReserveTotal = Math.round(
          accounts.reduce((sum, accountName) => {
            if (!isTaxReserveAccountName(accountName)) return sum;
            const parsed = parseFloat(eomCashEntryAmounts[accountName]);
            return sum + (Number.isFinite(parsed) ? parsed : 0);
          }, 0) * 100
        ) / 100;

        return (
          <div>
            <button onClick={() => setEomCashSubView("list")}
              style={{ background: "none", border: "none", color: "#0066cc", cursor: "pointer", fontSize: "13px", padding: "0 0 12px", display: "block" }}>
              ‹ Back to list
            </button>

            <div style={{ display: "flex", alignItems: "center", gap: "10px", marginBottom: "4px" }}>
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "700" }}>{eomCashEntryClient}</h3>
              {isFlow && <span style={{ fontSize: "12px", color: "#888" }}>({eomCashFlowIndex + 1} of {eomCashFlowQueue.length})</span>}
            </div>
            <div style={{ fontSize: "12px", color: "#888", marginBottom: "16px" }}>Closing balance for {monthLabel}</div>

            <div style={{ background: "#fff", borderRadius: "10px", border: "1px solid #e0e0e0", padding: "16px 20px", marginBottom: "16px" }}>
              {(isClientFetching || toolLabel || clientFetched?.status === "error" || clientFetched?.status === "no_integration") && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap", paddingBottom: "10px", marginBottom: "12px", borderBottom: "1px solid #f1f5f9" }}>
                  <div style={{ fontSize: "12px", color: "#64748b", display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {isClientFetching && (
                      <>
                        <Spinner size={12} color="#1d4ed8" />
                        <span>Fetching balances from accounting software...</span>
                      </>
                    )}
                    {!isClientFetching && clientFetched && (
                      <BankReconStatusBadge
                        result={clientFetched}
                        onClick={() => setBankReconModalCtx({ clientName: eomCashEntryClient, monthKey: eomCashMonthKey })}
                      />
                    )}
                    {!isClientFetching && clientFetched?.status === "no_integration" && (
                      <span>No accounting integration connected</span>
                    )}
                    {!isClientFetching && clientFetched?.status === "error" && (
                      <span style={{ color: "#b45309" }}>{clientFetched.note || "Could not fetch accounting balances."}</span>
                    )}
                    {!isClientFetching && toolLabel && clientFetched?.status !== "error" && (
                      <span style={{ color: verifiedMatchedCount === 0 && unverifiedMatchedCount > 0 ? "#92400e" : "#64748b" }}>
                        {verifiedMatchedCount > 0 && unverifiedMatchedCount === 0
                          ? `Click a ${toolLabel} balance to apply it`
                          : verifiedMatchedCount > 0 && unverifiedMatchedCount > 0
                            ? `Blue balances are reconciled in ${toolLabel}; amber figures are ledger-only or unreconciled`
                            : unverifiedMatchedCount > 0
                              ? (toolLabel === "QuickBooks"
                                ? "QuickBooks figures are ledger balances only — check bank statements for unreconciled items"
                                : `${toolLabel} figures cannot be confirmed as reconciled — check bank statements before saving`)
                              : `Connected to ${toolLabel}`}
                      </span>
                    )}
                    {!isClientFetching && toolLabel && clientFetched?.status !== "error" && (
                      <span style={{ fontSize: "11px", color: "#64748b" }}>
                        {clientFetched?.lockDate ? `Locked to ${formatReconDate(clientFetched.lockDate)}` : "Not locked"}
                        {toolLabel === "QuickBooks" && clientFetched?.qbBreakdown
                          ? ` · ${clientFetched.qbBreakdown.clearedCount} cleared · ${clientFetched.qbBreakdown.reconciledCount} reconciled`
                          : ""}
                      </span>
                    )}
                  </div>
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                    {!isClientFetching && clientFetched && (
                      <button
                        type="button"
                        onClick={() => setBankReconModalCtx({ clientName: eomCashEntryClient, monthKey: eomCashMonthKey })}
                        style={{
                          padding: "3px 9px",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          color: "#334155",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        View details
                      </button>
                    )}
                    {!isClientFetching && toolLabel && verifiedMatchedCount >= 2 && (
                      <button
                        type="button"
                        onClick={handleApplyAllFromAccounting}
                        style={{
                          padding: "3px 10px",
                          background: "#eff6ff",
                          border: "1px solid #bfdbfe",
                          borderRadius: "999px",
                          color: "#1d4ed8",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Use all reconciled from {toolLabel}
                      </button>
                    )}
                    {!isClientFetching && (
                      <button
                        type="button"
                        onClick={() => fetchSingleClientCashBalance(eomCashEntryClient, eomCashMonthKey, { force: true })}
                        style={{
                          background: "none",
                          border: "none",
                          padding: "2px 4px",
                          color: "#0066cc",
                          fontSize: "11px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {clientFetched?.status === "error" ? "Retry" : "Refresh"}
                      </button>
                    )}
                  </div>
                </div>
              )}

              {accounts.map(accountName => {
                const matchedInfo = matchedByAccount[accountName] || null;
                const isLegacyUnmatched = Boolean(eomCashLegacyAccountMeta?.[accountName]?.isLegacyUnmatched);
                const currentRaw = eomCashEntryAmounts[accountName];
                const currentNum = parseFloat(currentRaw);
                const hasEnteredNum = String(currentRaw ?? "").trim() !== "" && Number.isFinite(currentNum);
                const ledgerRefVal = matchedInfo?.match?.closingXeroBalance;
                const hasLedgerRef = Number.isFinite(Number(ledgerRefVal));
                const enteredVsLedgerDiff = hasEnteredNum && hasLedgerRef
                  ? Math.round((currentNum - Number(ledgerRefVal)) * 100) / 100
                  : null;
                const accUnreconCount = Number(matchedInfo?.match?.unreconciledCount || 0);
                const accUnreconAbs = Number(matchedInfo?.match?.unreconciledAbsTotal || 0);
                const isPrimaryApplied = Boolean(
                  matchedInfo &&
                  hasEnteredNum &&
                  Math.abs(currentNum - matchedInfo.primaryVal) < 0.005
                );
                const isLedgerApplied = Boolean(
                  matchedInfo?.hasDiffLedger &&
                  hasEnteredNum &&
                  Math.abs(currentNum - matchedInfo.ledgerVal) < 0.005
                );

                return (
                  <div key={accountName} style={{ marginBottom: "12px" }}>
                    <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", flexWrap: "wrap", marginBottom: "4px" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <label style={{ fontSize: "12px", color: "#475569", fontWeight: "600" }}>{accountName}</label>
                        {isTaxReserveAccountName(accountName) && (
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "999px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              background: "#fef3c7",
                              color: "#92400e",
                              border: "1px solid #fde68a",
                            }}
                          >
                            Tax reserve
                          </span>
                        )}
                        {isLegacyUnmatched && (
                          <>
                            <span
                              style={{
                                padding: "1px 7px",
                                borderRadius: "999px",
                                fontSize: "10.5px",
                                fontWeight: 600,
                                background: "#f1f5f9",
                                color: "#475569",
                                border: "1px solid #cbd5e1",
                              }}
                            >
                              Previously saved
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                eomCashEntryDirtyRef.current = true;
                                setEomCashEntryAmounts((prev) => {
                                  const next = { ...prev };
                                  delete next[accountName];
                                  return next;
                                });
                                setEomCashLegacyAccountMeta((prev) => {
                                  const next = { ...prev };
                                  delete next[accountName];
                                  return next;
                                });
                              }}
                              style={{
                                background: "none",
                                border: "none",
                                padding: "0 4px",
                                color: "#b91c1c",
                                fontSize: "11px",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Remove
                            </button>
                          </>
                        )}
                        {matchedInfo && toolLabel && (
                          <span
                            style={{
                              padding: "1px 7px",
                              borderRadius: "999px",
                              fontSize: "10.5px",
                              fontWeight: 600,
                              background: accUnreconCount > 0 ? "#fef3c7" : "#f0fdf4",
                              color: accUnreconCount > 0 ? "#92400e" : "#166534",
                              border: `1px solid ${accUnreconCount > 0 ? "#fcd34d" : "#bbf7d0"}`,
                            }}
                          >
                            {accUnreconCount > 0
                              ? `${accUnreconCount} unreconciled (${formatReconMoney(accUnreconAbs, currencySymbol)})`
                              : "0 unreconciled"}
                          </span>
                        )}
                        {matchedInfo && toolLabel === "QuickBooks" && matchedInfo.match.qbTotalTxnCount !== undefined && (
                          <span style={{ fontSize: "10.5px", color: "#64748b" }}>
                            ({matchedInfo.match.qbClearedCount ?? 0} cleared · {matchedInfo.match.qbReconciledCount ?? 0} reconciled)
                          </span>
                        )}
                      </div>
                      {matchedInfo && toolLabel ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <button
                            type="button"
                            onClick={() => {
                              eomCashEntryDirtyRef.current = true;
                              setEomCashEntryAmounts(prev => ({ ...prev, [accountName]: String(matchedInfo.primaryVal) }));
                            }}
                            style={{
                              padding: "2px 9px",
                              borderRadius: "999px",
                              fontSize: "11px",
                              fontWeight: 600,
                              cursor: "pointer",
                              background: isPrimaryApplied
                                ? "#dcfce7"
                                : (matchedInfo.isVerifiedReconciled ? "#eff6ff" : "#fffbeb"),
                              border: `1px solid ${isPrimaryApplied
                                ? "#86efac"
                                : (matchedInfo.isVerifiedReconciled ? "#bfdbfe" : "#fcd34d")}`,
                              color: isPrimaryApplied
                                ? "#166534"
                                : (matchedInfo.isVerifiedReconciled ? "#1d4ed8" : "#92400e"),
                            }}
                          >
                            {matchedInfo.isVerifiedReconciled
                              ? `${formatBalanceBtnAmount(matchedInfo.primaryVal, currencySymbol)} from ${toolLabel} (reconciled)`
                              : matchedInfo.match.hasStatementBalance
                                ? `${formatBalanceBtnAmount(matchedInfo.primaryVal, currencySymbol)} ${toolLabel} statement (unreconciled)`
                                : `${formatBalanceBtnAmount(matchedInfo.primaryVal, currencySymbol)} ${toolLabel} ledger (check unreconciled items)`}
                          </button>
                          {matchedInfo.hasDiffLedger && (
                            <button
                              type="button"
                              onClick={() => {
                                eomCashEntryDirtyRef.current = true;
                                setEomCashEntryAmounts(prev => ({ ...prev, [accountName]: String(matchedInfo.ledgerVal) }));
                              }}
                              style={{
                                padding: "2px 8px",
                                borderRadius: "999px",
                                fontSize: "11px",
                                fontWeight: 500,
                                cursor: "pointer",
                                background: isLedgerApplied ? "#dcfce7" : "#f8fafc",
                                border: `1px solid ${isLedgerApplied ? "#86efac" : "#cbd5e1"}`,
                                color: isLedgerApplied ? "#166534" : "#475569",
                              }}
                            >
                              Ledger: {formatBalanceBtnAmount(matchedInfo.ledgerVal, currencySymbol)}
                            </button>
                          )}
                        </div>
                      ) : (!isClientFetching && toolLabel && clientFetched?.status !== "error" ? (
                        <span style={{ fontSize: "11px", color: "#94a3b8" }}>Not found in {toolLabel}</span>
                      ) : null)}
                    </div>
                    <input type="number" step="0.01" value={eomCashEntryAmounts[accountName]}
                      onChange={e => {
                        eomCashEntryDirtyRef.current = true;
                        setEomCashEntryAmounts(prev => ({ ...prev, [accountName]: e.target.value }));
                      }}
                      placeholder="0.00"
                      style={{ width: "100%", padding: "8px 10px", border: "1px solid #ddd", borderRadius: "6px", fontSize: "14px", boxSizing: "border-box" }} />
                    {enteredVsLedgerDiff !== null && toolLabel && (
                      <div style={{
                        marginTop: "4px",
                        fontSize: "11px",
                        fontWeight: 600,
                        color: Math.abs(enteredVsLedgerDiff) < 0.01 ? "#166534" : "#b45309",
                      }}>
                        {Math.abs(enteredVsLedgerDiff) < 0.01
                          ? `Matches ${toolLabel} ledger`
                          : `Differs from ${toolLabel} ledger by ${formatReconSignedMoney(enteredVsLedgerDiff, currencySymbol)} — check for untouched bank feed items or unreconciled entries`}
                      </div>
                    )}
                  </div>
                );
              })}

              {hasTaxReserveRow && isTransfersForClient ? (
                <div style={{ display: "flex", flexDirection: "column", gap: "6px", paddingTop: "10px", marginTop: "6px", borderTop: "1px solid #f1f5f9" }}>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                    <div>
                      <span>Operating closing balance</span>
                      <span style={{ marginLeft: "8px", fontSize: "11px", fontWeight: 500, color: "#64748b" }}>Included in operating cashflow</span>
                    </div>
                    <span>{formatBalanceBtnAmount(operatingTotal, currencySymbol)}</span>
                  </div>
                  <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: "12.5px", fontWeight: 600, color: "#92400e" }}>
                    <div>
                      <span>Tax reserve balance</span>
                      <span style={{ marginLeft: "8px", fontSize: "11px", fontWeight: 500, color: "#64748b" }}>Excluded from operating cashflow · tracked for tax pot cover</span>
                    </div>
                    <span>{formatBalanceBtnAmount(taxReserveTotal, currencySymbol)}</span>
                  </div>
                </div>
              ) : accounts.length > 1 && (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", paddingTop: "10px", marginTop: "6px", borderTop: "1px solid #f1f5f9", fontSize: "13px", fontWeight: 700, color: "#0f172a" }}>
                  <span>Total closing balance</span>
                  <span>{formatBalanceBtnAmount(liveTotal, currencySymbol)}</span>
                </div>
              )}
            </div>

            {eomCashSaveStatus === "error" && <div style={{ color: "#dc2626", fontSize: "13px", marginBottom: "12px" }}>{eomCashSaveError}</div>}

            <div className="eom-cash-buttons" style={{ display: "flex", gap: "10px" }}>
              <button disabled={eomCashSaveStatus === "saving"} onClick={handleCashSave}
                style={{ padding: "8px 20px", background: eomCashSaveStatus === "saving" ? "#ccc" : "#0066cc", color: "#fff", border: "none", borderRadius: "6px", cursor: eomCashSaveStatus === "saving" ? "default" : "pointer", fontSize: "13px", fontWeight: "600" }}>
                {eomCashSaveStatus === "saving" ? "Saving..." : "Save" + (isFlow ? " and continue" : "")}
              </button>
              {isFlow && (
                <button onClick={handleCashSkip} disabled={eomCashSaveStatus === "saving"}
                  style={{ padding: "8px 16px", background: "none", border: "1px solid #ddd", borderRadius: "6px", cursor: "pointer", fontSize: "13px" }}>
                  Skip
                </button>
              )}
            </div>
          </div>
        );
      })()}

      {eomSubView === "cashflow_recon" && (
        <div style={{ display: "flex", flexDirection: "column", gap: "12px" }}>
          <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "12px", flexWrap: "wrap", padding: "8px 12px", background: "#f8fafc", border: "1px solid #e2e8f0", borderRadius: "10px" }}>
            <div style={{ fontSize: "12.5px", color: "#475569" }}>
              Choose your cashflow reconciliation workflow. Both modes use the exact same live data.
            </div>
            <div style={{ display: "inline-flex", padding: "3px", background: "#e2e8f0", borderRadius: "8px", gap: "3px" }}>
              <button
                type="button"
                onClick={() => handleSelectReconWorkflowMode("classic")}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: reconWorkflowMode === "classic" ? "#ffffff" : "transparent",
                  color: reconWorkflowMode === "classic" ? "#0f172a" : "#475569",
                  fontSize: "12px",
                  fontWeight: "600",
                  boxShadow: reconWorkflowMode === "classic" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                  cursor: "pointer",
                }}
              >
                Classic workflow
              </button>
              <button
                type="button"
                onClick={() => handleSelectReconWorkflowMode("guided")}
                style={{
                  padding: "5px 12px",
                  borderRadius: "6px",
                  border: "none",
                  background: reconWorkflowMode === "guided" ? "#ffffff" : "transparent",
                  color: reconWorkflowMode === "guided" ? "#0047AB" : "#475569",
                  fontSize: "12px",
                  fontWeight: "600",
                  boxShadow: reconWorkflowMode === "guided" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                  cursor: "pointer",
                }}
              >
                Guided workflow
              </button>
            </div>
          </div>

          {reconWorkflowMode === "guided" ? (
            <GuidedCashflowReconView
              allOutgoingsClients={allOutgoingsClients}
              eomMonthKey={eomMonthKey}
              initialClient={eomCashflowReconClient || activeReconClient}
              onClearInitialClient={() => setEomCashflowReconClient("")}
              onSelectedClientChange={setActiveReconClient}
              onTaskMarkedDone={handleCashflowReconTaskDone}
              eomAllTasks={eomAllTasks}
              eomStatusOverrides={eomStatusOverrides}
              managedClient={managedClient}
              onClearManagedClient={onClearManagedClient}
            />
          ) : (
            <CashflowReconTab
              allOutgoingsClients={allOutgoingsClients}
              eomMonthKey={eomMonthKey}
              initialClient={eomCashflowReconClient || activeReconClient}
              onClearInitialClient={() => setEomCashflowReconClient("")}
              onSelectedClientChange={setActiveReconClient}
              onTaskMarkedDone={handleCashflowReconTaskDone}
              eomAllTasks={eomAllTasks}
              eomStatusOverrides={eomStatusOverrides}
              styles={styles}
              managedClient={managedClient}
              onClearManagedClient={onClearManagedClient}
            />
          )}
        </div>
      )}

      {eomSubView === "push_outgoings" && (
        <PushOutgoingsTab
          allOutgoingsClients={allOutgoingsClients}
          eomMonthKey={eomMonthKey}
          initialClient={eomPushOutgoingsClient}
          onClearInitialClient={() => setEomPushOutgoingsClient("")}
          onTaskMarkedDone={handlePushOutgoingsTaskDone}
          eomAllTasks={eomAllTasks}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={onClearManagedClient}
          isAdmin={isAdmin}
        />
      )}

      {eomSubView === "revenue_check" && (
        <RevenueCheckTab
          allOutgoingsClients={allOutgoingsClients}
          eomMonthKey={eomMonthKey}
          initialClient={eomRevenueCheckClient}
          onClearInitialClient={() => setEomRevenueCheckClient("")}
          onTaskMarkedDone={handleRevenueCheckTaskDone}
          onTaskStatusChange={(cName, taskId, status) => handleEomStatusChange(taskId, status, cName)}
          onOpenPayrollImport={() => setEomSubView("payroll")}
          onOpenPushOutgoings={(cName) => { setEomPushOutgoingsClient(cName); setEomSubView("push_outgoings"); }}
          onOpenSetup={(cName) => {
            if (typeof window !== "undefined") {
              window.location.href = `/pma?nav=setup${cName ? `&manage=${encodeURIComponent(cName)}` : ""}`;
            }
          }}
          onMarkMonthActual={async (cName) => {
            const client = (allOutgoingsClients || []).find((c) => c.clientName === cName);
            if (!client) throw new Error("Client not found.");
            const resp = await fetch("/api/triage", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                action: "eom_mark_month_actual",
                ...(client.clientId ? { clientId: client.clientId } : {}),
                clientName: cName,
                workMonthKey: eomMonthKey,
              }),
            });
            const d = await resp.json().catch(() => ({}));
            if (!resp.ok || !d.success) {
              throw new Error(d?.error || "Failed to mark month as actual.");
            }
          }}
          eomAllTasks={eomAllTasks}
          eomStatusOverrides={eomStatusOverrides}
          styles={styles}
          managedClient={managedClient}
          onClearManagedClient={onClearManagedClient}
        />
      )}

      {eomSubView === "reporting" && isAdmin && (
        <ReportingTab
          eomMonthKey={eomMonthKey}
          isAdmin={isAdmin}
          styles={styles}
        />
      )}

      <style jsx>{`
        .eom-subview-tabs {
          display: flex;
          border-bottom: 1px solid #e0e0e0;
          margin-bottom: 20px;
          overflow-x: auto;
          -webkit-overflow-scrolling: touch;
          scrollbar-width: none;
        }
        .eom-subview-tabs::-webkit-scrollbar {
          display: none;
        }
        .eom-month-bar {
          display: flex;
          align-items: center;
          gap: 10px;
          margin-bottom: 14px;
        }
        .eom-client-row {
          display: flex;
          align-items: center;
          padding: 12px 18px;
          gap: 14px;
          cursor: pointer;
          transition: background 0.15s ease;
        }
        .eom-client-row:hover {
          background: #fafafa;
        }
        .eom-task-row {
          display: flex;
          align-items: flex-start;
          gap: 14px;
        }
        .eom-task-actions {
          display: flex;
          align-items: center;
          gap: 6px;
        }

        @media (max-width: 680px) {
          .eom-subview-tabs {
            gap: 2px;
            margin-bottom: 14px;
            padding-bottom: 2px;
          }
          .eom-subview-tabs button {
            padding: 8px 12px !important;
            font-size: 12px !important;
            white-space: nowrap;
          }
          .eom-month-bar {
            justify-content: center;
            width: 100%;
          }
          .eom-client-row {
            flex-wrap: wrap;
            gap: 8px;
            padding: 10px 14px;
          }
          .eom-client-row :global(.eom-client-name) {
            flex: 1 1 55% !important;
            min-width: 120px;
            font-size: 14px !important;
          }
          .eom-client-row :global(.eom-client-counts) {
            flex: 0 0 auto !important;
            font-size: 12px !important;
          }
          .eom-client-row :global(.eom-client-progress) {
            flex: 1 1 100% !important;
            order: 3;
            height: 6px !important;
            margin-top: 2px;
          }
          .eom-task-row {
            flex-direction: column;
            align-items: stretch;
            gap: 8px;
          }
          .eom-task-row :global(.eom-task-main) {
            width: 100%;
          }
          .eom-task-row :global(.eom-task-action-btn) {
            margin-left: 0 !important;
            margin-top: 6px;
            display: inline-block;
          }
          .eom-task-actions {
            width: 100%;
            display: flex;
            align-items: center;
            justify-content: space-between;
            border-top: 1px dashed #f0f0f0;
            padding-top: 8px;
            margin-top: 4px;
          }
          .eom-detail-header {
            flex-wrap: wrap;
            gap: 8px;
          }
          .eom-cash-buttons {
            flex-direction: column;
            width: 100%;
          }
          .eom-cash-buttons button {
            width: 100%;
            text-align: center;
            padding: 10px 16px !important;
          }
        }
      `}</style>

      {eomNbExcludeModal && (() => {
        const targetKey = eomWorkMonthToTargetMonth(eomMonthKey);
        const [ty, tm] = (targetKey || "").split("-").map(Number);
        const targetLabel = ty ? new Date(ty, tm - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "";
        const [cy, cm] = (eomMonthKey || "").split("-").map(Number);
        const currentLabel = cy ? new Date(cy, cm - 1, 1).toLocaleDateString("en-GB", { month: "short", year: "numeric" }) : "";

        return (
          <div style={{
            position: "fixed", inset: 0, background: "rgba(0,0,0,0.5)", zIndex: 3000,
            display: "flex", alignItems: "center", justifyContent: "center", padding: "16px"
          }}>
            <div style={{
              background: "#fff", borderRadius: "12px", width: "100%", maxWidth: "480px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.1), 0 10px 10px -5px rgba(0, 0, 0, 0.04)",
              overflow: "hidden"
            }}>
              <div style={{
                padding: "16px 20px", borderBottom: "1px solid #e5e7eb", display: "flex",
                justifyContent: "space-between", alignItems: "center"
              }}>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: "600", color: "#111827" }}>
                  Exclude new business to find
                </h3>
                <button
                  onClick={() => setEomNbExcludeModal(null)}
                  disabled={eomNbExcludeRunning}
                  style={{ background: "none", border: "none", fontSize: "20px", cursor: "pointer", color: "#6b7280" }}
                >
                  ×
                </button>
              </div>

              <div style={{ padding: "20px" }}>
                <p style={{ margin: "0 0 16px 0", fontSize: "13px", color: "#4b5563" }}>
                  {isAdmin ? (
                    <>Select which months to mark on the <strong>NBtoFind</strong> tab for <strong>{eomNbExcludeModal.clientName}</strong> (writes &quot;No&quot; into row 25):</>
                  ) : (
                    <>Select which months to exclude new business to find for <strong>{eomNbExcludeModal.clientName}</strong>:</>
                  )}
                </p>

                <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
                  <label
                    onClick={() => setEomNbExcludeMode("target")}
                    style={{
                      display: "flex", alignItems: "flex-start", gap: "12px", padding: "12px 14px",
                      borderRadius: "8px", cursor: "pointer",
                      border: eomNbExcludeMode === "target" ? "2px solid #2563eb" : "1px solid #d1d5db",
                      background: eomNbExcludeMode === "target" ? "#eff6ff" : "#fff"
                    }}
                  >
                    <input
                      type="radio"
                      name="nbExcludeMode"
                      checked={eomNbExcludeMode === "target"}
                      onChange={() => setEomNbExcludeMode("target")}
                      style={{ marginTop: "2px" }}
                    />
                    <div>
                      <div style={{ fontSize: "13px", fontWeight: "600", color: "#111827" }}>
                        Target month only ({targetLabel})
                      </div>
                      <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "2px" }}>
                        {isAdmin ? `Writes "No" into the ${targetLabel} column (row 25)` : `Excludes new business to find for ${targetLabel}`}
                      </div>
                    </div>
                  </label>

                  <label
                    onClick={() => setEomNbExcludeMode("both")}
                    style={{
                      display: "flex", alignItems: "flex-start", gap: "12px", padding: "12px 14px",
                      borderRadius: "8px", cursor: "pointer",
                      border: eomNbExcludeMode === "both" ? "2px solid #2563eb" : "1px solid #d1d5db",
                      background: eomNbExcludeMode === "both" ? "#eff6ff" : "#fff"
                    }}
                  >
                    <input
                      type="radio"
                      name="nbExcludeMode"
                      checked={eomNbExcludeMode === "both"}
                      onChange={() => setEomNbExcludeMode("both")}
                      style={{ marginTop: "2px" }}
                    />
                    <div>
                      <div style={{ fontSize: "13px", fontWeight: "600", color: "#111827" }}>
                        Both target month and current month ({targetLabel} &amp; {currentLabel})
                      </div>
                      <div style={{ fontSize: "12px", color: "#6b7280", marginTop: "2px" }}>
                        {isAdmin ? `Writes "No" into both the ${targetLabel} and ${currentLabel} columns (row 25)` : `Excludes new business to find for both ${targetLabel} and ${currentLabel}`}
                      </div>
                    </div>
                  </label>
                </div>

                {eomNbExcludeError && (
                  <div style={{ marginTop: "14px", padding: "10px 12px", background: "#fef2f2", border: "1px solid #fecaca", borderRadius: "6px", color: "#b91c1c", fontSize: "12px" }}>
                    {eomNbExcludeError}
                  </div>
                )}
              </div>

              <div style={{
                padding: "12px 20px", background: "#f9fafb", borderTop: "1px solid #e5e7eb",
                display: "flex", justifyContent: "flex-end", gap: "10px"
              }}>
                <button
                  onClick={() => setEomNbExcludeModal(null)}
                  disabled={eomNbExcludeRunning}
                  style={{
                    padding: "7px 14px", background: "#fff", border: "1px solid #d1d5db",
                    borderRadius: "6px", fontSize: "12px", fontWeight: "600", color: "#374151", cursor: "pointer"
                  }}
                >
                  Cancel
                </button>
                <button
                  onClick={handleConfirmNbExclude}
                  disabled={eomNbExcludeRunning}
                  style={{
                    padding: "7px 16px", background: "#0066cc", border: "none",
                    borderRadius: "6px", fontSize: "12px", fontWeight: "600", color: "#fff",
                    cursor: eomNbExcludeRunning ? "default" : "pointer", opacity: eomNbExcludeRunning ? 0.7 : 1
                  }}
                >
                  {eomNbExcludeRunning ? "Updating..." : "Confirm"}
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={Boolean(isAdmin)}
        saving={Boolean(eomMarkActualRunning)}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {bankReconModalCtx && (
        <BankReconDetailModal
          isOpen={Boolean(bankReconModalCtx)}
          onClose={() => setBankReconModalCtx(null)}
          clientName={bankReconModalCtx.clientName}
          monthKey={bankReconModalCtx.monthKey}
          result={
            eomBankReconByMonth?.[bankReconModalCtx.monthKey]?.[bankReconModalCtx.clientName] ||
            (bankReconModalCtx.monthKey === eomCashMonthKey ? eomCashAutofetchResults?.[bankReconModalCtx.clientName] : null) ||
            null
          }
          loading={Boolean(
            eomBankReconClientLoading[`${bankReconModalCtx.monthKey}::${bankReconModalCtx.clientName}`] ||
            eomCashClientFetching[`${bankReconModalCtx.monthKey}::${bankReconModalCtx.clientName}`]
          )}
          onRefresh={() =>
            fetchBankReconForClients([bankReconModalCtx.clientName], bankReconModalCtx.monthKey, { forceRefresh: true })
          }
        />
      )}
    </div>
  );
}