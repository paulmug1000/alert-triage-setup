import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { PmaBudgetSkeleton, BudgetSkeleton } from "./Skeleton";
import { useAuth } from "../hooks/useAuth";
import { useOptionalAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import {
  formatMoney as universalFormatMoney,
  parseMoney,
  hasNBToFindInPerformance,
  hasNBToFindInBudget,
  buildBudgetDeepDiveData,
} from "../services/deepDiveHelper";
import {
  buildBudgetExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../services/performanceExpansionHelper";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
} from "../services/figureComparisonHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { hydratePortalKeyDataPayload } from "../utils/portalPayloadCompact";
import { toast, dismissToast } from "../utils/toastManager";
import {
  extractPayrollTaxTable,
  computeEmployerMonthlyCost,
  computeSalaryRowMonthValue,
  parseBudgetDateToSerial,
  solveMakingUpCosMonth,
  computeBudgetDefaultFyIndex,
  computePortalBudgetDefaultFyIndex,
  formatCleanFyLabel,
  computeDragEdgeScrollDelta,
  computeSteppedMonthlySpread,
  buildRevenueSpreadSuggestions,
  filterSalaryIncreaseRulesForFy,
  getBudgetFyMetaCols,
  mapBudgetColToCanonicalScalar,
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  buildMonthMetaFromSerial,
  buildMonthMetaFromYm,
  computeBudgetCommissionMonth,
  computeEmployerPayrollComponents,
  decomposeEmployerCostOverride,
  isBudgetSalaryParityFy,
  isExternalCommissionExpenseCategoryName,
  isSystemBudgetCommissionExpenseItem,
  normalizeAssumedDirectCostsByFy,
  normalizeBudgetCommissionsByFy,
  normalizeBudgetLocksByFy,
  normalizeBudgetPlannedBonuses,
  parsePensionOptInFlag,
  resolveAssumedDirectCostPctForMonth,
  resolveBudgetSalaryFields,
  resolvePayrollTaxTableForMonth,
  resolvePlannedBonusesForEmployeeMonth,
} from "../utils/budgetCalcHelper";
import { stepEmploymentAllowanceMonth } from "../utils/payrollCalcCore";
import { resolveCalendarFyLabel } from "../utils/fyLabelHelper";
import { getMarginThresholdColor } from "../utils/marginThresholds";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
} from "../utils/portalUrlState";
import { usePortalPopstateTick } from "../hooks/usePortalPopstateTick";
import {
  useIsomorphicLayoutEffect,
  formatConciseMobileFinLabel,
  findAutoScrollMonthIndex,
} from "../hooks/useMobilePortrait";
import { usePulseNotes, PulseNotesProvider } from "../contexts/PulseNotesContext";
import { usePulseCompareOptional, PulseCompareProvider } from "../contexts/PulseCompareContext";
import { buildScreenNoteKey } from "../utils/pulseNotesKeys";
import CellNoteIndicator from "./CellNoteIndicator";
import EditClientSelector from "./EditClientSelector";
import PmaQuickSumBar from "./PmaQuickSumBar";
import PortalErrorCard from "./portal/PortalErrorCard";
import DeepDivePopover from "./portal/DeepDivePopover";
import { SubtleExpansionArrow, PerformanceExpandedRows } from "./portal/PerformanceExpandedRows";
import PulseNoteTrigger from "./portal/PulseNoteTrigger";
import PulseCompareTrigger, {
  CompareSelectionBadge,
  getCompareCellOverlayStyle,
} from "./portal/PulseCompareTrigger";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./portal/PortalMobileDrawer";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./portal/BelowOperatingProfitToggle";
import {
  buildCorpTaxDeepDiveData,
  computeFyBelowOperatingProfit,
  normalizeBudgetNonOperatingByFy,
  redactBelowOperatingProfitForRestrictedUser,
} from "../utils/corpTaxCalcHelper";
import BudgetAssumptionsBar from "./budget/BudgetAssumptionsBar";
import PmaPortalVisibilityPill from "./PmaPortalVisibilityPill";
import {
  resolveReadyCellKeyAction,
  findNextGridCoordinate,
  scrollGridCellIntoView,
} from "../utils/spreadsheetNav";
import { ISO_YM_RE, parseFiniteTargetNumber } from "../utils/clientTargetsHelper";
import { BudgetLowerSections, BudgetModalsAndMenus } from "./budget/BudgetLowerSectionsAndModals";
import {
  colIndexToLetter,
  SEMANTIC_COL_FTE_SALARY,
  SEMANTIC_COL_FTE,
  parseSheetDate,
  formatBudgetSalaryDate,
  parseNum,
  parsePct,
  isBudgetMonthColIdx,
  isBudgetCellEditable,
  EditableBudgetCell,
  EditableGridCell,
  BudgetDateCell,
} from "./budget/BudgetEditableCells";
export { parseSheetDate, isBudgetCellEditable } from "./budget/BudgetEditableCells";

const NOOP_CACHE_GET = () => null;
const NOOP_CACHE_FN = () => {};
const COMPOSITE_METRIC_KEYS = new Set([
  "total_revenue",
  "total_cos",
  "gross_profit",
  "total_overheads",
  "op_profit",
]);

function BudgetContextBridge({ children }) {
  const notesApi = usePulseNotes();
  const compareApi = usePulseCompareOptional();
  return children({ notesApi, compareApi });
}

function renderResponsiveFinLabel(label) {
  const concise = formatConciseMobileFinLabel(label);
  if (!concise || concise === label) return label;
  return (
    <>
      <span className="perf-lbl-desktop">{label}</span>
      <span className="perf-lbl-mobile">{concise}</span>
    </>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN UNIFIED BUDGET VIEW COMPONENT (PMA + PULSE PORTAL)
// ─────────────────────────────────────────────────────────────────────────────
export default function BudgetView({
  allOutgoingsClients = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
  surface = "pma",
  portalClientId = "",
  portalClientName = "",
  data = null,
  allFYData = null,
  keyData: portalKeyDataProp = null,
  portalCurrencySymbol = "",
  portalThousandsSeparator = "",
  portalUser = null,
  portalIsReadOnly = false,
  isSenior = false,
  isLoading: portalIsLoading = false,
  error: portalError = null,
  onRefresh: onPortalRefresh = null,
  onMutated = null,
  onVisibilityChanged = null,
  showExpansionBreakdowns = true,
  showKpis = true,
  syncUrl = false,
  showQuickSumBar: showQuickSumBarProp,
}) {
  const auth = useAuth();
  const user = portalUser || auth?.user || null;
  const isPortal = surface === "portal";
  const isReadOnly = Boolean(portalIsReadOnly || user?.isReadOnly);
  const isSysAdmin = Boolean(!isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const canManageBudget = Boolean(!isReadOnly && (isSysAdmin || user?.role === "ClientManager"));
  const isSeniorRestricted = Boolean(
    isSenior ||
      user?.isSenior ||
      user?.role === "Senior (Restricted)" ||
      String(user?.role || "").toLowerCase().includes("senior")
  );
  const canViewSalaries = Boolean(
    user && (isSysAdmin || user.role === "ClientManager" || !isSeniorRestricted) && !isSenior
  );
  const pageTitle = canManageBudget ? "Budget" : "Budget overview";
  const showQuickSumBar =
    showQuickSumBarProp !== undefined ? Boolean(showQuickSumBarProp) : Boolean(isPortal && canManageBudget);

  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData || NOOP_CACHE_GET;
  const setCachedClientData = appGlobals?.setCachedClientData || NOOP_CACHE_FN;
  const invalidateCachedClientData = appGlobals?.invalidateCachedClientData || NOOP_CACHE_FN;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch || null;
  const pauseBackgroundPreload = appGlobals?.pauseBackgroundPreload || null;
  const resumeBackgroundPreload = appGlobals?.resumeBackgroundPreload || null;
  const resolveClientCacheKey = appGlobals?.resolveClientCacheKey || null;
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  const portalClientObj = useMemo(() => {
    if (!isPortal || (!portalClientId && !portalClientName)) return null;
    return {
      clientId: portalClientId || "",
      clientName: portalClientName || "Client",
      currencySymbol: portalCurrencySymbol || "",
      thousandsSeparator: portalThousandsSeparator || "",
    };
  }, [isPortal, portalClientId, portalClientName, portalCurrencySymbol, portalThousandsSeparator]);

  // Client State (synchronous initial selection from managedClient, portalClientObj, or initialClient to eliminate flash)
  const [selectedClient, setSelectedClient] = useState(() => {
    if (isPortal && (portalClientId || portalClientName)) {
      return {
        clientId: portalClientId || "",
        clientName: portalClientName || "Client",
        currencySymbol: portalCurrencySymbol || "",
        thousandsSeparator: portalThousandsSeparator || "",
      };
    }
    if (managedClient) {
      return (
        (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
        ) || managedClient
      );
    }
    if (initialClient) {
      const targetStr =
        typeof initialClient === "string"
          ? initialClient.toLowerCase()
          : initialClient?.clientName?.toLowerCase();
      return (
        (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === targetStr) ||
        (typeof initialClient === "object" ? initialClient : null)
      );
    }
    return null;
  });
  const effectiveClient = isPortal ? portalClientObj : selectedClient;
  const effectiveClientId = getClientId(effectiveClient);
  const [clientSearch, setClientSearch] = useState("");

  // Data State (instant initialization from memory cache if preloaded)
  const [budgetData, setBudgetData] = useState(() => {
    if (!canManageBudget) return null;
    const target = isPortal
      ? portalClientObj
      : managedClient || (typeof initialClient === "object" ? initialClient : null);
    const targetKey = resolveClientCacheKey
      ? resolveClientCacheKey(target)
      : String(target?.clientId || "").trim();
    if (targetKey) {
      const cached = getCachedClientData(targetKey, "budget");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [keyDataState, setKeyData] = useState(() => {
    if (portalKeyDataProp) return portalKeyDataProp;
    const target = isPortal
      ? portalClientObj
      : managedClient || (typeof initialClient === "object" ? initialClient : null);
    const targetKey = resolveClientCacheKey
      ? resolveClientCacheKey(target)
      : String(target?.clientId || "").trim();
    if (targetKey) {
      const cached = getCachedClientData(targetKey, "portal_key_data");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const keyData = portalKeyDataProp || keyDataState;
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  // Cell Note Modal State
  const [noteModalData, setNoteModalData] = useState(null); // { sheetRow, colIdx, title, subtitle, initialNote }

  // Mobile drawers & unified overview interaction states
  const [mobileManageBudgetOpen, setMobileManageBudgetOpen] = useState(false);
  const [mobileManageSalOpen, setMobileManageSalOpen] = useState(false);
  const [mobileManageExpOpen, setMobileManageExpOpen] = useState(false);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const budgetQuickSumScopeRef = useRef(null);
  const overviewScrollRef = useRef(null);
  const autoScrolledKeyRef = useRef("");

  // FY Navigation (defaults to NEXT FY from Month 6 onwards for managers, portal default for read-only)
  const portalDefaultYearIdx = useMemo(() => {
    const portalDefault = computePortalBudgetDefaultFyIndex(data?.years);
    if (portalDefault !== null) return portalDefault;
    if (allFYData?.currentYearIdx !== undefined && allFYData.currentYearIdx > 0) {
      return Math.max(0, allFYData.currentYearIdx - 1);
    }
    if (data?.currentYearIdx !== undefined) return data.currentYearIdx;
    return 0;
  }, [data?.years, allFYData?.currentYearIdx, data?.currentYearIdx]);

  const [selectedFyIdx, setSelectedFyIdx] = useState(() => {
    if (canManageBudget && budgetData?.fyConfigs?.length) {
      return computeBudgetDefaultFyIndex(budgetData.fyConfigs);
    }
    if (canManageBudget && budgetData?.defaultFyIndex !== undefined) {
      return budgetData.defaultFyIndex;
    }
    return portalDefaultYearIdx;
  });
  const [portalUserYearIdx, setPortalUserYearIdx] = useState(null);
  const effectiveFyIdx = canManageBudget
    ? selectedFyIdx
    : portalUserYearIdx !== null
      ? portalUserYearIdx
      : portalDefaultYearIdx;

  // Sub-Section Searches & Grouping Filters
  const [salariesSearch, setSalariesSearch] = useState("");
  const [contractorsSearch, setContractorsSearch] = useState("");
  const [expensesSearch, setExpensesSearch] = useState("");
  const [expensesFilter, setExpensesFilter] = useState("all"); // "all" | "delivery" | "non-delivery"

  // Add / Delete Employee & Add Contractor States
  const [newEmpName, setNewEmpName] = useState("");
  const [newEmpSalary, setNewEmpSalary] = useState("");
  const [newEmpFte, setNewEmpFte] = useState("1");
  const [newEmpPension, setNewEmpPension] = useState(true);
  const [newEmpStartDate, setNewEmpStartDate] = useState("");
  const [newEmpEndDate, setNewEmpEndDate] = useState("");
  const [newEmpDelPct, setNewEmpDelPct] = useState("0");
  const [addingEmp, setAddingEmp] = useState(false);
  const [deleteEmpPrompt, setDeleteEmpPrompt] = useState(null); // { sheetRow, name }
  const [deletingEmp, setDeletingEmp] = useState(false);

  const [newContractorName, setNewContractorName] = useState("");
  const [newContractorDelPct, setNewContractorDelPct] = useState("100");
  const [addingContractor, setAddingContractor] = useState(false);
  const [deleteBudgetRowPrompt, setDeleteBudgetRowPrompt] = useState(null); // { kind: "expense" | "contractor", sheetRow, name, otherFyActive }
  const [deletingBudgetRow, setDeletingBudgetRow] = useState(false);
  const [importSpreadsheetOpen, setImportSpreadsheetOpen] = useState(false);
  const [unlockModalOpen, setUnlockModalOpen] = useState(false);
  const [lockActionBusy, setLockActionBusy] = useState(false);
  const [salarySyncBusy, setSalarySyncBusy] = useState(false);

  // Cell In-Place Editing & Batched Save State
  const [editingCell, setEditingCell] = useState(null); // { sheetRow, colIdx, editValue, selectAllOnFocus, quickEntry }
  const [savingKey, setSavingKey] = useState(null); // `${sheetRow}_${colIdx}`
  const committingRef = useRef(false);
  const committedByKeyRef = useRef(false);
  const cancellingEditRef = useRef(false);
  const mutationSeqRef = useRef(0);
  const inFlightSavesRef = useRef(0);
  const pendingUpdatesRef = useRef(new Map());
  const pendingNotesRef = useRef(new Map());
  const saveTimeoutRef = useRef(null);
  const savedBadgeTimeoutRef = useRef(null);
  const [saveStatus, setSaveStatus] = useState("idle"); // "idle" | "saving" | "saved" | "error"
  const [saveErrorMsg, setSaveErrorMsg] = useState("");

  // Making up CoS Setting Popover/Inline State
  const [isEditingCosTarget, setIsEditingCosTarget] = useState(false);
  const [cosTargetInput, setCosTargetInput] = useState("");
  const [cosTargetError, setCosTargetError] = useState("");

  // Salaries & Expenses Modal States
  const [pullEmployeesOpen, setPullEmployeesOpen] = useState(false);
  const [salaryIncreasesOpen, setSalaryIncreasesOpen] = useState(false);
  const [tempAdjustmentsOpen, setTempAdjustmentsOpen] = useState(null); // null | { initialTab, initialEmployeeId }
  const [plannedBonusesOpen, setPlannedBonusesOpen] = useState(false);
  const [pullCurrentExpensesOpen, setPullCurrentExpensesOpen] = useState(false);
  const [pullCurrentExpensesTarget, setPullCurrentExpensesTarget] = useState(null); // null (full FY) | { monthIdx, monthLabel }
  const [pullPrevFyOpen, setPullPrevFyOpen] = useState(false);
  const [copySectionModal, setCopySectionModal] = useState({ isOpen: false, section: "salary" });

  // Other Expenses Grid Interaction States (ExpensesView parity)
  const [selectedExpCell, setSelectedExpCell] = useState(null); // { sheetRow, colIdx }
  const [expClipboard, setExpClipboard] = useState(null); // { value }
  const [copiedExpColumn, setCopiedExpColumn] = useState(null); // { fyIdx, monthIdx, label, valuesByRow }
  const [expColMenu, setExpColMenu] = useState(null); // { fyIdx, monthIdx, colIdx, label, left, top }
  const [expCellCtxMenu, setExpCellCtxMenu] = useState(null); // { sheetRow, colIdx, value, left, top }
  const [expHistory, setExpHistory] = useState({ undoStack: [], redoStack: [] });
  const [fillDragState, setFillDragState] = useState(null);
  const fillDragRef = useRef(null);
  const [salarySort, setSalarySort] = useState({ key: "name", dir: "asc" });
  const [salRowDragState, setSalRowDragState] = useState(null); // { draggedRow, overRow, position }
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);
  const [reorderingSalaries, setReorderingSalaries] = useState(false);
  const salDragArmedRowRef = useRef(null);
  const salTableWrapperRef = useRef(null);
  const salDragClientYRef = useRef(null);
  const [expRowDragState, setExpRowDragState] = useState(null); // { draggedRow, overRow, position }
  const [reorderingExpenses, setReorderingExpenses] = useState(false);
  const expDragArmedRowRef = useRef(null);
  const expTableWrapperRef = useRef(null);
  const expDragClientYRef = useRef(null);
  const [newExpCatName, setNewExpCatName] = useState("");
  const [newExpDelPct, setNewExpDelPct] = useState("0");
  const [addingExpCat, setAddingExpCat] = useState(false);

  // Spread Modal State: { isOpen: boolean, mode: "budget_row" | "targets", sheetRow: 5 | 13 | null, label: string, annualTotal: string, spreadType: "even" | "stepped", firstMonthAmount: string }
  const [spreadModal, setSpreadModal] = useState({
    isOpen: false,
    mode: "budget_row",
    sheetRow: null,
    label: "",
    annualTotal: "",
    spreadType: "even",
    firstMonthAmount: "",
  });
  const spreadInitialRef = useRef("");
  const [savingSpread, setSavingSpread] = useState(false);
  const [savingTargets, setSavingTargets] = useState(false);

  useModalEscape(
    Boolean(spreadModal.isOpen),
    () =>
      setSpreadModal((prev) => ({
        ...prev,
        isOpen: false,
        spreadType: "even",
        firstMonthAmount: "",
      })),
    {
      isSaving: Boolean(savingSpread || savingTargets),
      hasUnsavedChanges:
        String(spreadModal.annualTotal || "") !== String(spreadInitialRef.current || "") ||
        spreadModal.spreadType === "stepped",
    }
  );
  useModalEscape(Boolean(canViewSalaries && deleteEmpPrompt), () => setDeleteEmpPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(deletingEmp),
  });
  useModalEscape(Boolean(deleteBudgetRowPrompt), () => setDeleteBudgetRowPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(deletingBudgetRow),
  });
  useModalEscape(
    Boolean(expColMenu || expCellCtxMenu),
    () => {
      setExpColMenu(null);
      setExpCellCtxMenu(null);
    },
    { priority: MODAL_ESCAPE_PRIORITY.POPOVER }
  );
  const [selectedTargetMIdx, setSelectedTargetMIdx] = useState(null);
  const [editingTargetCell, setEditingTargetCell] = useState(null); // { mIdx, ym, editValue, initialVal, quickEntry, selectAllOnOpen }
  const [targetFillDragState, setTargetFillDragState] = useState(null);
  const targetFillDragRef = useRef(null);
  const targetCommittedByKeyRef = useRef(false);
  const targetCommittingRef = useRef(false);
  const targetCancellingRef = useRef(false);
  const [activePopover, setActivePopover] = useState(null);

  // Currency & formatting
  const rawCurrencySym =
    portalCurrencySymbol || keyData?.currencySymbol || data?.currencySymbol || "£";
  const currencySymbol =
    rawCurrencySym === "EUR"
      ? "€"
      : rawCurrencySym === "GBP"
        ? "£"
        : rawCurrencySym === "USD"
          ? "$"
          : rawCurrencySym;
  const thousandsSeparator =
    portalThousandsSeparator ||
    keyData?.thousandsSeparator ||
    data?.thousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  const formatMoney = useCallback(
    (val) => universalFormatMoney(val, 0, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );
  const formatMoney2 = useCallback(
    (val) => universalFormatMoney(val, 2, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );
  const formatPctDisplay = (val) => `${Math.round((val || 0) * 100)}%`;

  // Traffic Light Conditional Thresholds matching Pulse Budget overview
  const getMarginColor = (label, numVal) => {
    return getMarginThresholdColor(label, numVal, allFYData?.thresholds || keyData?.thresholds || []);
  };

  // Synchronize client selection (PMA mode only; Portal derives effectiveClient from props)
  useEffect(() => {
    if (isPortal) {
      if (portalClientId || portalClientName) {
        setSelectedClient(portalClientObj);
      }
      return;
    }
    if (managedClient) {
      const match =
        (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
        ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setBudgetData(null);
          if (canManageBudget) setLoading(true);
        }
        return match;
      });
      return;
    }
    if (initialClient) {
      const targetStr =
        typeof initialClient === "string"
          ? initialClient.toLowerCase()
          : initialClient?.clientName?.toLowerCase();
      const match =
        (allOutgoingsClients || []).find((c) => c.clientName?.toLowerCase() === targetStr) ||
        (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient((prev) => {
          if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
            setBudgetData(null);
            if (canManageBudget) setLoading(true);
          }
          return match;
        });
      }
    }
  }, [isPortal, portalClientId, portalClientName, portalClientObj, managedClient, initialClient, allOutgoingsClients, canManageBudget]);

  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient(null);
      setBudgetData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_budget_client");
      }
    }
  };

  const fetchReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  const selectedClientRef = useRef(effectiveClient);
  selectedClientRef.current = effectiveClient;
  activeClientIdRef.current = effectiveClientId;

  useEffect(() => {
    if (saveTimeoutRef.current) {
      clearTimeout(saveTimeoutRef.current);
      saveTimeoutRef.current = null;
    }
    pendingUpdatesRef.current = new Map();
    pendingNotesRef.current = new Map();
    inFlightSavesRef.current = 0;
    setSaveStatus("idle");
    setSaveErrorMsg("");
    dismissToast("budget-save-error");
    setSelectedExpCell(null);
    setExpColMenu(null);
    setExpCellCtxMenu(null);
    setExpHistory({ undoStack: [], redoStack: [] });
    setCosTargetError("");
    setActivePopover(null);
    setSelectedTargetMIdx(null);
    setEditingTargetCell(null);
    setTargetFillDragState(null);
    targetFillDragRef.current = null;
    setSalarySort({ key: "name", dir: "asc" });
    setSalRowDragState(null);
    salDragArmedRowRef.current = null;
    setSalariesSearch("");
    setContractorsSearch("");
    setExpensesSearch("");
    setExpensesFilter("all");
    setPullEmployeesOpen(false);
    setSalaryIncreasesOpen(false);
    setTempAdjustmentsOpen(null);
    setPullCurrentExpensesOpen(false);
    setPullPrevFyOpen(false);
    setImportSpreadsheetOpen(false);
    setMobileManageBudgetOpen(false);
    setMobileManageSalOpen(false);
    setMobileManageExpOpen(false);
    setPortalUserYearIdx(null);
    autoScrolledKeyRef.current = "";
    setExpandedRows({});
    setExpandedSubNodes({});
  }, [effectiveClient?.clientId, effectiveClient?.clientName]);

  useEffect(() => {
    setActivePopover(null);
    setSelectedExpCell(null);
    setSelectedTargetMIdx(null);
    setEditingTargetCell(null);
    setTargetFillDragState(null);
    targetFillDragRef.current = null;
  }, [effectiveFyIdx, effectiveClient?.clientId]);

  // Fetch Budget Data & Key Data with caching (Admins & ClientManagers only — zero PMA calls for client users)
  const fetchBudgetData = useCallback(
    async (client, bypassCache = false, silent = false) => {
      if (!canManageBudget) return;
      const cleanId = getClientId(client);
      if (!client || !cleanId) return;
      const expectedKey = cleanId;
      const reqSeq = ++fetchReqSeqRef.current;
      const seqAtStart = mutationSeqRef.current;
      const isStale = () =>
        fetchReqSeqRef.current !== reqSeq || activeClientIdRef.current !== expectedKey;
      const hasConcurrentLocalEdits = () =>
        mutationSeqRef.current !== seqAtStart ||
        pendingUpdatesRef.current.size > 0 ||
        pendingNotesRef.current.size > 0 ||
        inFlightSavesRef.current > 0;

      const cached = !bypassCache && !silent ? getCachedClientData(cleanId, "budget") : null;
      if (cached?.data) {
        if (isStale()) return;
        setBudgetData(cached.data);
        if (cached.data.fyConfigs?.length) {
          setSelectedFyIdx(computeBudgetDefaultFyIndex(cached.data.fyConfigs));
        } else if (cached.data.defaultFyIndex !== undefined) {
          setSelectedFyIdx(cached.data.defaultFyIndex);
        }
        setLoading(false);
        if (!cached.isStale) return;
      } else if (!silent) {
        setLoading(true);
      }

      if (!bypassCache && !silent && typeof getInFlightPrefetch === "function") {
        const inFlight = getInFlightPrefetch(`budget_${cleanId}`);
        if (inFlight) {
          try {
            await inFlight;
            if (isStale()) return;
            const fresh = getCachedClientData(cleanId, "budget");
            if (fresh?.data) {
              setBudgetData(fresh.data);
              if (fresh.data.fyConfigs?.length) {
                setSelectedFyIdx(computeBudgetDefaultFyIndex(fresh.data.fyConfigs));
              } else if (fresh.data.defaultFyIndex !== undefined) {
                setSelectedFyIdx(fresh.data.defaultFyIndex);
              }
              setLoading(false);
              return;
            }
          } catch {}
        }
      }
      if (isStale()) return;
      if (!silent) setError(null);
      const shouldPauseManual = !silent && !isPortal;
      if (shouldPauseManual) pauseBackgroundPreload?.();
      try {
        const shouldFetchKeyData = bypassCache || !portalKeyDataProp;
        const [res, keyRes] = await Promise.all([
          fetch("/api/triage", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              action: "get_client_view_data",
              clientId: cleanId,
              clientName: client.clientName,
              tab: "budget",
              bypassCache,
            }),
          }),
          shouldFetchKeyData
            ? fetch(
                `/api/portal/key-data?clientId=${encodeURIComponent(cleanId)}&clientName=${encodeURIComponent(
                  client.clientName || ""
                )}${bypassCache ? "&bypassCache=true" : ""}`
              ).catch(() => null)
            : Promise.resolve(null),
        ]);

        const json = await res.json();
        if (isStale()) return;
        if (!res.ok || !json.success) {
          throw new Error(json.error || "Failed to load budget data");
        }
        if (silent && hasConcurrentLocalEdits()) return;
        setBudgetData(json);
        if (!silent) {
          if (json.fyConfigs?.length) {
            setSelectedFyIdx(computeBudgetDefaultFyIndex(json.fyConfigs));
          } else if (json.defaultFyIndex !== undefined) {
            setSelectedFyIdx(json.defaultFyIndex);
          }
        }
        setCachedClientData(cleanId, "budget", json);

        if (keyRes && keyRes.ok) {
          const kData = await keyRes.json();
          if (isStale()) return;
          if (kData.success && kData.data) {
            const hydratedKd = hydratePortalKeyDataPayload(kData.data);
            setKeyData(hydratedKd);
            setCachedClientData(cleanId, "portal_key_data", hydratedKd);
          }
        }
      } catch (err) {
        if (isStale()) return;
        console.error("fetchBudgetData error:", err);
        const safeMsg = isSysAdmin
          ? err.message || "Failed to load budget data"
          : sanitizeSpreadsheetTerms(err.message || "Failed to load budget data");
        if (!silent) setError(safeMsg);
      } finally {
        if (shouldPauseManual) resumeBackgroundPreload?.();
        if (!silent && !isStale()) setLoading(false);
      }
    },
    [
      canManageBudget,
      isPortal,
      isSysAdmin,
      portalKeyDataProp,
      getClientId,
      getCachedClientData,
      setCachedClientData,
      getInFlightPrefetch,
      pauseBackgroundPreload,
      resumeBackgroundPreload,
    ]
  );

  useEffect(() => {
    if (!canManageBudget || !effectiveClient || !effectiveClientId) return;
    if (!isPortal && typeof window !== "undefined") {
      sessionStorage.setItem("pma_budget_client", effectiveClient.clientName);
    }
    fetchBudgetData(effectiveClient);
  }, [canManageBudget, isPortal, effectiveClient, effectiveClientId, fetchBudgetData]);

  // Smooth vertical auto-scrolling when dragging expense or salary rows near the top or bottom screen edge
  const isDraggingExpenseRow = Boolean(expRowDragState);
  const isDraggingSalaryRow = Boolean(salRowDragState);
  const isDraggingAnyRow = isDraggingExpenseRow || isDraggingSalaryRow;
  useEffect(() => {
    if (!isDraggingAnyRow || typeof window === "undefined") return undefined;

    const findVerticalScrollParent = () => {
      const baseEl = isDraggingSalaryRow ? salTableWrapperRef.current : expTableWrapperRef.current;
      let node = baseEl?.parentElement || null;
      while (node && node !== document.body && node !== document.documentElement) {
        const oy = window.getComputedStyle(node).overflowY;
        if ((oy === "auto" || oy === "scroll" || oy === "overlay") && node.scrollHeight > node.clientHeight + 1) {
          return node;
        }
        node = node.parentElement;
      }
      return null;
    };

    const handleWindowDragOver = (e) => {
      if (!e.defaultPrevented) {
        e.preventDefault();
      }
      if (!(e.clientX === 0 && e.clientY === 0)) {
        if (isDraggingSalaryRow) salDragClientYRef.current = e.clientY;
        else expDragClientYRef.current = e.clientY;
      }
    };

    const clearDragY = () => {
      expDragClientYRef.current = null;
      salDragClientYRef.current = null;
    };

    window.addEventListener("dragover", handleWindowDragOver);
    window.addEventListener("drop", clearDragY);
    window.addEventListener("dragend", clearDragY);

    let active = true;
    let rafId = null;

    const tick = () => {
      if (!active) return;
      const y = isDraggingSalaryRow ? salDragClientYRef.current : expDragClientYRef.current;
      if (typeof y === "number" && Number.isFinite(y)) {
        const scrollEl = findVerticalScrollParent();
        if (scrollEl) {
          const rect = scrollEl.getBoundingClientRect();
          const top = Math.max(0, rect.top);
          const bottom = Math.min(window.innerHeight, rect.bottom);
          const delta = computeDragEdgeScrollDelta(y, top, bottom);
          if (delta !== 0) {
            const prevTop = scrollEl.scrollTop;
            scrollEl.scrollTop += delta;
            if (scrollEl.scrollTop === prevTop) {
              window.scrollBy(0, delta);
            }
          }
        } else {
          const delta = computeDragEdgeScrollDelta(y, 0, window.innerHeight);
          if (delta !== 0) {
            window.scrollBy(0, delta);
          }
        }
      }
      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);

    return () => {
      active = false;
      if (rafId != null) window.cancelAnimationFrame(rafId);
      window.removeEventListener("dragover", handleWindowDragOver);
      window.removeEventListener("drop", clearDragY);
      window.removeEventListener("dragend", clearDragY);
      expDragClientYRef.current = null;
      salDragClientYRef.current = null;
    };
  }, [isDraggingAnyRow, isDraggingSalaryRow]);

  useFocusRevalidate({
    enabled: Boolean(canManageBudget && effectiveClientId),
    resetKey: effectiveClientId,
    canRevalidate: () =>
      !loading &&
      !savingKey &&
      !savingSpread &&
      !savingTargets &&
      !reorderingSalaries &&
      !reorderingExpenses &&
      !committingRef.current &&
      pendingUpdatesRef.current.size === 0 &&
      pendingNotesRef.current.size === 0 &&
      inFlightSavesRef.current === 0 &&
      !editingCell &&
      !editingTargetCell &&
      !noteModalData &&
      !isEditingCosTarget &&
      !spreadModal.isOpen &&
      !pullEmployeesOpen &&
      !salaryIncreasesOpen &&
      !tempAdjustmentsOpen &&
      !plannedBonusesOpen &&
      !pullCurrentExpensesOpen &&
      !pullPrevFyOpen &&
      !copySectionModal.isOpen &&
      !deleteEmpPrompt &&
      !unlockModalOpen &&
      !activePopover?.isOpen,
    onRevalidate: () => {
      if (canManageBudget && effectiveClient) {
        fetchBudgetData(effectiveClient, true, true);
      }
    },
  });

  const filteredClients = useMemo(() => {
    if (!clientSearch.trim()) return allOutgoingsClients;
    const q = clientSearch.toLowerCase().trim();
    return allOutgoingsClients.filter((c) => c.clientName?.toLowerCase().includes(q));
  }, [allOutgoingsClients, clientSearch]);

  const matrix = useMemo(() => budgetData?.matrix || [], [budgetData?.matrix]);
  const fyConfigs = useMemo(() => budgetData?.fyConfigs || [], [budgetData?.fyConfigs]);
  const currentFy = fyConfigs[selectedFyIdx] || fyConfigs[0] || null;
  const maxFyIdx = fyConfigs.length > 0 ? fyConfigs.length - 1 : 0;
  const isIncomeMode = budgetData?.isIncomeMode || false;
  const isRevMode = !isIncomeMode;
  const directCostsMode = isIncomeMode
    ? "Pass-through"
    : String(budgetData?.directCostsMode || keyData?.directCostsMode || "Contractors").trim() === "Pass-through"
      ? "Pass-through"
      : "Contractors";

  const fyCols = useMemo(() => {
    return currentFy?.monthCols || [6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17];
  }, [currentFy?.monthCols]);
  const totalCol = currentFy?.totalCol || 19;
  const activeFyLabel = formatCleanFyLabel(currentFy?.label, `FY${selectedFyIdx + 1}`);

  const row0 = useMemo(() => matrix[0] || [], [matrix]);
  const monthHeaders = useMemo(() => {
    return fyCols.map((cIdx, i) => row0[cIdx]?.v || `M${i + 1}`);
  }, [fyCols, row0]);

  const activeFyStartYm = useMemo(() => {
    const fromApi = budgetData?.fyStartYms?.[selectedFyIdx];
    if (fromApi && ISO_YM_RE.test(fromApi)) return fromApi;
    const parsedIso = currentFy?.months?.[0]?.parsed?.isoMonth;
    if (parsedIso && ISO_YM_RE.test(parsedIso)) return parsedIso;
    const rawHeader = String(row0[fyCols[0]]?.v || "").trim();
    const parsedFromHeader = parseSheetDate(rawHeader);
    if (parsedFromHeader && !Number.isNaN(parsedFromHeader.getTime())) {
      const ym = `${parsedFromHeader.getFullYear()}-${String(parsedFromHeader.getMonth() + 1).padStart(2, "0")}`;
      if (ISO_YM_RE.test(ym)) return ym;
    }
    const fromTargets = budgetData?.clientTargets?.fyStartYms?.[selectedFyIdx];
    return fromTargets && ISO_YM_RE.test(fromTargets) ? fromTargets : "";
  }, [budgetData?.fyStartYms, budgetData?.clientTargets?.fyStartYms, currentFy?.months, row0, fyCols, selectedFyIdx]);

  const perFyListsEnabled = Boolean(budgetData?.perFyListsEnabled);
  const activeFyLock = useMemo(
    () => (activeFyStartYm ? budgetData?.budgetLocksByFy?.[activeFyStartYm] || null : null),
    [budgetData?.budgetLocksByFy, activeFyStartYm]
  );
  const activeFySalarySync = useMemo(
    () => (activeFyStartYm ? budgetData?.salarySyncByFy?.[activeFyStartYm] || null : null),
    [budgetData?.salarySyncByFy, activeFyStartYm]
  );
  const isActiveFyLocked = Boolean(activeFyLock?.locked);
  const isActiveFySalarySynced = Boolean(activeFySalarySync?.enabled);
  const isAdmin = canManageBudget && !isActiveFyLocked;
  const canEditSalaries = isAdmin && canViewSalaries && !isActiveFySalarySynced;
  const activeMetaCols = useMemo(
    () => getBudgetFyMetaCols(selectedFyIdx, perFyListsEnabled),
    [selectedFyIdx, perFyListsEnabled]
  );
  const activeItemMetaByRow = useMemo(() => {
    if (perFyListsEnabled) {
      const byFy = budgetData?.budgetItemMetaByFyAndRow;
      if (activeFyStartYm && byFy?.[activeFyStartYm]) {
        return byFy[activeFyStartYm];
      }
      if (byFy?.[selectedFyIdx]) {
        return byFy[selectedFyIdx];
      }
    }
    return budgetData?.budgetItemMetaByRow || {};
  }, [perFyListsEnabled, activeFyStartYm, selectedFyIdx, budgetData?.budgetItemMetaByFyAndRow, budgetData?.budgetItemMetaByRow]);

  // Desired Making up CoS % for active FY (`B142` for FY1, `BP142` for FY2, `BU142` for FY3)
  const desCosColIdx = perFyListsEnabled ? activeMetaCols.equivCol : 1;
  const desCosPct = useMemo(() => {
    const fyVal = matrix[141]?.[desCosColIdx]?.v;
    const rawVal =
      fyVal !== undefined && fyVal !== null && String(fyVal).trim() !== ""
        ? fyVal
        : matrix[141]?.[1]?.v;
    return parsePct(rawVal);
  }, [matrix, desCosColIdx]);

  useEffect(() => {
    setIsEditingCosTarget(false);
    setCosTargetError("");
  }, [selectedFyIdx]);

  const payrollTaxTable = useMemo(
    () => extractPayrollTaxTable(budgetData?.payrollTaxTable ? { default: budgetData.payrollTaxTable } : null),
    [budgetData?.payrollTaxTable]
  );
  const isSalaryParityFy = useMemo(
    () =>
      isBudgetSalaryParityFy(activeFyStartYm, {
        minFyStartYm: budgetData?.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
        parityByFy: budgetData?.salaryParityByFy || null,
      }),
    [activeFyStartYm, budgetData?.salaryParityMinFyStartYm, budgetData?.salaryParityByFy]
  );
  const allSalaryIncreaseRules = useMemo(
    () => (Array.isArray(budgetData?.salaryIncreaseRules) ? budgetData.salaryIncreaseRules : []),
    [budgetData?.salaryIncreaseRules]
  );
  const salaryIncreaseRules = useMemo(
    () => filterSalaryIncreaseRulesForFy(allSalaryIncreaseRules, activeFyStartYm, perFyListsEnabled),
    [allSalaryIncreaseRules, activeFyStartYm, perFyListsEnabled]
  );
  const sourceRuleCountByFyIdx = useMemo(() => {
    return [0, 1, 2].map((idx) => {
      const fyYm =
        budgetData?.fyStartYms?.[idx] ||
        fyConfigs?.[idx]?.months?.[0]?.parsed?.isoMonth ||
        budgetData?.clientTargets?.fyStartYms?.[idx] ||
        "";
      return filterSalaryIncreaseRulesForFy(allSalaryIncreaseRules, fyYm, perFyListsEnabled).filter(
        (r) => r && r.enabled !== false
      ).length;
    });
  }, [allSalaryIncreaseRules, budgetData?.fyStartYms, budgetData?.clientTargets?.fyStartYms, fyConfigs, perFyListsEnabled]);
  const activeSalaryIncreaseRuleCount = useMemo(
    () => salaryIncreaseRules.filter((r) => r && r.enabled !== false).length,
    [salaryIncreaseRules]
  );

  // ───────────────────────────────────────────────────────────────────────────
  // INSTANT MATHEMATICAL MODEL RECALCULATION ENGINE
  // Mirrors Master Sheet & outgoingsCalc.js formulas to ensure instant updates
  // ───────────────────────────────────────────────────────────────────────────
  const computedModel = useMemo(() => {
    if (!matrix || matrix.length === 0) return null;

    const getMonthVals = (rowIdx) => {
      const r = matrix[rowIdx] || [];
      return fyCols.map((cIdx) => parseNum(r[cIdx]?.v));
    };

    const resolveFyStartYmForIdx = (fIdx, fCfg, fCols) => {
      const fromApi = budgetData?.fyStartYms?.[fIdx];
      if (fromApi && ISO_YM_RE.test(fromApi)) return fromApi;
      const parsedIso = fCfg?.months?.[0]?.parsed?.isoMonth;
      if (parsedIso && ISO_YM_RE.test(parsedIso)) return parsedIso;
      const rawHdr = String(row0[fCols?.[0]]?.v || "").trim();
      const parsedHdr = parseSheetDate(rawHdr);
      if (parsedHdr && !Number.isNaN(parsedHdr.getTime())) {
        const ym = `${parsedHdr.getFullYear()}-${String(parsedHdr.getMonth() + 1).padStart(2, "0")}`;
        if (ISO_YM_RE.test(ym)) return ym;
      }
      const fromTargets = budgetData?.clientTargets?.fyStartYms?.[fIdx];
      return fromTargets && ISO_YM_RE.test(fromTargets) ? fromTargets : "";
    };

    const resolveItemMetaForFyIdx = (fIdx, fStartYm) => {
      if (perFyListsEnabled) {
        const byFy = budgetData?.budgetItemMetaByFyAndRow;
        if (fStartYm && byFy?.[fStartYm]) return byFy[fStartYm];
        if (byFy?.[fIdx]) return byFy[fIdx];
      }
      return budgetData?.budgetItemMetaByRow || {};
    };

    const useGpMethod = budgetData?.useGpMethod !== false;
    const useGpNo = !useGpMethod;
    const normAssumedDcByFy = normalizeAssumedDirectCostsByFy(budgetData?.assumedDirectCostsByFy);
    const normCommByFy = normalizeBudgetCommissionsByFy(budgetData?.commissionsAssumptionsByFy);
    const normPlannedBonuses = normalizeBudgetPlannedBonuses(budgetData?.plannedBonuses);
    const normLocksByFy = normalizeBudgetLocksByFy(budgetData?.budgetLocksByFy);
    const activeFrozen =
      activeFyStartYm && normLocksByFy[activeFyStartYm]?.locked
        ? normLocksByFy[activeFyStartYm]?.frozenConfig || null
        : null;
    const activeAssumedDc = (activeFyStartYm && normAssumedDcByFy[activeFyStartYm]) || null;
    const activeCommCfg = (activeFyStartYm && normCommByFy[activeFyStartYm]) || null;

    // 1. Revenue / Income
    const revConf = getMonthVals(4);
    const revPipe = getMonthVals(5);
    const revNb = getMonthVals(6);
    const grossRevTotal = revConf.map((v, i) => v + revPipe[i] + revNb[i]);
    const dcConf = activeAssumedDc?.enabled
      ? revConf.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(12);
    const dcPipe = activeAssumedDc?.enabled
      ? revPipe.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(13);
    const dcNb = activeAssumedDc?.enabled
      ? revNb.map((v, i) => {
          const pct = resolveAssumedDirectCostPctForMonth(activeAssumedDc, i) || 0;
          return Math.round(Math.max(0, v) * pct * 100) / 100;
        })
      : getMonthVals(14);
    const conf = isRevMode ? revConf : revConf.map((v, i) => v - dcConf[i]);
    const pipe = isRevMode ? revPipe : revPipe.map((v, i) => v - dcPipe[i]);
    const nb = isRevMode ? revNb : revNb.map((v, i) => v - dcNb[i]);
    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);

    // 2. Direct / Pass-through Costs
    const rawDirCosts =
      dcConf.map((v, i) => v + (dcPipe[i] || 0) + (dcNb[i] || 0));
    const dirCosts =
      isRevMode && directCostsMode === "Pass-through"
        ? rawDirCosts
        : new Array(12).fill(0);
    const isContrDC = !isRevMode || directCostsMode !== "Pass-through";

    // 3. Salaries across all FYs (for continuous 36-month Employment Allowance carry-forward)
    const fyCount = Math.max(1, fyConfigs.length || 0);
    const allMonthMetas = [];
    const totalErNicByMonth = [];
    const deliveryGrossByMonth = [];
    const nonDeliveryGrossByMonth = [];
    const applyByMonth = [];

    const normBudgetEmpName = (s) => String(s || "").trim().toLowerCase().replace(/\s+/g, " ");
    const budgetNameByItemId = new Map();
    const budgetNameByFyRow = new Map();
    for (let fIdxScan = 0; fIdxScan < fyCount; fIdxScan++) {
      const sCfg = fyConfigs[fIdxScan] || {};
      const sCols =
        Array.isArray(sCfg.monthCols) && sCfg.monthCols.length === 12
          ? sCfg.monthCols
          : Array.from({ length: 12 }, (_, mIdx) => (fIdxScan === 0 ? 6 : fIdxScan === 1 ? 21 : 36) + mIdx);
      const sStartYm = resolveFyStartYmForIdx(fIdxScan, sCfg, sCols);
      const sMetaCols = getBudgetFyMetaCols(fIdxScan, perFyListsEnabled);
      const sItemMetaByRow = resolveItemMetaForFyIdx(fIdxScan, sStartYm);
      for (let rIdxScan = 57; rIdxScan <= 111; rIdxScan++) {
        const sRow = rIdxScan + 1;
        const sMeta = sItemMetaByRow[sRow] || sItemMetaByRow[String(sRow)] || null;
        const rawName = String(sMeta?.name || matrix[rIdxScan]?.[sMetaCols.nameCol]?.v || "").trim();
        const normN = normBudgetEmpName(rawName);
        if (!normN) continue;
        if (sMeta?.id) budgetNameByItemId.set(String(sMeta.id), normN);
        if (sStartYm) budgetNameByFyRow.set(`${sStartYm}::${sRow}`, normN);
        if (!budgetNameByFyRow.has(`::${sRow}`)) budgetNameByFyRow.set(`::${sRow}`, normN);
      }
    }

    const allBudgetAdjustments = Array.isArray(budgetData?.temporaryAdjustments)
      ? budgetData.temporaryAdjustments.filter((a) => a && (a.scope || "budget") === "budget" && a.enabled !== false)
      : [];
    const budAdjByItemId = new Map();
    const budAdjByFyRow = new Map();
    const budAdjByNormName = new Map();
    for (const adj of allBudgetAdjustments) {
      if (adj.budget_item_id) {
        const key = String(adj.budget_item_id);
        if (!budAdjByItemId.has(key)) budAdjByItemId.set(key, []);
        budAdjByItemId.get(key).push(adj);
      }
      const rNum = Number(adj.sheet_row_num);
      if (Number.isInteger(rNum)) {
        const fyKey = `${String(adj.fy_start_ym || "").trim()}::${rNum}`;
        if (!budAdjByFyRow.has(fyKey)) budAdjByFyRow.set(fyKey, []);
        budAdjByFyRow.get(fyKey).push(adj);
      }
      const adjNorm =
        (adj.employee_name && normBudgetEmpName(adj.employee_name)) ||
        (adj.budget_item_id && budgetNameByItemId.get(String(adj.budget_item_id))) ||
        (Number.isInteger(rNum)
          ? budgetNameByFyRow.get(`${String(adj.fy_start_ym || "").trim()}::${rNum}`) ||
            budgetNameByFyRow.get(`::${rNum}`)
          : "") ||
        "";
      if (adjNorm) {
        if (!budAdjByNormName.has(adjNorm)) budAdjByNormName.set(adjNorm, []);
        budAdjByNormName.get(adjNorm).push(adj);
      }
    }
    const serEligible = Boolean(budgetData?.statutoryRecoveryConfig?.smallEmployersReliefEligible);
    const defaultMatPolicy = budgetData?.statutoryRecoveryConfig?.defaultMaternityPolicy || null;

    const salaryDelGross = new Array(12).fill(0);
    const salaryNonDelGross = new Array(12).fill(0);
    const fyStatRecovSelected = new Array(12).fill(0);
    const salaryByRow = {};
    const breakdownSalaries = [];
    const allMonthRev10 = [];
    const allMonthRev26 = [];
    const allMonthFyStartYm = [];

    for (let fIdx = 0; fIdx < fyCount; fIdx++) {
      const fCfg = fyConfigs[fIdx] || {};
      const fCols =
        Array.isArray(fCfg.monthCols) && fCfg.monthCols.length === 12
          ? fCfg.monthCols
          : Array.from({ length: 12 }, (_, mIdx) => (fIdx === 0 ? 6 : fIdx === 1 ? 21 : 36) + mIdx);
      const fStartYm = resolveFyStartYmForIdx(fIdx, fCfg, fCols);
      const fFrozen =
        fStartYm && normLocksByFy[fStartYm]?.locked ? normLocksByFy[fStartYm]?.frozenConfig || null : null;
      const fTaxTables = fFrozen?.payrollTaxTables || budgetData?.payrollTaxTables || null;
      const fLegacyTaxTable = fTaxTables ? extractPayrollTaxTable(fTaxTables) : payrollTaxTable;
      const fSerEligible =
        typeof fFrozen?.smallEmployersReliefEligible === "boolean"
          ? fFrozen.smallEmployersReliefEligible
          : serEligible;
      const fDefaultMatPolicy = fFrozen?.defaultMaternityPolicy || defaultMatPolicy;
      const fParity = isBudgetSalaryParityFy(fStartYm, {
        minFyStartYm: budgetData?.salaryParityMinFyStartYm || DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
        parityByFy: budgetData?.salaryParityByFy || null,
      });
      const fMetaCols = getBudgetFyMetaCols(fIdx, perFyListsEnabled);
      const fItemMetaByRow = resolveItemMetaForFyIdx(fIdx, fStartYm);
      const fRules = filterSalaryIncreaseRulesForFy(allSalaryIncreaseRules, fStartYm, perFyListsEnabled);
      const fAssumedDc = (fStartYm && normAssumedDcByFy[fStartYm]) || null;
      const fMonthMetas = fCols.map((cIdx, mIdx) => {
        const hdr = row0[cIdx]?.v ?? fCfg?.months?.[mIdx]?.parsed ?? "";
        const mStart = parseBudgetDateToSerial(hdr);
        let mMeta = mStart ? buildMonthMetaFromSerial(mStart) : null;
        if (!mMeta && fStartYm && ISO_YM_RE.test(fStartYm)) {
          const [sy, sm] = fStartYm.split("-").map(Number);
          const d = new Date(Date.UTC(sy, sm - 1 + mIdx, 1));
          const ym = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
          mMeta = buildMonthMetaFromYm(ym);
        }
        return {
          startSerial: mMeta?.startSerial ?? mStart ?? null,
          endSerial: mMeta?.endSerial ?? null,
          daysInMonth: mMeta?.daysInMonth ?? 30,
          month1: mMeta?.month1 ?? ((mIdx % 12) + 1),
          ym: mMeta?.ym ?? "",
          ukTaxYearCode: mMeta?.ukTaxYearCode ?? "",
        };
      });
      for (let mIdx = 0; mIdx < 12; mIdx++) {
        const fcIdx = fCols[mIdx];
        const fR5 = parseNum(matrix[4]?.[fcIdx]?.v);
        const fR6 = parseNum(matrix[5]?.[fcIdx]?.v);
        const fR7 = parseNum(matrix[6]?.[fcIdx]?.v);
        const fR10 = fR5 + fR6 + fR7;
        let fR26 = fR10;
        if (!isRevMode) {
          let fD13 = parseNum(matrix[12]?.[fcIdx]?.v);
          let fD14 = parseNum(matrix[13]?.[fcIdx]?.v);
          let fD15 = parseNum(matrix[14]?.[fcIdx]?.v);
          if (fAssumedDc?.enabled) {
            const p = resolveAssumedDirectCostPctForMonth(fAssumedDc, mIdx) || 0;
            fD13 = Math.round(Math.max(0, fR5) * p * 100) / 100;
            fD14 = Math.round(Math.max(0, fR6) * p * 100) / 100;
            fD15 = Math.round(Math.max(0, fR7) * p * 100) / 100;
          }
          fR26 = (fR5 - fD13) + (fR6 - fD14) + (fR7 - fD15);
        }
        allMonthRev10.push(fR10);
        allMonthRev26.push(fR26);
        allMonthFyStartYm.push(fStartYm);
      }

      const fyErNic = new Array(12).fill(0);
      const fyDelGross = new Array(12).fill(0);
      const fyNonDelGross = new Array(12).fill(0);

      for (let rIdx = 57; rIdx <= 111; rIdx++) {
        const sheetRow = rIdx + 1;
        const row = matrix[rIdx];
        if (!row) continue;
        const meta = fItemMetaByRow[sheetRow] || fItemMetaByRow[String(sheetRow)] || null;
        const rawEquiv = parseNum(row[fMetaCols.equivCol]?.v);
        const salFields = resolveBudgetSalaryFields({
          equivSalary: rawEquiv,
          fteSalary: meta?.fteSalary,
          fte: meta?.fte,
          pensionOptIn: meta?.pensionOptIn,
        });
        const startStr = row[fMetaCols.startCol]?.v;
        const endStr = row[fMetaCols.endCol]?.v;
        const delPct = parsePct(row[fMetaCols.delCol]?.v);
        const staticSet = new Set(Array.isArray(meta?.staticMonthCols) ? meta.staticMonthCols : []);
        const directAdj = [
          ...((meta?.id && budAdjByItemId.get(String(meta.id))) || []),
          ...(budAdjByFyRow.get(`${fStartYm}::${sheetRow}`) || []),
          ...(budAdjByFyRow.get(`::${sheetRow}`) || []),
        ];
        const seenAdjIds = new Set();
        const seenDirectSigs = new Set();
        const itemAdjustments = [];
        for (const da of directAdj) {
          const idKey = da?.id ? String(da.id) : null;
          if (idKey && seenAdjIds.has(idKey)) continue;
          if (idKey) seenAdjIds.add(idKey);
          seenDirectSigs.add(
            `${String(da?.adjustment_type || "")}::${String(da?.start_date || "")}::${String(da?.end_date || "")}`
          );
          itemAdjustments.push(da);
        }
        const rowEmpNorm = normBudgetEmpName(meta?.name || row[fMetaCols.nameCol]?.v || "");
        if (rowEmpNorm && budAdjByNormName.has(rowEmpNorm)) {
          for (const ca of budAdjByNormName.get(rowEmpNorm)) {
            const idKey = ca?.id ? String(ca.id) : null;
            if (idKey && seenAdjIds.has(idKey)) continue;
            const adjFy = String(ca?.fy_start_ym || "").trim();
            if (adjFy && fStartYm && adjFy === fStartYm) continue;
            const sig = `${String(ca?.adjustment_type || "")}::${String(ca?.start_date || "")}::${String(ca?.end_date || "")}`;
            if (seenDirectSigs.has(sig)) continue;
            if (idKey) seenAdjIds.add(idKey);
            itemAdjustments.push(ca);
          }
        }

        let costPm = 0;
        if (fParity) {
          const m0TaxTbl = resolvePayrollTaxTableForMonth(
            fTaxTables || fLegacyTaxTable,
            fMonthMetas[0]?.ukTaxYearCode
          );
          const baseMonthly = (salFields.fteSalary * salFields.fte) / 12;
          costPm =
            baseMonthly !== 0
              ? computeEmployerPayrollComponents(baseMonthly, { hasPension: salFields.hasPension }, m0TaxTbl).totalCost
              : parseNum(row[fMetaCols.costCol]?.v);
        } else {
          costPm =
            salFields.equivSalary !== 0
              ? computeEmployerMonthlyCost(salFields.equivSalary, fLegacyTaxTable)
              : parseNum(row[fMetaCols.costCol]?.v);
        }

        let rowTotal = 0;
        const rowMonths = fCols.map((cIdx, mIdx) => {
          const isStaticOverride = staticSet.has(cIdx);
          const mMeta = fMonthMetas[mIdx];
          const mTaxTbl = resolvePayrollTaxTableForMonth(
            fTaxTables || fLegacyTaxTable,
            mMeta?.ukTaxYearCode
          );
          const { bonusGross: empBonusGross, matchedBonuses: empMatchedBonuses } =
            resolvePlannedBonusesForEmployeeMonth({
              bonuses: normPlannedBonuses,
              fyStartYm: fStartYm,
              monthYm: mMeta?.ym || "",
              budgetItemId: meta?.id || null,
              sheetRow,
              employeeName: row[fMetaCols.nameCol]?.v || meta?.name || "",
            });
          const calc = computeSalaryRowMonthValue({
            baseEquivSalary: salFields.equivSalary,
            fteSalary: salFields.fteSalary,
            fte: salFields.fte,
            hasPension: salFields.hasPension,
            startDate: startStr,
            endDate: endStr,
            monthStartSerial: mMeta?.startSerial,
            monthEndSerial: mMeta?.endSerial,
            daysInMonth: mMeta?.daysInMonth,
            ukTaxYearCode: mMeta?.ukTaxYearCode,
            monthYm: mMeta?.ym || "",
            taxTable: fParity ? mTaxTbl : fLegacyTaxTable,
            payrollTaxTables: fTaxTables,
            isParityMode: fParity,
            employeeId: meta?.id || null,
            sheetRow,
            rules: fRules,
            adjustments: itemAdjustments,
            smallEmployersReliefEligible: fSerEligible,
            defaultMaternityPolicy: fDefaultMatPolicy,
            plannedBonusGross: empBonusGross,
            matchedBonuses: empMatchedBonuses,
            staticOverrideValue: isStaticOverride ? parseNum(row[cIdx]?.v) : null,
            isStaticOverride,
          });
          rowTotal += calc.value;
          fyDelGross[mIdx] += calc.value * delPct;
          fyNonDelGross[mIdx] += calc.value * (1 - delPct);
          if (fIdx === selectedFyIdx && Number(calc.statutoryRecovery) > 0) {
            fyStatRecovSelected[mIdx] += Number(calc.statutoryRecovery) || 0;
          }
          if ((fParity || calc.hasTemporaryAdjustment) && !isStaticOverride && Number.isFinite(calc.erNic)) {
            fyErNic[mIdx] += calc.erNic;
          } else if (Math.abs(calc.value) > 0.0001) {
            fyErNic[mIdx] += decomposeEmployerCostOverride(
              calc.value,
              { hasPension: salFields.hasPension },
              mTaxTbl
            ).erNic;
          }
          return calc;
        });

        if (fIdx === selectedFyIdx) {
          const monthValues = rowMonths.map((c) => Math.round((Number(c.value) || 0) * 100) / 100);
          if (monthValues.some((v) => Math.abs(v) >= 0.005)) {
            breakdownSalaries.push({
              name: String(row[fMetaCols.nameCol]?.v || "").trim() || "Unnamed employee",
              delPct,
              months: monthValues,
            });
          }
          salaryByRow[sheetRow] = {
            costPm,
            months: rowMonths,
            total: rowTotal,
          };
        }
      }

      if (fIdx === selectedFyIdx) {
        for (let mIdx = 0; mIdx < 12; mIdx++) {
          salaryDelGross[mIdx] = fyDelGross[mIdx];
          salaryNonDelGross[mIdx] = fyNonDelGross[mIdx];
        }
      }

      for (let mIdx = 0; mIdx < 12; mIdx++) {
        allMonthMetas.push(fMonthMetas[mIdx]);
        totalErNicByMonth.push(fyErNic[mIdx]);
        deliveryGrossByMonth.push(fyDelGross[mIdx]);
        nonDeliveryGrossByMonth.push(fyNonDelGross[mIdx]);
        applyByMonth.push(fParity);
      }
    }

    const eaConfig = budgetData?.employmentAllowanceConfig || null;
    const eaEligible = Boolean(eaConfig?.eligible ?? eaConfig?.eaEligible);
    const eaAmount = Number(eaConfig?.amount ?? eaConfig?.eaAmount) || 0;
    const eaOpeningBalance = eaConfig?.openingBalance ?? eaConfig?.eaOpeningBalance ?? null;
    const eaSchedule = [];
    const commSchedule = [];
    let prevEaRemaining = 0;
    for (let mGlobal = 0; mGlobal < allMonthMetas.length; mGlobal++) {
      const mInfo = allMonthMetas[mGlobal] || {};
      const mFyYm = allMonthFyStartYm[mGlobal] || "";
      const mFrozen = mFyYm && normLocksByFy[mFyYm]?.locked ? normLocksByFy[mFyYm]?.frozenConfig || null : null;
      const mEaEligible = typeof mFrozen?.eaEligible === "boolean" ? mFrozen.eaEligible : eaEligible;
      const mEaAmount = Number.isFinite(Number(mFrozen?.eaAmount)) ? Number(mFrozen.eaAmount) : eaAmount;
      const mEaOpening =
        mFrozen && Object.prototype.hasOwnProperty.call(mFrozen, "eaOpeningBalance")
          ? mFrozen.eaOpeningBalance
          : eaOpeningBalance;
      const eaStep = stepEmploymentAllowanceMonth({
        mIndex: mGlobal,
        month1: mInfo.month1,
        ukTaxYearCode: mInfo.ukTaxYearCode,
        totalErNic: totalErNicByMonth[mGlobal] || 0,
        deliveryGross: deliveryGrossByMonth[mGlobal] || 0,
        nonDeliveryGross: nonDeliveryGrossByMonth[mGlobal] || 0,
        prevEaRemaining,
        eaEligible: mEaEligible,
        eaAmount: mEaAmount,
        eaOpeningBalance: mEaOpening,
        applyToTotals: Boolean(applyByMonth[mGlobal]),
      });
      const commTaxTbl = resolvePayrollTaxTableForMonth(
        mFrozen?.payrollTaxTables || budgetData?.payrollTaxTables || payrollTaxTable,
        mInfo.ukTaxYearCode
      );
      const commStep = computeBudgetCommissionMonth({
        fyConfig: (mFyYm && normCommByFy[mFyYm]) || null,
        mIdxInFy: mGlobal % 12,
        r10Revenue: allMonthRev10[mGlobal] || 0,
        r26Income: allMonthRev26[mGlobal] || 0,
        isIncomeMode: !isRevMode,
        taxTable: commTaxTbl,
        eaAvailableAfterStaff: eaStep.eaRemaining,
        eaEligible: mEaEligible,
        applyEa: Boolean(applyByMonth[mGlobal]),
      });
      prevEaRemaining = commStep.eaRemainingAfterComm;
      eaSchedule.push({ monthIndex: mGlobal, ym: mInfo.ym || "", ...eaStep });
      commSchedule.push(commStep);
    }
    const activeEaOffset = selectedFyIdx * 12;
    const activeEaSteps = eaSchedule.slice(activeEaOffset, activeEaOffset + 12);
    const activeCommSteps = commSchedule.slice(activeEaOffset, activeEaOffset + 12);
    const salaryDel = salaryDelGross.map((v, mIdx) => activeEaSteps[mIdx]?.netDelivery ?? v);
    const salaryNonDel = salaryNonDelGross.map((v, mIdx) => activeEaSteps[mIdx]?.netNonDelivery ?? v);
    const eaDelArr = activeEaSteps.map((s) => Number(s?.eaDel) || 0);
    const eaNonDelArr = activeEaSteps.map((s) => Number(s?.eaNonDel) || 0);
    const eaClaimedArr = activeEaSteps.map((s) => Number(s?.eaClaimed) || 0);

    // Dividends (Row 119 -> matrix[118])
    const divRow = matrix[118] || [];
    const divDelPct = Number.isFinite(Number(activeFrozen?.dividendDeliveryPct))
      ? Math.max(0, Math.min(1, Number(activeFrozen.dividendDeliveryPct)))
      : parsePct(divRow[4]?.v);
    const divVals = getMonthVals(118);
    const divDel = divVals.map((v) => v * divDelPct);
    const divNonDel = divVals.map((v) => v * (1 - divDelPct));

    // 4. Contractors (Rows 126 to 141 + Row 143)
    const contractorSum = new Array(12).fill(0);
    const contractorDel = new Array(12).fill(0);
    const contractorNonDel = new Array(12).fill(0);
    const breakdownContractors = [];
    for (let rIdx = 125; rIdx <= 140; rIdx++) {
      const row = matrix[rIdx];
      if (!row) continue;
      const delPct = parsePct(row[activeMetaCols.delCol]?.v);
      const vals = getMonthVals(rIdx);
      if (vals.some((v) => Math.abs(v) >= 0.005)) {
        breakdownContractors.push({
          name: String(row[activeMetaCols.nameCol]?.v || "").trim() || "Unnamed contractor",
          delPct,
          months: vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
        });
      }
      vals.forEach((v, mIdx) => {
        contractorSum[mIdx] += v;
        contractorDel[mIdx] += v * delPct;
        contractorNonDel[mIdx] += v * (1 - delPct);
      });
    }
    const r143Row = matrix[142];
    const r143DelPct = r143Row ? parsePct(r143Row[4]?.v || "100%") : 1;
    const r143Vals = r143Row ? getMonthVals(142) : new Array(12).fill(0);
    if (r143Vals.some((v) => Math.abs(v) >= 0.005)) {
      breakdownContractors.push({
        name: String(r143Row?.[0]?.v || "").trim() || "Unnamed contractor",
        delPct: r143DelPct,
        months: r143Vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
      });
    }
    const del142 = Number.isFinite(Number(activeFrozen?.makingUpCosDeliveryPct))
      ? Math.max(0, Math.min(1, Number(activeFrozen.makingUpCosDeliveryPct)))
      : (matrix[141]?.[4]?.v ? parsePct(matrix[141][4].v) : 1);

    // 5. Other Expenses (Rows 149 to 251 -> matrix[148] to matrix[250]) + Budget Commissions Option A
    const expDel = new Array(12).fill(0);
    const expNonDel = new Array(12).fill(0);
    const breakdownExpenses = [];
    for (let rIdx = 148; rIdx <= 250; rIdx++) {
      const row = matrix[rIdx];
      if (!row) continue;
      const expName = String(row[activeMetaCols.nameCol]?.v || "").trim();
      if (isSystemBudgetCommissionExpenseItem({ name: expName })) continue;
      const delPct = parsePct(row[activeMetaCols.delCol]?.v);
      const vals = getMonthVals(rIdx);
      if (vals.some((v) => Math.abs(v) >= 0.005)) {
        breakdownExpenses.push({
          name: expName || "Unnamed expense",
          delPct,
          months: vals.map((v) => Math.round((Number(v) || 0) * 100) / 100),
        });
      }
      vals.forEach((v, mIdx) => {
        expDel[mIdx] += v * delPct;
        expNonDel[mIdx] += v * (1 - delPct);
      });
    }
    const commDelMonths = activeCommSteps.map((c) => Number(c?.expDel) || 0);
    const commNonDelMonths = activeCommSteps.map((c) => Number(c?.expNonDel) || 0);
    const commTotalMonths = activeCommSteps.map((c) => Number(c?.totalExpense) || 0);
    const commEmpMonths = activeCommSteps.map((c) => Number(c?.empNetCost) || 0);
    const commExtMonths = activeCommSteps.map((c) => Number(c?.extCommission) || 0);
    for (let mIdx = 0; mIdx < 12; mIdx++) {
      expDel[mIdx] += commDelMonths[mIdx];
      expNonDel[mIdx] += commNonDelMonths[mIdx];
    }
    if (commEmpMonths.some((v) => Math.abs(v) >= 0.005)) {
      breakdownExpenses.push({
        name: "Assumed commissions (employees)",
        delPct: 1,
        months: commEmpMonths.map((v) => Math.round(v * 100) / 100),
        del: commEmpMonths.map((v, idx) => {
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          return Math.round(v * df * 100) / 100;
        }),
        nonDel: commEmpMonths.map((v, idx) => {
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const dAmt = Math.round(v * df * 100) / 100;
          return Math.round((v - dAmt) * 100) / 100;
        }),
      });
    }
    if (commExtMonths.some((v) => Math.abs(v) >= 0.005)) {
      breakdownExpenses.push({
        name: "Assumed commissions (external)",
        delPct: 1,
        months: commExtMonths.map((v) => Math.round(v * 100) / 100),
        del: commExtMonths.map((_, idx) => {
          const empTot = commEmpMonths[idx] || 0;
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const empDel = Math.round(empTot * df * 100) / 100;
          return Math.round((commDelMonths[idx] - empDel) * 100) / 100;
        }),
        nonDel: commExtMonths.map((_, idx) => {
          const empTot = commEmpMonths[idx] || 0;
          const tot = commDelMonths[idx] + commNonDelMonths[idx];
          const df = tot > 0 ? commDelMonths[idx] / tot : 1;
          const empNonDel = Math.round((empTot - Math.round(empTot * df * 100) / 100) * 100) / 100;
          return Math.round((commNonDelMonths[idx] - empNonDel) * 100) / 100;
        }),
      });
    }

    // 6. Making up CoS (Row 142 -> matrix[141]) & Summary Rollups (matching outgoingsCalc.js verbatim)
    const profitSharePct = Number.isFinite(Number(activeFrozen?.profitSharePct))
      ? Number(activeFrozen.profitSharePct)
      : (Number(budgetData?.profitSharePct) || 0);
    const profitShareNone =
      typeof activeFrozen?.profitShareNone === "boolean"
        ? activeFrozen.profitShareNone
        : (budgetData?.profitShareNone !== false);
    const activeMakingUpCosPct = Number.isFinite(Number(activeFrozen?.makingUpCosPct))
      ? Number(activeFrozen.makingUpCosPct)
      : desCosPct;
    const makingUpCosVals = new Array(12).fill(0);
    const staffDel = new Array(12).fill(0);
    const staffNonDel = new Array(12).fill(0);
    const expDelEffective = new Array(12).fill(0);
    const expNonDelEffective = new Array(12).fill(0);
    const profitShareDel = new Array(12).fill(0);
    const profitShareNonDel = new Array(12).fill(0);
    const profitShareTotalArr = new Array(12).fill(0);

    for (let m = 0; m < 12; m++) {
      const r252 = useGpNo ? expDel[m] + expNonDel[m] : expDel[m];
      const r253 = useGpNo ? 0 : expNonDel[m];
      const r30 = useGpNo ? 0 : (!isRevMode || isContrDC ? r252 : rawDirCosts[m]);
      const r31 = useGpNo ? 0 : (!isRevMode || isContrDC ? 0 : r252);
      const r41 = useGpNo
        ? (!isRevMode || isContrDC ? r252 + r253 : r252 + r253 + rawDirCosts[m])
        : r253;

      const solved = solveMakingUpCosMonth({
        totalRev10: grossRevTotal[m],
        totalRev26: totalRev[m],
        r18: rawDirCosts[m] || 0,
        r30,
        r31,
        r41,
        r113: salaryDel[m],
        r114: salaryNonDel[m],
        r119: divVals[m] || 0,
        r121: divDel[m] || 0,
        c126Sum: contractorSum[m],
        c126Del: contractorDel[m],
        c126NonDel: contractorNonDel[m],
        r143Val: r143Vals[m] || 0,
        b142: activeMakingUpCosPct,
        del142,
        del143: r143DelPct,
        isIncome: !isRevMode,
        isContrDC,
        profitSharePct,
        profitShareNone,
      });

      makingUpCosVals[m] = solved.r142;
      profitShareDel[m] = solved.r259;
      profitShareNonDel[m] = solved.r260;
      profitShareTotalArr[m] = solved.r258;

      if (useGpNo) {
        staffDel[m] = 0;
        staffNonDel[m] =
          salaryDel[m] +
          salaryNonDel[m] +
          divDel[m] +
          divNonDel[m] +
          solved.r144 +
          solved.r145 +
          solved.r259 +
          solved.r260;
        expDelEffective[m] = 0;
        expNonDelEffective[m] = r41;
      } else {
        staffDel[m] =
          salaryDel[m] +
          divDel[m] +
          solved.r144 +
          solved.r259 +
          (isRevMode && isContrDC ? rawDirCosts[m] : 0);
        staffNonDel[m] =
          salaryNonDel[m] +
          divNonDel[m] +
          solved.r145 +
          solved.r260;
        expDelEffective[m] = expDel[m];
        expNonDelEffective[m] = expNonDel[m];
      }
    }

    // Total Costs of Sale
    const totalCoS = useGpNo
      ? new Array(12).fill(0)
      : isRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDelEffective[i])
        : staffDel.map((v, i) => v + expDelEffective[i]);

    // Gross Profit & Margin
    const gp = useGpNo ? new Array(12).fill(0) : totalRev.map((v, i) => v - totalCoS[i]);
    const gpMargin = gp.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    // Total Overheads / Total Outgoings & Ratio
    const totalOverheads = staffNonDel.map((v, i) => v + expNonDelEffective[i]);
    const overheadsPct = totalOverheads.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    // Operating Profit & Margin
    const opProfit = useGpNo ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]);
    const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));

    const staffToIncPct = totalRev.map((v, i) =>
      totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0
    );

    const sumArr = (arr) => arr.reduce((acc, n) => acc + (n || 0), 0);
    const withTotal = (arr) => [...arr, sumArr(arr)];

    const confWithTot = withTotal(conf);
    const pipeWithTot = withTotal(pipe);
    const nbWithTot = withTotal(nb);
    const revConfWithTot = withTotal(revConf);
    const dcConfWithTot = withTotal(dcConf);
    const totalRevWithTot = withTotal(totalRev);

    const staffDelWithTot = withTotal(staffDel);
    const dirCostsWithTot = withTotal(dirCosts);
    const expDelWithTot = withTotal(expDelEffective);
    const totalCoSWithTot = withTotal(totalCoS);

    const totRevVal = totalRevWithTot[12];
    const gpTot = totalRevWithTot[12] - totalCoSWithTot[12];
    const gpWithTot = [...gp, gpTot];
    const gpMarginWithTot = [...gpMargin, totRevVal ? gpTot / totRevVal : 0];

    const staffNonDelWithTot = withTotal(staffNonDel);
    const expNonDelWithTot = withTotal(expNonDelEffective);
    const totalOverheadsWithTot = withTotal(totalOverheads);
    const totOverheadsVal = totalOverheadsWithTot[12];
    const overheadsPctWithTot = [...overheadsPct, totRevVal ? totOverheadsVal / totRevVal : 0];

    const opProfitTot = useGpNo ? totRevVal - totOverheadsVal : gpTot - totOverheadsVal;
    const opProfitWithTot = [...opProfit, opProfitTot];
    const opProfitPctWithTot = [...opProfitPct, totRevVal ? opProfitTot / totRevVal : 0];
    const staffToIncWithTot = [
      ...staffToIncPct,
      totRevVal ? (staffDelWithTot[12] + staffNonDelWithTot[12]) / totRevVal : 0,
    ];

    const round2_ = (v) => Math.round((Number(v) || 0) * 100) / 100;
    const hasAnyNonZero_ = (arr) => Array.isArray(arr) && arr.some((v) => Math.abs(Number(v) || 0) >= 0.005);
    const breakdownDirectCosts = [];
    if (isRevMode && (isContrDC || useGpNo)) {
      if (hasAnyNonZero_(dcConf)) {
        breakdownDirectCosts.push({
          name: "Confirmed direct costs",
          detail: "Direct costs on confirmed revenue",
          months: dcConf.map(round2_),
        });
      }
      if (hasAnyNonZero_(dcPipe)) {
        breakdownDirectCosts.push({
          name: "Pipeline direct costs",
          detail: "Direct costs on pipeline",
          months: dcPipe.map(round2_),
        });
      }
      if (hasAnyNonZero_(dcNb)) {
        breakdownDirectCosts.push({
          name: "New business to find direct costs",
          detail: "Direct costs on new business to find",
          months: dcNb.map(round2_),
        });
      }
    }

    const breakdown = {
      useGpMethod,
      isIncomeMode: !isRevMode,
      directCostsMode,
      salaries: breakdownSalaries,
      employmentAllowance: hasAnyNonZero_(eaClaimedArr)
        ? {
            name: "Employment Allowance",
            del: eaDelArr.map(round2_),
            nonDel: eaNonDelArr.map(round2_),
            months: eaClaimedArr.map(round2_),
          }
        : null,
      dividends: hasAnyNonZero_(divVals)
        ? { name: "Dividends as salary", delPct: divDelPct, months: divVals.map(round2_) }
        : null,
      contractors: breakdownContractors,
      directCosts: breakdownDirectCosts,
      makingUpCos: hasAnyNonZero_(makingUpCosVals)
        ? { delPct: del142, months: makingUpCosVals.map(round2_) }
        : null,
      profitShare:
        hasAnyNonZero_(profitShareDel) || hasAnyNonZero_(profitShareNonDel)
          ? { del: profitShareDel.map(round2_), nonDel: profitShareNonDel.map(round2_) }
          : null,
      expenses: breakdownExpenses,
    };

    const commSummary = activeCommCfg?.enabled
      ? {
          baseCommission: round2_(sumArr(activeCommSteps.map((c) => c?.baseCommission || 0))),
          netEmployerOnCosts: round2_(
            sumArr(
              activeCommSteps.map(
                (c) => (Number(c?.empErNic) || 0) + (Number(c?.empErPension) || 0) - (Number(c?.empEaUsed) || 0)
              )
            )
          ),
          totalExpense: round2_(sumArr(commTotalMonths)),
        }
      : null;

    const normNonOpMap = normalizeBudgetNonOperatingByFy(budgetData?.nonOperatingByFy);
    const activeNonOp = activeFyStartYm ? normNonOpMap[activeFyStartYm] || null : null;
    const effectiveCorpTaxConfig =
      activeFrozen?.corpTaxFyConfig && activeFyStartYm
        ? {
            ...(budgetData?.corpTaxConfig || {}),
            byFy: {
              ...((budgetData?.corpTaxConfig && budgetData.corpTaxConfig.byFy) || {}),
              [activeFyStartYm]: activeFrozen.corpTaxFyConfig,
            },
          }
        : budgetData?.corpTaxConfig || null;
    const rawBelowOpProfit = computeFyBelowOperatingProfit({
      fyStartYm: activeFyStartYm,
      fyEndYm: fyConfigs?.[selectedFyIdx]?.months?.[11]?.parsed?.isoMonth || "",
      fyId: `fy${selectedFyIdx + 1}`,
      isBudget: true,
      revenueMonths: totalRev,
      operatingProfitMonths: opProfit,
      dividendsAsSalaryMonths: divVals,
      nonOpIncomeMonths: activeNonOp?.enabled ? activeNonOp.nonOpIncomeMonths : [],
      nonOpExpenseMonths: activeNonOp?.enabled ? activeNonOp.nonOpExpenseMonths : [],
      monthStatuses: new Array(12).fill("Budget"),
      corpTaxConfig: effectiveCorpTaxConfig,
    });
    const belowOperatingProfit = canViewSalaries
      ? rawBelowOpProfit
      : redactBelowOperatingProfitForRestrictedUser(rawBelowOpProfit);

    return {
      useGpMethod,
      conf: confWithTot,
      pipe: pipeWithTot,
      nb: nbWithTot,
      revConf: revConfWithTot,
      dcConf: dcConfWithTot,
      assumedDcActive: Boolean(activeAssumedDc?.enabled),
      assumedDcTotal: round2_(sumArr(rawDirCosts)),
      commSummary,
      commDelMonths,
      commNonDelMonths,
      commTotalMonths,
      totalRev: totalRevWithTot,
      staffDel: staffDelWithTot,
      dirCosts: dirCostsWithTot,
      expDel: expDelWithTot,
      totalCoS: totalCoSWithTot,
      gp: gpWithTot,
      gpMargin: gpMarginWithTot,
      staffNonDel: staffNonDelWithTot,
      expNonDel: expNonDelWithTot,
      totalOverheads: totalOverheadsWithTot,
      overheadsPct: overheadsPctWithTot,
      opProfit: opProfitWithTot,
      opProfitPct: opProfitPctWithTot,
      staffToIncPct: staffToIncWithTot,
      makingUpCosVals: withTotal(makingUpCosVals),
      profitShareTotal: round2_(sumArr(profitShareTotalArr)),
      salaryByRow,
      salaryDelTotal: sumArr(salaryDel),
      salaryNonDelTotal: sumArr(salaryNonDel),
      eaSteps: activeEaSteps,
      eaClaimedByMonth: eaClaimedArr,
      eaTotal: sumArr(eaClaimedArr),
      statRecovByMonth: fyStatRecovSelected,
      statRecovTotal: sumArr(fyStatRecovSelected),
      expDelTotal: sumArr(expDelEffective),
      expNonDelTotal: sumArr(expNonDelEffective),
      belowOperatingProfit,
      breakdown,
    };
  }, [
    matrix,
    fyCols,
    fyConfigs,
    selectedFyIdx,
    activeFyStartYm,
    isRevMode,
    directCostsMode,
    desCosPct,
    row0,
    payrollTaxTable,
    budgetData?.payrollTaxTables,
    budgetData?.employmentAllowanceConfig,
    budgetData?.useGpMethod,
    budgetData?.assumedDirectCostsByFy,
    budgetData?.commissionsAssumptionsByFy,
    budgetData?.plannedBonuses,
    budgetData?.nonOperatingByFy,
    budgetData?.budgetLocksByFy,
    budgetData?.corpTaxConfig,
    budgetData?.fyStartYms,
    budgetData?.clientTargets?.fyStartYms,
    budgetData?.salaryParityMinFyStartYm,
    budgetData?.salaryParityByFy,
    budgetData?.budgetItemMetaByRow,
    budgetData?.budgetItemMetaByFyAndRow,
    budgetData?.temporaryAdjustments,
    budgetData?.statutoryRecoveryConfig,
    perFyListsEnabled,
    allSalaryIncreaseRules,
    activeMetaCols.nameCol,
    activeMetaCols.delCol,
    budgetData?.profitSharePct,
    budgetData?.profitShareNone,
    canViewSalaries,
  ]);

  // Construct Top Table Rows (unified across editable Budget & read-only Budget overview)
  const portalRawVals = useMemo(() => (Array.isArray(data?.rawVals) ? data.rawVals : []), [data?.rawVals]);
  const portalMathVals = useMemo(
    () => (Array.isArray(data?.mathVals) ? data.mathVals : portalRawVals),
    [data?.mathVals, portalRawVals]
  );
  const hasTypedPortalBudget = useMemo(
    () => Boolean(Array.isArray(data?.years) && data.years.some((y) => Array.isArray(y?.rows) && y.rows.length > 0)),
    [data?.years]
  );
  const effectiveIsRevMode = useMemo(() => {
    if (canManageBudget && budgetData) return isRevMode;
    if (keyData?.outgoingsMeta?.mode) {
      return !String(keyData.outgoingsMeta.mode).toLowerCase().includes("income");
    }
    const allLabels = (allFYData?.years?.[0]?.rows || []).map((r) => String(r.label || "").toLowerCase());
    return !allLabels.some((l) => l.includes("confirmed income") || l.includes("total income"));
  }, [canManageBudget, budgetData, isRevMode, keyData?.outgoingsMeta?.mode, allFYData?.years]);

  const effectiveDirectCostsMode = useMemo(() => {
    if (canManageBudget && budgetData) return directCostsMode;
    if (!effectiveIsRevMode) return "Pass-through";
    const m =
      data?.directCostsMode ||
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.directCostsMode ||
      allFYData?.directCostsMode ||
      "Contractors";
    return String(m).trim() === "Pass-through" ? "Pass-through" : "Contractors";
  }, [canManageBudget, budgetData, directCostsMode, effectiveIsRevMode, data?.directCostsMode, keyData, allFYData?.directCostsMode]);

  const portalFyLabels = useMemo(() => {
    const cnt = Math.max(1, data?.years?.length || 3);
    const out = [];
    for (let idx = 0; idx < cnt; idx++) {
      const curYearObj = data?.years?.[idx];
      const hm = curYearObj?.headerMonths || allFYData?.years?.[idx + 1]?.headerMonths;
      const rawCandidate =
        curYearObj?.fyLabel ||
        (curYearObj?.fyTotalLabel ? curYearObj.fyTotalLabel.replace(/\s*total/i, "").trim() : "") ||
        allFYData?.years?.[idx + 1]?.fyLabel ||
        allFYData?.years?.[idx]?.fyLabel ||
        keyData?.outgoings?.fyLabels?.[idx + 1] ||
        "";
      out.push(
        resolveCalendarFyLabel({
          rawHeader: rawCandidate,
          months: hm,
          fallback: `FY${26 + idx}`,
        })
      );
    }
    return out;
  }, [data?.years, allFYData?.years, keyData?.outgoings?.fyLabels]);

  const pmaFyLabels = useMemo(
    () => (fyConfigs || []).map((fy, idx) => formatCleanFyLabel(fy?.label, `FY${idx + 1}`)),
    [fyConfigs]
  );
  const urlFyLabels = canManageBudget ? pmaFyLabels : portalFyLabels;
  const effectiveMaxFyIdx = canManageBudget
    ? maxFyIdx
    : Math.max(0, (data?.years?.length || 1) - 1);
  const effectiveFyLabel = canManageBudget
    ? activeFyLabel
    : portalFyLabels[effectiveFyIdx] || `FY${effectiveFyIdx + 1}`;
  const effectiveMonthHeaders = useMemo(() => {
    if (canManageBudget && budgetData) return monthHeaders;
    const yearMonthOffset = 6 + effectiveFyIdx * 15;
    const out = [];
    for (let m = 0; m < 12; m++) {
      const rawH =
        data?.years?.[effectiveFyIdx]?.headerMonths?.[m] ||
        allFYData?.years?.[effectiveFyIdx + 1]?.headerMonths?.[m] ||
        portalRawVals[0]?.[yearMonthOffset + m];
      out.push(rawH || `M${m + 1}`);
    }
    return out;
  }, [canManageBudget, budgetData, monthHeaders, data?.years, allFYData?.years, portalRawVals, effectiveFyIdx]);

  // Portal URL ?fy= sync (for both read-only client users and staff viewing in Pulse)
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const urlDataReady = canManageBudget
    ? Boolean(isPortal && syncUrl && !loading && fyConfigs.length > 0)
    : Boolean(isPortal && syncUrl && !portalIsLoading && data && data.hasBudget !== false && (data?.years?.length > 0 || allFYData?.years?.length > 0));

  useEffect(() => {
    if (!urlDataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    if (rawFy) {
      const idx = findFyIndexByParam(urlFyLabels, rawFy);
      if (idx >= 0) {
        if (canManageBudget) setSelectedFyIdx(idx);
        else setPortalUserYearIdx(idx);
      }
    } else if (popstateTick > 0 && !canManageBudget) {
      setPortalUserYearIdx(null);
    }
    setUrlHydratedKey(hydrateKey);
  }, [urlDataReady, urlHydratedKey, hydrateKey, popstateTick, urlFyLabels, canManageBudget]);

  useEffect(() => {
    if (!urlDataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("viewBudget", {
      fy: formatFyParam(effectiveFyLabel),
    });
  }, [urlDataReady, urlHydratedKey, hydrateKey, effectiveFyLabel]);

  // One-shot mobile portrait auto-scroll to active month window on overview table
  useIsomorphicLayoutEffect(() => {
    if (typeof window === "undefined" || window.innerWidth > 640) return;
    const wrap = overviewScrollRef.current;
    if (!wrap || !Array.isArray(effectiveMonthHeaders) || effectiveMonthHeaders.length === 0) return;
    const key = `${effectiveClientId || effectiveClient?.clientName || ""}::${effectiveFyIdx}::${effectiveMonthHeaders[0] || ""}`;
    if (autoScrolledKeyRef.current === key) return;
    const targetIdx = findAutoScrollMonthIndex(effectiveMonthHeaders, []);
    const sampleCell = wrap.querySelector(".fy-col-month");
    const colW = sampleCell ? sampleCell.getBoundingClientRect().width : 76;
    wrap.scrollLeft = targetIdx > 0 ? Math.round(targetIdx * colW) : 0;
    autoScrolledKeyRef.current = key;
  }, [effectiveClientId, effectiveClient?.clientName, effectiveFyIdx, effectiveMonthHeaders]);

  // Read-only Portal model derived verbatim from /api/portal/budget payload when !canManageBudget
  const portalOverviewModel = useMemo(() => {
    if (canManageBudget || !data || data.hasBudget === false) return null;
    if (!hasTypedPortalBudget && portalRawVals.length === 0) return null;
    const cleanStr = (s) => String(s || "").toLowerCase().replace(/[–—]/g, "-").replace(/\s+/g, " ").trim();
    const yearMonthOffset = 6 + effectiveFyIdx * 15;
    const resolveLegacyRowPosition = (legacyIdx, fallbackLabel = "", excludeTerms = []) => {
      let effectiveIdx = legacyIdx;
      const matchesRow = (r) => {
        const lbl = cleanStr(r?.[0]);
        if (!lbl) return false;
        if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
        if (lbl.includes(cleanStr(fallbackLabel))) return true;
        if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
        return false;
      };
      if (fallbackLabel && (!portalRawVals[legacyIdx] || !matchesRow(portalRawVals[legacyIdx]))) {
        const foundIdx = portalRawVals.findIndex((r) => matchesRow(r));
        if (foundIdx !== -1) effectiveIdx = foundIdx;
      }
      return effectiveIdx;
    };
    const findTypedBudgetRow = (metricKey, fallbackLabel = "", excludeTerms = []) => {
      const typedRows = data?.years?.[effectiveFyIdx]?.rows;
      if (!Array.isArray(typedRows) || typedRows.length === 0) return null;
      const matchesTyped = (r) => {
        const lbl = cleanStr(r?.label);
        if (!lbl) return false;
        if (excludeTerms.some((term) => lbl.includes(cleanStr(term)))) return false;
        if (lbl.includes(cleanStr(fallbackLabel))) return true;
        if (cleanStr(fallbackLabel) === "total costs of sale" && lbl.includes("total cost of sales")) return true;
        return false;
      };
      if (metricKey) {
        const exactByKey = typedRows.find((r) => r?.metricKey === metricKey);
        if (exactByKey && (!fallbackLabel || matchesTyped(exactByKey) || exactByKey.metricKey === metricKey)) {
          return exactByKey;
        }
      }
      return fallbackLabel ? typedRows.find((r) => matchesTyped(r)) || null : null;
    };
    const isBudgetRowMasked = (metricKey, legacyIdx, fallbackLabel = "") => {
      const typedRow = findTypedBudgetRow(metricKey, fallbackLabel);
      if (typedRow) {
        if (typedRow.isRedacted) return true;
        for (let m = 0; m < 12; m++) {
          const rawCell = String(typedRow.values?.[m] ?? "").trim();
          const mathCell = typedRow.mathValues?.[m];
          const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : false;
          if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
        }
        return true;
      }
      const idx = resolveLegacyRowPosition(legacyIdx, fallbackLabel);
      const r = portalRawVals[idx];
      if (!r) return Boolean(isSeniorRestricted);
      for (let m = 0; m < 12; m++) {
        const rawCell = String(r?.[yearMonthOffset + m] ?? "").trim();
        const mathCell = portalMathVals?.[idx]?.[yearMonthOffset + m];
        const hasMath = typeof mathCell === "number" ? Number.isFinite(mathCell) : (String(mathCell ?? "").trim() !== "" && !isNaN(parseFloat(mathCell)));
        if ((rawCell !== "" && rawCell !== "—") || hasMath) return false;
      }
      return true;
    };
    const getRowData = (metricKey, legacyIdx, fallbackLabel = "", excludeTerms = []) => {
      const typedRow = findTypedBudgetRow(metricKey, fallbackLabel, excludeTerms);
      if (typedRow) {
        const row = [];
        let total = 0;
        for (let m = 0; m < 12; m++) {
          let val = parseFloat(typedRow.mathValues?.[m]);
          if (isNaN(val)) val = parseMoney(typedRow.values?.[m], thousandsSeparator);
          row.push(val);
          total += val;
        }
        row.push(total);
        return row;
      }
      const effectiveIdx = resolveLegacyRowPosition(legacyIdx, fallbackLabel, excludeTerms);
      if (effectiveIdx === null || !portalRawVals[effectiveIdx]) return new Array(13).fill(0);
      const row = [];
      let total = 0;
      for (let m = 0; m < 12; m++) {
        let val = parseFloat(portalMathVals?.[effectiveIdx]?.[yearMonthOffset + m]);
        if (isNaN(val)) val = parseMoney(portalRawVals?.[effectiveIdx]?.[yearMonthOffset + m], thousandsSeparator);
        row.push(val);
        total += val;
      }
      row.push(total);
      return row;
    };

    const conf = getRowData(effectiveIsRevMode ? "confirmed_revenue" : "confirmed_income", effectiveIsRevMode ? 4 : 20, effectiveIsRevMode ? "confirmed revenue" : "confirmed income");
    const pipe = getRowData(effectiveIsRevMode ? "pipeline_revenue" : "pipeline_income", effectiveIsRevMode ? 5 : 21, effectiveIsRevMode ? "pipeline revenue" : "pipeline income");
    const nb = getRowData(effectiveIsRevMode ? "nb_to_find_revenue" : "nb_to_find_income", effectiveIsRevMode ? 6 : 22, "new business to find");
    const hasPassThroughRow = effectiveIsRevMode && effectiveDirectCostsMode === "Pass-through";
    const staffDel = getRowData("staff_costs_delivery", 28, "staff costs - delivery");
    const dirCosts = hasPassThroughRow ? getRowData("direct_costs_cos", 29, "pass-through costs") : new Array(13).fill(0);
    const expDel = getRowData("other_expenses_delivery", hasPassThroughRow ? 30 : 29, "other expenses - delivery");
    const isNoGrossProfitMode = Boolean(
      keyData?.outgoingsMeta?.useGrossProfitMethod === false ||
        String(keyData?.outgoingsMeta?.useGrossProfitMethod || "").trim().toLowerCase() === "no" ||
        data?.breakdown?.useGpMethod === false ||
        data?.years?.[effectiveFyIdx]?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings") ||
        allFYData?.years?.some((y) => y?.rows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")) ||
        portalRawVals?.some((r) => String(r?.[0] || "").toLowerCase().trim() === "total outgoings")
    );
    const staffNonDel = getRowData("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery");
    const expNonDel = getRowData("other_expenses_non_delivery", 40, isNoGrossProfitMode ? "other expenses" : "other expenses - non-delivery");
    const preTotalCoS = getRowData("total_cos", 32, "total costs of sale");
    const preGp = getRowData("gross_profit", 34, "gross profit", ["%", "margin"]);
    const preTotalOverheads = getRowData("total_overheads", 42, isNoGrossProfitMode ? "total outgoings" : "total overheads");
    const preOpProfit = getRowData("operating_profit", 46, "operating profit", ["%", "margin"]);
    const isStaffRedacted = Boolean(
      isSeniorRestricted ||
        !canViewSalaries ||
        (isBudgetRowMasked("staff_costs_delivery", 28, "staff costs - delivery") &&
          isBudgetRowMasked("staff_costs_non_delivery", 39, isNoGrossProfitMode ? "staff costs" : "staff costs - non-delivery") &&
          (preTotalCoS.some((v) => Math.abs(v) > 0) || preTotalOverheads.some((v) => Math.abs(v) > 0)))
    );

    const totalRev = conf.map((v, i) => v + pipe[i] + nb[i]);
    const totalCoS = isStaffRedacted
      ? preTotalCoS
      : effectiveIsRevMode
        ? staffDel.map((v, i) => v + dirCosts[i] + expDel[i])
        : staffDel.map((v, i) => v + expDel[i]);
    const gp = isStaffRedacted ? preGp : totalRev.map((v, i) => v - totalCoS[i]);
    const gpMargin = gp.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const totalOverheads = isStaffRedacted ? preTotalOverheads : staffNonDel.map((v, i) => v + expNonDel[i]);
    const overheadsPct = totalOverheads.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const opProfit = isStaffRedacted ? preOpProfit : isNoGrossProfitMode ? totalRev.map((v, i) => v - totalOverheads[i]) : gp.map((v, i) => v - totalOverheads[i]);
    const opProfitPct = opProfit.map((v, i) => (totalRev[i] ? v / totalRev[i] : 0));
    const staffToIncPct = isStaffRedacted ? new Array(13).fill(null) : totalRev.map((v, i) => (totalRev[i] ? (staffDel[i] + staffNonDel[i]) / totalRev[i] : 0));
    const bop =
      data?.belowOperatingProfitByYear?.[effectiveFyIdx] ||
      data?.breakdown?.belowOperatingProfitByFy?.[effectiveFyIdx] ||
      null;

    return {
      useGpMethod: !isNoGrossProfitMode,
      assumedDcActive: false,
      conf,
      pipe,
      nb,
      totalRev,
      staffDel,
      dirCosts,
      expDel,
      totalCoS,
      gp,
      gpMargin,
      staffNonDel,
      expNonDel,
      totalOverheads,
      overheadsPct,
      opProfit,
      opProfitPct,
      staffToIncPct,
      isStaffRedacted,
      belowOperatingProfit: bop,
      breakdown: data?.breakdown || null,
      breakdownYearIndex: effectiveFyIdx,
    };
  }, [canManageBudget, data, hasTypedPortalBudget, portalRawVals, portalMathVals, effectiveFyIdx, effectiveIsRevMode, effectiveDirectCostsMode, keyData?.outgoingsMeta?.useGrossProfitMethod, allFYData?.years, thousandsSeparator, isSeniorRestricted, canViewSalaries]);

  const activeOverviewModel = useMemo(
    () =>
      canManageBudget
        ? (computedModel
            ? {
                ...computedModel,
                isStaffRedacted: !canViewSalaries,
                breakdownYearIndex: 0,
              }
            : null)
        : portalOverviewModel,
    [canManageBudget, computedModel, canViewSalaries, portalOverviewModel]
  );

  const isStaffRedactedOverview = Boolean(activeOverviewModel?.isStaffRedacted ?? !canViewSalaries);
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      allFYData?.showExpansionBreakdowns !== false &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );

  const tableRows = useMemo(() => {
    if (!activeOverviewModel) return [];

    const rows = [];
    const addSpacer = (height = 6) => rows.push({ type: "spacer", height });
    const addSectionHeader = (label) => rows.push({ type: "section", label });

    const addDataRow = (
      label,
      dataArr,
      isCurrency,
      isBigTotal,
      isMargin,
      bg,
      color,
      isBold = false,
      isEditable = false,
      sheetRow = null,
      ddType = null,
      isRedacted = false
    ) => {
      let accentBar = null;
      const l = String(label || "").toLowerCase();
      if (l.includes("gross profit margin") || l.includes("gross profit %")) accentBar = "#e69138";
      else if (l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) accentBar = "#45818e";
      else if (l.includes("operating profit %")) accentBar = "#1155cc";
      else if (l.includes("post-tax profit %")) accentBar = POST_TAX_PROFIT_ACCENT;
      else if (l.includes("staff costs to")) accentBar = "#64748b";

      rows.push({
        type: "data",
        label,
        data: dataArr,
        isCurrency,
        isBigTotal,
        isMargin,
        isRedacted,
        accentBar,
        bg: bg || "#ffffff",
        color: color || "#0047AB",
        isBold: isBigTotal || isBold,
        isEditable: Boolean(canManageBudget && isEditable),
        sheetRow: canManageBudget ? sheetRow : null,
        ddType,
      });
    };

    const showExtraRows = canManageBudget
      ? budgetData?.showStaffCostsRatio !== false
      : Boolean(allFYData?.years?.[0]?.rows?.length > 32);
    const isOutgoingsMode = activeOverviewModel.useGpMethod === false;
    const perfHasNB = hasNBToFindInPerformance(allFYData);
    const budHasNB = hasNBToFindInBudget(data, effectiveIsRevMode);
    const showNBToFind = canManageBudget || budHasNB === true || perfHasNB === true || (budHasNB === null && perfHasNB === null);
    const mutedForecastColor = canManageBudget ? "#94a3b8" : "#0047AB";
    const redactStaffRow = Boolean(activeOverviewModel.isStaffRedacted);

    addSpacer(canManageBudget ? 10 : 15);
    addSectionHeader(effectiveIsRevMode ? "Revenue" : "Income");
    // Confirmed Revenue / Income (Sheet Row 5) - EDITABLE when canManageBudget
    if (canManageBudget && !effectiveIsRevMode && activeOverviewModel.assumedDcActive) {
      addDataRow(
        "Confirmed gross revenue",
        activeOverviewModel.revConf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        true,
        5
      );
      addDataRow(
        "Less: assumed direct costs",
        activeOverviewModel.dcConf.map((v) => -(Number(v) || 0)),
        true,
        false,
        false,
        "#ffffff",
        "#64748b"
      );
      addDataRow(
        "Confirmed income",
        activeOverviewModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        true
      );
    } else {
      addDataRow(
        effectiveIsRevMode ? "Confirmed revenue" : "Confirmed income",
        activeOverviewModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        canManageBudget,
        5
      );
    }
    addDataRow(
      effectiveIsRevMode ? "Pipeline revenue" : "Pipeline income",
      activeOverviewModel.pipe,
      true,
      false,
      false,
      "#ffffff",
      mutedForecastColor
    );
    if (showNBToFind) {
      addDataRow(
        effectiveIsRevMode ? "New business to find revenue" : "New business to find income",
        activeOverviewModel.nb,
        true,
        false,
        false,
        "#ffffff",
        mutedForecastColor
      );
    }
    addSpacer(6);
    addDataRow(
      effectiveIsRevMode ? "Total revenue" : "Total income",
      activeOverviewModel.totalRev,
      true,
      true,
      false,
      "#9900ff",
      "#ffffff"
    );
    addSpacer(18);

    if (!isOutgoingsMode) {
      addSectionHeader("Costs of sale");
      addDataRow("Staff costs - delivery", activeOverviewModel.staffDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffDel", redactStaffRow);
      if (effectiveIsRevMode && effectiveDirectCostsMode === "Pass-through") {
        // Pass-through Costs (Sheet Row 13) - editable only when Assumed Direct Costs % is inactive
        addDataRow(
          canManageBudget && activeOverviewModel.assumedDcActive ? "Pass-through costs (assumed %)" : "Pass-through costs",
          activeOverviewModel.dirCosts,
          true,
          false,
          false,
          "#ffffff",
          "#0047AB",
          false,
          Boolean(canManageBudget && !activeOverviewModel.assumedDcActive),
          canManageBudget && !activeOverviewModel.assumedDcActive ? 13 : null
        );
      }
      addDataRow("Other expenses - delivery", activeOverviewModel.expDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expDel");
      addSpacer(4);
      addDataRow("Total costs of sale", activeOverviewModel.totalCoS, true, false, false, "#ffffff", "#0047AB", true);
      addSpacer(10);
      addDataRow("Gross profit", activeOverviewModel.gp, true, true, false, "#e69138", "#ffffff");
      addSpacer(8);
      addDataRow("Gross profit margin %", activeOverviewModel.gpMargin, false, false, true, "#ffffff", "#0047AB");
      addSpacer(16);

      addSectionHeader("Overheads");
      addDataRow("Staff costs - non-delivery", activeOverviewModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel", redactStaffRow);
      addDataRow("Other expenses - non-delivery", activeOverviewModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total overheads", activeOverviewModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Overheads as % of revenue" : "Overheads as % of income",
        activeOverviewModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    } else {
      addSectionHeader("Outgoings");
      addDataRow("Staff costs", activeOverviewModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel", redactStaffRow);
      addDataRow("Other expenses", activeOverviewModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total outgoings", activeOverviewModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Outgoings as % of revenue" : "Outgoings as % of income",
        activeOverviewModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    }

    addDataRow("Operating profit", activeOverviewModel.opProfit, true, true, false, "#1155cc", "#ffffff");
    addSpacer(10);
    addDataRow("Operating profit %", activeOverviewModel.opProfitPct, false, false, true, "#ffffff", "#0047AB");

    if (showExtraRows) {
      addSpacer(10);
      addDataRow(
        effectiveIsRevMode ? "Staff costs to revenue %" : "Staff costs to income %",
        redactStaffRow ? new Array(13).fill(null) : activeOverviewModel.staffToIncPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB",
        false,
        false,
        null,
        null,
        redactStaffRow
      );
    }

    if (showBelowOpProfit && activeOverviewModel.belowOperatingProfit) {
      const bop = activeOverviewModel.belowOperatingProfit;
      const to13 = (arr, tot) => [
        ...Array.from({ length: 12 }, (_, m) => Number(arr?.[m]) || 0),
        Number(tot) || 0,
      ];
      addSpacer(14);
      if (bop.hasNonOpIncome) {
        addDataRow(
          "Non-operating income",
          to13(bop.nonOpIncomeMonths, bop.nonOpIncomeTotal),
          true,
          false,
          false,
          "#ffffff",
          "#0047AB"
        );
      }
      if (bop.hasNonOpExpense) {
        addDataRow(
          "Non-operating expenses",
          to13(bop.nonOpExpenseMonths, bop.nonOpExpenseTotal),
          true,
          false,
          false,
          "#ffffff",
          "#0047AB"
        );
      }
      addDataRow(
        "Corporation tax (modelled)",
        to13(bop.modelledTaxMonths, bop.modelledTaxTotal),
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        false,
        null,
        "corpTax"
      );
      addDataRow(
        "Post-tax profit",
        to13(bop.postTaxProfitMonths, bop.postTaxProfitTotal),
        true,
        true,
        false,
        POST_TAX_PROFIT_BAR_BG,
        "#ffffff"
      );
      addSpacer(10);
      addDataRow(
        "Post-tax profit %",
        to13(bop.postTaxProfitPctMonths, bop.postTaxProfitPctTotal),
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
    }

    return rows;
  }, [activeOverviewModel, canManageBudget, effectiveIsRevMode, effectiveDirectCostsMode, budgetData?.showStaffCostsRatio, allFYData, data, showBelowOpProfit]);

  const buildBudgetCellCompareSnapshot = useCallback(
    (row, mIdx, customPeriodLabel = "") => {
      if (!row || row.type !== "data" || row.isRedacted || !activeOverviewModel) return null;
      const valIdx = mIdx === -1 ? 12 : mIdx;
      const rawVal = row.data?.[valIdx];
      const norm = normalizeComparisonMetric(row.label, { ddType: row.ddType || "" });
      const periodLabel =
        customPeriodLabel ||
        (mIdx === -1 ? `${effectiveFyLabel} total` : effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`);
      const periodKey = `${effectiveFyLabel}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`;
      const dispVal = row.isCurrency ? formatMoney(rawVal) : formatPctDisplay(rawVal);

      let numeratorVal = null;
      let denominatorVal = null;
      if (!row.isCurrency) {
        denominatorVal = activeOverviewModel.totalRev?.[valIdx] ?? 0;
        if (norm.metricKey === "gp_margin") numeratorVal = activeOverviewModel.gp?.[valIdx] ?? 0;
        else if (norm.metricKey === "op_margin") numeratorVal = activeOverviewModel.opProfit?.[valIdx] ?? 0;
        else if (norm.metricKey === "overheads_pct") numeratorVal = activeOverviewModel.totalOverheads?.[valIdx] ?? 0;
      }

      return createFigureSnapshot({
        sourceType: "budget",
        sourceBadge: "Budget",
        label: row.label,
        ddType: row.ddType || "",
        fyLabel: effectiveFyLabel,
        periodLabel,
        periodKey,
        rawValue: norm.valueKind === "percent" ? (Number(rawVal) || 0) * 100 : rawVal,
        displayValue: dispVal,
        periodStatus: "budget",
        yearIdx: activeOverviewModel.breakdownYearIndex ?? 0,
        monthIdx: mIdx,
        currencySymbol,
        thousandsSeparator,
        isSenior: isStaffRedactedOverview,
        isIncomeMode: !effectiveIsRevMode,
        numeratorVal,
        denominatorVal,
        rowsForComposite: tableRows.filter((tr) => tr.type === "data"),
        readCompositeRowValue: (tr) => tr.data?.[valIdx] ?? 0,
        budgetBreakdown: activeOverviewModel.breakdown || null,
        rehydrateSpec: { isBudget: true },
      });
    },
    [activeOverviewModel, effectiveFyLabel, effectiveMonthHeaders, formatMoney, currencySymbol, thousandsSeparator, isStaffRedactedOverview, effectiveIsRevMode, tableRows]
  );

  const buildBudgetSubCompareSnapshot = useCallback(
    (parentLabel, node, mIdx, rawVal, periodLabel) => {
      if (!node || !parentLabel || !activeOverviewModel) return null;
      const parentNorm = normalizeComparisonMetric(parentLabel);
      return createFigureSnapshot({
        sourceType: "budget",
        sourceBadge: "Budget",
        label: node.label,
        isExpandedSub: true,
        parentMetricKey: parentNorm.metricKey,
        subClient: node.clientLabel || "",
        subStaffKind: node.staffKind || "",
        fyLabel: effectiveFyLabel,
        periodLabel,
        periodKey: `${effectiveFyLabel}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`,
        rawValue: rawVal,
        periodStatus: "budget",
        yearIdx: activeOverviewModel.breakdownYearIndex ?? 0,
        monthIdx: mIdx,
        currencySymbol,
        thousandsSeparator,
        isSenior: isStaffRedactedOverview,
        isIncomeMode: !effectiveIsRevMode,
      });
    },
    [activeOverviewModel, effectiveFyLabel, currencySymbol, thousandsSeparator, isStaffRedactedOverview, effectiveIsRevMode]
  );

  const getBudgetRowExpNodes = useCallback(
    (r) => {
      if (!expansionsEnabled || !r?.ddType || r.isRedacted || !activeOverviewModel?.breakdown) return [];
      const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
      const isRestricted = Boolean(isStaffRedactedOverview && isStaffType);
      return buildBudgetExpansionNodes({
        ddType: r.ddType,
        selectedYearIdx: activeOverviewModel.breakdownYearIndex ?? 0,
        parentMonthlyValues: (r.data || []).slice(0, 12),
        parentTotalValue: r.data?.[12] ?? 0,
        breakdown: activeOverviewModel.breakdown,
        isRestricted,
      });
    },
    [expansionsEnabled, activeOverviewModel, isStaffRedactedOverview]
  );

  const handleExpandedCellPopover = useCallback(
    (e, node, mIdx, rawVal, periodLabel) => {
      const ddData = buildNodeCellPopoverData({
        node,
        mIdx,
        periodLabel,
        cellVal: rawVal,
        currencySymbol,
        thousandsSeparator,
      });
      if (!ddData) return;
      setActivePopover({
        isOpen: true,
        targetRect: e.currentTarget.getBoundingClientRect(),
        title: ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: ddData.sections || null,
        isLoading: false,
        compareSnapshot: null,
        _clickParams: null,
      });
    },
    [currencySymbol, thousandsSeparator]
  );

  const handleOverviewCellClick = useCallback(
    (e, row, val, mIdx, periodLabel, compareApi = null) => {
      if (!row || row.isRedacted || !activeOverviewModel) return;
      if (compareApi?.shouldInterceptCellClick?.(e)) {
        e.stopPropagation();
        const snap = buildBudgetCellCompareSnapshot(row, mIdx, periodLabel);
        if (snap) compareApi.toggleFigure(snap);
        return;
      }

      const norm = normalizeComparisonMetric(row.label, { ddType: row.ddType || "" });
      const isComposite = COMPOSITE_METRIC_KEYS.has(norm.metricKey);
      const ddType = row?.ddType;
      if ((!ddType && !isComposite) || (ddType !== "corpTax" && Math.abs(Number(val) || 0) < 0.001)) return;
      const isStaffType = ddType === "staffDel" || ddType === "staffNonDel";
      if (isStaffType && (!canViewSalaries || isStaffRedactedOverview)) return;

      const compareSnapshot = ddType === "corpTax" ? null : buildBudgetCellCompareSnapshot(row, mIdx, periodLabel);
      const ddData =
        ddType === "corpTax"
          ? buildCorpTaxDeepDiveData({
              bop: activeOverviewModel.belowOperatingProfit,
              monthIndex: mIdx,
              periodLabel,
              taxKind: "modelled",
              isRestricted: Boolean(isStaffRedactedOverview),
            })
          : isComposite && compareSnapshot
            ? buildCompositeRowDeepDiveData({
                metricKey: norm.metricKey,
                rowLabel: row.label,
                periodLabel,
                cellVal: val,
                subLines: compareSnapshot.subLines,
                budgetBreakdown: activeOverviewModel.breakdown || null,
                yearIndex: activeOverviewModel.breakdownYearIndex ?? 0,
                monthIndex: mIdx,
                isIncomeMode: !effectiveIsRevMode,
                isSenior: isStaffRedactedOverview,
                isBudget: true,
              })
            : ddType
              ? buildBudgetDeepDiveData({
                  ddType,
                  periodLabel,
                  yearIndex: activeOverviewModel.breakdownYearIndex ?? 0,
                  monthIndex: mIdx,
                  cellValue: val,
                  breakdown: activeOverviewModel.breakdown || null,
                  isRestricted: Boolean(isStaffRedactedOverview && isStaffType),
                })
              : null;
      if (!ddData) return;

      setActivePopover({
        isOpen: true,
        targetRect: e.currentTarget.getBoundingClientRect(),
        title: ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: ddData.sections || null,
        isLoading: ddType === "corpTax" ? false : Boolean(portalIsLoading && !activeOverviewModel.breakdown),
        compareSnapshot,
      });
    },
    [activeOverviewModel, buildBudgetCellCompareSnapshot, canViewSalaries, isStaffRedactedOverview, effectiveIsRevMode, portalIsLoading]
  );

  // ───────────────────────────────────────────────────────────────────────────
  // OPTIMISTIC + RACE-FREE BATCHED SAVE PIPELINE
  // ───────────────────────────────────────────────────────────────────────────
  const formatOptimisticDisplayVal = useCallback(
    (sheetRow, colIdx, newValue) => {
      const scalarMapped = mapBudgetColToCanonicalScalar(colIdx);
      const canonColIdx = scalarMapped ? scalarMapped.scalarIdx : colIdx;
      const isMthCol = isBudgetMonthColIdx(colIdx);
      if (newValue === "" || newValue === null || newValue === undefined) {
        if (sheetRow >= 149 && sheetRow <= 251 && isMthCol) {
          return formatMoney(0);
        }
        return "";
      }
      const strVal = String(newValue).trim();
      if (strVal.startsWith("=")) return strVal;
      if (isMthCol) {
        return sheetRow === 119 ? formatMoney2(parseNum(newValue)) : formatMoney(parseNum(newValue));
      }
      if (sheetRow >= 58 && sheetRow <= 112 && canonColIdx === 1) {
        return formatMoney2(parseNum(newValue));
      }
      if (sheetRow >= 58 && sheetRow <= 112 && (canonColIdx === 2 || canonColIdx === 3)) {
        return formatBudgetSalaryDate(newValue, { parseAllDates: true });
      }
      if (canonColIdx === 4 || (sheetRow === 142 && canonColIdx === 1)) {
        const clean = strVal.replace(/[%\s,]/g, "");
        const num = parseFloat(clean);
        if (!isNaN(num)) {
          return `${Math.max(0, Math.min(100, num))}%`;
        }
      }
      return strVal;
    },
    [formatMoney, formatMoney2]
  );

  const applyOptimisticEdits = useCallback(
    (updates = [], notes = []) => {
      const targetClient = selectedClientRef.current;
      mutationSeqRef.current += 1;
      setBudgetData((prev) => {
        if (!prev || !prev.matrix) return prev;
        const newMatrix = [...prev.matrix];
        let nextMeta = prev.budgetItemMetaByRow ? { ...prev.budgetItemMetaByRow } : null;
        const curFyYm = activeFyStartYm;
        let nextMetaByFy =
          curFyYm && prev.budgetItemMetaByFyAndRow?.[curFyYm]
            ? {
                ...prev.budgetItemMetaByFyAndRow,
                [curFyYm]: { ...prev.budgetItemMetaByFyAndRow[curFyYm] },
              }
            : null;

        for (const u of updates) {
          const rIdx = u.sheetRow - 1;
          if (!newMatrix[rIdx]) continue;
          const newRow = [...newMatrix[rIdx]];

          if (u.field === "fteSalary" || u.field === "fte" || u.field === "pensionOptIn") {
            const curEquiv = parseNum(newRow[activeMetaCols.equivCol]?.v);
            const patchMetaMap = (metaMap) => {
              if (!metaMap) return null;
              const existingMeta = metaMap[u.sheetRow] || metaMap[String(u.sheetRow)] || {};
              const resolved = resolveBudgetSalaryFields({
                equivSalary: curEquiv,
                fteSalary: existingMeta.fteSalary,
                fte: existingMeta.fte,
                pensionOptIn: existingMeta.pensionOptIn,
              });
              let nextFteSalary = resolved.fteSalary;
              let nextFte = resolved.fte;
              let nextPen = resolved.hasPension;
              if (u.field === "fteSalary") {
                const cleaned = String(u.value ?? "").replace(/[£$€,\s]/g, "").trim();
                nextFteSalary = cleaned === "" ? 0 : Math.max(0, Math.round((Number(cleaned) || 0) * 100) / 100);
              } else if (u.field === "fte") {
                const parsedF = Number(u.value);
                nextFte = Number.isFinite(parsedF) && parsedF > 0 ? Math.min(2, parsedF) : resolved.fte;
              } else if (u.field === "pensionOptIn") {
                nextPen = parsePensionOptInFlag(u.value, true);
              }
              const nextEquiv = Math.round(nextFteSalary * nextFte * 100) / 100;
              metaMap[u.sheetRow] = {
                ...existingMeta,
                fteSalary: nextFteSalary,
                fte: nextFte,
                pensionOptIn: nextPen,
                equivSalary: nextEquiv,
              };
              return nextEquiv;
            };

            let updatedEquiv = null;
            if (!perFyListsEnabled) {
              if (!nextMeta) nextMeta = {};
              updatedEquiv = patchMetaMap(nextMeta);
            }
            if (curFyYm) {
              if (!nextMetaByFy) {
                nextMetaByFy = {
                  ...(prev.budgetItemMetaByFyAndRow || {}),
                  [curFyYm]: { ...(prev.budgetItemMetaByFyAndRow?.[curFyYm] || {}) },
                };
              }
              const fyEquiv = patchMetaMap(nextMetaByFy[curFyYm]);
              if (updatedEquiv === null) updatedEquiv = fyEquiv;
            }
            if (updatedEquiv === null) {
              if (!nextMeta) nextMeta = {};
              updatedEquiv = patchMetaMap(nextMeta);
            }
            if ((u.field === "fteSalary" || u.field === "fte") && Number.isFinite(updatedEquiv)) {
              newRow[activeMetaCols.equivCol] = {
                ...(newRow[activeMetaCols.equivCol] || {}),
                v: formatMoney2(updatedEquiv),
              };
              newMatrix[rIdx] = newRow;
            }
            continue;
          }

          const displayVal = formatOptimisticDisplayVal(u.sheetRow, u.colIdx, u.value);
          newRow[u.colIdx] = { ...(newRow[u.colIdx] || {}), v: displayVal };
          newMatrix[rIdx] = newRow;

          if (u.sheetRow === 13 && isBudgetMonthColIdx(u.colIdx) && newMatrix[29]) {
            const row30 = [...newMatrix[29]];
            row30[u.colIdx] = { ...(row30[u.colIdx] || {}), v: displayVal };
            newMatrix[29] = row30;
          }

          if (u.sheetRow >= 58 && u.sheetRow <= 112 && isBudgetMonthColIdx(u.colIdx)) {
            const isF = String(u.value ?? "").trim().startsWith("=");
            const updateStaticMeta = (metaMap) => {
              if (!metaMap) return;
              const existingMeta = metaMap[u.sheetRow] || metaMap[String(u.sheetRow)];
              if (existingMeta) {
                const staticList = Array.isArray(existingMeta.staticMonthCols) ? [...existingMeta.staticMonthCols] : [];
                const filtered = staticList.filter((c) => c !== u.colIdx);
                if (!isF && String(u.value ?? "").trim() !== "") filtered.push(u.colIdx);
                metaMap[u.sheetRow] = { ...existingMeta, staticMonthCols: filtered };
              }
            };
            if (!perFyListsEnabled) updateStaticMeta(nextMeta);
            if (nextMetaByFy?.[curFyYm]) updateStaticMeta(nextMetaByFy[curFyYm]);
          }
        }

        for (const n of notes) {
          const rIdx = n.sheetRow - 1;
          if (!newMatrix[rIdx]) continue;
          const newRow = [...newMatrix[rIdx]];
          newRow[n.colIdx] = { ...(newRow[n.colIdx] || {}), note: n.note || undefined };
          newMatrix[rIdx] = newRow;
        }

        const nextData = {
          ...prev,
          matrix: newMatrix,
          ...(nextMeta ? { budgetItemMetaByRow: nextMeta } : {}),
          ...(nextMetaByFy ? { budgetItemMetaByFyAndRow: nextMetaByFy } : {}),
        };
        const targetKey = getClientId(targetClient);
        if (targetKey) {
          setCachedClientData(targetKey, "budget", nextData);
        }
        return nextData;
      });
    },
    [formatOptimisticDisplayVal, getClientId, setCachedClientData, activeFyStartYm, perFyListsEnabled, activeMetaCols.equivCol, formatMoney2]
  );

  const flushPendingSaves = useCallback(
    async ({ confirmFormulaOverride = false, explicitBatch = null } = {}) => {
      const targetClient = selectedClientRef.current;
      if (!isAdmin || !targetClient) return;
      if (!explicitBatch && inFlightSavesRef.current > 0) return;

      let updatesToSend;
      let notesToSend;
      if (explicitBatch) {
        updatesToSend = explicitBatch.updates || [];
        notesToSend = explicitBatch.notes || [];
      } else {
        updatesToSend = Array.from(pendingUpdatesRef.current.values());
        notesToSend = Array.from(pendingNotesRef.current.values());
        pendingUpdatesRef.current = new Map();
        pendingNotesRef.current = new Map();
      }
      if (updatesToSend.length === 0 && notesToSend.length === 0) return;

      const targetKey = getClientId(targetClient);
      const seqAtSend = mutationSeqRef.current;
      inFlightSavesRef.current += 1;
      setSaveStatus("saving");
      setSaveErrorMsg("");
      dismissToast("budget-save-error");

      try {
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_batch",
            clientName: targetClient.clientName,
            clientId: targetKey,
            fyIdx: selectedFyIdx,
            ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
            updates: updatesToSend,
            cellNotes: notesToSend,
            ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
          }),
        });

        const data = await res.json();
        if (activeClientIdRef.current !== targetKey) return;

        if (data?.requiresFormulaOverride) {
          setFormulaOverridePrompt({
            conflicts: data.formulaConflicts || [],
            message: data.error || "",
            onConfirmAction: () =>
              flushPendingSaves({
                confirmFormulaOverride: true,
                explicitBatch: { updates: updatesToSend, notes: notesToSend },
              }),
            onCancelAction: () => fetchBudgetData(targetClient, true),
          });
          return;
        }

        if (!res.ok || !data.success) {
          throw new Error(data?.error || `Failed to save budget changes (status ${res.status})`);
        }

        const canSafelyMerge =
          mutationSeqRef.current === seqAtSend &&
          pendingUpdatesRef.current.size === 0 &&
          pendingNotesRef.current.size === 0;

        if (canSafelyMerge && data.updatedMatrix) {
          setBudgetData((prev) => {
            if (!prev) return prev;
            const merged = {
              ...prev,
              matrix: data.updatedMatrix,
              ...(typeof data.perFyListsEnabled === "boolean" ? { perFyListsEnabled: data.perFyListsEnabled } : {}),
              ...(Array.isArray(data.fyStartYms) ? { fyStartYms: data.fyStartYms } : {}),
              ...(Array.isArray(data.salaryIncreaseRules) ? { salaryIncreaseRules: data.salaryIncreaseRules } : {}),
              ...(data.budgetItemMetaByRow ? { budgetItemMetaByRow: data.budgetItemMetaByRow } : {}),
              ...(data.budgetItemMetaByFyAndRow ? { budgetItemMetaByFyAndRow: data.budgetItemMetaByFyAndRow } : {}),
              ...(data.clientTargets ? { clientTargets: data.clientTargets } : {}),
              ...(data.payrollTaxTables ? { payrollTaxTables: data.payrollTaxTables } : {}),
              ...(data.employmentAllowanceConfig ? { employmentAllowanceConfig: data.employmentAllowanceConfig } : {}),
              ...(Array.isArray(data.temporaryAdjustments) ? { temporaryAdjustments: data.temporaryAdjustments } : {}),
              ...(data.statutoryRecoveryConfig ? { statutoryRecoveryConfig: data.statutoryRecoveryConfig } : {}),
              ...(data.salaryParityMinFyStartYm ? { salaryParityMinFyStartYm: data.salaryParityMinFyStartYm } : {}),
              ...(data.salaryParityByFy ? { salaryParityByFy: data.salaryParityByFy } : {}),
              ...(data.assumedDirectCostsByFy ? { assumedDirectCostsByFy: data.assumedDirectCostsByFy } : {}),
              ...(data.commissionsAssumptionsByFy ? { commissionsAssumptionsByFy: data.commissionsAssumptionsByFy } : {}),
              ...(Array.isArray(data.plannedBonuses) ? { plannedBonuses: data.plannedBonuses } : {}),
              ...(typeof data.useGpMethod === "boolean" ? { useGpMethod: data.useGpMethod } : {}),
              ...(typeof data.showStaffCostsRatio === "boolean" ? { showStaffCostsRatio: data.showStaffCostsRatio } : {}),
              ...(typeof data.commissionsEnabled === "boolean" ? { commissionsEnabled: data.commissionsEnabled } : {}),
              ...(data.profitSharePct !== undefined ? { profitSharePct: data.profitSharePct } : {}),
              ...(typeof data.profitShareNone === "boolean" ? { profitShareNone: data.profitShareNone } : {}),
              ...(data.profitShareAccrual ? { profitShareAccrual: data.profitShareAccrual } : {}),
            };
            if (targetKey) {
              setCachedClientData(targetKey, "budget", merged);
              invalidateCachedClientData(targetKey, ["portal_budget", "portal_perf", "views", "nbtofind", "dashboard", "expenses", "cash"]);
              onMutated?.();
            }
            return merged;
          });
        } else {
          invalidateCachedClientData(targetKey, "budget");
          invalidateCachedClientData(targetKey, ["portal_budget", "portal_perf", "views", "nbtofind", "dashboard", "expenses", "cash"]);
          onMutated?.();
        }
      } catch (err) {
        console.error("save_batch error:", err);
        if (activeClientIdRef.current !== targetKey) return;
        for (const u of updatesToSend) {
          const k = u.field ? `${u.sheetRow}_${u.field}` : `${u.sheetRow}_${u.colIdx}`;
          if (!pendingUpdatesRef.current.has(k)) pendingUpdatesRef.current.set(k, u);
        }
        for (const n of notesToSend) {
          const k = `${n.sheetRow}_${n.colIdx}`;
          if (!pendingNotesRef.current.has(k)) pendingNotesRef.current.set(k, n);
        }
        const safeErr = isSysAdmin
          ? err.message || "Failed to save changes"
          : sanitizeSpreadsheetTerms(err.message || "Failed to save changes");
        setSaveStatus("error");
        setSaveErrorMsg(safeErr);
        toast.error(safeErr, { id: "budget-save-error" });
        setError(safeErr);
      } finally {
        inFlightSavesRef.current = Math.max(0, inFlightSavesRef.current - 1);
        if (activeClientIdRef.current === targetKey) {
          if (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0) {
            if (!saveTimeoutRef.current && inFlightSavesRef.current === 0) {
              saveTimeoutRef.current = setTimeout(() => {
                saveTimeoutRef.current = null;
                flushPendingSaves();
              }, 120);
            }
          } else if (inFlightSavesRef.current === 0) {
            setSaveStatus((prev) => (prev === "error" ? "error" : "saved"));
            if (savedBadgeTimeoutRef.current) clearTimeout(savedBadgeTimeoutRef.current);
            savedBadgeTimeoutRef.current = setTimeout(() => {
              setSaveStatus((cur) => (cur === "saved" ? "idle" : cur));
            }, 2500);
          }
        }
      }
    },
    [getClientId, fetchBudgetData, invalidateCachedClientData, isAdmin, isSysAdmin, setCachedClientData, selectedFyIdx, activeFyStartYm, onMutated]
  );

  const queueBatchSave = useCallback(
    (updates = [], notes = [], { immediate = false } = {}) => {
      if (!isAdmin || !selectedClientRef.current) return Promise.resolve();
      if (updates.length === 0 && notes.length === 0) return Promise.resolve();

      applyOptimisticEdits(updates, notes);

      for (const u of updates) {
        const k = u.field ? `${u.sheetRow}_${u.field}` : `${u.sheetRow}_${u.colIdx}`;
        pendingUpdatesRef.current.set(k, u);
      }
      for (const n of notes) {
        pendingNotesRef.current.set(`${n.sheetRow}_${n.colIdx}`, n);
      }

      setSaveStatus("saving");
      setSaveErrorMsg("");
      dismissToast("budget-save-error");
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }

      if (immediate) {
        return flushPendingSaves();
      }
      saveTimeoutRef.current = setTimeout(() => {
        saveTimeoutRef.current = null;
        flushPendingSaves();
      }, 380);
      return Promise.resolve();
    },
    [applyOptimisticEdits, flushPendingSaves, isAdmin]
  );

  const handleUpdateCell = useCallback(
    async (sheetRow, colIdx, newValue, confirmFormulaOverride = false) => {
      if (!isAdmin || !selectedClient) return;
      const isExpenseMonthCell = sheetRow >= 149 && sheetRow <= 251 && isBudgetMonthColIdx(colIdx);
      const effectiveVal =
        isExpenseMonthCell && String(newValue ?? "").trim() === "" ? 0 : newValue;
      if (isExpenseMonthCell && !confirmFormulaOverride) {
        const oldRaw = budgetData?.matrix?.[sheetRow - 1]?.[colIdx]?.v ?? "";
        const oldNum = parseNum(oldRaw);
        const nextNum = parseNum(effectiveVal);
        const strNext = String(effectiveVal ?? "").trim();
        if (strNext.startsWith("=") || Math.abs(oldNum - nextNum) > 0.004 || String(oldRaw).trim() !== strNext) {
          setExpHistory((prev) => ({
            undoStack: [
              ...prev.undoStack.slice(-49),
              {
                label: "Edited expense amount",
                items: [{ sheetRow, colIdx, oldValue: oldRaw === "" ? 0 : oldNum, newValue: strNext.startsWith("=") ? strNext : nextNum }],
              },
            ],
            redoStack: [],
          }));
        }
      }
      await queueBatchSave(
        [{ sheetRow, colIdx, value: effectiveVal }],
        [],
        { immediate: !isExpenseMonthCell || confirmFormulaOverride }
      );
    },
    [isAdmin, selectedClient, budgetData?.matrix, queueBatchSave]
  );

  // ───────────────────────────────────────────────────────────────────────────
  // CELL NOTE HANDLERS (VIEW / EDIT / DELETE CELL NOTES)
  // ───────────────────────────────────────────────────────────────────────────
  const handleOpenNoteModal = (sheetRow, colIdx, title, subtitle = "") => {
    const currentNote = matrix[sheetRow - 1]?.[colIdx]?.note || "";
    if (!isAdmin && !currentNote) return;
    const cleanTitle = !isSysAdmin && title ? sanitizeSpreadsheetTerms(title.replace(/^Cell note:\s*/i, "Note: ")) : (title || (isSysAdmin ? "Cell note" : "Note"));
    const cleanSubtitle = isSysAdmin
      ? (subtitle || `Budget row ${sheetRow}, column ${colIndexToLetter(colIdx + 1)}`)
      : sanitizeSpreadsheetTerms((subtitle || "").replace(/\s*\(?Row\s+\d+,?\s*Col\s+[A-Z]+\)?/gi, "").replace(/\s*\(?Row\s+\d+\)?/gi, "")).trim();
    setNoteModalData({
      sheetRow,
      colIdx,
      title: cleanTitle,
      subtitle: cleanSubtitle,
      initialNote: currentNote,
    });
  };

  const handleSaveCellNote = async (newNote) => {
    if (!isAdmin || !noteModalData || !selectedClient) return;
    const { sheetRow, colIdx } = noteModalData;
    await queueBatchSave([], [{ sheetRow, colIdx, note: newNote }], { immediate: true });
    toast.success(isSysAdmin ? `Updated note on Row ${sheetRow}` : "Note updated", {
      id: "budget-save-success",
      duration: 3000,
    });
  };

  // ───────────────────────────────────────────────────────────────────────────
  // SPREAD ROW HANDLER (FOR ROWS 5 & 13 ACROSS ACTIVE FY)
  // ───────────────────────────────────────────────────────────────────────────
  const handleSpreadRow = async (sheetRow, annualValStr, confirmFormulaOverride = false, customValues = null) => {
    if (!isAdmin || !selectedClient || !sheetRow) return;
    const targetClient = selectedClient;
    const targetKey = getClientId(targetClient);
    const isConfirmedOverride = confirmFormulaOverride === true;
    const isCustom = Array.isArray(customValues) && customValues.length === 12;
    const cleanNum = isCustom
      ? customValues.reduce((acc, v) => acc + Math.round(Number(v) || 0), 0)
      : parseNum(annualValStr);
    const monthlyVal = Math.round(cleanNum / 12);
    const startColIdx = fyCols[0];
    const endColIdx = fyCols[11];
    const startColLetter = colIndexToLetter(startColIdx + 1);
    const endColLetter = colIndexToLetter(endColIdx + 1);
    const values = isCustom
      ? customValues.map((v) => Math.round(Number(v) || 0))
      : Array(12).fill(monthlyVal);

    setSavingSpread(true);
    const seqAtSpread = mutationSeqRef.current + 1;
    applyOptimisticEdits(
      fyCols.map((cIdx, mIdx) => ({ sheetRow, colIdx: cIdx, value: values[mIdx] })),
      []
    );

    try {
      const res = await fetch("/api/triage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "spread_view_row",
          clientId: targetKey,
          sheetRow,
          startColLetter,
          endColLetter,
          values,
          rowDescription:
            sheetRow === 5
              ? isIncomeMode
                ? "Confirmed income"
                : "Confirmed revenue"
              : directCostsMode === "Pass-through"
                ? "Pass-through costs"
                : "Direct costs",
          clientName: selectedClient.clientName,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });

      const data = await res.json();
      if (activeClientIdRef.current !== targetKey) return;
      if (data?.requiresFormulaOverride) {
        setSavingSpread(false);
        setSpreadModal((prev) => ({ ...prev, isOpen: false, spreadType: "even", firstMonthAmount: "" }));
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleSpreadRow(sheetRow, annualValStr, true, customValues),
          onCancelAction: () => fetchBudgetData(targetClient, true),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to spread row across months");
      }

      if (
        data.updatedMatrix &&
        mutationSeqRef.current === seqAtSpread &&
        pendingUpdatesRef.current.size === 0 &&
        pendingNotesRef.current.size === 0
      ) {
        setBudgetData((prev) =>
          prev
            ? {
                ...prev,
                matrix: data.updatedMatrix,
                ...(data.clientTargets ? { clientTargets: data.clientTargets } : {}),
              }
            : prev
        );
      }
      invalidateCachedClientData(targetKey, "budget");
      invalidateCachedClientData(targetKey, ["portal_budget", "portal_perf", "views", "nbtofind", "dashboard", "expenses", "cash"]);
      onMutated?.();
      toast.success(
        isCustom
          ? `Applied stepped spread totalling ${formatMoney(cleanNum)} across ${activeFyLabel}`
          : `Spread ${formatMoney(cleanNum)} evenly across ${activeFyLabel}`,
        { id: "budget-save-success", duration: 3500 }
      );
    } catch (err) {
      console.error("spread_view_row error:", err);
      if (activeClientIdRef.current === targetKey) {
        const msg = err.message || "Failed to spread row";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        fetchBudgetData(targetClient, true);
      }
    } finally {
      setSavingSpread(false);
      setSpreadModal((prev) => ({ ...prev, isOpen: false, spreadType: "even", firstMonthAmount: "" }));
    }
  };

  const formatBudgetCellSeed = useCallback((sheetRow, colIdx, rawVal) => {
    let val = rawVal ?? "";
    const scalarMapped = mapBudgetColToCanonicalScalar(colIdx);
    const canonColIdx = scalarMapped ? scalarMapped.scalarIdx : colIdx;
    if (canonColIdx === 4 || (sheetRow === 142 && canonColIdx === 1)) {
      const str = String(val).trim();
      if (str === "" || str.startsWith("=")) return str;
      if (!str.includes("%")) {
        const n = parseFloat(str.replace(/[,\s]/g, ""));
        if (Number.isFinite(n) && n >= 0 && n <= 1) {
          return String(Math.round(n * 10000) / 100);
        }
      }
      val = str.replace(/%/g, "").trim();
    } else if (isBudgetMonthColIdx(colIdx) || (sheetRow >= 58 && sheetRow <= 112 && canonColIdx === 1)) {
      val = String(val).replace(/[£$€,\s]/g, "").trim();
    }
    return val;
  }, []);

  // ───────────────────────────────────────────────────────────────────────────
  // CLIENT TARGETS STATE & HANDLERS (BOTTOM OF BUDGET SCREEN)
  // ───────────────────────────────────────────────────────────────────────────
  // (activeFyStartYm is derived earlier above computedModel so per-FY lists & rules share the same value)

  const activeFyMonthYms = useMemo(() => {
    const out = [];
    for (let m = 0; m < 12; m++) {
      const parsedIso = currentFy?.months?.[m]?.parsed?.isoMonth;
      if (parsedIso && ISO_YM_RE.test(parsedIso)) {
        out.push(parsedIso);
        continue;
      }
      const rawHdr = String(row0[fyCols[m]]?.v || "").trim();
      const d = parseSheetDate(rawHdr);
      if (d && !Number.isNaN(d.getTime())) {
        out.push(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`);
        continue;
      }
      if (activeFyStartYm && ISO_YM_RE.test(activeFyStartYm)) {
        const [sy, sm] = activeFyStartYm.split("-").map(Number);
        const dt = new Date(Date.UTC(sy, sm - 1 + m, 1));
        out.push(`${dt.getUTCFullYear()}-${String(dt.getUTCMonth() + 1).padStart(2, "0")}`);
      } else {
        out.push("");
      }
    }
    return out;
  }, [currentFy?.months, row0, fyCols, activeFyStartYm]);

  const useBudgetTargetsForFy = useMemo(() => {
    const ct = budgetData?.clientTargets;
    if (!ct) return false;
    if (activeFyStartYm && Object.prototype.hasOwnProperty.call(ct.useBudgetByFy || {}, activeFyStartYm)) {
      return Boolean(ct.useBudgetByFy[activeFyStartYm]);
    }
    return Boolean(ct.defaultUseBudget);
  }, [budgetData?.clientTargets, activeFyStartYm]);

  const activeTargetValues = useMemo(() => {
    if (useBudgetTargetsForFy) {
      return Array.from({ length: 12 }, (_, m) => Number(computedModel?.totalRev?.[m]) || 0);
    }
    const ct = budgetData?.clientTargets;
    return activeFyMonthYms.map((ym) => {
      if (ym && ct?.customTargetsByYm && Object.prototype.hasOwnProperty.call(ct.customTargetsByYm, ym)) {
        return Number(ct.customTargetsByYm[ym]) || 0;
      }
      if (ym && ct?.effectiveTargetsByYm && Object.prototype.hasOwnProperty.call(ct.effectiveTargetsByYm, ym)) {
        return Number(ct.effectiveTargetsByYm[ym]) || 0;
      }
      return 0;
    });
  }, [useBudgetTargetsForFy, computedModel?.totalRev, budgetData?.clientTargets, activeFyMonthYms]);

  const activeTargetTotal = useMemo(
    () => activeTargetValues.reduce((sum, v) => sum + (Number(v) || 0), 0),
    [activeTargetValues]
  );

  const activeQuarterlyTargets = useMemo(() => {
    return [0, 1, 2, 3].map((q) => {
      const s = q * 3;
      return (
        (Number(activeTargetValues[s]) || 0) +
        (Number(activeTargetValues[s + 1]) || 0) +
        (Number(activeTargetValues[s + 2]) || 0)
      );
    });
  }, [activeTargetValues]);

  const persistClientTargets = useCallback(
    async ({ useBudget, monthlyTargetsByYm, spreadAnnualTotal, successMsg }) => {
      if (!isAdmin || !selectedClient || !activeFyStartYm) return;
      const targetClient = selectedClient;
      const targetKey = getClientId(targetClient);
      setSavingTargets(true);
      setSaveStatus("saving");
      setSaveErrorMsg("");
      dismissToast("budget-save-error");
      try {
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_targets",
            clientName: targetClient.clientName,
            clientId: targetKey,
            fyStartYm: activeFyStartYm,
            fyIdx: selectedFyIdx,
            ...(typeof useBudget === "boolean" ? { useBudget } : {}),
            ...(monthlyTargetsByYm ? { monthlyTargetsByYm } : {}),
            ...(spreadAnnualTotal !== undefined ? { spreadAnnualTotal } : {}),
          }),
        });
        const data = await res.json();
        if (activeClientIdRef.current !== targetKey) return;
        if (!res.ok || !data.success) {
          throw new Error(data?.error || "Failed to save targets");
        }
        if (data.clientTargets) {
          setBudgetData((prev) => {
            if (!prev) return prev;
            const nextData = { ...prev, clientTargets: data.clientTargets };
            if (targetKey) setCachedClientData(targetKey, "budget", nextData);
            return nextData;
          });
        }
        if (targetKey) {
          invalidateCachedClientData(targetKey, ["portal_budget", "views", "nbtofind", "dashboard"]);
          onMutated?.();
        }
        setSaveStatus("saved");
        if (savedBadgeTimeoutRef.current) clearTimeout(savedBadgeTimeoutRef.current);
        savedBadgeTimeoutRef.current = setTimeout(() => {
          setSaveStatus((cur) => (cur === "saved" ? "idle" : cur));
        }, 2500);
        if (successMsg) {
          toast.success(successMsg, { id: "budget-save-success", duration: 3500 });
        }
      } catch (err) {
        if (activeClientIdRef.current !== targetKey) return;
        const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to save targets");
        setSaveStatus("error");
        setSaveErrorMsg(msg || "Failed to save targets");
        toast.error(msg || "Failed to save targets", { id: "budget-save-error" });
        setError(msg || "Failed to save targets");
        fetchBudgetData(targetClient, true);
      } finally {
        if (activeClientIdRef.current === targetKey) {
          setSavingTargets(false);
        }
      }
    },
    [
      isAdmin,
      selectedClient,
      activeFyStartYm,
      selectedFyIdx,
      getClientId,
      setCachedClientData,
      invalidateCachedClientData,
      isSysAdmin,
      fetchBudgetData,
      onMutated,
    ]
  );

  const handleToggleUseBudgetTargets = useCallback(
    async (checked) => {
      if (!isAdmin || !selectedClient || !activeFyStartYm) return;
      const targetKey = getClientId(selectedClient);
      let monthlySnapshot;
      if (!checked) {
        monthlySnapshot = {};
        for (let m = 0; m < 12; m++) {
          const ym = activeFyMonthYms[m];
          if (ym && ISO_YM_RE.test(ym)) {
            monthlySnapshot[ym] = Number(activeTargetValues[m]) || 0;
          }
        }
      }
      // Optimistic update
      setBudgetData((prev) => {
        if (!prev?.clientTargets) return prev;
        const nextUse = { ...(prev.clientTargets.useBudgetByFy || {}), [activeFyStartYm]: Boolean(checked) };
        const nextCustom = { ...(prev.clientTargets.customTargetsByYm || {}), ...(monthlySnapshot || {}) };
        const nextEff = { ...(prev.clientTargets.effectiveTargetsByYm || {}), ...(monthlySnapshot || {}) };
        const nextData = {
          ...prev,
          clientTargets: {
            ...prev.clientTargets,
            useBudgetByFy: nextUse,
            customTargetsByYm: nextCustom,
            effectiveTargetsByYm: nextEff,
          },
        };
        if (targetKey) setCachedClientData(targetKey, "budget", nextData);
        return nextData;
      });
      await persistClientTargets({
        useBudget: Boolean(checked),
        ...(monthlySnapshot ? { monthlyTargetsByYm: monthlySnapshot } : {}),
        successMsg: checked
          ? `Targets for ${activeFyLabel} linked to budget figures`
          : `Custom targets enabled for ${activeFyLabel}`,
      });
    },
    [
      isAdmin,
      selectedClient,
      activeFyStartYm,
      activeFyMonthYms,
      activeTargetValues,
      activeFyLabel,
      getClientId,
      setCachedClientData,
      persistClientTargets,
    ]
  );

  const applyTargetMonthUpdates = useCallback(
    async (updatesMap, successMsg = "Updated targets") => {
      if (!isAdmin || !selectedClient || !activeFyStartYm || useBudgetTargetsForFy) return;
      const entries = Object.entries(updatesMap || {}).filter(([ym]) => ISO_YM_RE.test(ym));
      if (entries.length === 0) return;
      const targetKey = getClientId(selectedClient);
      setBudgetData((prev) => {
        if (!prev?.clientTargets) return prev;
        const nextCustom = { ...(prev.clientTargets.customTargetsByYm || {}) };
        const nextEff = { ...(prev.clientTargets.effectiveTargetsByYm || {}) };
        for (const [ym, val] of entries) {
          nextCustom[ym] = val;
          nextEff[ym] = val;
        }
        const nextData = {
          ...prev,
          clientTargets: {
            ...prev.clientTargets,
            useBudgetByFy: { ...(prev.clientTargets.useBudgetByFy || {}), [activeFyStartYm]: false },
            customTargetsByYm: nextCustom,
            effectiveTargetsByYm: nextEff,
          },
        };
        if (targetKey) setCachedClientData(targetKey, "budget", nextData);
        return nextData;
      });
      await persistClientTargets({
        useBudget: false,
        monthlyTargetsByYm: Object.fromEntries(entries),
        successMsg,
      });
    },
    [
      isAdmin,
      selectedClient,
      activeFyStartYm,
      useBudgetTargetsForFy,
      getClientId,
      setCachedClientData,
      persistClientTargets,
    ]
  );

  const handleSpreadTargets = useCallback(
    async (annualValStr, customValues = null) => {
      if (!isAdmin || !selectedClient || !activeFyStartYm) return;
      const isCustom = Array.isArray(customValues) && customValues.length === 12;
      const cleanNum = isCustom
        ? customValues.reduce((acc, v) => acc + Math.round(Number(v) || 0), 0)
        : parseFiniteTargetNumber(annualValStr) ?? parseNum(annualValStr);
      const monthlyVal = Math.round(cleanNum / 12);
      const monthlyUpdates = {};
      for (let m = 0; m < 12; m++) {
        const ym = activeFyMonthYms[m];
        if (ym && ISO_YM_RE.test(ym)) {
          monthlyUpdates[ym] = isCustom ? Math.round(Number(customValues[m]) || 0) : monthlyVal;
        }
      }
      setSavingSpread(true);
      const targetKey = getClientId(selectedClient);
      setBudgetData((prev) => {
        if (!prev?.clientTargets) return prev;
        const nextCustom = { ...(prev.clientTargets.customTargetsByYm || {}), ...monthlyUpdates };
        const nextEff = { ...(prev.clientTargets.effectiveTargetsByYm || {}), ...monthlyUpdates };
        const nextData = {
          ...prev,
          clientTargets: {
            ...prev.clientTargets,
            useBudgetByFy: { ...(prev.clientTargets.useBudgetByFy || {}), [activeFyStartYm]: false },
            customTargetsByYm: nextCustom,
            effectiveTargetsByYm: nextEff,
          },
        };
        if (targetKey) setCachedClientData(targetKey, "budget", nextData);
        return nextData;
      });
      try {
        if (isCustom) {
          await persistClientTargets({
            useBudget: false,
            monthlyTargetsByYm: monthlyUpdates,
            successMsg: `Applied stepped spread totalling ${formatMoney(cleanNum)} across ${activeFyLabel} targets`,
          });
        } else {
          await persistClientTargets({
            spreadAnnualTotal: cleanNum,
            successMsg: `Spread ${formatMoney(cleanNum)} evenly across ${activeFyLabel} targets`,
          });
        }
      } finally {
        setSavingSpread(false);
        setSpreadModal((prev) => ({ ...prev, isOpen: false, spreadType: "even", firstMonthAmount: "" }));
      }
    },
    [
      isAdmin,
      selectedClient,
      activeFyStartYm,
      activeFyMonthYms,
      activeFyLabel,
      formatMoney,
      getClientId,
      setCachedClientData,
      persistClientTargets,
    ]
  );

  const prevFySpreadSuggestions = useMemo(() => {
    const prevFy = budgetData?.prevFyRevenueByFyIdx?.[selectedFyIdx] || null;
    return buildRevenueSpreadSuggestions(prevFy, { isIncomeMode });
  }, [budgetData?.prevFyRevenueByFyIdx, selectedFyIdx, isIncomeMode]);

  const steppedSpreadPreview = useMemo(() => {
    if (!spreadModal.isOpen || spreadModal.spreadType !== "stepped") return null;
    if (String(spreadModal.annualTotal || "").trim() === "" || String(spreadModal.firstMonthAmount || "").trim() === "") {
      return null;
    }
    const annual = parseNum(spreadModal.annualTotal);
    const first = parseNum(spreadModal.firstMonthAmount);
    return computeSteppedMonthlySpread(annual, first);
  }, [spreadModal.isOpen, spreadModal.spreadType, spreadModal.annualTotal, spreadModal.firstMonthAmount]);

  useEffect(() => {
    if (!targetFillDragState) return;
    const handleMouseMove = (e) => {
      const drag = targetFillDragRef.current;
      if (!drag || typeof document === "undefined") return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const cellEl = el?.closest?.('[data-budget-drag-section="targets"]');
      if (cellEl) {
        const nextMIdx = parseInt(cellEl.getAttribute("data-budget-midx"), 10);
        if (Number.isInteger(nextMIdx) && nextMIdx !== drag.targetMIdx) {
          const updated = { ...drag, targetMIdx: nextMIdx };
          targetFillDragRef.current = updated;
          setTargetFillDragState(updated);
        }
      }
    };
    const handleMouseUp = () => {
      const drag = targetFillDragRef.current;
      targetFillDragRef.current = null;
      setTargetFillDragState(null);
      if (!drag) return;
      const minM = Math.min(drag.startMIdx, drag.targetMIdx);
      const maxM = Math.max(drag.startMIdx, drag.targetMIdx);
      if (minM === maxM) return;
      const updatesMap = {};
      let count = 0;
      for (let m = minM; m <= maxM; m++) {
        if (m === drag.startMIdx) continue;
        const ym = activeFyMonthYms[m];
        if (ym && ISO_YM_RE.test(ym)) {
          updatesMap[ym] = drag.value;
          count += 1;
        }
      }
      if (count > 0) {
        applyTargetMonthUpdates(updatesMap, `Filled ${count} target amount${count === 1 ? "" : "s"}`);
      }
    };
    const handleKeyEscape = (e) => {
      if (e.key === "Escape") {
        targetFillDragRef.current = null;
        setTargetFillDragState(null);
      }
    };
    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
    window.addEventListener("keydown", handleKeyEscape);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
      window.removeEventListener("keydown", handleKeyEscape);
    };
  }, [targetFillDragState, activeFyMonthYms, applyTargetMonthUpdates]);

  // ───────────────────────────────────────────────────────────────────────────
  // CSV EXPORT
  // ───────────────────────────────────────────────────────────────────────────
  const handleDownloadCSV = () => {
    const dateStr = new Date().toISOString().split("T")[0];
    const yearLabel = effectiveFyLabel.replace(/\s+/g, "_");
    const exportRows = [];

    exportRows.push([`${pageTitle}: ${effectiveFyLabel}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...effectiveMonthHeaders, "", "Total"]);

    tableRows.forEach((r, rIdx) => {
      if (r.type === "section") {
        exportRows.push([r.label]);
      } else if (r.type !== "spacer") {
        if (r.isRedacted) {
          exportRows.push([r.label, ...Array(12).fill("—"), "", "—"]);
          return;
        }
        const rowVals = Array.from({ length: 12 }).map((_, mIdx) => {
          const val = r.data[mIdx];
          return r.isCurrency ? formatMoney(val) : formatPctDisplay(val);
        });
        const totalVal = r.isCurrency ? formatMoney(r.data[12]) : formatPctDisplay(r.data[12]);
        exportRows.push([r.label, ...rowVals, "", totalVal]);

        const expKey = r.ddType || String(rIdx);
        if (expansionsEnabled && r.ddType && r.ddType !== "corpTax" && expandedRows[expKey]) {
          const nodes = getBudgetRowExpNodes(r);
          const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSubNodes, (node) => [
            `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`,
            ...(node.monthlyValues || []).map((v) => formatMoney(v)),
            "",
            formatMoney(node.totalValue),
          ]);
          exportRows.push(...subCsvRows);
        }
      }
    });

    downloadCsv(`Pulse_Budget_Overview_${yearLabel}_${dateStr}.csv`, exportRows);
  };

  // ───────────────────────────────────────────────────────────────────────────
  // SUB-SECTION DATA EXTRACTION & FILTERING
  // ───────────────────────────────────────────────────────────────────────────
  // 1. Salaries & Dividends (Rows 58 to 112, plus Row 119)
  const salaryRows = useMemo(() => {
    const list = [];
    for (let r = 58; r <= 112; r++) {
      const row = matrix[r - 1];
      if (!row) continue;
      const name = String(row[activeMetaCols.nameCol]?.v || "").trim();
      const equivVal = parseNum(row[activeMetaCols.equivCol]?.v);
      const hasContent = Boolean(
        name ||
        equivVal > 0 ||
        fyCols.some((cIdx) => Math.abs(parseNum(row[cIdx]?.v)) > 0.005)
      );
      list.push({ sheetRow: r, row, hasContent, name });
    }
    return list;
  }, [matrix, activeMetaCols, fyCols]);

  const handleToggleSalarySort = useCallback((key) => {
    setSalarySort((prev) => {
      if (prev.key === key) {
        return { key, dir: prev.dir === "asc" ? "desc" : "asc" };
      }
      const defaultAsc = key === "name" || key === "startDate" || key === "endDate";
      return { key, dir: defaultAsc ? "asc" : "desc" };
    });
  }, []);

  const filteredSalaryRows = useMemo(() => {
    const filtered = salaryRows.filter(({ hasContent, name }) => {
      if (!hasContent) return false;
      if (salariesSearch.trim()) {
        return name.toLowerCase().includes(salariesSearch.toLowerCase().trim());
      }
      return true;
    });

    if (salarySort.key === "manual") {
      return [...filtered].sort((a, b) => a.sheetRow - b.sheetRow);
    }

    const dirMult = salarySort.dir === "desc" ? -1 : 1;
    const isDateSort = salarySort.key === "startDate" || salarySort.key === "endDate";

    const getSortVal = (item) => {
      const { sheetRow, row, name } = item;
      const calcSalaryRow = computedModel?.salaryByRow?.[sheetRow] || null;
      switch (salarySort.key) {
        case "name":
          return String(name || "").trim();
        case "equivSalary":
          return parseNum(row[activeMetaCols.equivCol]?.v);
        case "fteSalary":
        case "fte":
        case "pensionOptIn": {
          const meta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
          const salFields = resolveBudgetSalaryFields({
            equivSalary: parseNum(row[activeMetaCols.equivCol]?.v),
            fteSalary: meta?.fteSalary,
            fte: meta?.fte,
            pensionOptIn: meta?.pensionOptIn,
          });
          if (salarySort.key === "fteSalary") return salFields.fteSalary;
          if (salarySort.key === "fte") return salFields.fte;
          return salFields.hasPension ? 1 : 0;
        }
        case "startDate":
          return parseBudgetDateToSerial(row[activeMetaCols.startCol]?.v);
        case "endDate":
          return parseBudgetDateToSerial(row[activeMetaCols.endCol]?.v);
        case "deliveryPct":
          return parsePct(row[activeMetaCols.delCol]?.v);
        case "total":
          return calcSalaryRow
            ? Number(calcSalaryRow.total) || 0
            : fyCols.reduce((s, cIdx) => s + parseNum(row[cIdx]?.v), 0);
        default: {
          if (salarySort.key.startsWith("month_")) {
            const mIdx = parseInt(salarySort.key.slice(6), 10);
            if (Number.isInteger(mIdx) && mIdx >= 0 && mIdx < fyCols.length) {
              return calcSalaryRow?.months?.[mIdx]?.value ?? parseNum(row[fyCols[mIdx]]?.v);
            }
          }
          return String(name || "").trim();
        }
      }
    };

    return [...filtered].sort((a, b) => {
      const va = getSortVal(a);
      const vb = getSortVal(b);
      if (isDateSort) {
        const aMissing = va === null || va === undefined;
        const bMissing = vb === null || vb === undefined;
        if (aMissing && !bMissing) return 1;
        if (!aMissing && bMissing) return -1;
        if (!aMissing && !bMissing && va !== vb) return (va - vb) * dirMult;
      } else if (salarySort.key === "name") {
        const cmp = String(va).localeCompare(String(vb), undefined, { sensitivity: "base" });
        if (cmp !== 0) return cmp * dirMult;
      } else if (va !== vb) {
        return ((Number(va) || 0) - (Number(vb) || 0)) * dirMult;
      }
      const nameCmp = String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" });
      if (nameCmp !== 0) return nameCmp;
      return a.sheetRow - b.sheetRow;
    });
  }, [salaryRows, salariesSearch, salarySort, computedModel, fyCols, activeMetaCols, activeItemMetaByRow]);

  const activeEmployeeCount = useMemo(() => {
    return salaryRows.filter((s) => s.hasContent).length;
  }, [salaryRows]);

  const activeSalaryEmployees = useMemo(() => {
    const itemMetaByRow = activeItemMetaByRow;
    return salaryRows
      .filter((s) => String(s.name || "").trim() !== "")
      .map((s) => {
        const meta = itemMetaByRow[s.sheetRow] || itemMetaByRow[String(s.sheetRow)] || null;
        const salFields = resolveBudgetSalaryFields({
          equivSalary: parseNum(s.row[activeMetaCols.equivCol]?.v),
          fteSalary: meta?.fteSalary,
          fte: meta?.fte,
          pensionOptIn: meta?.pensionOptIn,
        });
        return {
          sheetRow: s.sheetRow,
          employeeId: meta?.id || null,
          budgetItemUuid: meta?.id || null,
          id: meta?.id || null,
          name: s.name,
          equivSalary: salFields.equivSalary,
          fteSalary: salFields.fteSalary,
          fte: salFields.fte,
          pensionOptIn: salFields.hasPension,
          pension: salFields.hasPension ? "Yes" : "No",
          startDate: s.row?.[activeMetaCols.startCol]?.v || "",
          endDate: s.row?.[activeMetaCols.endCol]?.v || "",
          deliveryPct: s.row?.[activeMetaCols.delCol]?.v || "0%",
        };
      });
  }, [salaryRows, activeItemMetaByRow, activeMetaCols]);

  const activeBudgetTempAdjCount = useMemo(() => {
    const list = Array.isArray(budgetData?.temporaryAdjustments) ? budgetData.temporaryAdjustments : [];
    let fyStartYmd = "";
    let fyEndYmd = "";
    if (activeFyStartYm && ISO_YM_RE.test(activeFyStartYm)) {
      const [sy, sm] = activeFyStartYm.split("-").map(Number);
      fyStartYmd = `${activeFyStartYm}-01`;
      fyEndYmd = new Date(Date.UTC(sy, sm + 11, 0)).toISOString().slice(0, 10);
    }
    return list.filter((a) => {
      if (!a || (a.scope || "budget") !== "budget" || a.enabled === false) return false;
      if (!a.fy_start_ym || !activeFyStartYm || a.fy_start_ym === activeFyStartYm) return true;
      if (fyStartYmd && fyEndYmd && a.start_date && a.end_date) {
        return String(a.start_date) <= fyEndYmd && String(a.end_date) >= fyStartYmd;
      }
      return false;
    }).length;
  }, [budgetData?.temporaryAdjustments, activeFyStartYm]);

  // 2. Contractors (Rows 126 to 140)
  const contractorRows = useMemo(() => {
    const list = [];
    for (let r = 126; r <= 140; r++) {
      const row = matrix[r - 1];
      if (!row) continue;
      const name = String(row[activeMetaCols.nameCol]?.v || "").trim();
      const hasContent = Boolean(
        name || fyCols.some((cIdx) => parseNum(row[cIdx]?.v) > 0)
      );
      list.push({ sheetRow: r, row, hasContent, name });
    }
    return list;
  }, [matrix, fyCols, activeMetaCols.nameCol]);

  const filteredContractorRows = useMemo(() => {
    return contractorRows.filter(({ hasContent, name }) => {
      if (!hasContent) return false;
      if (contractorsSearch.trim()) {
        return name.toLowerCase().includes(contractorsSearch.toLowerCase().trim());
      }
      return true;
    });
  }, [contractorRows, contractorsSearch]);

  const activeContractorCount = useMemo(() => {
    return contractorRows.filter((c) => c.hasContent).length;
  }, [contractorRows]);

  // 3. Other Expenses (Rows 149 to 251)
  const expenseRows = useMemo(() => {
    const list = [];
    for (let r = 149; r <= 251; r++) {
      const row = matrix[r - 1];
      if (!row) continue;
      const name = String(row[activeMetaCols.nameCol]?.v || "").trim();
      if (isSystemBudgetCommissionExpenseItem({ name })) continue;
      const hasContent = Boolean(
        name || fyCols.some((cIdx) => parseNum(row[cIdx]?.v) > 0)
      );
      list.push({ sheetRow: r, row, hasContent, name });
    }
    return list;
  }, [matrix, fyCols, activeMetaCols.nameCol]);

  const overlappingCommissionCategories = useMemo(() => {
    const hits = [];
    for (const { name, row, hasContent } of expenseRows) {
      if (!hasContent || !isExternalCommissionExpenseCategoryName(name)) continue;
      const rowTot = fyCols.reduce((s, cIdx) => s + Math.abs(parseNum(row[cIdx]?.v)), 0);
      if (rowTot > 0.005) hits.push(name);
    }
    return hits;
  }, [expenseRows, fyCols]);

  const activePlannedBonusCount = useMemo(() => {
    const list = Array.isArray(budgetData?.plannedBonuses) ? budgetData.plannedBonuses : [];
    const ymSet = new Set(activeFyMonthYms || []);
    return list.filter((b) => {
      if (!b || b.enabled === false) return false;
      if (b.fyStartYm && activeFyStartYm) return b.fyStartYm === activeFyStartYm;
      return ymSet.has(b.periodYm);
    }).length;
  }, [budgetData?.plannedBonuses, activeFyStartYm, activeFyMonthYms]);

  const filteredExpenseRows = useMemo(() => {
    return expenseRows.filter(({ hasContent, name, row }) => {
      if (!hasContent) return false;
      if (expensesFilter !== "all") {
        const isDel = parsePct(row[activeMetaCols.delCol]?.v) > 0;
        if (expensesFilter === "delivery" && !isDel) return false;
        if (expensesFilter === "non-delivery" && isDel) return false;
      }
      if (expensesSearch.trim()) {
        return name.toLowerCase().includes(expensesSearch.toLowerCase().trim());
      }
      return true;
    });
  }, [expenseRows, expensesFilter, expensesSearch, activeMetaCols.delCol]);

  const activeExpenseCount = useMemo(() => {
    return expenseRows.filter((e) => e.hasContent).length;
  }, [expenseRows]);

  const findNextEditableCellForGrid = useCallback(
    (sheetRow, colIdx, dir, { wrapHorizontal = true } = {}) => {
      if (!dir || !fyCols || fyCols.length === 0) return null;

      let sectionRowNums = [];
      let sectionCols = [];
      if (sheetRow === 5 || sheetRow === 13) {
        sectionRowNums = [5, 13];
        sectionCols = fyCols;
      } else if (sheetRow >= 58 && sheetRow <= 112) {
        sectionRowNums = filteredSalaryRows.map((r) => r.sheetRow);
        sectionCols = isSalaryParityFy
          ? [activeMetaCols.nameCol, SEMANTIC_COL_FTE_SALARY, SEMANTIC_COL_FTE, activeMetaCols.delCol]
          : [activeMetaCols.nameCol, activeMetaCols.equivCol, activeMetaCols.delCol];
      } else if (sheetRow === 119) {
        sectionRowNums = [119];
        sectionCols = [4, ...fyCols];
      } else if (sheetRow >= 126 && sheetRow <= 140) {
        sectionRowNums = filteredContractorRows.map((r) => r.sheetRow);
        sectionCols = [activeMetaCols.nameCol, activeMetaCols.delCol, ...fyCols];
      } else if (sheetRow >= 149 && sheetRow <= 251) {
        sectionRowNums = filteredExpenseRows.map((r) => r.sheetRow);
        sectionCols = [activeMetaCols.nameCol, activeMetaCols.delCol, ...fyCols];
      } else {
        return null;
      }

      const rowPos = sectionRowNums.indexOf(sheetRow);
      const colPos = sectionCols.indexOf(colIdx);
      if (rowPos === -1 || colPos === -1) return null;

      const nextCoord = findNextGridCoordinate({
        row: rowPos,
        col: colPos,
        rowCount: sectionRowNums.length,
        colCount: sectionCols.length,
        dir,
        wrapHorizontal,
        isEditable: (r, c) =>
          sectionCols[c] === SEMANTIC_COL_FTE_SALARY ||
          sectionCols[c] === SEMANTIC_COL_FTE ||
          isBudgetCellEditable(sectionRowNums[r], sectionCols[c]),
      });
      if (!nextCoord) return null;
      return {
        sheetRow: sectionRowNums[nextCoord.row],
        colIdx: sectionCols[nextCoord.col],
      };
    },
    [fyCols, filteredSalaryRows, filteredContractorRows, filteredExpenseRows, activeMetaCols, isSalaryParityFy]
  );

  const handleUpdateSemanticSalaryField = useCallback(
    (sheetRow, field, rawVal) => {
      if (!isAdmin || !canViewSalaries || !selectedClient) return;
      if (field === "fteSalary") {
        const cleaned = String(rawVal ?? "").replace(/[£$€,\s]/g, "").trim();
        const num = cleaned === "" ? 0 : parseFloat(cleaned);
        if (!Number.isFinite(num) || num < 0) return;
        queueBatchSave([{ sheetRow, field: "fteSalary", value: Math.round(num * 100) / 100 }], [], { immediate: true });
      } else if (field === "fte") {
        const num = parseFloat(String(rawVal ?? "").trim());
        if (!Number.isFinite(num) || num <= 0 || num > 2) return;
        queueBatchSave([{ sheetRow, field: "fte", value: Math.round(num * 10000) / 10000 }], [], { immediate: true });
      } else if (field === "pensionOptIn") {
        const nextPen = parsePensionOptInFlag(rawVal, true);
        queueBatchSave([{ sheetRow, field: "pensionOptIn", value: nextPen }], [], { immediate: true });
      }
    },
    [isAdmin, canViewSalaries, selectedClient, queueBatchSave]
  );

  // Helper for cell editable options
  const getEditableOpts = (sheetRow, colIdx, cellValue) => {
    if (!isAdmin) return null;
    if (isActiveFySalarySynced && ((sheetRow >= 58 && sheetRow <= 112) || sheetRow === 119)) return null;
    const isSemanticFteSalary = colIdx === SEMANTIC_COL_FTE_SALARY;
    const isSemanticFte = colIdx === SEMANTIC_COL_FTE;
    const isEditable = isSemanticFteSalary || isSemanticFte || isBudgetCellEditable(sheetRow, colIdx);
    if (!isEditable) return null;

    const isEditing = editingCell?.sheetRow === sheetRow && editingCell?.colIdx === colIdx;
    const isSaving = savingKey === `${sheetRow}_${colIdx}`;
    const initialEditVal =
      isSemanticFteSalary || isSemanticFte
        ? String(cellValue ?? "").replace(/[£$€,\s]/g, "").trim()
        : formatBudgetCellSeed(sheetRow, colIdx, cellValue);

    return {
      isEditable,
      isEditing,
      isSaving,
      quickEntry: isEditing ? Boolean(editingCell?.quickEntry) : false,
      selectAllOnFocus: isEditing ? editingCell?.selectAllOnFocus !== false : true,
      editValue: isEditing ? editingCell.editValue : initialEditVal,
      onChangeEditValue: (val) =>
        setEditingCell((prev) => (prev ? { ...prev, editValue: val } : null)),
      onInteraction: () =>
        setEditingCell((prev) => (prev ? { ...prev, quickEntry: false, selectAllOnFocus: false } : null)),
      onCommitEdit: async (overrideVal, { moveDirection = null, viaKey = false } = {}) => {
        if (viaKey) {
          committedByKeyRef.current = true;
        } else if (committedByKeyRef.current) {
          committedByKeyRef.current = false;
          return;
        }
        if (cancellingEditRef.current || committingRef.current) return;
        committingRef.current = true;
        const cur = editingCell;
        const rawVal = overrideVal !== undefined ? overrideVal : cur ? cur.editValue : "";
        const nextCellTarget = moveDirection ? findNextEditableCellForGrid(sheetRow, colIdx, moveDirection) : null;

        setEditingCell(null);
        if (nextCellTarget) {
          setSelectedExpCell({ sheetRow: nextCellTarget.sheetRow, colIdx: nextCellTarget.colIdx });
          setSelectedTargetMIdx(null);
          scrollGridCellIntoView('[data-budget-active="true"]');
        }

        setTimeout(() => {
          committingRef.current = false;
          committedByKeyRef.current = false;
        }, 60);

        if (!cur && overrideVal === undefined) return;
        if (String(rawVal ?? "") !== String(initialEditVal ?? "")) {
          if (isSemanticFteSalary) {
            handleUpdateSemanticSalaryField(sheetRow, "fteSalary", rawVal);
          } else if (isSemanticFte) {
            handleUpdateSemanticSalaryField(sheetRow, "fte", rawVal);
          } else {
            await handleUpdateCell(sheetRow, colIdx, rawVal);
          }
        }
      },
      onStartEdit: () => {
        cancellingEditRef.current = false;
        committedByKeyRef.current = false;
        setSelectedExpCell({ sheetRow, colIdx });
        setSelectedTargetMIdx(null);
        setEditingCell({
          sheetRow,
          colIdx,
          editValue: initialEditVal,
          selectAllOnFocus: true,
          quickEntry: false,
        });
      },
      onCancelEdit: () => {
        cancellingEditRef.current = true;
        committedByKeyRef.current = true;
        setEditingCell(null);
        setTimeout(() => {
          cancellingEditRef.current = false;
          committedByKeyRef.current = false;
        }, 120);
      },
    };
  };

  // ───────────────────────────────────────────────────────────────────────────
  // OTHER EXPENSES BULK, COPY/PASTE, UNDO/REDO & DRAG-FILL HANDLERS
  // ───────────────────────────────────────────────────────────────────────────
  const applyExpenseChangesWithHistory = useCallback(
    (changes = [], label = "Updated expenses") => {
      if (!isAdmin || !Array.isArray(changes) || changes.length === 0) return;
      const undoItems = changes.map((c) => {
        const curRaw = matrix[c.sheetRow - 1]?.[c.colIdx]?.v ?? "";
        const oldValue = curRaw === "" ? 0 : parseNum(curRaw);
        return { sheetRow: c.sheetRow, colIdx: c.colIdx, oldValue, newValue: c.value };
      });
      setExpHistory((prev) => ({
        undoStack: [...prev.undoStack.slice(-49), { label, items: undoItems }],
        redoStack: [],
      }));
      queueBatchSave(
        changes.map((c) => ({ sheetRow: c.sheetRow, colIdx: c.colIdx, value: c.value })),
        [],
        { immediate: false }
      );
      toast.success(label, { id: "budget-save-success", duration: 3000 });
    },
    [isAdmin, matrix, queueBatchSave]
  );

  const handleExpUndo = useCallback(() => {
    if (!isAdmin) return;
    setExpHistory((prev) => {
      if (prev.undoStack.length === 0) return prev;
      const entry = prev.undoStack[prev.undoStack.length - 1];
      const undoUpdates = entry.items.map((it) => ({
        sheetRow: it.sheetRow,
        colIdx: it.colIdx,
        value: it.oldValue,
      }));
      queueBatchSave(undoUpdates, [], { immediate: false });
      queueMicrotask(() => {
        toast.success(`Undid: ${entry.label}`, { id: "budget-save-success", duration: 2500 });
      });
      return {
        undoStack: prev.undoStack.slice(0, -1),
        redoStack: [...prev.redoStack.slice(-49), entry],
      };
    });
  }, [isAdmin, queueBatchSave]);

  const handleExpRedo = useCallback(() => {
    if (!isAdmin) return;
    setExpHistory((prev) => {
      if (prev.redoStack.length === 0) return prev;
      const entry = prev.redoStack[prev.redoStack.length - 1];
      const redoUpdates = entry.items.map((it) => ({
        sheetRow: it.sheetRow,
        colIdx: it.colIdx,
        value: it.newValue,
      }));
      queueBatchSave(redoUpdates, [], { immediate: false });
      queueMicrotask(() => {
        toast.success(`Redid: ${entry.label}`, { id: "budget-save-success", duration: 2500 });
      });
      return {
        undoStack: [...prev.undoStack.slice(-49), entry],
        redoStack: prev.redoStack.slice(0, -1),
      };
    });
  }, [isAdmin, queueBatchSave]);

  const handleServerPayloadApplied = useCallback(
    (data, message) => {
      const targetClient = selectedClientRef.current;
      mutationSeqRef.current += 1;
      setBudgetData((prev) => {
        if (!prev) return prev;
        const nextData = {
          ...prev,
          ...(data?.updatedMatrix ? { matrix: data.updatedMatrix } : {}),
          ...(typeof data?.perFyListsEnabled === "boolean" ? { perFyListsEnabled: data.perFyListsEnabled } : {}),
          ...(Array.isArray(data?.fyStartYms) ? { fyStartYms: data.fyStartYms } : {}),
          ...(Array.isArray(data?.salaryIncreaseRules) ? { salaryIncreaseRules: data.salaryIncreaseRules } : {}),
          ...(data?.budgetItemMetaByRow ? { budgetItemMetaByRow: data.budgetItemMetaByRow } : {}),
          ...(data?.budgetItemMetaByFyAndRow ? { budgetItemMetaByFyAndRow: data.budgetItemMetaByFyAndRow } : {}),
          ...(data?.clientTargets ? { clientTargets: data.clientTargets } : {}),
          ...(data?.payrollTaxTables ? { payrollTaxTables: data.payrollTaxTables } : {}),
          ...(data?.employmentAllowanceConfig ? { employmentAllowanceConfig: data.employmentAllowanceConfig } : {}),
          ...(Array.isArray(data?.temporaryAdjustments) ? { temporaryAdjustments: data.temporaryAdjustments } : {}),
          ...(data?.statutoryRecoveryConfig ? { statutoryRecoveryConfig: data.statutoryRecoveryConfig } : {}),
          ...(data?.salaryParityMinFyStartYm ? { salaryParityMinFyStartYm: data.salaryParityMinFyStartYm } : {}),
          ...(data?.salaryParityByFy ? { salaryParityByFy: data.salaryParityByFy } : {}),
          ...(data?.assumedDirectCostsByFy ? { assumedDirectCostsByFy: data.assumedDirectCostsByFy } : {}),
          ...(data?.commissionsAssumptionsByFy ? { commissionsAssumptionsByFy: data.commissionsAssumptionsByFy } : {}),
          ...(data?.commissionSuggestionsByFy ? { commissionSuggestionsByFy: data.commissionSuggestionsByFy } : {}),
          ...(data?.nonOperatingByFy ? { nonOperatingByFy: data.nonOperatingByFy } : {}),
          ...(data?.corpTaxConfig ? { corpTaxConfig: data.corpTaxConfig } : {}),
          ...(data?.budgetLocksByFy ? { budgetLocksByFy: data.budgetLocksByFy } : {}),
          ...(data?.salarySyncByFy ? { salarySyncByFy: data.salarySyncByFy } : {}),
          ...(Array.isArray(data?.plannedBonuses) ? { plannedBonuses: data.plannedBonuses } : {}),
          ...(typeof data?.useGpMethod === "boolean" ? { useGpMethod: data.useGpMethod } : {}),
          ...(typeof data?.showStaffCostsRatio === "boolean" ? { showStaffCostsRatio: data.showStaffCostsRatio } : {}),
          ...(typeof data?.commissionsEnabled === "boolean" ? { commissionsEnabled: data.commissionsEnabled } : {}),
          ...(data?.profitSharePct !== undefined ? { profitSharePct: data.profitSharePct } : {}),
          ...(typeof data?.profitShareNone === "boolean" ? { profitShareNone: data.profitShareNone } : {}),
          ...(data?.profitShareAccrual ? { profitShareAccrual: data.profitShareAccrual } : {}),
        };
        const targetKey = getClientId(targetClient);
        if (targetKey) {
          setCachedClientData(targetKey, "budget", nextData);
          invalidateCachedClientData(targetKey, ["portal_budget", "portal_perf", "views", "nbtofind", "dashboard", "expenses", "cash"]);
          onMutated?.();
        }
        return nextData;
      });
      if (message) {
        toast.success(message, { id: "budget-save-success", duration: 3500 });
      }
    },
    [getClientId, setCachedClientData, invalidateCachedClientData, onMutated]
  );

  const handleSetBudgetLockState = useCallback(
    async ({ locked, absorbLiveSalariesOnUnlock = false }) => {
      if (!selectedClient || !activeFyStartYm || lockActionBusy) return;
      setLockActionBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_budget_fy_lock",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            fyIdx: selectedFyIdx,
            fyStartYm: activeFyStartYm,
            locked: Boolean(locked),
            absorbLiveSalariesOnUnlock: Boolean(!locked && absorbLiveSalariesOnUnlock),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed updating budget lock state");
        }
        setUnlockModalOpen(false);
        handleServerPayloadApplied(data, data.message || (locked ? "Budget locked" : "Budget unlocked"));
      } catch (err) {
        const msg = err?.message || "Failed updating budget lock state";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      } finally {
        setLockActionBusy(false);
      }
    },
    [selectedClient, activeFyStartYm, selectedFyIdx, lockActionBusy, handleServerPayloadApplied, isSysAdmin]
  );

  const handleRevertApprovedSnapshot = useCallback(async () => {
    if (!selectedClient || !activeFyStartYm || lockActionBusy) return;
    setLockActionBusy(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "revert_budget_fy_snapshot",
          clientName: selectedClient.clientName,
          clientId: selectedClient.clientId,
          fyIdx: selectedFyIdx,
          fyStartYm: activeFyStartYm,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data?.success) {
        throw new Error(data?.error || "Failed reverting budget snapshot");
      }
      handleServerPayloadApplied(data, data.message || "Reverted budget to last locked snapshot");
    } catch (err) {
      const msg = err?.message || "Failed reverting budget snapshot";
      setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setLockActionBusy(false);
    }
  }, [selectedClient, activeFyStartYm, selectedFyIdx, lockActionBusy, handleServerPayloadApplied, isSysAdmin]);

  const handleToggleSalaryLiveSync = useCallback(
    async (nextEnabled) => {
      if (!selectedClient || !activeFyStartYm || salarySyncBusy || isActiveFyLocked) return;
      setSalarySyncBusy(true);
      setError(null);
      try {
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "set_budget_salary_live_sync",
            clientName: selectedClient.clientName,
            clientId: selectedClient.clientId,
            fyIdx: selectedFyIdx,
            fyStartYm: activeFyStartYm,
            enabled: Boolean(nextEnabled),
          }),
        });
        const data = await res.json();
        if (!res.ok || !data?.success) {
          throw new Error(data?.error || "Failed updating live salary alignment");
        }
        handleServerPayloadApplied(
          data,
          data.message || (nextEnabled ? "Aligned budget salaries with live salaries" : "Turned off live salary alignment")
        );
      } catch (err) {
        const msg = err?.message || "Failed updating live salary alignment";
        setError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      } finally {
        setSalarySyncBusy(false);
      }
    },
    [selectedClient, activeFyStartYm, selectedFyIdx, salarySyncBusy, isActiveFyLocked, handleServerPayloadApplied, isSysAdmin]
  );

  const handleAddExpenseCategory = async (e) => {
    e?.preventDefault?.();
    if (!isAdmin || !selectedClient || addingExpCat) return;
    const cat = newExpCatName.trim();
    if (!cat) return;
    const rawPct = parseFloat(String(newExpDelPct || "0").replace(/[%\s,]/g, ""));
    const clampedPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;

    setAddingExpCat(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_expense_category",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          category: cat,
          deliveryPct: `${clampedPct}%`,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to add expense category");
      }
      setNewExpCatName("");
      setNewExpDelPct("0");
      setExpensesFilter("all");
      handleServerPayloadApplied(data, `Added expense category "${cat}"`);
    } catch (err) {
      const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to add category");
      setError(msg || "Failed to add expense category");
    } finally {
      setAddingExpCat(false);
    }
  };

  const handleAddSalaryEmployee = async (e) => {
    e?.preventDefault?.();
    if (!isAdmin || !canViewSalaries || !selectedClient || addingEmp) return;
    const empName = newEmpName.trim();
    if (!empName) return;
    const rawPct = parseFloat(String(newEmpDelPct || "0").replace(/[%\s,]/g, ""));
    const clampedPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;

    const rawFte = parseFloat(String(newEmpFte || "1").trim());
    const cleanFte = Number.isFinite(rawFte) && rawFte > 0 && rawFte <= 2 ? Math.round(rawFte * 10000) / 10000 : 1;
    const rawSalNum = parseFloat(String(newEmpSalary || "0").replace(/[£$€,\s]/g, ""));
    const cleanSalNum = Number.isFinite(rawSalNum) && rawSalNum >= 0 ? rawSalNum : 0;
    const equivToSend = isSalaryParityFy ? Math.round(cleanSalNum * cleanFte * 100) / 100 : newEmpSalary;

    setAddingEmp(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_salary_employee",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          name: empName,
          equivSalary: equivToSend,
          ...(isSalaryParityFy
            ? { fteSalary: cleanSalNum, fte: cleanFte, pensionOptIn: Boolean(newEmpPension) }
            : {}),
          startDate: newEmpStartDate,
          endDate: newEmpEndDate,
          deliveryPct: `${clampedPct}%`,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to add employee");
      }
      setNewEmpName("");
      setNewEmpSalary("");
      setNewEmpFte("1");
      setNewEmpPension(true);
      setNewEmpStartDate("");
      setNewEmpEndDate("");
      setNewEmpDelPct("0");
      handleServerPayloadApplied(data, `Added employee "${empName}"`);
    } catch (err) {
      const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to add employee");
      setError(msg || "Failed to add employee");
    } finally {
      setAddingEmp(false);
    }
  };

  const handleConfirmDeleteEmployee = async () => {
    if (!isAdmin || !canViewSalaries || !selectedClient || !deleteEmpPrompt || deletingEmp) return;
    setDeletingEmp(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_salary_employee",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          sheetRow: deleteEmpPrompt.sheetRow,
          ...(deleteEmpPrompt.budgetItemUuid ? { budgetItemUuid: deleteEmpPrompt.budgetItemUuid } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to remove employee");
      }
      const deletedLabel = data.deletedName || deleteEmpPrompt.name || "Employee";
      setDeleteEmpPrompt(null);
      handleServerPayloadApplied(data, `Removed employee "${deletedLabel}"`);
    } catch (err) {
      const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to remove employee");
      setError(msg || "Failed to remove employee");
    } finally {
      setDeletingEmp(false);
    }
  };

  const handleAddContractor = async (e) => {
    e?.preventDefault?.();
    if (!isAdmin || !selectedClient || addingContractor) return;
    const cName = newContractorName.trim();
    if (!cName) return;
    const rawPct = parseFloat(String(newContractorDelPct || "100").replace(/[%\s,]/g, ""));
    const clampedPct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 100;

    setAddingContractor(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_contractor",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          name: cName,
          deliveryPct: `${clampedPct}%`,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || "Failed to add contractor");
      }
      setNewContractorName("");
      setNewContractorDelPct("100");
      handleServerPayloadApplied(data, `Added contractor "${cName}"`);
    } catch (err) {
      const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to add contractor");
      setError(msg || "Failed to add contractor");
    } finally {
      setAddingContractor(false);
    }
  };

  const hasOtherFyActivityForSheetRow = useCallback(
    (sheetRow) => {
      const row = matrix?.[sheetRow - 1];
      if (!row) return false;
      const allFyBlocks = [
        [6, 17],
        [21, 32],
        [36, 47],
      ];
      for (let f = 0; f < allFyBlocks.length; f++) {
        if (f === selectedFyIdx) continue;
        const [sC, eC] = allFyBlocks[f];
        for (let c = sC; c <= eC; c++) {
          if (Math.abs(parseNum(row[c]?.v)) > 0.005) return true;
        }
      }
      return false;
    },
    [matrix, selectedFyIdx]
  );

  const openDeleteBudgetRowPrompt = useCallback(
    (kind, sheetRow, name, budgetItemUuid = null) => {
      if (!isAdmin) return;
      const metaId = activeItemMetaByRow?.[sheetRow]?.id || activeItemMetaByRow?.[String(sheetRow)]?.id || null;
      setDeleteBudgetRowPrompt({
        kind,
        sheetRow,
        budgetItemUuid: budgetItemUuid || metaId || matrix?.[sheetRow - 1]?.[activeMetaCols.nameCol]?.id || null,
        name: name || (kind === "contractor" ? "Contractor" : "Expense"),
        otherFyActive: perFyListsEnabled ? false : hasOtherFyActivityForSheetRow(sheetRow),
      });
    },
    [isAdmin, activeItemMetaByRow, hasOtherFyActivityForSheetRow, matrix, activeMetaCols.nameCol, perFyListsEnabled]
  );

  const handleConfirmDeleteBudgetRow = async (scope = "all") => {
    if (!isAdmin || !selectedClient || !deleteBudgetRowPrompt || deletingBudgetRow) return;
    const { kind, sheetRow, budgetItemUuid, name } = deleteBudgetRowPrompt;
    setDeletingBudgetRow(true);
    setError(null);
    try {
      const actionName = kind === "contractor" ? "delete_contractor" : "delete_expense_category";
      const res = await fetch("/api/pma/budget", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: actionName,
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow,
          ...(budgetItemUuid ? { budgetItemUuid } : {}),
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          scope,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data?.error || `Failed to delete ${kind}`);
      }
      setDeleteBudgetRowPrompt(null);
      const deletedLabel = data.deletedName || name || (kind === "contractor" ? "Contractor" : "Expense");
      const msg =
        data.clearedScope === "fy"
          ? `Cleared "${deletedLabel}" for ${activeFyLabel}`
          : `Deleted "${deletedLabel}"`;
      handleServerPayloadApplied(data, msg);
    } catch (err) {
      const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Delete failed");
      setError(msg || "Delete failed");
    } finally {
      setDeletingBudgetRow(false);
    }
  };

  // Close menus on outside click
  useEffect(() => {
    if (!expColMenu && !expCellCtxMenu) return undefined;
    const handleOutside = () => {
      setExpColMenu(null);
      setExpCellCtxMenu(null);
    };
    window.addEventListener("click", handleOutside);
    return () => {
      window.removeEventListener("click", handleOutside);
    };
  }, [expColMenu, expCellCtxMenu]);

  // Clear armed expense and salary row drag handles on mouseup
  useEffect(() => {
    const disarm = () => {
      expDragArmedRowRef.current = null;
      salDragArmedRowRef.current = null;
    };
    window.addEventListener("mouseup", disarm);
    return () => window.removeEventListener("mouseup", disarm);
  }, []);

  const handleReorderSalaryRows = useCallback(
    async (draggedRow, targetRow, position = "before") => {
      if (!isAdmin || !selectedClient || reorderingSalaries || !draggedRow || !targetRow || draggedRow === targetRow) {
        return;
      }
      const visibleRows = filteredSalaryRows.map((r) => r.sheetRow);
      const fromIdx = visibleRows.indexOf(draggedRow);
      if (fromIdx === -1 || visibleRows.indexOf(targetRow) === -1) return;

      const nextVisible = [...visibleRows];
      nextVisible.splice(fromIdx, 1);
      const adjustedTargetIdx = nextVisible.indexOf(targetRow);
      if (adjustedTargetIdx === -1) return;
      const insertIdx = position === "after" ? adjustedTargetIdx + 1 : adjustedTargetIdx;
      nextVisible.splice(insertIdx, 0, draggedRow);

      if (salarySort.key === "manual" && nextVisible.every((r, idx) => r === visibleRows[idx])) return;

      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0) {
        await flushPendingSaves();
      }

      setSalarySort({ key: "manual", dir: "asc" });
      setSelectedExpCell(null);
      setEditingCell(null);

      const targetSlots = [...nextVisible].sort((a, b) => a - b);
      const rowMoveMap = new Map();
      for (let i = 0; i < targetSlots.length; i++) {
        rowMoveMap.set(nextVisible[i], targetSlots[i]);
      }

      mutationSeqRef.current += 1;
      setBudgetData((prev) => {
        if (!prev || !Array.isArray(prev.matrix)) return prev;
        const newMatrix = [...prev.matrix];
        if (perFyListsEnabled) {
          const salColsToSwap = [
            activeMetaCols.nameCol,
            activeMetaCols.equivCol,
            activeMetaCols.startCol,
            activeMetaCols.endCol,
            activeMetaCols.delCol,
            activeMetaCols.costCol,
            ...fyCols,
            totalCol,
          ];
          const srcSlices = targetSlots.map((_, i) => {
            const srcRow = prev.matrix[nextVisible[i] - 1] || [];
            return salColsToSwap.map((c) => srcRow[c]);
          });
          for (let i = 0; i < targetSlots.length; i++) {
            const dstRow = [...(newMatrix[targetSlots[i] - 1] || [])];
            salColsToSwap.forEach((c, idx) => {
              dstRow[c] = srcSlices[i][idx];
            });
            newMatrix[targetSlots[i] - 1] = dstRow;
          }
        } else {
          for (let i = 0; i < targetSlots.length; i++) {
            newMatrix[targetSlots[i] - 1] = prev.matrix[nextVisible[i] - 1];
          }
        }
        let nextMeta = !perFyListsEnabled && prev.budgetItemMetaByRow ? { ...prev.budgetItemMetaByRow } : null;
        if (nextMeta) {
          for (let i = 0; i < targetSlots.length; i++) {
            const srcKey = nextVisible[i];
            const dstKey = targetSlots[i];
            const srcVal = prev.budgetItemMetaByRow[srcKey] ?? prev.budgetItemMetaByRow[String(srcKey)];
            if (srcVal !== undefined) nextMeta[dstKey] = srcVal;
            else delete nextMeta[dstKey];
          }
        }
        let nextMetaByFy =
          activeFyStartYm && prev.budgetItemMetaByFyAndRow?.[activeFyStartYm]
            ? {
                ...prev.budgetItemMetaByFyAndRow,
                [activeFyStartYm]: { ...prev.budgetItemMetaByFyAndRow[activeFyStartYm] },
              }
            : null;
        if (nextMetaByFy && prev.budgetItemMetaByFyAndRow?.[activeFyStartYm]) {
          for (let i = 0; i < targetSlots.length; i++) {
            const srcKey = nextVisible[i];
            const dstKey = targetSlots[i];
            const srcVal =
              prev.budgetItemMetaByFyAndRow[activeFyStartYm][srcKey] ??
              prev.budgetItemMetaByFyAndRow[activeFyStartYm][String(srcKey)];
            if (srcVal !== undefined) nextMetaByFy[activeFyStartYm][dstKey] = srcVal;
            else delete nextMetaByFy[activeFyStartYm][dstKey];
          }
        }
        const nextRules = Array.isArray(prev.salaryIncreaseRules)
          ? prev.salaryIncreaseRules.map((rule) => {
              if (!rule || typeof rule !== "object") return rule;
              if (perFyListsEnabled && activeFyStartYm && String(rule.fyStartYm || "").trim() !== activeFyStartYm) {
                return rule;
              }
              if (rule.scope !== "all") {
                const sr = Number(rule.sheetRow);
                return Number.isInteger(sr) && rowMoveMap.has(sr)
                  ? { ...rule, sheetRow: rowMoveMap.get(sr) }
                  : rule;
              }
              if (Array.isArray(rule.excludedSheetRows) && rule.excludedSheetRows.length > 0) {
                return {
                  ...rule,
                  excludedSheetRows: rule.excludedSheetRows.map((sr) =>
                    rowMoveMap.has(Number(sr)) ? rowMoveMap.get(Number(sr)) : sr
                  ),
                };
              }
              return rule;
            })
          : prev.salaryIncreaseRules;

        return {
          ...prev,
          matrix: newMatrix,
          ...(nextMeta ? { budgetItemMetaByRow: nextMeta } : {}),
          ...(nextMetaByFy ? { budgetItemMetaByFyAndRow: nextMetaByFy } : {}),
          salaryIncreaseRules: nextRules,
        };
      });

      setReorderingSalaries(true);
      setSaveStatus("saving");
      setError(null);
      try {
        const targetClient = selectedClient;
        const targetKey = getClientId(targetClient);
        const orderedBudgetItemUuids = nextVisible
          .map((sr) => activeItemMetaByRow?.[sr]?.id || activeItemMetaByRow?.[String(sr)]?.id || null)
          .filter(Boolean);
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "reorder_salary_rows",
            clientName: targetClient.clientName,
            clientId: targetKey,
            fyIdx: selectedFyIdx,
            ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
            ...(orderedBudgetItemUuids.length === nextVisible.length
              ? { orderedBudgetItemUuids }
              : {}),
            ...(isSysAdmin || orderedBudgetItemUuids.length !== nextVisible.length
              ? { orderedSheetRows: nextVisible }
              : {}),
          }),
        });
        const data = await res.json();
        if (activeClientIdRef.current !== targetKey) return;
        if (!res.ok || !data.success) {
          throw new Error(data?.error || "Failed to reorder employees");
        }
        handleServerPayloadApplied(data, "Reordered budget employees");
        setSaveStatus("saved");
        if (savedBadgeTimeoutRef.current) clearTimeout(savedBadgeTimeoutRef.current);
        savedBadgeTimeoutRef.current = setTimeout(() => {
          setSaveStatus((cur) => (cur === "saved" ? "idle" : cur));
        }, 2500);
      } catch (err) {
        const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to reorder employees");
        setSaveStatus("error");
        setSaveErrorMsg(msg || "Failed to reorder employees");
        toast.error(msg || "Failed to reorder employees", { id: "budget-save-error" });
        setError(msg || "Failed to reorder employees");
        fetchBudgetData(selectedClient, true);
      } finally {
        setReorderingSalaries(false);
      }
    },
    [
      isAdmin,
      selectedClient,
      reorderingSalaries,
      filteredSalaryRows,
      salarySort.key,
      flushPendingSaves,
      getClientId,
      handleServerPayloadApplied,
      isSysAdmin,
      fetchBudgetData,
      perFyListsEnabled,
      activeFyStartYm,
      selectedFyIdx,
      activeMetaCols,
      fyCols,
      totalCol,
      activeItemMetaByRow,
    ]
  );

  const handleReorderExpenseRows = useCallback(
    async (draggedRow, targetRow, position = "before") => {
      if (!isAdmin || !selectedClient || reorderingExpenses || !draggedRow || !targetRow || draggedRow === targetRow) {
        return;
      }
      const visibleRows = filteredExpenseRows.map((r) => r.sheetRow);
      const fromIdx = visibleRows.indexOf(draggedRow);
      if (fromIdx === -1 || visibleRows.indexOf(targetRow) === -1) return;

      const nextVisible = [...visibleRows];
      nextVisible.splice(fromIdx, 1);
      const adjustedTargetIdx = nextVisible.indexOf(targetRow);
      if (adjustedTargetIdx === -1) return;
      const insertIdx = position === "after" ? adjustedTargetIdx + 1 : adjustedTargetIdx;
      nextVisible.splice(insertIdx, 0, draggedRow);

      if (nextVisible.every((r, idx) => r === visibleRows[idx])) return;

      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      if (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0) {
        await flushPendingSaves();
      }

      setSelectedExpCell(null);
      setEditingCell(null);
      setExpColMenu(null);
      setExpCellCtxMenu(null);
      setCopiedExpColumn(null);
      setExpHistory({ undoStack: [], redoStack: [] });

      const targetSlots = [...nextVisible].sort((a, b) => a - b);
      mutationSeqRef.current += 1;
      setBudgetData((prev) => {
        if (!prev || !Array.isArray(prev.matrix)) return prev;
        const newMatrix = [...prev.matrix];
        if (perFyListsEnabled) {
          const expColsToSwap = [
            activeMetaCols.nameCol,
            activeMetaCols.delCol,
            ...fyCols,
            totalCol,
          ];
          const srcSlices = targetSlots.map((_, i) => {
            const srcRow = prev.matrix[nextVisible[i] - 1] || [];
            return expColsToSwap.map((c) => srcRow[c]);
          });
          for (let i = 0; i < targetSlots.length; i++) {
            const dstRow = [...(newMatrix[targetSlots[i] - 1] || [])];
            expColsToSwap.forEach((c, idx) => {
              dstRow[c] = srcSlices[i][idx];
            });
            newMatrix[targetSlots[i] - 1] = dstRow;
          }
        } else {
          for (let i = 0; i < targetSlots.length; i++) {
            newMatrix[targetSlots[i] - 1] = prev.matrix[nextVisible[i] - 1];
          }
        }
        let nextMeta = !perFyListsEnabled && prev.budgetItemMetaByRow ? { ...prev.budgetItemMetaByRow } : null;
        if (nextMeta) {
          for (let i = 0; i < targetSlots.length; i++) {
            const srcKey = nextVisible[i];
            const dstKey = targetSlots[i];
            const srcVal = prev.budgetItemMetaByRow[srcKey] ?? prev.budgetItemMetaByRow[String(srcKey)];
            if (srcVal !== undefined) nextMeta[dstKey] = srcVal;
            else delete nextMeta[dstKey];
          }
        }
        let nextMetaByFy =
          activeFyStartYm && prev.budgetItemMetaByFyAndRow?.[activeFyStartYm]
            ? {
                ...prev.budgetItemMetaByFyAndRow,
                [activeFyStartYm]: { ...prev.budgetItemMetaByFyAndRow[activeFyStartYm] },
              }
            : null;
        if (nextMetaByFy && prev.budgetItemMetaByFyAndRow?.[activeFyStartYm]) {
          for (let i = 0; i < targetSlots.length; i++) {
            const srcKey = nextVisible[i];
            const dstKey = targetSlots[i];
            const srcVal =
              prev.budgetItemMetaByFyAndRow[activeFyStartYm][srcKey] ??
              prev.budgetItemMetaByFyAndRow[activeFyStartYm][String(srcKey)];
            if (srcVal !== undefined) nextMetaByFy[activeFyStartYm][dstKey] = srcVal;
            else delete nextMetaByFy[activeFyStartYm][dstKey];
          }
        }
        return {
          ...prev,
          matrix: newMatrix,
          ...(nextMeta ? { budgetItemMetaByRow: nextMeta } : {}),
          ...(nextMetaByFy ? { budgetItemMetaByFyAndRow: nextMetaByFy } : {}),
        };
      });

      setReorderingExpenses(true);
      setSaveStatus("saving");
      setError(null);
      try {
        const targetClient = selectedClient;
        const targetKey = getClientId(targetClient);
        const orderedBudgetItemUuids = nextVisible
          .map((sr) => activeItemMetaByRow?.[sr]?.id || activeItemMetaByRow?.[String(sr)]?.id || null)
          .filter(Boolean);
        const res = await fetch("/api/pma/budget", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "reorder_expense_rows",
            clientName: targetClient.clientName,
            clientId: targetKey,
            fyIdx: selectedFyIdx,
            ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
            ...(orderedBudgetItemUuids.length === nextVisible.length
              ? { orderedBudgetItemUuids }
              : {}),
            ...(isSysAdmin || orderedBudgetItemUuids.length !== nextVisible.length
              ? { orderedSheetRows: nextVisible }
              : {}),
          }),
        });
        const data = await res.json();
        if (activeClientIdRef.current !== targetKey) return;
        if (!res.ok || !data.success) {
          throw new Error(data?.error || "Failed to reorder expenses");
        }
        handleServerPayloadApplied(data, "Reordered other expenses");
        setSaveStatus("saved");
        if (savedBadgeTimeoutRef.current) clearTimeout(savedBadgeTimeoutRef.current);
        savedBadgeTimeoutRef.current = setTimeout(() => {
          setSaveStatus((cur) => (cur === "saved" ? "idle" : cur));
        }, 2500);
      } catch (err) {
        const msg = isSysAdmin ? err.message : sanitizeSpreadsheetTerms(err.message || "Failed to reorder expenses");
        setSaveStatus("error");
        setSaveErrorMsg(msg || "Failed to reorder expenses");
        toast.error(msg || "Failed to reorder expenses", { id: "budget-save-error" });
        setError(msg || "Failed to reorder expenses");
        fetchBudgetData(selectedClient, true);
      } finally {
        setReorderingExpenses(false);
      }
    },
    [
      isAdmin,
      selectedClient,
      reorderingExpenses,
      filteredExpenseRows,
      flushPendingSaves,
      getClientId,
      handleServerPayloadApplied,
      isSysAdmin,
      fetchBudgetData,
      perFyListsEnabled,
      activeFyStartYm,
      selectedFyIdx,
      activeMetaCols,
      fyCols,
      totalCol,
      activeItemMetaByRow,
    ]
  );

  // Universal drag-to-fill tracking across Overview, Dividends, Contractors & Other expenses
  useEffect(() => {
    if (!fillDragState) return;
    const handleMouseMove = (e) => {
      const drag = fillDragRef.current;
      if (!drag || typeof document === "undefined") return;
      const el = document.elementFromPoint(e.clientX, e.clientY);
      const cellEl = el?.closest?.(`[data-budget-drag-section="${drag.section}"]`);
      if (cellEl) {
        const nextRow = parseInt(cellEl.getAttribute("data-budget-row"), 10);
        const nextCol = parseInt(cellEl.getAttribute("data-budget-col"), 10);
        const nextMIdx = parseInt(cellEl.getAttribute("data-budget-midx"), 10);
        if (
          Number.isInteger(nextRow) &&
          Number.isInteger(nextCol) &&
          Number.isInteger(nextMIdx) &&
          (nextRow !== drag.targetRow || nextMIdx !== drag.targetMIdx)
        ) {
          const updated = { ...drag, targetRow: nextRow, targetCol: nextCol, targetMIdx: nextMIdx };
          fillDragRef.current = updated;
          setFillDragState(updated);
        }
        return;
      }
      // Horizontal drift fallback: keep matching months along startRow when cursor drifts vertically
      const rowCells = document.querySelectorAll(
        `[data-budget-drag-section="${drag.section}"][data-budget-row="${drag.startRow}"]`
      );
      for (const rc of rowCells) {
        const rect = rc.getBoundingClientRect();
        if (e.clientX >= rect.left && e.clientX <= rect.right) {
          const nextCol = parseInt(rc.getAttribute("data-budget-col"), 10);
          const nextMIdx = parseInt(rc.getAttribute("data-budget-midx"), 10);
          if (
            Number.isInteger(nextCol) &&
            Number.isInteger(nextMIdx) &&
            (drag.targetRow !== drag.startRow || drag.targetMIdx !== nextMIdx)
          ) {
            const updated = { ...drag, targetRow: drag.startRow, targetCol: nextCol, targetMIdx: nextMIdx };
            fillDragRef.current = updated;
            setFillDragState(updated);
          }
          break;
        }
      }
    };

    const handleMouseUp = () => {
      const drag = fillDragRef.current;
      fillDragRef.current = null;
      setFillDragState(null);
      if (!drag) return;
      const section = drag.section || "expense";
      const singleRowSection = section === "dividends" || section === "overview";
      const rowSpan = singleRowSection ? 0 : Math.abs(drag.targetRow - drag.startRow);
      const colSpan = Math.abs(drag.targetMIdx - drag.startMIdx);
      const changes = [];
      if (colSpan >= rowSpan && colSpan > 0) {
        const minM = Math.min(drag.startMIdx, drag.targetMIdx);
        const maxM = Math.max(drag.startMIdx, drag.targetMIdx);
        for (let m = minM; m <= maxM; m++) {
          const cIdx = fyCols[m];
          if (cIdx !== undefined && cIdx !== drag.startCol) {
            changes.push({ sheetRow: drag.startRow, colIdx: cIdx, value: drag.value });
          }
        }
      } else if (rowSpan > 0) {
        const visRows =
          section === "contractor"
            ? filteredContractorRows.map((r) => r.sheetRow)
            : section === "overview"
              ? [5, 13]
              : filteredExpenseRows.map((r) => r.sheetRow);
        const sPos = visRows.indexOf(drag.startRow);
        const tPos = visRows.indexOf(drag.targetRow);
        if (sPos !== -1 && tPos !== -1) {
          const minP = Math.min(sPos, tPos);
          const maxP = Math.max(sPos, tPos);
          for (let p = minP; p <= maxP; p++) {
            const sr = visRows[p];
            if (sr !== drag.startRow) {
              changes.push({ sheetRow: sr, colIdx: drag.startCol, value: drag.value });
            }
          }
        }
      }
      if (changes.length > 0) {
        const kindWord =
          section === "contractor"
            ? "contractor"
            : section === "dividends"
              ? "dividend"
              : section === "overview"
                ? "target"
                : "expense";
        applyExpenseChangesWithHistory(
          changes,
          `Filled ${changes.length} ${kindWord} amount${changes.length === 1 ? "" : "s"}`
        );
      }
    };

    const handleDragEscape = (e) => {
      if (e.key === "Escape") {
        fillDragRef.current = null;
        setFillDragState(null);
      }
    };

    window.addEventListener("mousemove", handleMouseMove);
    window.addEventListener("mouseup", handleMouseUp);
    window.addEventListener("keydown", handleDragEscape);
    return () => {
      window.removeEventListener("mousemove", handleMouseMove);
      window.removeEventListener("mouseup", handleMouseUp);
      window.removeEventListener("keydown", handleDragEscape);
    };
  }, [fillDragState, fyCols, filteredContractorRows, filteredExpenseRows, applyExpenseChangesWithHistory]);

  // Keyboard navigation & copy/paste/undo/redo for Budget grid cells (ready mode)
  useEffect(() => {
    if (!selectedExpCell || editingCell || editingTargetCell || !isAdmin) return;
    const handleKeyDown = (e) => {
      const ae = document.activeElement;
      const tag = ae?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ae?.isContentEditable) return;
      if (
        pullEmployeesOpen ||
        salaryIncreasesOpen ||
        pullCurrentExpensesOpen ||
        pullPrevFyOpen ||
        spreadModal.isOpen ||
        noteModalData ||
        deleteEmpPrompt
      ) {
        return;
      }

      const mod = e.ctrlKey || e.metaKey;
      const { sheetRow, colIdx } = selectedExpCell;
      const isExpenseMonth = sheetRow >= 149 && sheetRow <= 251 && fyCols.includes(colIdx);

      if (isExpenseMonth) {
        const curVal = parseNum(matrix[sheetRow - 1]?.[colIdx]?.v);
        if (mod && e.key.toLowerCase() === "z") {
          e.preventDefault();
          if (e.shiftKey) handleExpRedo();
          else handleExpUndo();
          return;
        }
        if (mod && e.key.toLowerCase() === "y") {
          e.preventDefault();
          handleExpRedo();
          return;
        }
        if (mod && e.key.toLowerCase() === "c") {
          e.preventDefault();
          setExpClipboard({ value: curVal });
          return;
        }
        if (mod && e.key.toLowerCase() === "v" && expClipboard) {
          e.preventDefault();
          applyExpenseChangesWithHistory([{ sheetRow, colIdx, value: expClipboard.value }], "Pasted expense amount");
          return;
        }
      }

      const kbMapped = mapBudgetColToCanonicalScalar(colIdx);
      const kbCanonCol = kbMapped ? kbMapped.scalarIdx : colIdx;
      const cellMode =
        kbCanonCol === 0
          ? "text"
          : kbCanonCol === 4 || (sheetRow === 142 && kbCanonCol === 1)
            ? "percent"
            : "numeric";

      const action = resolveReadyCellKeyAction(e, {
        mode: cellMode,
        allowNegative: true,
        allowFormula: isSysAdmin,
        currencySymbol,
        allowVertical: true,
        allowTab: true,
      });
      if (!action) return;

      if (action.action === "clearSelection") {
        setSelectedExpCell(null);
        return;
      }

      if (action.action === "move") {
        const next = findNextEditableCellForGrid(sheetRow, colIdx, action.dir, {
          wrapHorizontal: action.wrapHorizontal,
        });
        if (next) {
          e.preventDefault();
          setSelectedExpCell(next);
          setSelectedTargetMIdx(null);
          scrollGridCellIntoView('[data-budget-active="true"]');
        }
        return;
      }

      if (action.action === "edit") {
        e.preventDefault();
        cancellingEditRef.current = false;
        committedByKeyRef.current = false;
        let seedVal;
        if (colIdx === SEMANTIC_COL_FTE_SALARY || colIdx === SEMANTIC_COL_FTE) {
          const meta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
          const salFields = resolveBudgetSalaryFields({
            equivSalary: parseNum(matrix[sheetRow - 1]?.[activeMetaCols.equivCol]?.v),
            fteSalary: meta?.fteSalary,
            fte: meta?.fte,
            pensionOptIn: meta?.pensionOptIn,
          });
          seedVal = String(colIdx === SEMANTIC_COL_FTE_SALARY ? salFields.fteSalary : salFields.fte);
        } else {
          const rawCell = matrix[sheetRow - 1]?.[colIdx]?.v;
          seedVal = formatBudgetCellSeed(sheetRow, colIdx, rawCell);
        }
        setEditingCell({
          sheetRow,
          colIdx,
          editValue: seedVal,
          selectAllOnFocus: action.selectAllOnOpen,
          quickEntry: action.quickEntry,
        });
        return;
      }

      if (action.action === "clearValue") {
        if (kbCanonCol === 0) return;
        e.preventDefault();
        if (colIdx === SEMANTIC_COL_FTE_SALARY) {
          handleUpdateSemanticSalaryField(sheetRow, "fteSalary", "0");
        } else if (colIdx === SEMANTIC_COL_FTE) {
          handleUpdateSemanticSalaryField(sheetRow, "fte", "1");
        } else if (isExpenseMonth) {
          applyExpenseChangesWithHistory([{ sheetRow, colIdx, value: 0 }], "Cleared expense amount");
        } else {
          handleUpdateCell(sheetRow, colIdx, "0");
        }
        return;
      }

      if (action.action === "type") {
        e.preventDefault();
        cancellingEditRef.current = false;
        committedByKeyRef.current = false;
        setEditingCell({
          sheetRow,
          colIdx,
          editValue: action.initialValue,
          selectAllOnFocus: false,
          quickEntry: true,
        });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    selectedExpCell,
    editingCell,
    editingTargetCell,
    isAdmin,
    isSysAdmin,
    currencySymbol,
    pullEmployeesOpen,
    salaryIncreasesOpen,
    pullCurrentExpensesOpen,
    pullPrevFyOpen,
    spreadModal.isOpen,
    noteModalData,
    deleteEmpPrompt,
    matrix,
    fyCols,
    expClipboard,
    findNextEditableCellForGrid,
    formatBudgetCellSeed,
    handleExpUndo,
    handleExpRedo,
    applyExpenseChangesWithHistory,
    handleUpdateCell,
    handleUpdateSemanticSalaryField,
    activeItemMetaByRow,
    activeMetaCols.equivCol,
  ]);

  // Keyboard navigation & direct-typing entry for Client Targets row (ready mode)
  useEffect(() => {
    if (
      selectedTargetMIdx === null ||
      editingTargetCell ||
      editingCell ||
      !isAdmin ||
      useBudgetTargetsForFy
    ) {
      return undefined;
    }
    const handleTargetKeyDown = (e) => {
      const ae = document.activeElement;
      const tag = ae?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || ae?.isContentEditable) return;
      if (
        pullEmployeesOpen ||
        salaryIncreasesOpen ||
        pullCurrentExpensesOpen ||
        pullPrevFyOpen ||
        spreadModal.isOpen ||
        noteModalData ||
        deleteEmpPrompt
      ) {
        return;
      }

      const action = resolveReadyCellKeyAction(e, {
        mode: "numeric",
        allowNegative: true,
        allowFormula: false,
        currencySymbol,
        allowVertical: false,
        allowTab: true,
      });
      if (!action) return;

      if (action.action === "clearSelection") {
        setSelectedTargetMIdx(null);
        return;
      }

      if (action.action === "move") {
        const nextMIdx = action.dir === "right" ? selectedTargetMIdx + 1 : action.dir === "left" ? selectedTargetMIdx - 1 : -1;
        if (nextMIdx >= 0 && nextMIdx <= 11 && activeFyMonthYms[nextMIdx]) {
          e.preventDefault();
          setSelectedTargetMIdx(nextMIdx);
          setSelectedExpCell(null);
          scrollGridCellIntoView('[data-budget-active="true"]');
        }
        return;
      }

      const ym = activeFyMonthYms[selectedTargetMIdx] || "";
      if (!ym) return;
      const val = Number(activeTargetValues[selectedTargetMIdx]) || 0;

      if (action.action === "edit") {
        e.preventDefault();
        targetCancellingRef.current = false;
        targetCommittedByKeyRef.current = false;
        setEditingTargetCell({
          mIdx: selectedTargetMIdx,
          ym,
          editValue: String(Math.round(val * 100) / 100),
          initialVal: val,
          quickEntry: action.quickEntry,
          selectAllOnOpen: action.selectAllOnOpen,
        });
        return;
      }

      if (action.action === "clearValue") {
        e.preventDefault();
        applyTargetMonthUpdates({ [ym]: 0 }, `Cleared ${monthHeaders[selectedTargetMIdx] || "month"} target`);
        return;
      }

      if (action.action === "type") {
        e.preventDefault();
        targetCancellingRef.current = false;
        targetCommittedByKeyRef.current = false;
        setEditingTargetCell({
          mIdx: selectedTargetMIdx,
          ym,
          editValue: action.initialValue,
          initialVal: val,
          quickEntry: true,
          selectAllOnOpen: false,
        });
      }
    };
    window.addEventListener("keydown", handleTargetKeyDown);
    return () => window.removeEventListener("keydown", handleTargetKeyDown);
  }, [
    selectedTargetMIdx,
    editingTargetCell,
    editingCell,
    isAdmin,
    useBudgetTargetsForFy,
    currencySymbol,
    pullEmployeesOpen,
    salaryIncreasesOpen,
    pullCurrentExpensesOpen,
    pullPrevFyOpen,
    spreadModal.isOpen,
    noteModalData,
    deleteEmpPrompt,
    activeFyMonthYms,
    activeTargetValues,
    monthHeaders,
    applyTargetMonthUpdates,
  ]);

  const lowerSectionsCtx = {
    activeContractorCount,
    activeEmployeeCount,
    activeExpenseCount,
    activeFyLabel,
    activeFyMonthYms,
    activeFyStartYm,
    activeItemMetaByRow,
    activeMetaCols,
    activePopover,
    activeQuarterlyTargets,
    activeSalaryEmployees,
    activeTargetTotal,
    activeTargetValues,
    addingContractor,
    addingExpCat,
    applyExpenseChangesWithHistory,
    applyTargetMonthUpdates,
    budgetData,
    canEditSalaries,
    canViewSalaries,
    computedModel,
    contractorRows,
    contractorsSearch,
    copiedExpColumn,
    copySectionModal,
    cosTargetError,
    cosTargetInput,
    currencySymbol,
    deleteBudgetRowPrompt,
    deleteEmpPrompt,
    deletingBudgetRow,
    deletingEmp,
    desCosColIdx,
    desCosPct,
    editingTargetCell,
    expCellCtxMenu,
    expClipboard,
    expColMenu,
    expDragArmedRowRef,
    expDragClientYRef,
    expHistory,
    expRowDragState,
    expTableWrapperRef,
    expenseRows,
    expensesFilter,
    expensesSearch,
    fetchBudgetData,
    fillDragRef,
    fillDragState,
    filteredContractorRows,
    filteredExpenseRows,
    formatMoney,
    formatMoney2,
    formulaOverridePrompt,
    fyCols,
    fyConfigs,
    getClientId,
    getEditableOpts,
    handleAddContractor,
    handleAddExpenseCategory,
    handleConfirmDeleteBudgetRow,
    handleConfirmDeleteEmployee,
    handleExpRedo,
    handleExpUndo,
    handleOpenNoteModal,
    handleReorderExpenseRows,
    handleSaveCellNote,
    handleServerPayloadApplied,
    handleSetBudgetLockState,
    handleSpreadRow,
    handleSpreadTargets,
    handleToggleUseBudgetTargets,
    importSpreadsheetOpen,
    invalidateCachedClientData,
    isAdmin,
    isEditingCosTarget,
    isRevMode,
    isSalaryParityFy,
    isSysAdmin,
    lockActionBusy,
    matrix,
    mobileManageExpOpen,
    setMobileManageExpOpen,
    monthHeaders,
    newContractorDelPct,
    newContractorName,
    newExpCatName,
    newExpDelPct,
    noteModalData,
    openDeleteBudgetRowPrompt,
    payrollTaxTable,
    perFyListsEnabled,
    plannedBonusesOpen,
    prevFySpreadSuggestions,
    pullCurrentExpensesOpen,
    pullCurrentExpensesTarget,
    pullEmployeesOpen,
    pullPrevFyOpen,
    queueBatchSave,
    reorderingExpenses,
    row0,
    salaryIncreaseRules,
    salaryIncreasesOpen,
    savingKey,
    savingSpread,
    savingTargets,
    selectedClient: effectiveClient,
    selectedExpCell,
    selectedFyIdx,
    selectedTargetMIdx,
    setActivePopover,
    setBudgetData,
    setContractorsSearch,
    setCopiedExpColumn,
    setCopySectionModal,
    setCosTargetError,
    setCosTargetInput,
    setDeleteBudgetRowPrompt,
    setDeleteEmpPrompt,
    setEditingTargetCell,
    setExpCellCtxMenu,
    setExpClipboard,
    setExpColMenu,
    setExpRowDragState,
    setExpensesFilter,
    setExpensesSearch,
    setFillDragState,
    setFormulaOverridePrompt,
    setImportSpreadsheetOpen,
    setIsEditingCosTarget,
    setNewContractorDelPct,
    setNewContractorName,
    setNewExpCatName,
    setNewExpDelPct,
    setNoteModalData,
    setPlannedBonusesOpen,
    setPullCurrentExpensesOpen,
    setPullCurrentExpensesTarget,
    setPullEmployeesOpen,
    setPullPrevFyOpen,
    setSalaryIncreasesOpen,
    setSelectedExpCell,
    setSelectedTargetMIdx,
    setSpreadModal,
    setTargetFillDragState,
    setTempAdjustmentsOpen,
    setUnlockModalOpen,
    sourceRuleCountByFyIdx,
    spreadInitialRef,
    spreadModal,
    steppedSpreadPreview,
    targetCancellingRef,
    targetCommittedByKeyRef,
    targetCommittingRef,
    targetFillDragRef,
    targetFillDragState,
    tempAdjustmentsOpen,
    thousandsSeparator,
    unlockModalOpen,
    useBudgetTargetsForFy,
  };

  // Pre-return read-only error / empty / skeleton guards (after all hooks, satisfying Rules of Hooks & cat53)
  if (!canManageBudget && portalError && (!data || (!hasTypedPortalBudget && portalRawVals.length === 0))) {
    return (
      <PortalErrorCard
        title="Unable to load budget data"
        error={isSysAdmin ? portalError : sanitizeSpreadsheetTerms(String(portalError))}
        onRetry={onPortalRefresh}
      />
    );
  }

  if (!canManageBudget && data && data.hasBudget === false) {
    return (
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          padding: "3rem 2rem",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          textAlign: "center",
          fontFamily: "var(--font-pulse-sans)",
        }}
      >
        <h3 style={{ color: "#0047AB", fontWeight: 700, margin: "0 0 8px 0" }}>
          No budget configured
        </h3>
        <p style={{ color: "#64748b", maxWidth: "460px", margin: "0 auto" }}>
          This client does not have budget tracking enabled or no budget data has been configured.
        </p>
      </div>
    );
  }

  if (!canManageBudget && (!data || (!hasTypedPortalBudget && portalRawVals.length === 0))) {
    if (!showKpis) return <BudgetSkeleton showKpis={false} />;
    return <BudgetSkeleton />;
  }

  const handleUnifiedRefresh = () => {
    if (canManageBudget && effectiveClient) {
      fetchBudgetData(effectiveClient, true);
      if (isPortal && onPortalRefresh) onPortalRefresh();
    } else if (onPortalRefresh) {
      onPortalRefresh();
    }
  };

  const isAnyLoading = canManageBudget ? loading : portalIsLoading;
  const activeSalaryToolsBadge =
    activeSalaryIncreaseRuleCount + activeBudgetTempAdjCount + activePlannedBonusCount;
  const portalIsApproved = Boolean(
    data?.approvedByFy?.[String(effectiveFyIdx)] ?? (effectiveFyIdx === 0 && data?.isApproved)
  );
  const canMovePrevFy = effectiveFyIdx > 0;
  const canMoveNextFy = effectiveFyIdx < effectiveMaxFyIdx;
  const stepFy = (delta) => {
    if (canManageBudget) {
      setSelectedFyIdx((prev) => Math.max(0, Math.min(effectiveMaxFyIdx, prev + delta)));
    } else {
      setPortalUserYearIdx(Math.max(0, Math.min(effectiveMaxFyIdx, effectiveFyIdx + delta)));
    }
  };

  const renderInnerContent = ({ notesApi, compareApi }) => {
    const noteKey = buildScreenNoteKey("budget", effectiveFyLabel);
    const noteSum = notesApi?.getEntitySummary?.(noteKey) || null;
    const renderNotesTrigger = () =>
      effectiveClientId ? (
        <PulseNoteTrigger
          variant="toolbar"
          count={noteSum?.count || 0}
          openNotifyCount={noteSum?.openNotifyCount || 0}
          unreadReplyCount={noteSum?.unreadReplyCount || 0}
          latestSnippet={noteSum?.latestSnippet || ""}
          onClick={() =>
            notesApi?.openNotes?.({
              scopeType: "screen",
              entityType: "budget",
              entityKey: noteKey,
              entityLabel: `Budget — ${effectiveFyLabel}`,
              drawerTitle: "Budget notes",
              contextMeta: { fyLabel: effectiveFyLabel, subView: "viewBudget" },
            })
          }
        />
      ) : null;

    const renderGovActionButtons = (mobileStacked = false) => {
      if (!canManageBudget || !effectiveClient) return null;
      const btnBase = mobileStacked
        ? {
            width: "100%",
            justifyContent: "center",
            padding: "9px 12px",
            fontSize: "13px",
          }
        : {
            padding: "6px 12px",
            fontSize: "12.5px",
          };
      return (
        <>
          {mobileStacked && budgetData && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "6px 2px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "12.5px", fontWeight: 600, color: "#475569" }}>
                Client portal visibility
              </span>
              {budgetData?.showBudgetInPortal === false ? (
                <PmaPortalVisibilityPill
                  clientId={effectiveClientId}
                  clientName={effectiveClient?.clientName || ""}
                  pageKey="budget"
                  pageLabel="Budget"
                  isVisibleInPortal={budgetData?.showBudgetInPortal}
                  canManage={canManageBudget}
                  onMadeVisible={() => {
                    setBudgetData((prev) => {
                      if (!prev) return prev;
                      const next = { ...prev, showBudgetInPortal: true };
                      if (effectiveClientId) setCachedClientData(effectiveClientId, "budget", next);
                      return next;
                    });
                    onVisibilityChanged?.(true);
                  }}
                />
              ) : (
                <span style={{ fontSize: "12px", fontWeight: 600, color: "#065f46", background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: "999px", padding: "2px 9px" }}>
                  Visible in Pulse
                </span>
              )}
            </div>
          )}

          {isAdmin && (
            <button
              type="button"
              onClick={() => {
                setMobileManageBudgetOpen(false);
                setImportSpreadsheetOpen(true);
              }}
              title={`Import budget amounts for ${effectiveFyLabel} from an Excel or CSV file`}
              style={{
                ...btnBase,
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                borderRadius: "6px",
                fontWeight: 600,
                color: "#1d4ed8",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <span>Import budget</span>
            </button>
          )}

          {activeFyStartYm && !isActiveFyLocked && (
            <>
              <button
                type="button"
                disabled={lockActionBusy || loading}
                onClick={() => {
                  setMobileManageBudgetOpen(false);
                  handleSetBudgetLockState({ locked: true });
                }}
                title={`Lock approved budget for ${effectiveFyLabel}`}
                style={{
                  ...btnBase,
                  background: "#ecfdf5",
                  border: "1px solid #6ee7b7",
                  borderRadius: "6px",
                  fontWeight: 600,
                  color: "#065f46",
                  cursor: lockActionBusy ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {lockActionBusy && <Spinner size={12} color="#065f46" />}
                <span>Lock approved budget</span>
              </button>
              {activeFyLock?.hasRevertSnapshot && (
                <button
                  type="button"
                  disabled={lockActionBusy || loading}
                  onClick={() => {
                    setMobileManageBudgetOpen(false);
                    handleRevertApprovedSnapshot();
                  }}
                  title={`Revert ${effectiveFyLabel} changes back to the last locked approved budget`}
                  style={{
                    ...btnBase,
                    background: "#fffbeb",
                    border: "1px solid #fcd34d",
                    borderRadius: "6px",
                    fontWeight: 600,
                    color: "#92400e",
                    cursor: lockActionBusy ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  <span>Revert to last locked budget</span>
                </button>
              )}
            </>
          )}

          {activeFyStartYm && isActiveFyLocked && (
            <button
              type="button"
              disabled={lockActionBusy || loading}
              onClick={() => {
                setMobileManageBudgetOpen(false);
                setUnlockModalOpen(true);
              }}
              style={{
                ...btnBase,
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontWeight: 600,
                color: "#334155",
                cursor: lockActionBusy ? "wait" : "pointer",
                display: "inline-flex",
                alignItems: "center",
              }}
            >
              Unlock budget
            </button>
          )}
        </>
      );
    };

    const renderSaveStatusPill = () => {
      if (!canManageBudget) return null;
      return (
        <>
          {saveStatus === "saving" && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "4px 9px",
                borderRadius: "6px",
                background: "#fef9c3",
                border: "1px solid #fde047",
                color: "#854d0e",
                fontSize: "12px",
                fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              <Spinner size={12} color="#ca8a04" />
              <span>Saving...</span>
            </span>
          )}
          {saveStatus === "saved" && (
            <span
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "4px 9px",
                borderRadius: "6px",
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                color: "#15803d",
                fontSize: "12px",
                fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              Saved
            </span>
          )}
          {saveStatus === "error" && (
            <span
              title={saveErrorMsg || "Failed to save changes"}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "8px",
                padding: "4px 9px",
                borderRadius: "6px",
                background: "#fef2f2",
                border: "1px solid #fecaca",
                color: "#b91c1c",
                fontSize: "12px",
                fontWeight: 600,
                whiteSpace: "nowrap",
              }}
            >
              <span>Save failed</span>
              <button
                type="button"
                onClick={() => flushPendingSaves()}
                style={{
                  padding: "2px 7px",
                  borderRadius: "4px",
                  border: "1px solid #fca5a5",
                  background: "#ffffff",
                  color: "#b91c1c",
                  fontSize: "11px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Retry
              </button>
            </span>
          )}
        </>
      );
    };

    return (
    <div
      ref={budgetQuickSumScopeRef}
      data-pma-quick-sum-scope={showQuickSumBar ? "true" : undefined}
      className={
        isPortal
          ? "bud-ov-view-root is-unified-budget"
          : "pma-page-container pma-budget-page-container bud-ov-view-root is-unified-budget"
      }
      style={
        isPortal
          ? {
              width: "100%",
              display: "flex",
              flexDirection: "column",
              gap: "1rem",
              padding: "0.5rem 0 3rem 0",
              boxSizing: "border-box",
              fontFamily: "var(--font-pulse-sans)",
            }
          : {
              width: "100%",
              maxWidth: "100%",
              margin: "0 auto",
              padding: "20px 32px 110px",
              boxSizing: "border-box",
              fontFamily: "var(--font-pulse-sans)",
            }
      }
    >
      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* ACTION BAR / TOP HEADER CARD                                          */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {isPortal ? (
        <div
          className="portal-page-header"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "8px",
            padding: "0.25rem 0",
          }}
        >
          <div
            className="portal-title-row"
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px 12px",
              width: "100%",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", minWidth: 0 }}>
              <h2
                style={{
                  fontSize: "1.4rem",
                  fontWeight: 700,
                  color: "#0047AB",
                  margin: 0,
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                {pageTitle}
              </h2>
              {canManageBudget && budgetData && (
                <span className="pma-desktop-only-header-btn" style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                  <PmaPortalVisibilityPill
                    clientId={effectiveClientId}
                    clientName={effectiveClient?.clientName || ""}
                    pageKey="budget"
                    pageLabel="Budget"
                    isVisibleInPortal={budgetData?.showBudgetInPortal}
                    canManage={canManageBudget}
                    onMadeVisible={() => {
                      setBudgetData((prev) => {
                        if (!prev) return prev;
                        const next = { ...prev, showBudgetInPortal: true };
                        if (effectiveClientId) setCachedClientData(effectiveClientId, "budget", next);
                        return next;
                      });
                      onVisibilityChanged?.(true);
                    }}
                  />
                </span>
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
              {renderSaveStatusPill()}
              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <PulseCompareTrigger variant="toolbar" />
              </span>
              {renderNotesTrigger()}
              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={handleUnifiedRefresh}
                disabled={isAnyLoading}
                title="Refresh budget data"
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: "pointer",
                  padding: "6px",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "9999px",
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
                    animation: isAnyLoading ? "spin 1s linear infinite" : "none",
                  }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>
              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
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
                    borderRadius: "9999px",
                  }}
                >
                  <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </span>
              <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
            </div>
          </div>

          {/* Row 2: FY Stepper, Status Pills & Governance Actions */}
          <div
            className="portal-subbar-row"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: "8px 10px",
              width: "100%",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "8px" }}>
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                <button
                  type="button"
                  onClick={() => stepFy(-1)}
                  disabled={!canMovePrevFy}
                  aria-label="Previous year"
                  title="Previous year"
                  style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMovePrevFy ? "#0047AB" : "#94a3b8", cursor: canMovePrevFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                </button>
                {canManageBudget && fyConfigs.length > 1 ? (
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.label || idx} value={idx}>
                        {formatCleanFyLabel(fy.label, `FY${idx + 1}`)}
                      </option>
                    ))}
                  </select>
                ) : (
                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
                    {effectiveFyLabel}
                  </span>
                )}
                <button
                  type="button"
                  onClick={() => stepFy(1)}
                  disabled={!canMoveNextFy}
                  aria-label="Next year"
                  title="Next year"
                  style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMoveNextFy ? "#0047AB" : "#94a3b8", cursor: canMoveNextFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                </button>
              </div>

              {!canManageBudget && portalIsApproved && (
                <span
                  title="Approved budget"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "3px 9px",
                    borderRadius: "999px",
                    background: "#ecfdf5",
                    border: "1px solid #a7f3d0",
                    color: "#065f46",
                    fontSize: "11.5px",
                    fontWeight: 600,
                  }}
                >
                  Approved
                </span>
              )}

              {canManageBudget && budgetData && (
                <>
                  <span
                    className="pma-desktop-only-header-btn"
                    style={{
                      fontSize: "12px",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      padding: "3px 9px",
                      borderRadius: "12px",
                      fontWeight: 600,
                    }}
                  >
                    {isIncomeMode ? "Income mode" : "Revenue mode"}
                  </span>
                  {isActiveFyLocked && (
                    <span
                      title={
                        activeFyLock?.lockedAt
                          ? `Approved and locked on ${new Date(activeFyLock.lockedAt).toLocaleDateString("en-GB")}`
                          : "Approved and locked"
                      }
                      style={{
                        padding: "3px 9px",
                        borderRadius: "999px",
                        background: "#d1fae5",
                        border: "1px solid #6ee7b7",
                        color: "#065f46",
                        fontSize: "11.5px",
                        fontWeight: 700,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Approved &amp; locked</span>
                    </span>
                  )}
                </>
              )}
            </div>

            {canManageBudget && (
              <>
                <div className="budget-desktop-gov-actions" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  {renderGovActionButtons(false)}
                </div>
                <button
                  type="button"
                  className="budget-mobile-manage-btn"
                  onClick={() => setMobileManageBudgetOpen(true)}
                  style={{
                    alignItems: "center",
                    gap: "5px",
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <span>Manage budget</span>
                  {budgetData?.showBudgetInPortal === false && (
                    <span style={{ width: "7px", height: "7px", borderRadius: "999px", background: "#ea580c" }} aria-hidden="true" />
                  )}
                </button>
              </>
            )}
          </div>
        </div>
      ) : (
        <div
          className="pma-host-header-card"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px 16px",
            marginBottom: "18px",
            background: "#ffffff",
            padding: "16px 20px",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap", minWidth: 0 }}>
            {selectedClient && !managedClient && (allOutgoingsClients || []).length > 1 && (
              <button
                type="button"
                onClick={handleBackToClients}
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
                title="Back to client list"
              >
                ←
              </button>
            )}
            <div style={{ minWidth: 0 }}>
              <h1
                style={{
                  margin: 0,
                  fontSize: "20px",
                  fontWeight: 700,
                  color: "#1e293b",
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  flexWrap: "wrap",
                }}
              >
                <span>{pageTitle}</span>
                {selectedClient && budgetData && (
                  <>
                    <span
                      style={{
                        fontSize: "12px",
                        fontWeight: 700,
                        color: "#0047AB",
                        background: "rgba(0, 71, 171, 0.08)",
                        padding: "2px 8px",
                        borderRadius: "4px",
                      }}
                    >
                      {activeFyLabel}
                    </span>
                    <span
                      className="pma-desktop-only-header-btn"
                      style={{
                        fontSize: "12px",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontWeight: 600,
                      }}
                    >
                      {isIncomeMode ? "Income mode" : "Revenue mode"}
                    </span>
                    <span className="pma-desktop-only-header-btn" style={{ display: "inline-flex" }}>
                      <PmaPortalVisibilityPill
                        clientId={effectiveClientId}
                        clientName={effectiveClient?.clientName || ""}
                        pageKey="budget"
                        pageLabel="Budget"
                        isVisibleInPortal={budgetData?.showBudgetInPortal}
                        canManage={canManageBudget}
                        onMadeVisible={() => {
                          setBudgetData((prev) => {
                            if (!prev) return prev;
                            const next = { ...prev, showBudgetInPortal: true };
                            if (effectiveClientId) setCachedClientData(effectiveClientId, "budget", next);
                            return next;
                          });
                        }}
                      />
                    </span>
                  </>
                )}
              </h1>
              {selectedClient && (
                <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                  {selectedClient.clientName}
                </div>
              )}
            </div>
          </div>

          {selectedClient && (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
              {/* FY Navigator */}
              {fyConfigs.length > 0 && (
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
                  <button
                    type="button"
                    onClick={() => stepFy(-1)}
                    disabled={!canMovePrevFy}
                    aria-label="Previous financial year"
                    title="Previous financial year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMovePrevFy ? "#0047AB" : "#94a3b8", cursor: canMovePrevFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  </button>
                  <select
                    value={selectedFyIdx}
                    onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                    aria-label="Select financial year"
                    style={{
                      padding: "3px 6px",
                      borderRadius: "4px",
                      border: "none",
                      background: "transparent",
                      fontSize: "12.5px",
                      fontWeight: 700,
                      color: "#0047AB",
                      cursor: "pointer",
                      outline: "none",
                    }}
                  >
                    {fyConfigs.map((fy, idx) => (
                      <option key={fy.label || idx} value={idx}>
                        {formatCleanFyLabel(fy.label, `FY${idx + 1}`)}
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    onClick={() => stepFy(1)}
                    disabled={!canMoveNextFy}
                    aria-label="Next financial year"
                    title="Next financial year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: canMoveNextFy ? "#0047AB" : "#94a3b8", cursor: canMoveNextFy ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  </button>
                </div>
              )}

              <div className="budget-desktop-gov-actions" style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {isActiveFyLocked && (
                  <span
                    title={
                      activeFyLock?.lockedAt
                        ? `Approved and locked on ${new Date(activeFyLock.lockedAt).toLocaleDateString("en-GB")}`
                        : "Approved and locked"
                    }
                    style={{
                      padding: "4px 10px",
                      borderRadius: "999px",
                      background: "#d1fae5",
                      border: "1px solid #6ee7b7",
                      color: "#065f46",
                      fontSize: "12px",
                      fontWeight: 700,
                      display: "inline-flex",
                      alignItems: "center",
                    }}
                  >
                    Approved &amp; locked
                  </span>
                )}
                {renderGovActionButtons(false)}
              </div>

              {canManageBudget && (
                <button
                  type="button"
                  className="budget-mobile-manage-btn"
                  onClick={() => setMobileManageBudgetOpen(true)}
                  style={{
                    alignItems: "center",
                    gap: "5px",
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  <span>Manage</span>
                </button>
              )}

              {renderSaveStatusPill()}

              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <PulseCompareTrigger variant="toolbar" />
              </span>
              {renderNotesTrigger()}

              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={handleUnifiedRefresh}
                disabled={isAnyLoading}
                title={isSysAdmin ? "Refresh budget data from master sheet" : "Refresh budget data"}
                style={{
                  background: "transparent",
                  border: "none",
                  cursor: isAnyLoading ? "not-allowed" : "pointer",
                  padding: "6px",
                  display: "inline-flex",
                  alignItems: "center",
                  justifyContent: "center",
                  color: "#0047AB",
                  borderRadius: "9999px",
                }}
              >
                <svg
                  width="20"
                  height="20"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  style={{ animation: isAnyLoading ? "spin 1s linear infinite" : "none" }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>

              <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
                <button
                  type="button"
                  onClick={handleDownloadCSV}
                  title="Export CSV"
                  style={{
                    background: "transparent",
                    border: "none",
                    cursor: "pointer",
                    padding: "6px",
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    color: "#0047AB",
                    borderRadius: "9999px",
                  }}
                >
                  <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                    <polyline points="7 10 12 15 17 10" />
                    <line x1="12" y1="15" x2="12" y2="3" />
                  </svg>
                </button>
              </span>

              <PortalHeaderMobileOverflow showCompare={true} onDownloadCsv={handleDownloadCSV} />
            </div>
          )}
        </div>
      )}

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED IN PMA) ── */}
      {!isPortal && !selectedClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setBudgetData(null);
            setError(null);
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and edit budget:"
        />
      )}

      {/* Notifications */}
      {canManageBudget && effectiveClient && error && (
        <div
          role="alert"
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            color: "#b91c1c",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "13px",
            marginBottom: "16px",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            gap: "10px",
          }}
        >
          <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
              <circle cx="12" cy="12" r="10" />
              <line x1="12" y1="8" x2="12" y2="12" />
              <line x1="12" y1="16" x2="12.01" y2="16" />
            </svg>
            <span>{isSysAdmin ? error : sanitizeSpreadsheetTerms(String(error))}</span>
          </span>
          <button
            type="button"
            onClick={() => setError(null)}
            aria-label="Dismiss error"
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "14px" }}
          >
            ×
          </button>
        </div>
      )}

      {/* Main Loading Skeleton for Staff Editing Surface */}
      {canManageBudget && (effectiveClient || managedClient) && !budgetData && !error && (
        <PmaBudgetSkeleton />
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* 1. TOP FULL-YEAR BUDGET OVERVIEW TABLE                                */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {canManageBudget && effectiveClient && budgetData && computedModel && isActiveFyLocked && (
        <div
          style={{
            marginBottom: "14px",
            padding: "10px 14px",
            borderRadius: "8px",
            background: "#ecfdf5",
            border: "1px solid #a7f3d0",
            color: "#065f46",
            fontSize: "12.5px",
            fontWeight: 500,
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "8px",
          }}
        >
          <span>
            <strong>{activeFyLabel} budget is approved and locked.</strong> Figures, payroll rules, tax tables, and client assumptions are frozen against external updates.
          </span>
          <button
            type="button"
            disabled={lockActionBusy}
            onClick={() => setUnlockModalOpen(true)}
            style={{
              padding: "4px 10px",
              borderRadius: "5px",
              border: "1px solid #6ee7b7",
              background: "#ffffff",
              color: "#065f46",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Unlock to edit
          </button>
        </div>
      )}

      {effectiveClient && activeOverviewModel && (
        <div className="bud-ov-matrix-scope" style={{ position: "relative", width: "100%", marginBottom: canManageBudget ? "28px" : 0 }}>
          <div
            className="fy-table-scroll-wrapper"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              border: "1px solid #e2e8f0",
              overflow: "hidden",
              width: "100%",
            }}
          >
            {/* Table Header Bar with Instructions (staff editing mode only) */}
            {canManageBudget && (
              <div
                style={{
                  padding: "10px 16px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "8px 10px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "13px", fontWeight: 700, color: "#1e293b" }}>
                    Full-year budget overview
                  </span>
                  <span className="budget-overview-edit-hint" style={{ fontSize: "12px", color: "#64748b" }}>
                    · Showing {effectiveFyLabel} (months sync with all sections below)
                  </span>
                  {budgetData?.profitShareNone === false && Number(budgetData?.profitSharePct) > 0 && canViewSalaries && computedModel && (
                    <span
                      style={{
                        background: "#faf5ff",
                        border: "1px solid #e9d5ff",
                        color: "#7e22ce",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                      }}
                    >
                      Profit share: {Math.round(Number(budgetData.profitSharePct) * 1000) / 10}% ({formatMoney(computedModel.profitShareTotal)})
                    </span>
                  )}
                </div>
                <div className="budget-overview-edit-hint" style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "12px", color: "#475569" }}>
                  <span
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      color: "#1d4ed8",
                      padding: "2px 8px",
                      borderRadius: "12px",
                      fontWeight: 600,
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                    }}
                  >
                    {isIncomeMode
                      ? (computedModel?.assumedDcActive ? "Confirmed gross revenue is editable" : "Confirmed income is editable")
                      : directCostsMode === "Pass-through" && !computedModel?.assumedDcActive
                        ? "Confirmed revenue and pass-through costs are editable"
                        : "Confirmed revenue is editable"}
                  </span>
                  <span>Click any highlighted figure to edit, or use spread</span>
                </div>
              </div>
            )}

            <div
              ref={overviewScrollRef}
              style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%", contain: "layout style" }}
            >
              <table
                className="fy-main-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  minWidth: "980px",
                  tableLayout: "fixed",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "11.5px",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff", height: "31px" }}>
                    <th
                      className="fy-col-first"
                      style={{
                        padding: "6px 10px",
                        textAlign: "left",
                        fontWeight: 700,
                        width: canManageBudget ? "20%" : "19%",
                        position: "sticky",
                        left: 0,
                        background: "#0047AB",
                        zIndex: 3,
                        fontSize: "12px",
                      }}
                    />
                    {effectiveMonthHeaders.map((mLabel, idx) => (
                      <th
                        key={idx}
                        className="fy-col-month"
                        style={{
                          padding: "6px 4px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "11.5px",
                          width: canManageBudget ? "6.0%" : "6.1%",
                          background: "#0047AB",
                        }}
                      >
                        {mLabel}
                      </th>
                    ))}
                    <th
                      className="fy-col-total"
                      style={{
                        padding: "6px 10px",
                        textAlign: "right",
                        fontWeight: 800,
                        fontSize: "12px",
                        width: canManageBudget ? "8.0%" : "7.8%",
                        background: "#0047AB",
                        borderLeft: "1px solid #cbd5e1",
                      }}
                    >
                      Total
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {tableRows.map((r, rIdx) => {
                    if (r.type === "spacer") {
                      return (
                        <tr key={rIdx} style={{ height: `${r.height}px`, lineHeight: 0 }}>
                          <td
                            style={{
                              padding: 0,
                              background: "#ffffff",
                              position: "sticky",
                              left: 0,
                              zIndex: 2,
                              border: "none",
                            }}
                          />
                          {Array.from({ length: 12 }).map((_, cIdx) => (
                            <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                          ))}
                          <td
                            style={{
                              padding: 0,
                              background: "rgba(0, 71, 171, 0.04)",
                              border: "none",
                              borderLeft: "1px solid #cbd5e1",
                            }}
                          />
                        </tr>
                      );
                    }

                    if (r.type === "section") {
                      return (
                        <tr key={rIdx} style={{ height: "26px", borderBottom: "1px solid #f1f5f9" }}>
                          <td
                            style={{
                              padding: "5px 10px",
                              textAlign: "left",
                              fontWeight: 700,
                              fontSize: "11px",
                              textTransform: "uppercase",
                              letterSpacing: "0.6px",
                              color: "#0047AB",
                              position: "sticky",
                              left: 0,
                              background: "#ffffff",
                              zIndex: 2,
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                          >
                            {renderResponsiveFinLabel(r.label)}
                          </td>
                          {Array.from({ length: 12 }).map((_, cIdx) => (
                            <td key={cIdx} style={{ padding: 0, background: "#ffffff", border: "none" }} />
                          ))}
                          <td
                            style={{
                              padding: 0,
                              background: "rgba(0, 71, 171, 0.04)",
                              border: "none",
                              borderLeft: "1px solid #cbd5e1",
                            }}
                          />
                        </tr>
                      );
                    }

                    // Data Row
                    const isBigTotal = r.isBigTotal;
                    const rowBg = r.bg;
                    const rowColor = r.color;
                    const isBold = r.isBold;
                    const isMargin = r.isMargin;
                    const rowHeight = isBigTotal ? "32px" : isMargin ? "21px" : "25px";
                    const fontSize = isBigTotal ? "13px" : isMargin ? "11px" : "11.5px";
                    const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";
                    const canExpand = Boolean(
                      expansionsEnabled &&
                        r.ddType &&
                        r.ddType !== "corpTax" &&
                        !r.isRedacted &&
                        activeOverviewModel?.breakdown
                    );
                    const expKey = r.ddType || String(rIdx);
                    const isRowExpanded = Boolean(canExpand && expandedRows[expKey]);
                    const toggleBudgetRow = () => {
                      if (!canExpand) return;
                      setExpandedRows((prev) => ({ ...prev, [expKey]: !prev[expKey] }));
                    };
                    const expNodes = isRowExpanded ? getBudgetRowExpNodes(r) : [];
                    const isCompareActive = Boolean(compareApi?.isCompareMode);

                    return (
                      <React.Fragment key={rIdx}>
                        <tr
                          style={{
                            height: rowHeight,
                            background: isBigTotal ? rowBg : r.isEditable ? "#fdfefe" : "#ffffff",
                            borderBottom,
                            fontWeight: isBold ? 700 : 400,
                          }}
                        >
                          {/* Metric Label Column */}
                          <td
                            onClick={canExpand ? toggleBudgetRow : undefined}
                            style={{
                              padding: isMargin ? "2px 10px" : "4.5px 10px",
                              paddingLeft: isMargin ? "20px" : isBigTotal ? "10px" : "16px",
                              textAlign: "left",
                              color: isBigTotal ? "#ffffff" : rowColor,
                              fontWeight: isBold ? 700 : 400,
                              fontStyle: isMargin ? "italic" : "normal",
                              fontSize,
                              position: "sticky",
                              left: 0,
                              background: isBigTotal ? rowBg : r.isEditable ? "#f8faff" : "#ffffff",
                              borderLeft: isMargin && r.accentBar ? `4px solid ${r.accentBar}` : "none",
                              zIndex: 2,
                              whiteSpace: "nowrap",
                              overflow: "hidden",
                              textOverflow: "ellipsis",
                              cursor: canExpand ? "pointer" : "default",
                              boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                            }}
                            title={r.label}
                          >
                            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "4px", minWidth: 0 }}>
                              <span style={{ display: "inline-flex", alignItems: "center", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>
                                {canExpand && (
                                  <SubtleExpansionArrow
                                    isExpanded={isRowExpanded}
                                    onToggle={toggleBudgetRow}
                                    isMajor={Boolean(isBigTotal)}
                                    label={r.label}
                                  />
                                )}
                                {renderResponsiveFinLabel(r.label)}
                              </span>
                              {isAdmin && r.isEditable && (
                                <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", flexShrink: 0 }}>
                                  <span
                                    className="budget-editable-pill"
                                    style={{
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      background: "#dbeafe",
                                      color: "#1e40af",
                                      padding: "1px 6px",
                                      borderRadius: "4px",
                                    }}
                                    title={isSysAdmin ? "This row is editable cell-by-cell or via spread" : "This row is editable month-by-month or via spread"}
                                  >
                                    Editable
                                  </span>
                                  <button
                                    type="button"
                                    className="budget-spread-pill-btn"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      const initTotal = r.data[12] ? String(r.data[12]) : "";
                                      spreadInitialRef.current = initTotal;
                                      setSpreadModal({
                                        isOpen: true,
                                        mode: "budget_row",
                                        sheetRow: r.sheetRow,
                                        label: r.label,
                                        annualTotal: initTotal,
                                        spreadType: "even",
                                        firstMonthAmount: "",
                                      });
                                    }}
                                    style={{
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      color: "#1d4ed8",
                                      background: "#eff6ff",
                                      border: "1px solid #bfdbfe",
                                      borderRadius: "4px",
                                      padding: "2px 6px",
                                      cursor: "pointer",
                                    }}
                                    title="Spread an annual amount evenly across all 12 months"
                                  >
                                    Spread
                                  </button>
                                </div>
                              )}
                            </div>
                          </td>

                          {/* 12 Month Values */}
                          {Array.from({ length: 12 }).map((_, mIdx) => {
                            const val = r.data[mIdx];
                            const displayVal = r.isRedacted
                              ? "—"
                              : r.isCurrency
                                ? formatMoney(val)
                                : formatPctDisplay(val);
                            const monthLabel = effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                            const cIdx = fyCols[mIdx];
                            const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                            const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                            const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                            const isClickable = Boolean(
                              (r.ddType || isComposite) &&
                                !r.isRedacted &&
                                (!isStaffType || canViewSalaries) &&
                                (r.ddType === "corpTax" || Math.abs(Number(val) || 0) >= 0.001)
                            );
                            const cellSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, mIdx, monthLabel) : null;
                            const selOrder = cellSnap ? compareApi?.getSelectionOrder(cellSnap.id) || 0 : 0;
                            const canCompare = Boolean(isCompareActive && cellSnap);
                            const compareStyle = getCompareCellOverlayStyle({
                              isSelected: selOrder > 0,
                              isMajor: Boolean(isBigTotal),
                              isCompareMode: isCompareActive,
                              isSelectable: Boolean(cellSnap),
                            });

                            if (isBigTotal) {
                              return (
                                <td
                                  key={mIdx}
                                  data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                  data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                                  data-sum-unit={r.isCurrency ? undefined : "percent"}
                                  data-sum-decimals={r.isCurrency ? undefined : "1"}
                                  onMouseDown={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  }}
                                  onClick={(e) => handleOverviewCellClick(e, r, val, mIdx, monthLabel, compareApi)}
                                  style={{
                                    padding: "4.5px 4px",
                                    textAlign: "right",
                                    color: "#ffffff",
                                    fontSize: "13px",
                                    fontWeight: 700,
                                    whiteSpace: "nowrap",
                                    fontVariantNumeric: "tabular-nums",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !isCompareActive ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                    textUnderlineOffset: "2px",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={true} />
                                  {displayVal}
                                </td>
                              );
                            }

                            if (isMargin) {
                              if (r.isRedacted) {
                                return (
                                  <td
                                    key={mIdx}
                                    style={{
                                      padding: "1px 4px",
                                      background: "#ffffff",
                                      textAlign: "right",
                                      color: "#94a3b8",
                                      fontSize: "11px",
                                      height: "21px",
                                    }}
                                  >
                                    —
                                  </td>
                                );
                              }
                              const threshBg = getMarginColor(r.label, val);
                              return (
                                <td
                                  key={mIdx}
                                  data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                  data-sum-value={(val || 0) * 100}
                                  data-sum-unit="percent"
                                  data-sum-decimals="1"
                                  onMouseDown={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  }}
                                  onClick={(e) => {
                                    if (cellSnap && compareApi?.shouldInterceptCellClick?.(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(cellSnap);
                                    }
                                  }}
                                  style={{
                                    padding: "1px 2px",
                                    background: "#ffffff",
                                    textAlign: "right",
                                    height: "21px",
                                    cursor: canCompare ? "pointer" : "default",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 3px",
                                      borderRadius: "4px",
                                      background: threshBg || "transparent",
                                      color: "#0047AB",
                                      border: threshBg ? "1.5px solid #ffffff" : "none",
                                      fontStyle: "italic",
                                      fontSize: "11px",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {displayVal}
                                  </div>
                                </td>
                              );
                            }

                            // Editable month cell for Row 5 or Row 13 (unless compare mode is active)
                            if (r.isEditable && r.sheetRow && !isCompareActive) {
                              const opts = getEditableOpts(r.sheetRow, cIdx, val);
                              const cellNote = matrix[r.sheetRow - 1]?.[cIdx]?.note || "";
                              const isOvFillTarget = Boolean(
                                fillDragState?.section === "overview" &&
                                  fillDragState.startRow === r.sheetRow &&
                                  mIdx >= Math.min(fillDragState.startMIdx, fillDragState.targetMIdx) &&
                                  mIdx <= Math.max(fillDragState.startMIdx, fillDragState.targetMIdx)
                              );
                              return (
                                <EditableBudgetCell
                                  key={mIdx}
                                  value={val}
                                  displayValue={displayVal}
                                  editableOpts={opts}
                                  isHighlighted={true}
                                  isSelected={selectedExpCell?.sheetRow === r.sheetRow && selectedExpCell?.colIdx === cIdx}
                                  isInFillRange={isOvFillTarget}
                                  align="right"
                                  note={cellNote}
                                  dragCellProps={{
                                    "data-budget-drag-section": "overview",
                                    "data-budget-row": r.sheetRow,
                                    "data-budget-col": cIdx,
                                    "data-budget-midx": mIdx,
                                  }}
                                  onMouseEnterCell={() => {
                                    if (!fillDragRef.current || fillDragRef.current.section !== "overview") return;
                                    const updated = { ...fillDragRef.current, targetRow: r.sheetRow, targetCol: cIdx, targetMIdx: mIdx };
                                    fillDragRef.current = updated;
                                    setFillDragState(updated);
                                  }}
                                  fillHandleProps={
                                    isAdmin && !opts?.isEditing
                                      ? {
                                          onMouseDown: (e) => {
                                            e.stopPropagation();
                                            e.preventDefault();
                                            const drag = {
                                              section: "overview",
                                              startRow: r.sheetRow,
                                              startCol: cIdx,
                                              startMIdx: mIdx,
                                              targetRow: r.sheetRow,
                                              targetCol: cIdx,
                                              targetMIdx: mIdx,
                                              value: parseNum(val),
                                            };
                                            fillDragRef.current = drag;
                                            setFillDragState(drag);
                                          },
                                        }
                                      : null
                                  }
                                  sumProps={{
                                    "data-sum-key": `bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`,
                                    "data-sum-value": val,
                                  }}
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      r.sheetRow,
                                      cIdx,
                                      isSysAdmin ? `Cell note: ${r.label}` : `Note: ${r.label}`,
                                      isSysAdmin
                                        ? `${monthLabel} (Row ${r.sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                        : monthLabel
                                    )
                                  }
                                />
                              );
                            }

                            // Read-only / compare-active cell
                            return (
                              <td
                                key={mIdx}
                                onMouseDown={(e) => {
                                  if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                                }}
                                onClick={(e) => handleOverviewCellClick(e, r, val, mIdx, monthLabel, compareApi)}
                                data-sum-key={`bud_pl:${effectiveFyIdx}:${rIdx}:${mIdx}`}
                                data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                                data-sum-unit={r.isCurrency ? undefined : "percent"}
                                data-sum-decimals={r.isCurrency ? undefined : "1"}
                                style={{
                                  padding: "4.5px 4px",
                                  textAlign: "right",
                                  color: rowColor,
                                  fontSize: "11.5px",
                                  cursor: isClickable || canCompare ? "pointer" : "default",
                                  textDecoration: isClickable && !isCompareActive ? "underline dashed #94a3b8 1px" : "none",
                                  textUnderlineOffset: "2px",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  transition: "background-color 0.15s ease",
                                  ...compareStyle,
                                }}
                                onMouseEnter={(e) => {
                                  if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                                  if (isClickable || canCompare) e.currentTarget.style.filter = "brightness(0.92)";
                                }}
                                onMouseLeave={(e) => {
                                  if (isClickable || canCompare) e.currentTarget.style.filter = "none";
                                }}
                              >
                                <CompareSelectionBadge order={selOrder} isMajor={false} />
                                {displayVal}
                              </td>
                            );
                          })}

                          {/* 13th Column: FY Total */}
                          {(() => {
                            const totalVal = r.data[12];
                            const totalColBg = "rgba(0, 71, 171, 0.04)";
                            const totalPeriodLabel = `${effectiveFyLabel} total`;
                            const normMetric = normalizeComparisonMetric(r.label, { ddType: r.ddType || "" });
                            const isComposite = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                            const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                            const isTotalClickable = Boolean(
                              (r.ddType || isComposite) &&
                                !r.isRedacted &&
                                (!isStaffType || canViewSalaries) &&
                                (r.ddType === "corpTax" || Math.abs(Number(totalVal) || 0) >= 0.001)
                            );
                            const totalSnap = !r.isRedacted ? buildBudgetCellCompareSnapshot(r, -1, totalPeriodLabel) : null;
                            const totalSelOrder = totalSnap ? compareApi?.getSelectionOrder(totalSnap.id) || 0 : 0;
                            const canCompareTotal = Boolean(isCompareActive && totalSnap);
                            const totalCompareStyle = getCompareCellOverlayStyle({
                              isSelected: totalSelOrder > 0,
                              isMajor: Boolean(isBigTotal),
                              isCompareMode: isCompareActive,
                              isSelectable: Boolean(totalSnap),
                            });

                            if (isMargin) {
                              if (r.isRedacted) {
                                return (
                                  <td
                                    style={{
                                      padding: "1px 6px",
                                      background: totalColBg,
                                      borderLeft: "1px solid #cbd5e1",
                                      textAlign: "right",
                                      color: "#94a3b8",
                                      fontSize: "11px",
                                      height: "21px",
                                    }}
                                  >
                                    —
                                  </td>
                                );
                              }
                              const threshBg = getMarginColor(r.label, totalVal);
                              return (
                                <td
                                  data-sum-key={`bud_pl_tot:${effectiveFyIdx}:${rIdx}`}
                                  data-sum-value={(totalVal || 0) * 100}
                                  data-sum-unit="percent"
                                  data-sum-decimals="1"
                                  onMouseDown={(e) => {
                                    if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                                  }}
                                  onClick={(e) => {
                                    if (totalSnap && compareApi?.shouldInterceptCellClick?.(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(totalSnap);
                                    }
                                  }}
                                  style={{
                                    padding: "1px 2px",
                                    background: totalColBg,
                                    borderLeft: "1px solid #cbd5e1",
                                    textAlign: "right",
                                    height: "21px",
                                    cursor: canCompareTotal ? "pointer" : "default",
                                    ...totalCompareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
                                  <div
                                    style={{
                                      display: "inline-block",
                                      width: "100%",
                                      padding: "1.5px 6px",
                                      borderRadius: "4px",
                                      background: threshBg || "transparent",
                                      color: "#0047AB",
                                      border: threshBg ? `1.5px solid ${totalColBg}` : "none",
                                      fontStyle: "italic",
                                      fontSize: "11px",
                                      fontWeight: 700,
                                      fontVariantNumeric: "tabular-nums",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    {formatPctDisplay(totalVal)}
                                  </div>
                                </td>
                              );
                            }

                            return (
                              <td
                                onMouseDown={(e) => {
                                  if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                                }}
                                onClick={(e) => handleOverviewCellClick(e, r, totalVal, -1, totalPeriodLabel, compareApi)}
                                data-sum-key={`bud_pl_tot:${effectiveFyIdx}:${rIdx}`}
                                data-sum-value={r.isCurrency ? totalVal : (totalVal || 0) * 100}
                                data-sum-unit={r.isCurrency ? undefined : "percent"}
                                data-sum-decimals={r.isCurrency ? undefined : "1"}
                                style={{
                                  padding: "4.5px 10px",
                                  textAlign: "right",
                                  fontWeight: isBigTotal ? 800 : isBold ? 700 : 600,
                                  fontSize: isBigTotal ? "13px" : "11.5px",
                                  color: isBigTotal ? "#ffffff" : "#0047AB",
                                  background: isBigTotal ? "transparent" : totalColBg,
                                  borderLeft: "1px solid #cbd5e1",
                                  cursor: isTotalClickable || canCompareTotal ? "pointer" : "default",
                                  textDecoration: isTotalClickable && !isCompareActive
                                    ? isBigTotal
                                      ? "underline dashed rgba(255,255,255,0.6) 1px"
                                      : "underline dashed #0047AB 1px"
                                    : "none",
                                  textUnderlineOffset: "2px",
                                  whiteSpace: "nowrap",
                                  fontVariantNumeric: "tabular-nums",
                                  transition: "background-color 0.15s ease",
                                  ...totalCompareStyle,
                                }}
                                onMouseEnter={(e) => {
                                  if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                                  if (isTotalClickable || canCompareTotal) e.currentTarget.style.filter = "brightness(0.92)";
                                }}
                                onMouseLeave={(e) => {
                                  if (isTotalClickable || canCompareTotal) e.currentTarget.style.filter = "none";
                                }}
                              >
                                <CompareSelectionBadge order={totalSelOrder} isMajor={Boolean(isBigTotal)} />
                                {r.isRedacted ? "—" : r.isCurrency ? formatMoney(totalVal) : formatPctDisplay(totalVal)}
                              </td>
                            );
                          })()}
                        </tr>
                        {isRowExpanded && (
                          <PerformanceExpandedRows
                            nodes={expNodes}
                            openMap={expandedSubNodes}
                            onToggleNode={(nKey) =>
                              setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))
                            }
                            monthStatuses={[]}
                            colCount={12}
                            hasTotalCol={true}
                            currencySymbol={currencySymbol}
                            thousandsSeparator={thousandsSeparator}
                            isLoading={Boolean(isAnyLoading && !activeOverviewModel?.breakdown)}
                            compareApi={compareApi}
                            disableJobLinks={true}
                            buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                              const pLbl =
                                mIdx === -1
                                  ? `${effectiveFyLabel} total`
                                  : effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                              return buildBudgetSubCompareSnapshot(r.label, node, mIdx, rawVal, pLbl);
                            }}
                            onCellPopoverClick={(e, node, mIdx, rawVal) => {
                              const pLbl =
                                mIdx === -1
                                  ? `${effectiveFyLabel} total`
                                  : effectiveMonthHeaders[mIdx] || `Month ${mIdx + 1}`;
                              handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                            }}
                          />
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            </div>
            <BelowOperatingProfitToggle
              expanded={showBelowOpProfit}
              onToggle={() => setShowBelowOpProfit((prev) => !prev)}
            />
          </div>
        </div>
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* SUB-SECTIONS (STAFF EDITING MODE ONLY — HIDDEN FOR CLIENT USERS)      */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {canManageBudget && budgetData && computedModel && (
        <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          <BudgetAssumptionsBar
            selectedClient={effectiveClient}
            selectedFyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            activeFyLabel={activeFyLabel}
            monthHeaders={monthHeaders}
            isAdmin={isAdmin}
            isSysAdmin={isSysAdmin}
            isIncomeMode={isIncomeMode}
            useGpMethod={computedModel.useGpMethod}
            commissionsEnabled={budgetData?.commissionsEnabled !== false}
            assumedDirectCostsConfig={budgetData?.assumedDirectCostsByFy?.[activeFyStartYm] || null}
            commissionsConfig={budgetData?.commissionsAssumptionsByFy?.[activeFyStartYm] || null}
            commissionSuggestion={
              (activeFyStartYm && budgetData?.commissionSuggestionsByFy?.[activeFyStartYm]) ||
              budgetData?.commissionSuggestionsByFy?.[String(selectedFyIdx)] ||
              null
            }
            computedAssumedDcTotal={computedModel.assumedDcTotal}
            computedCommSummary={computedModel.commSummary}
            overlappingCommissionCategories={overlappingCommissionCategories}
            formatMoney={formatMoney}
            onSaved={(data, msg) => handleServerPayloadApplied(data, msg)}
          />

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 2. SALARIES SUB-SECTION (Rows 58 to 112 + Dividends Row 119)     */}
          {/* ═════════════════════════════════════════════════════════════════ */}
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
              border: "1px solid #cbd5e1",
              overflow: "hidden",
            }}
          >
            {/* Section Header */}
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "10px",
                padding: "12px 18px",
                background: "#f8fafc",
                borderBottom: "1px solid #e2e8f0",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
                  Salaries & staff costs
                </h3>
                <span
                  style={{
                    fontSize: "12px",
                    background: "#e0e7ff",
                    color: "#3730a3",
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontWeight: 600,
                  }}
                >
                  {activeEmployeeCount} active
                </span>
                {salarySort.key === "manual" && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        fontSize: "11px",
                        background: "#f1f5f9",
                        color: "#475569",
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontWeight: 600,
                        border: "1px solid #cbd5e1",
                      }}
                    >
                      Custom order
                    </span>
                    <button
                      type="button"
                      onClick={() => setSalarySort({ key: "name", dir: "asc" })}
                      style={{
                        padding: "2px 8px",
                        borderRadius: "4px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#312e81",
                        fontSize: "11px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Sort A–Z
                    </button>
                  </span>
                )}
              </div>

              <div className="budget-sal-header-controls" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <div className="budget-sal-desktop-actions" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {canViewSalaries && canManageBudget && activeFyStartYm && (
                  <label
                    title={
                      isActiveFyLocked
                        ? "Unlock this financial year to change live salary alignment"
                        : "Mirror live employees, dividends, salary increases, planned bonuses, and temporary adjustments into this financial year"
                    }
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      padding: "4px 10px",
                      borderRadius: "999px",
                      border: `1px solid ${isActiveFySalarySynced ? "#0f766e" : "#cbd5e1"}`,
                      background: isActiveFySalarySynced ? "#f0fdfa" : "#ffffff",
                      color: isActiveFySalarySynced ? "#0f766e" : "#334155",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: isActiveFyLocked || salarySyncBusy ? "not-allowed" : "pointer",
                      opacity: isActiveFyLocked ? 0.65 : 1,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={isActiveFySalarySynced}
                      disabled={isActiveFyLocked || salarySyncBusy}
                      onChange={(e) => handleToggleSalaryLiveSync(e.target.checked)}
                    />
                    {salarySyncBusy && <Spinner size={11} color="#0f766e" />}
                    <span>Keep aligned with live salaries</span>
                  </label>
                )}
                {canViewSalaries && isActiveFySalarySynced && (
                  <span
                    style={{
                      fontSize: "11.5px",
                      padding: "3px 8px",
                      borderRadius: "999px",
                      background: "#ccfbf1",
                      color: "#115e59",
                      fontWeight: 600,
                    }}
                  >
                    Synced with live salaries
                  </span>
                )}
                {canViewSalaries && isAdmin && (
                  <>
                    {canEditSalaries && (
                      <button
                        type="button"
                        onClick={() => setPullEmployeesOpen(true)}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "4px",
                          border: "1px solid #4f46e5",
                          background: "#eef2ff",
                          color: "#312e81",
                          fontSize: "12px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Pull latest employees
                      </button>
                    )}
                    {canEditSalaries && fyConfigs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setCopySectionModal({ isOpen: true, section: "salary" })}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#334155",
                          fontSize: "12px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        {selectedFyIdx > 0
                          ? `Copy from ${formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}`
                          : "Copy from another FY"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSalaryIncreasesOpen(true)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #4338ca",
                        background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                        color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Salary increases</span>
                      {activeSalaryIncreaseRuleCount > 0 && (
                        <span
                          style={{
                            background: "#c7d2fe",
                            color: "#1e1b4b",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "11px",
                            fontWeight: 700,
                          }}
                        >
                          {activeSalaryIncreaseRuleCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      disabled={!canEditSalaries}
                      title={!canEditSalaries ? "Synced with live salaries — edit temporary adjustments in Salaries or turn off alignment first" : undefined}
                      onClick={() => canEditSalaries && setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" })}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #d97706",
                        background: activeBudgetTempAdjCount > 0 ? "#92400e" : "#ffffff",
                        color: activeBudgetTempAdjCount > 0 ? "#ffffff" : "#92400e",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: canEditSalaries ? "pointer" : "not-allowed",
                        opacity: canEditSalaries ? 1 : 0.55,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Temporary adjustments</span>
                      {activeBudgetTempAdjCount > 0 && (
                        <span
                          style={{
                            background: "#fde68a",
                            color: "#78350f",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "11px",
                            fontWeight: 700,
                          }}
                        >
                          {activeBudgetTempAdjCount}
                        </span>
                      )}
                    </button>
                    <button
                      type="button"
                      onClick={() => setPlannedBonusesOpen(true)}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "4px",
                        border: "1px solid #0f766e",
                        background: activePlannedBonusCount > 0 ? "#0f766e" : "#ffffff",
                        color: activePlannedBonusCount > 0 ? "#ffffff" : "#0f766e",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Planned bonuses</span>
                      {activePlannedBonusCount > 0 && (
                        <span
                          style={{
                            background: "#ccfbf1",
                            color: "#115e59",
                            borderRadius: "10px",
                            padding: "0 6px",
                            fontSize: "11px",
                            fontWeight: 700,
                          }}
                        >
                          {activePlannedBonusCount}
                        </span>
                      )}
                    </button>
                  </>
                )}
                </div>
                {canViewSalaries && canManageBudget && (
                  <button
                    type="button"
                    className="budget-mobile-manage-btn"
                    onClick={() => setMobileManageSalOpen(true)}
                    style={{
                      alignItems: "center",
                      gap: "5px",
                      padding: "4px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#312e81",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <span>Manage salaries</span>
                    {activeSalaryToolsBadge > 0 && (
                      <span
                        style={{
                          padding: "0 5px",
                          borderRadius: "999px",
                          background: "#e0e7ff",
                          color: "#312e81",
                          fontSize: "10.5px",
                          fontWeight: 700,
                        }}
                      >
                        {activeSalaryToolsBadge}
                      </span>
                    )}
                  </button>
                )}
                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search staff..."
                  value={salariesSearch}
                  onChange={(e) => setSalariesSearch(e.target.value)}
                  showClearButton
                  spinnerSize={11}
                  spinnerRight="6px"
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "12px",
                    outline: "none",
                    width: "160px",
                  }}
                />
              </div>
            </div>

            {/* Content Table */}
            {!canViewSalaries && (
              <div style={{ padding: "16px 18px", fontSize: "13px", color: "#64748b", background: "#f8fafc" }}>
                Salary and dividend figures are restricted for your role.
              </div>
            )}
            {canViewSalaries && (
              <>
                <div ref={salTableWrapperRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch" }}>
                  <table
                    className="budget-salaries-table"
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="2"
                    style={{
                      width: "100%",
                      borderCollapse: "collapse",
                      fontSize: "var(--sal-font-size, 10.5px)",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <thead>
                      {(() => {
                        const renderSortArrow = (key) => {
                          if (salarySort.key !== key) return null;
                          return (
                            <span style={{ fontSize: "8px", marginLeft: "2px", opacity: 0.9 }}>
                              {salarySort.dir === "asc" ? "▲" : "▼"}
                            </span>
                          );
                        };
                        const getAriaSort = (key) =>
                          salarySort.key === key
                            ? salarySort.dir === "asc"
                              ? "ascending"
                              : "descending"
                            : "none";
                        return (
                          <tr style={{ background: "#312e81", color: "#ffffff" }}>
                            {isAdmin && (
                              <th
                                className="budget-drag-grip-col"
                                aria-label="Reorder"
                                style={{
                                  padding: "6px 2px",
                                  width: "22px",
                                  minWidth: "22px",
                                }}
                              />
                            )}
                            <th
                              onClick={() => handleToggleSalarySort("name")}
                              aria-sort={getAriaSort("name")}
                              title="Sort by name"
                              style={{
                                padding: "6px 6px",
                                textAlign: "left",
                                fontSize: "var(--sal-header-font-size, 10.5px)",
                                width: "var(--sal-name-max-w, 110px)",
                                maxWidth: "var(--sal-name-max-w, 110px)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                cursor: "pointer",
                                userSelect: "none",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <span>Name</span>
                              {renderSortArrow("name")}
                            </th>
                            {isSalaryParityFy ? (
                              <>
                                <th
                                  onClick={() => handleToggleSalarySort("fteSalary")}
                                  aria-sort={getAriaSort("fteSalary")}
                                  title="Sort by FTE salary"
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    lineHeight: 1.15,
                                    whiteSpace: "normal",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>FTE salary</span>
                                  {renderSortArrow("fteSalary")}
                                </th>
                                <th
                                  onClick={() => handleToggleSalarySort("fte")}
                                  aria-sort={getAriaSort("fte")}
                                  title="Sort by FTE"
                                  style={{
                                    padding: "6px 2px",
                                    textAlign: "center",
                                    width: "36px",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>FTE</span>
                                  {renderSortArrow("fte")}
                                </th>
                                <th
                                  onClick={() => handleToggleSalarySort("pensionOptIn")}
                                  aria-sort={getAriaSort("pensionOptIn")}
                                  title="Sort by workplace pension participation"
                                  style={{
                                    padding: "6px 2px",
                                    textAlign: "center",
                                    width: "46px",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>Pension</span>
                                  {renderSortArrow("pensionOptIn")}
                                </th>
                              </>
                            ) : (
                              <th
                                onClick={() => handleToggleSalarySort("equivSalary")}
                                aria-sort={getAriaSort("equivSalary")}
                                title="Sort by equivalent salary"
                                style={{
                                  padding: "6px var(--sal-cell-px, 3px)",
                                  textAlign: "right",
                                  fontSize: "var(--sal-header-font-size, 10px)",
                                  lineHeight: 1.15,
                                  whiteSpace: "normal",
                                  cursor: "pointer",
                                  userSelect: "none",
                                }}
                              >
                                <span>Equiv salary</span>
                                {renderSortArrow("equivSalary")}
                              </th>
                            )}
                            <th
                              onClick={() => handleToggleSalarySort("startDate")}
                              aria-sort={getAriaSort("startDate")}
                              title="Sort by start date"
                              style={{
                                padding: "6px 2px",
                                textAlign: "center",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Start</span>
                              {renderSortArrow("startDate")}
                            </th>
                            <th
                              onClick={() => handleToggleSalarySort("endDate")}
                              aria-sort={getAriaSort("endDate")}
                              title="Sort by end date"
                              style={{
                                padding: "6px 2px",
                                textAlign: "center",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>End</span>
                              {renderSortArrow("endDate")}
                            </th>
                            <th
                              onClick={() => handleToggleSalarySort("deliveryPct")}
                              aria-sort={getAriaSort("deliveryPct")}
                              title="Sort by delivery %"
                              style={{
                                padding: "6px 3px",
                                textAlign: "center",
                                width: "42px",
                                fontSize: "var(--sal-header-font-size, 10.5px)",
                                whiteSpace: "nowrap",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Del %</span>
                              {renderSortArrow("deliveryPct")}
                            </th>
                            {fyCols.map((cIdx, mIdx) => {
                              const mSortKey = `month_${mIdx}`;
                              return (
                                <th
                                  key={cIdx}
                                  onClick={() => handleToggleSalarySort(mSortKey)}
                                  aria-sort={getAriaSort(mSortKey)}
                                  title={`Sort by ${row0[cIdx]?.v || `M${cIdx}`}`}
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    fontSize: "var(--sal-header-font-size, 10px)",
                                    whiteSpace: "nowrap",
                                    borderLeft: "1px solid #4338ca",
                                    cursor: "pointer",
                                    userSelect: "none",
                                  }}
                                >
                                  <span>{row0[cIdx]?.v || `M${cIdx}`}</span>
                                  {renderSortArrow(mSortKey)}
                                </th>
                              );
                            })}
                            <th
                              onClick={() => handleToggleSalarySort("total")}
                              aria-sort={getAriaSort("total")}
                              title="Sort by FY total"
                              style={{
                                padding: "6px 4px",
                                textAlign: "right",
                                fontSize: "var(--sal-header-font-size, 10px)",
                                whiteSpace: "nowrap",
                                background: "#1e1b4b",
                                borderLeft: "1px solid #4338ca",
                                cursor: "pointer",
                                userSelect: "none",
                              }}
                            >
                              <span>Total</span>
                              {renderSortArrow("total")}
                            </th>
                            {isAdmin && (
                              <th
                                style={{
                                  padding: "6px 2px",
                                  width: "22px",
                                  textAlign: "center",
                                  background: "#1e1b4b",
                                }}
                              />
                            )}
                          </tr>
                        );
                      })()}
                    </thead>
                    <tbody>
                      {filteredSalaryRows.length === 0 && (
                        <tr>
                          <td
                            colSpan={isAdmin ? (isSalaryParityFy ? 22 : 20) : (isSalaryParityFy ? 20 : 18)}
                            style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}
                          >
                            <span>
                              No employees listed for {activeFyLabel}.
                              {isAdmin && canViewSalaries && " Use Add employee below, Pull latest employees, or "}
                            </span>
                            {isAdmin && canViewSalaries && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                              <button
                                type="button"
                                onClick={() => setCopySectionModal({ isOpen: true, section: "salary" })}
                                style={{
                                  marginLeft: "4px",
                                  background: "none",
                                  border: "none",
                                  color: "#312e81",
                                  fontWeight: 700,
                                  textDecoration: "underline",
                                  cursor: "pointer",
                                  fontSize: "12.5px",
                                }}
                              >
                                copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                              </button>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredSalaryRows.map(({ sheetRow, row, hasContent }) => {
                        const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                        const name = row[activeMetaCols.nameCol]?.v || "";
                        const equivRaw = row[activeMetaCols.equivCol]?.v ?? "";
                        const equivDisplay =
                          equivRaw !== "" && equivRaw !== null && equivRaw !== undefined
                            ? formatMoney2(parseNum(equivRaw))
                            : "";
                        const salFields = resolveBudgetSalaryFields({
                          equivSalary: parseNum(equivRaw),
                          fteSalary: rowMeta?.fteSalary,
                          fte: rowMeta?.fte,
                          pensionOptIn: rowMeta?.pensionOptIn,
                        });
                        const fteSalaryDisplay =
                          hasContent || salFields.fteSalary > 0 ? formatMoney2(salFields.fteSalary) : "";
                        const fteDisplay =
                          hasContent || salFields.fteSalary > 0 ? String(salFields.fte) : "";
                        const startMth = formatBudgetSalaryDate(row[activeMetaCols.startCol]?.v, { parseAllDates: true });
                        const endMth = formatBudgetSalaryDate(row[activeMetaCols.endCol]?.v, { parseAllDates: true });
                        const delPct = row[activeMetaCols.delCol]?.v ?? "";
                        const calcSalaryRow = computedModel?.salaryByRow?.[sheetRow] || null;
                        const canDragSalRow = canEditSalaries && !reorderingSalaries;
                        const isDraggingSalRow = salRowDragState?.draggedRow === sheetRow;
                        const isSalDropTarget =
                          salRowDragState &&
                          salRowDragState.draggedRow !== sheetRow &&
                          salRowDragState.overRow === sheetRow;
                        const salDropBefore = isSalDropTarget && salRowDragState.position === "before";
                        const salDropAfter = isSalDropTarget && salRowDragState.position === "after";

                        return (
                          <tr
                            key={rowMeta?.id || sheetRow}
                            draggable={canDragSalRow}
                            onDragStart={(e) => {
                              if (!canDragSalRow || fillDragRef.current || salDragArmedRowRef.current !== sheetRow) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", String(sheetRow));
                              salDragClientYRef.current = typeof e.clientY === "number" ? e.clientY : null;
                              setSalRowDragState({ draggedRow: sheetRow, overRow: sheetRow, position: "before" });
                            }}
                            onDragOver={(e) => {
                              if (!salRowDragState) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (!(e.clientX === 0 && e.clientY === 0)) {
                                salDragClientYRef.current = e.clientY;
                              }
                              if (salRowDragState.draggedRow === sheetRow) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (salRowDragState.overRow !== sheetRow || salRowDragState.position !== pos) {
                                setSalRowDragState((prev) =>
                                  prev ? { ...prev, overRow: sheetRow, position: pos } : prev
                                );
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const drag = salRowDragState;
                              setSalRowDragState(null);
                              salDragArmedRowRef.current = null;
                              salDragClientYRef.current = null;
                              if (drag?.draggedRow && drag.draggedRow !== sheetRow) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                handleReorderSalaryRows(drag.draggedRow, sheetRow, pos);
                              }
                            }}
                            onDragEnd={() => {
                              setSalRowDragState(null);
                              salDragArmedRowRef.current = null;
                              salDragClientYRef.current = null;
                            }}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: isDraggingSalRow ? "#eff6ff" : hasContent ? "#ffffff" : "#fafafa",
                              opacity: isDraggingSalRow ? 0.45 : 1,
                              boxShadow: salDropBefore
                                ? "inset 0 2px 0 #2563eb"
                                : salDropAfter
                                  ? "inset 0 -2px 0 #2563eb"
                                  : undefined,
                            }}
                          >
                            {isAdmin && (
                              <td
                                className="budget-drag-grip-col"
                                data-testid={`budget-sal-grip-${sheetRow}`}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  if (canEditSalaries && !reorderingSalaries) {
                                    salDragArmedRowRef.current = sheetRow;
                                  }
                                }}
                                title={
                                  !canEditSalaries
                                    ? "Synced with live salaries"
                                    : reorderingSalaries
                                      ? "Reordering..."
                                      : "Drag to reorder employee"
                                }
                                style={{
                                  width: "22px",
                                  minWidth: "22px",
                                  padding: "2px",
                                  textAlign: "center",
                                  cursor: !canEditSalaries ? "default" : reorderingSalaries ? "wait" : "grab",
                                  color: "#94a3b8",
                                  opacity: canEditSalaries ? 1 : 0.3,
                                  userSelect: "none",
                                  verticalAlign: "middle",
                                }}
                              >
                                <svg
                                  width="10"
                                  height="14"
                                  viewBox="0 0 12 16"
                                  fill="currentColor"
                                  aria-hidden="true"
                                  style={{ display: "inline-block", verticalAlign: "middle" }}
                                >
                                  <circle cx="3.5" cy="3" r="1.25" />
                                  <circle cx="8.5" cy="3" r="1.25" />
                                  <circle cx="3.5" cy="8" r="1.25" />
                                  <circle cx="8.5" cy="8" r="1.25" />
                                  <circle cx="3.5" cy="13" r="1.25" />
                                  <circle cx="8.5" cy="13" r="1.25" />
                                </svg>
                              </td>
                            )}
                            {/* Name */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.nameCol}
                              value={name}
                              align="left"
                              compact={true}
                              truncate={true}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                              note={row[activeMetaCols.nameCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.nameCol,
                                  `Cell note: ${name || "Employee"} (Name)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                                )
                              }
                            />

                            {/* Equiv Salary OR Parity FTE salary / FTE / Pension */}
                            {isSalaryParityFy ? (
                              <>
                                <EditableGridCell
                                  sheetRow={sheetRow}
                                  colIdx={SEMANTIC_COL_FTE_SALARY}
                                  value={fteSalaryDisplay}
                                  align="right"
                                  isCurrency={true}
                                  compact={true}
                                  formatDisplay={formatMoney2}
                                  isSysAdmin={isSysAdmin}
                                  isSelected={
                                    selectedExpCell?.sheetRow === sheetRow &&
                                    selectedExpCell?.colIdx === SEMANTIC_COL_FTE_SALARY
                                  }
                                  editableOpts={getEditableOpts(sheetRow, SEMANTIC_COL_FTE_SALARY, salFields.fteSalary)}
                                  note={row[activeMetaCols.equivCol]?.note || ""}
                                  sumProps={
                                    hasContent || salFields.fteSalary > 0
                                      ? {
                                          "data-sum-key": `bud_sal_fte_sal:${selectedFyIdx}:${sheetRow}`,
                                          "data-sum-value": salFields.fteSalary,
                                          "data-sum-decimals": "2",
                                        }
                                      : null
                                  }
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      sheetRow,
                                      activeMetaCols.equivCol,
                                      `Cell note: ${name || "Employee"} (FTE salary)`,
                                      `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.equivCol + 1)}`
                                    )
                                  }
                                />
                                <EditableGridCell
                                  sheetRow={sheetRow}
                                  colIdx={SEMANTIC_COL_FTE}
                                  value={fteDisplay}
                                  align="center"
                                  compact={true}
                                  isSysAdmin={isSysAdmin}
                                  isSelected={
                                    selectedExpCell?.sheetRow === sheetRow &&
                                    selectedExpCell?.colIdx === SEMANTIC_COL_FTE
                                  }
                                  editableOpts={getEditableOpts(sheetRow, SEMANTIC_COL_FTE, salFields.fte)}
                                />
                                <td
                                  style={{
                                    padding: "2px 2px",
                                    textAlign: "center",
                                    borderRight: "1px solid #f1f5f9",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {canEditSalaries ? (
                                    <select
                                      aria-label={`Pension participation for ${name || "employee"}`}
                                      value={salFields.hasPension ? "yes" : "no"}
                                      onChange={(e) =>
                                        handleUpdateSemanticSalaryField(
                                          sheetRow,
                                          "pensionOptIn",
                                          e.target.value === "yes"
                                        )
                                      }
                                      style={{
                                        padding: "1px 3px",
                                        fontSize: "var(--sal-num-font-size, 10px)",
                                        borderRadius: "4px",
                                        border: "1px solid #cbd5e1",
                                        background: salFields.hasPension ? "#f8fafc" : "#fef2f2",
                                        color: salFields.hasPension ? "#1e293b" : "#b91c1c",
                                        fontWeight: salFields.hasPension ? 500 : 600,
                                        cursor: "pointer",
                                      }}
                                    >
                                      <option value="yes">Yes</option>
                                      <option value="no">No</option>
                                    </select>
                                  ) : (
                                    <span style={{ fontSize: "var(--sal-num-font-size, 10px)", color: "#475569" }}>
                                      {salFields.hasPension ? "Yes" : "No"}
                                    </span>
                                  )}
                                </td>
                              </>
                            ) : (
                              <EditableGridCell
                                sheetRow={sheetRow}
                                colIdx={activeMetaCols.equivCol}
                                value={equivDisplay}
                                align="right"
                                isCurrency={true}
                                compact={true}
                                formatDisplay={formatMoney2}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.equivCol}
                                editableOpts={getEditableOpts(sheetRow, activeMetaCols.equivCol, equivRaw)}
                                note={row[activeMetaCols.equivCol]?.note || ""}
                                sumProps={
                                  equivRaw !== "" && equivRaw !== null && equivRaw !== undefined
                                    ? {
                                        "data-sum-key": `bud_sal_eq:${selectedFyIdx}:${sheetRow}`,
                                        "data-sum-value": parseNum(equivRaw),
                                        "data-sum-decimals": "2",
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.equivCol,
                                    `Cell note: ${name || "Employee"} (Salary)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.equivCol + 1)}`
                                  )
                                }
                              />
                            )}

                            {/* Start Date */}
                            <td
                              style={{
                                position: "relative",
                                padding: "2px 2px",
                                textAlign: "center",
                                borderRight: "1px solid #f1f5f9",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <BudgetDateCell
                                value={startMth}
                                emptyLabel="Set date"
                                isAdmin={canEditSalaries}
                                compact={true}
                                onCommit={(nextVal) => {
                                  if (nextVal !== startMth) {
                                    queueBatchSave([{ sheetRow, colIdx: activeMetaCols.startCol, value: nextVal }], [], { immediate: true });
                                  }
                                }}
                              />
                              <CellNoteIndicator
                                note={row[activeMetaCols.startCol]?.note || ""}
                                showAddOnHover={canEditSalaries}
                                onClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.startCol,
                                    `Cell note: ${name || "Employee"} (Start date)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.startCol + 1)}`
                                  )
                                }
                              />
                            </td>

                            {/* End Date ("No end date" badge when blank) */}
                            <td
                              style={{
                                position: "relative",
                                padding: "2px 2px",
                                textAlign: "center",
                                borderRight: "1px solid #f1f5f9",
                                whiteSpace: "nowrap",
                              }}
                            >
                              <BudgetDateCell
                                value={endMth}
                                emptyLabel="No end date"
                                isAdmin={canEditSalaries}
                                compact={true}
                                onCommit={(nextVal) => {
                                  if (nextVal !== endMth) {
                                    queueBatchSave([{ sheetRow, colIdx: activeMetaCols.endCol, value: nextVal }], [], { immediate: true });
                                  }
                                }}
                              />
                              <CellNoteIndicator
                                note={row[activeMetaCols.endCol]?.note || ""}
                                showAddOnHover={canEditSalaries}
                                onClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    activeMetaCols.endCol,
                                    `Cell note: ${name || "Employee"} (End date)`,
                                    `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.endCol + 1)}`
                                  )
                                }
                              />
                            </td>

                            {/* Del % */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.delCol}
                              value={delPct}
                              align="center"
                              isPercent={true}
                              compact={true}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                              note={row[activeMetaCols.delCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.delCol,
                                  `Cell note: ${name || "Employee"} (Delivery %)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                                )
                              }
                            />

                            {/* Live Monthly Salary Columns across FY (2 decimal places) */}
                            {fyCols.map((cIdx, mIdx) => {
                              const mCalc = calcSalaryRow?.months?.[mIdx] || null;
                              const numVal = mCalc ? mCalc.value : parseNum(row[cIdx]?.v);
                              const hasIncrease = Boolean(mCalc?.hasIncrease);
                              const hasTempAdj = Boolean(mCalc?.hasTemporaryAdjustment);
                              const hasBonus = Boolean(mCalc?.hasPlannedBonus);
                              const statRecovVal = Number(mCalc?.statutoryRecovery) || 0;
                              const cellDisplay = hasContent || Math.abs(numVal) > 0.005 || hasTempAdj || hasBonus ? formatMoney2(numVal) : "";
                              const ruleDetails = hasIncrease
                                ? (mCalc.appliedRules || [])
                                    .map((r) => r.label || `${r.adjustmentType === "pct" ? `${r.value}%` : formatMoney2(r.value)} from ${r.effectiveDate}`)
                                    .join("; ")
                                : "";
                              const bonusDetails = hasBonus
                                ? (mCalc.matchedBonuses || [])
                                    .map((b) => `${formatMoney2(b.amount)}${b.label ? ` (${b.label})` : ""}`)
                                    .join(" + ")
                                : "";
                              let tooltipTxt;
                              if (mCalc?.isStaticOverride) {
                                tooltipTxt = `Manual override: ${formatMoney2(numVal)}`;
                              } else if (hasTempAdj) {
                                tooltipTxt = `${mCalc.temporaryAdjustmentSummary || "Temporary salary adjustment"} · Net cost: Gross ${formatMoney2(mCalc.gross || 0)} + Er NIC ${formatMoney2(mCalc.erNic || 0)} + Er pension ${formatMoney2(mCalc.erPension || 0)}`;
                                if (statRecovVal > 0.005) {
                                  tooltipTxt += ` - HMRC recovery ${formatMoney2(statRecovVal)}`;
                                }
                                tooltipTxt += ` = ${formatMoney2(numVal)}`;
                                if (hasIncrease && ruleDetails) {
                                  tooltipTxt += ` (Effective FTE salary: ${formatMoney2(mCalc.effectiveSalary)} · ${ruleDetails})`;
                                }
                              } else if (isSalaryParityFy && mCalc && Number.isFinite(mCalc.gross) && Math.abs(numVal) > 0.005) {
                                tooltipTxt = `Gross: ${formatMoney2(mCalc.gross)} + Er NIC: ${formatMoney2(mCalc.erNic)} + Er pension: ${formatMoney2(mCalc.erPension)} = ${formatMoney2(numVal)}`;
                                if (hasIncrease) {
                                  tooltipTxt += ` (Effective FTE salary: ${formatMoney2(mCalc.effectiveSalary)}${ruleDetails ? ` · ${ruleDetails}` : ""})`;
                                }
                              } else if (hasIncrease) {
                                tooltipTxt = `Effective salary: ${formatMoney2(mCalc.effectiveSalary)} (${ruleDetails})`;
                              }
                              if (hasBonus && bonusDetails) {
                                tooltipTxt = tooltipTxt
                                  ? `${tooltipTxt} · Planned bonus: ${bonusDetails}`
                                  : `Planned bonus: ${bonusDetails} · Employer cost ${formatMoney2(numVal)}`;
                              }
                              return (
                                <td
                                  key={cIdx}
                                  title={tooltipTxt}
                                  data-sum-key={cellDisplay ? `bud_sal:${selectedFyIdx}:${sheetRow}:${cIdx}` : undefined}
                                  data-sum-value={cellDisplay ? numVal : undefined}
                                  style={{
                                    padding: "var(--sal-cell-py, 4px) var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #f1f5f9",
                                    background: hasTempAdj ? "#fffbeb" : hasBonus ? "#f0fdfa" : hasIncrease ? "#eef2ff" : "transparent",
                                    color: hasTempAdj ? "#92400e" : hasBonus ? "#0f766e" : hasIncrease ? "#312e81" : "#334155",
                                    fontWeight: hasTempAdj || hasBonus || hasIncrease ? 600 : 400,
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {cellDisplay}
                                </td>
                              );
                            })}

                            {/* Live FY Total (2 decimal places) */}
                            <td
                              data-sum-key={hasContent || (calcSalaryRow?.total || 0) > 0 ? `bud_sal_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                              data-sum-value={hasContent || (calcSalaryRow?.total || 0) > 0 ? (calcSalaryRow?.total || 0) : undefined}
                              style={{
                                padding: "var(--sal-cell-py, 4px) 4px",
                                textAlign: "right",
                                fontWeight: 700,
                                background: "#f8fafc",
                                borderLeft: "1px solid #e2e8f0",
                                fontSize: "var(--sal-num-font-size, 10px)",
                                letterSpacing: "-0.015em",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {hasContent || (calcSalaryRow?.total || 0) > 0 ? formatMoney2(calcSalaryRow?.total || 0) : ""}
                            </td>

                            {isAdmin && (
                              <td style={{ padding: "3px 2px", textAlign: "center", background: "#f8fafc", borderLeft: "1px solid #f1f5f9" }}>
                                {canEditSalaries && (
                                <button
                                  type="button"
                                  title={`Remove ${name || "employee"}`}
                                  onClick={() =>
                                    setDeleteEmpPrompt({
                                      sheetRow,
                                      budgetItemUuid: rowMeta?.id || null,
                                      name: name || "Employee",
                                    })
                                  }
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#94a3b8",
                                    cursor: "pointer",
                                    padding: "2px 3px",
                                    borderRadius: "4px",
                                    fontSize: "11px",
                                    lineHeight: 1,
                                  }}
                                  onMouseEnter={(e) => {
                                    e.currentTarget.style.color = "#dc2626";
                                    e.currentTarget.style.background = "#fee2e2";
                                  }}
                                  onMouseLeave={(e) => {
                                    e.currentTarget.style.color = "#94a3b8";
                                    e.currentTarget.style.background = "transparent";
                                  }}
                                >
                                  ✕
                                </button>
                                )}
                              </td>
                            )}
                          </tr>
                        );
                      })}

                      {/* ── Dividends Row (Row 119, 2 decimal places) ── */}
                      {matrix[118] && (
                        <tr style={{ background: "#fefce8", borderTop: "2px solid #fef08a", fontWeight: 600 }}>
                          {isAdmin && <td style={{ background: "#fefce8" }} />}
                          <td
                            style={{
                              padding: "4px 6px",
                              color: "#854d0e",
                              maxWidth: "var(--sal-name-max-w, 110px)",
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                flexWrap: "wrap",
                                alignItems: "center",
                                gap: "2px 4px",
                                lineHeight: 1.2,
                              }}
                            >
                              <span>{matrix[118][0]?.v || "Div in lieu of salary"}</span>
                              <span
                                style={{
                                  fontSize: "8.5px",
                                  background: "#fef08a",
                                  color: "#854d0e",
                                  padding: "1px 4px",
                                  borderRadius: "4px",
                                }}
                              >
                                Dividends
                              </span>
                            </div>
                          </td>
                          <td
                            style={{
                              padding: "4px var(--sal-cell-px, 3px)",
                              textAlign: "right",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>
                          {isSalaryParityFy && (
                            <>
                              <td
                                style={{
                                  padding: "4px 2px",
                                  textAlign: "center",
                                  color: "#94a3b8",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                }}
                              >
                                —
                              </td>
                              <td
                                style={{
                                  padding: "4px 2px",
                                  textAlign: "center",
                                  color: "#94a3b8",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                }}
                              >
                                —
                              </td>
                            </>
                          )}
                          <td
                            style={{
                              padding: "4px 2px",
                              textAlign: "center",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>
                          <td
                            style={{
                              padding: "4px 2px",
                              textAlign: "center",
                              color: "#94a3b8",
                              fontSize: "var(--sal-num-font-size, 10px)",
                            }}
                          >
                            —
                          </td>

                          {/* Del % (Col E) - Editable */}
                          <EditableGridCell
                            sheetRow={119}
                            colIdx={4}
                            value={matrix[118][4]?.v ?? "0%"}
                            align="center"
                            isPercent={true}
                            compact={true}
                            isSelected={selectedExpCell?.sheetRow === 119 && selectedExpCell?.colIdx === 4}
                            editableOpts={getEditableOpts(119, 4, matrix[118][4]?.v ?? "0%")}
                            note={matrix[118][4]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(119, 4, "Cell note: Dividends (Delivery %)", "Row 119, Col E")
                            }
                          />

                          {/* Monthly Dividend Cells - Editable (2 decimal places) */}
                          {fyCols.map((cIdx, mIdx) => {
                            const cell = matrix[118][cIdx];
                            const opts = getEditableOpts(119, cIdx, cell?.v);
                            const hasVal = cell?.v !== undefined && cell?.v !== null && cell?.v !== "";
                            const displayDiv = hasVal ? formatMoney2(parseNum(cell?.v)) : "";
                            const isDivFillTarget = Boolean(
                              fillDragState?.section === "dividends" &&
                              fillDragState.startRow === 119 &&
                              mIdx >= Math.min(fillDragState.startMIdx, fillDragState.targetMIdx) &&
                              mIdx <= Math.max(fillDragState.startMIdx, fillDragState.targetMIdx)
                            );
                            return (
                              <EditableGridCell
                                key={cIdx}
                                sheetRow={119}
                                colIdx={cIdx}
                                value={displayDiv}
                                align="right"
                                isCurrency={true}
                                compact={true}
                                formatDisplay={formatMoney2}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === 119 && selectedExpCell?.colIdx === cIdx}
                                editableOpts={opts}
                                note={cell?.note || ""}
                                isInFillRange={isDivFillTarget}
                                dragCellProps={{
                                  "data-budget-drag-section": "dividends",
                                  "data-budget-row": 119,
                                  "data-budget-col": cIdx,
                                  "data-budget-midx": mIdx,
                                }}
                                onMouseEnterCell={() => {
                                  if (!fillDragRef.current || fillDragRef.current.section !== "dividends") return;
                                  const updated = { ...fillDragRef.current, targetRow: 119, targetCol: cIdx, targetMIdx: mIdx };
                                  fillDragRef.current = updated;
                                  setFillDragState(updated);
                                }}
                                fillHandleProps={
                                  canEditSalaries && !opts?.isEditing
                                    ? {
                                        onMouseDown: (e) => {
                                          e.stopPropagation();
                                          e.preventDefault();
                                          const drag = {
                                            section: "dividends",
                                            startRow: 119,
                                            startCol: cIdx,
                                            startMIdx: mIdx,
                                            targetRow: 119,
                                            targetCol: cIdx,
                                            targetMIdx: mIdx,
                                            value: parseNum(cell?.v),
                                          };
                                          fillDragRef.current = drag;
                                          setFillDragState(drag);
                                        },
                                      }
                                    : null
                                }
                                sumProps={
                                  hasVal
                                    ? {
                                        "data-sum-key": `bud_div:${selectedFyIdx}:${cIdx}`,
                                        "data-sum-value": parseNum(cell?.v),
                                        "data-sum-decimals": "2",
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    119,
                                    cIdx,
                                    "Cell note: Dividends",
                                    `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row 119, Col ${colIndexToLetter(cIdx + 1)})`
                                  )
                                }
                              />
                            );
                          })}

                          <td
                            data-sum-key={`bud_div_tot:${selectedFyIdx}`}
                            data-sum-value={fyCols.reduce((s, cIdx) => s + parseNum(matrix[118][cIdx]?.v), 0)}
                            style={{
                              padding: "4px 4px",
                              textAlign: "right",
                              fontWeight: 700,
                              background: "#fef9c3",
                              fontSize: "var(--sal-num-font-size, 10px)",
                              letterSpacing: "-0.015em",
                              fontVariantNumeric: "tabular-nums",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {formatMoney2(fyCols.reduce((s, cIdx) => s + parseNum(matrix[118][cIdx]?.v), 0))}
                          </td>
                          {isAdmin && <td style={{ background: "#fefce8" }} />}
                        </tr>
                      )}
                    </tbody>
                    <tfoot>
                      {(() => {
                        const totEquiv = filteredSalaryRows.reduce((s, { row }) => s + parseNum(row[activeMetaCols.equivCol]?.v), 0);
                        const totFteSal = filteredSalaryRows.reduce((s, { sheetRow, row }) => {
                          const meta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                          return (
                            s +
                            resolveBudgetSalaryFields({
                              equivSalary: parseNum(row[activeMetaCols.equivCol]?.v),
                              fteSalary: meta?.fteSalary,
                              fte: meta?.fte,
                              pensionOptIn: meta?.pensionOptIn,
                            }).fteSalary
                          );
                        }, 0);
                        const totMonthsPreEa = fyCols.map((cIdx, mIdx) =>
                          filteredSalaryRows.reduce(
                            (s, { sheetRow, row }) =>
                              s + (computedModel?.salaryByRow?.[sheetRow]?.months?.[mIdx]?.value ?? parseNum(row[cIdx]?.v)),
                            0
                          ) + (matrix[118] ? parseNum(matrix[118][cIdx]?.v) : 0)
                        );
                        const eaClaimedMonths = fyCols.map((_, mIdx) =>
                          isSalaryParityFy && !salariesSearch.trim()
                            ? Number(computedModel?.eaClaimedByMonth?.[mIdx]) || 0
                            : 0
                        );
                        const showEaFooterRows =
                          isSalaryParityFy && !salariesSearch.trim() && eaClaimedMonths.some((v) => v > 0.005);
                        const totMonths = totMonthsPreEa.map((v, mIdx) => v - eaClaimedMonths[mIdx]);
                        const preEaGrandTotal = totMonthsPreEa.reduce((s, v) => s + v, 0);
                        const eaGrandTotal = eaClaimedMonths.reduce((s, v) => s + v, 0);
                        const grandTotal = totMonths.reduce((s, v) => s + v, 0);
                        return (
                          <>
                            {showEaFooterRows && (
                              <>
                                <tr
                                  style={{
                                    background: "#f8fafc",
                                    borderTop: "2px solid #cbd5e1",
                                    color: "#334155",
                                    fontWeight: 600,
                                  }}
                                >
                                  {isAdmin && <td style={{ background: "#f8fafc" }} />}
                                  <td
                                    style={{
                                      padding: "5px 6px",
                                      fontSize: "var(--sal-font-size, 10.5px)",
                                      lineHeight: 1.2,
                                      maxWidth: "var(--sal-name-max-w, 110px)",
                                      whiteSpace: "normal",
                                    }}
                                  >
                                    Subtotal salaries (before Employment Allowance)
                                  </td>
                                  <td
                                    style={{
                                      padding: "5px var(--sal-cell-px, 3px)",
                                      textAlign: "right",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {formatMoney2(totFteSal)}
                                  </td>
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  {totMonthsPreEa.map((mv, mIdx) => (
                                    <td
                                      key={fyCols[mIdx]}
                                      style={{
                                        padding: "5px var(--sal-cell-px, 3px)",
                                        textAlign: "right",
                                        borderLeft: "1px solid #e2e8f0",
                                        fontSize: "var(--sal-num-font-size, 10px)",
                                        letterSpacing: "-0.015em",
                                        fontVariantNumeric: "tabular-nums",
                                        whiteSpace: "nowrap",
                                      }}
                                    >
                                      {formatMoney2(mv)}
                                    </td>
                                  ))}
                                  <td
                                    style={{
                                      padding: "5px 4px",
                                      textAlign: "right",
                                      background: "#f1f5f9",
                                      borderLeft: "1px solid #cbd5e1",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {formatMoney2(preEaGrandTotal)}
                                  </td>
                                  {isAdmin && <td style={{ background: "#f8fafc" }} />}
                                </tr>
                                <tr
                                  style={{
                                    background: "#f0fdf4",
                                    borderTop: "1px solid #bbf7d0",
                                    color: "#166534",
                                    fontWeight: 600,
                                  }}
                                >
                                  {isAdmin && <td style={{ background: "#f0fdf4" }} />}
                                  <td
                                    style={{
                                      padding: "5px 6px",
                                      fontSize: "var(--sal-font-size, 10.5px)",
                                      lineHeight: 1.2,
                                      maxWidth: "var(--sal-name-max-w, 110px)",
                                      whiteSpace: "normal",
                                    }}
                                  >
                                    Less: Employment Allowance
                                  </td>
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  <td style={{ padding: "5px 2px" }} />
                                  {eaClaimedMonths.map((mv, mIdx) => {
                                    const step = computedModel?.eaSteps?.[mIdx];
                                    const eaTitle = step
                                      ? `Employment Allowance claimed: ${formatMoney2(mv)} (Available: ${formatMoney2(step.eaAvailable)}, Remaining: ${formatMoney2(step.eaRemaining)})`
                                      : undefined;
                                    return (
                                      <td
                                        key={fyCols[mIdx]}
                                        title={eaTitle}
                                        style={{
                                          padding: "5px var(--sal-cell-px, 3px)",
                                          textAlign: "right",
                                          borderLeft: "1px solid #bbf7d0",
                                          fontSize: "var(--sal-num-font-size, 10px)",
                                          letterSpacing: "-0.015em",
                                          fontVariantNumeric: "tabular-nums",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {mv > 0.005 ? `-${formatMoney2(mv)}` : "—"}
                                      </td>
                                    );
                                  })}
                                  <td
                                    style={{
                                      padding: "5px 4px",
                                      textAlign: "right",
                                      background: "#dcfce7",
                                      borderLeft: "1px solid #86efac",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {eaGrandTotal > 0.005 ? `-${formatMoney2(eaGrandTotal)}` : "—"}
                                  </td>
                                  {isAdmin && <td style={{ background: "#f0fdf4" }} />}
                                </tr>
                              </>
                            )}
                            <tr
                              style={{
                                background: "#eef2ff",
                                borderTop: "2px solid #312e81",
                                color: "#1e1b4b",
                                fontWeight: 700,
                              }}
                            >
                              {isAdmin && <td style={{ background: "#eef2ff" }} />}
                              <td
                                style={{
                                  padding: "6px 6px",
                                  fontSize: "var(--sal-font-size, 10.5px)",
                                  lineHeight: 1.2,
                                  maxWidth: "var(--sal-name-max-w, 110px)",
                                  whiteSpace: "normal",
                                }}
                              >
                                Total salaries &amp; staff costs
                              </td>
                              <td
                                data-sum-key={`bud_sal_gtot_eq:${selectedFyIdx}`}
                                data-sum-value={isSalaryParityFy ? totFteSal : totEquiv}
                                style={{
                                  padding: "6px var(--sal-cell-px, 3px)",
                                  textAlign: "right",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {showEaFooterRows ? "" : formatMoney2(isSalaryParityFy ? totFteSal : totEquiv)}
                              </td>
                              {isSalaryParityFy && (
                                <>
                                  <td style={{ padding: "6px 2px" }} />
                                  <td style={{ padding: "6px 2px" }} />
                                </>
                              )}
                              <td style={{ padding: "6px 2px" }} />
                              <td style={{ padding: "6px 2px" }} />
                              <td style={{ padding: "6px 2px" }} />
                              {totMonths.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  data-sum-key={`bud_sal_gtot:${selectedFyIdx}:${mIdx}`}
                                  data-sum-value={mv}
                                  style={{
                                    padding: "6px var(--sal-cell-px, 3px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #c7d2fe",
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatMoney2(mv)}
                                </td>
                              ))}
                              <td
                                data-sum-key={`bud_sal_gtot_fy:${selectedFyIdx}`}
                                data-sum-value={grandTotal}
                                style={{
                                  padding: "6px 4px",
                                  textAlign: "right",
                                  background: "#e0e7ff",
                                  borderLeft: "1px solid #a5b4fc",
                                  fontSize: "var(--sal-num-font-size, 10px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatMoney2(grandTotal)}
                              </td>
                              {isAdmin && <td style={{ background: "#eef2ff" }} />}
                            </tr>
                            {!salariesSearch.trim() && (Number(computedModel?.statRecovTotal) || 0) > 0.005 && (
                              <tr
                                style={{
                                  background: "#f0fdfa",
                                  borderTop: "1px solid #99f6e4",
                                  color: "#0f766e",
                                  fontWeight: 600,
                                }}
                              >
                                {isAdmin && <td style={{ background: "#f0fdfa" }} />}
                                <td
                                  title="Informational total — already netted from affected employee rows and Total salaries above"
                                  style={{
                                    padding: "5px 6px",
                                    fontSize: "var(--sal-font-size, 10px)",
                                    lineHeight: 1.2,
                                    maxWidth: "var(--sal-name-max-w, 110px)",
                                    whiteSpace: "normal",
                                  }}
                                >
                                  Includes HMRC statutory recovery (netted above)
                                </td>
                                <td style={{ padding: "5px 2px" }} />
                                {isSalaryParityFy && (
                                  <>
                                    <td style={{ padding: "5px 2px" }} />
                                    <td style={{ padding: "5px 2px" }} />
                                  </>
                                )}
                                <td style={{ padding: "5px 2px" }} />
                                <td style={{ padding: "5px 2px" }} />
                                <td style={{ padding: "5px 2px" }} />
                                {(computedModel?.statRecovByMonth || new Array(12).fill(0)).map((sr, mIdx) => (
                                  <td
                                    key={fyCols[mIdx]}
                                    title={sr > 0.005 ? `HMRC statutory pay recovery already netted above: -${formatMoney2(sr)}` : undefined}
                                    style={{
                                      padding: "5px var(--sal-cell-px, 3px)",
                                      textAlign: "right",
                                      borderLeft: "1px solid #ccfbf1",
                                      fontSize: "var(--sal-num-font-size, 10px)",
                                      letterSpacing: "-0.015em",
                                      fontVariantNumeric: "tabular-nums",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {sr > 0.005 ? `-${formatMoney2(sr)}` : "—"}
                                  </td>
                                ))}
                                <td
                                  style={{
                                    padding: "5px 4px",
                                    textAlign: "right",
                                    background: "#ccfbf1",
                                    borderLeft: "1px solid #5eead4",
                                    fontSize: "var(--sal-num-font-size, 10px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  -{formatMoney2(computedModel?.statRecovTotal || 0)}
                                </td>
                                {isAdmin && <td style={{ background: "#f0fdfa" }} />}
                              </tr>
                            )}
                          </>
                        );
                      })()}
                    </tfoot>
                  </table>
                </div>

                {/* Inline Add Employee Bar */}
                {canEditSalaries && (
                  <form
                    className="budget-inline-add-form"
                    onSubmit={handleAddSalaryEmployee}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      flexWrap: "wrap",
                      gap: "10px",
                      padding: "10px 18px",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                    }}
                  >
                    <span style={{ fontSize: "12px", fontWeight: 700, color: "#312e81" }}>
                      Add employee:
                    </span>
                    <input
                      type="text"
                      value={newEmpName}
                      onChange={(e) => setNewEmpName(e.target.value)}
                      placeholder="Employee name..."
                      maxLength={150}
                      style={{
                        padding: "5px 9px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        fontSize: "12.5px",
                        minWidth: "180px",
                        background: "#ffffff",
                      }}
                    />
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                      <span>{isSalaryParityFy ? `FTE salary (${currencySymbol}):` : `Equiv salary (${currencySymbol}):`}</span>
                      <input
                        type="number"
                        min={0}
                        step="0.01"
                        value={newEmpSalary}
                        onChange={(e) => setNewEmpSalary(e.target.value)}
                        placeholder="0.00"
                        style={{
                          width: "96px",
                          padding: "5px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          fontSize: "12.5px",
                          textAlign: "right",
                          background: "#ffffff",
                        }}
                      />
                    </label>
                    {isSalaryParityFy && (
                      <>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                          <span>FTE:</span>
                          <input
                            type="number"
                            min={0.01}
                            max={2}
                            step="0.05"
                            value={newEmpFte}
                            onChange={(e) => setNewEmpFte(e.target.value)}
                            style={{
                              width: "60px",
                              padding: "5px 6px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "12.5px",
                              textAlign: "right",
                              background: "#ffffff",
                            }}
                          />
                        </label>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                          <span>Pension:</span>
                          <select
                            value={newEmpPension ? "yes" : "no"}
                            onChange={(e) => setNewEmpPension(e.target.value === "yes")}
                            style={{
                              padding: "5px 6px",
                              borderRadius: "5px",
                              border: "1px solid #cbd5e1",
                              fontSize: "12.5px",
                              background: "#ffffff",
                            }}
                          >
                            <option value="yes">Yes</option>
                            <option value="no">No</option>
                          </select>
                        </label>
                      </>
                    )}
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                      <span>Start:</span>
                      <BudgetDateCell
                        value={newEmpStartDate}
                        emptyLabel="Set start date"
                        isAdmin={true}
                        onCommit={(val) => setNewEmpStartDate(val)}
                      />
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                      <span>End:</span>
                      <BudgetDateCell
                        value={newEmpEndDate}
                        emptyLabel="No end date"
                        isAdmin={true}
                        onCommit={(val) => setNewEmpEndDate(val)}
                      />
                    </label>
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                      <span>Delivery %:</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={newEmpDelPct}
                        onChange={(e) => setNewEmpDelPct(e.target.value)}
                        style={{
                          width: "60px",
                          padding: "5px 6px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          fontSize: "12.5px",
                          textAlign: "right",
                          background: "#ffffff",
                        }}
                      />
                    </label>
                    <button
                      type="submit"
                      disabled={addingEmp || !newEmpName.trim()}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "5px",
                        border: "none",
                        background: newEmpName.trim() ? "#312e81" : "#94a3b8",
                        color: "#ffffff",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: newEmpName.trim() && !addingEmp ? "pointer" : "not-allowed",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {addingEmp && <Spinner size={12} color="#ffffff" />}
                      <span>Add employee</span>
                    </button>
                  </form>
                )}
              </>
            )}
          </div>

          <BudgetLowerSections ctx={lowerSectionsCtx} />
        </div>
      )}

      {canManageBudget && <BudgetModalsAndMenus ctx={lowerSectionsCtx} />}

      {!canManageBudget && (
        <DeepDivePopover
          isOpen={Boolean(activePopover?.isOpen)}
          targetRect={activePopover?.targetRect}
          title={activePopover?.title}
          period={activePopover?.period}
          total={activePopover?.total}
          items={activePopover?.items || []}
          sections={activePopover?.sections || null}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onClose={() => setActivePopover(null)}
          isLoading={Boolean(activePopover?.isLoading)}
          noteTarget={null}
          compareSnapshot={activePopover?.compareSnapshot || null}
          disableJobLinks={true}
        />
      )}

      {canManageBudget && (
        <PortalMobileDrawer
          isOpen={mobileManageBudgetOpen}
          onClose={() => setMobileManageBudgetOpen(false)}
          title="Manage budget"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {renderGovActionButtons(true)}
          </div>
        </PortalMobileDrawer>
      )}

      {canManageBudget && canViewSalaries && (
        <PortalMobileDrawer
          isOpen={mobileManageSalOpen}
          onClose={() => setMobileManageSalOpen(false)}
          title="Manage budget salaries"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "10px" }}>
            {activeFyStartYm && (
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: "8px",
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: `1px solid ${isActiveFySalarySynced ? "#0f766e" : "#cbd5e1"}`,
                  background: isActiveFySalarySynced ? "#f0fdfa" : "#f8fafc",
                  color: isActiveFySalarySynced ? "#0f766e" : "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                }}
              >
                <input
                  type="checkbox"
                  checked={isActiveFySalarySynced}
                  disabled={isActiveFyLocked || salarySyncBusy}
                  onChange={(e) => handleToggleSalaryLiveSync(e.target.checked)}
                />
                <span>Keep aligned with live salaries</span>
              </label>
            )}
            {canEditSalaries && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageSalOpen(false);
                  setPullEmployeesOpen(true);
                }}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  border: "1px solid #4f46e5",
                  background: "#eef2ff",
                  color: "#312e81",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Pull latest employees
              </button>
            )}
            {canEditSalaries && fyConfigs.length > 1 && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageSalOpen(false);
                  setCopySectionModal({ isOpen: true, section: "salary" });
                }}
                style={{
                  width: "100%",
                  padding: "9px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                {selectedFyIdx > 0
                  ? `Copy from ${formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}`
                  : "Copy from another FY"}
              </button>
            )}
            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageSalOpen(false);
                    setSalaryIncreasesOpen(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #4338ca",
                    background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                    color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Salary increases{activeSalaryIncreaseRuleCount > 0 ? ` (${activeSalaryIncreaseRuleCount})` : ""}
                </button>
                <button
                  type="button"
                  disabled={!canEditSalaries}
                  onClick={() => {
                    if (!canEditSalaries) return;
                    setMobileManageSalOpen(false);
                    setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" });
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #d97706",
                    background: activeBudgetTempAdjCount > 0 ? "#92400e" : "#ffffff",
                    color: activeBudgetTempAdjCount > 0 ? "#ffffff" : "#92400e",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: canEditSalaries ? "pointer" : "not-allowed",
                    opacity: canEditSalaries ? 1 : 0.55,
                  }}
                >
                  Temporary adjustments{activeBudgetTempAdjCount > 0 ? ` (${activeBudgetTempAdjCount})` : ""}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageSalOpen(false);
                    setPlannedBonusesOpen(true);
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 12px",
                    borderRadius: "6px",
                    border: "1px solid #0f766e",
                    background: activePlannedBonusCount > 0 ? "#0f766e" : "#ffffff",
                    color: activePlannedBonusCount > 0 ? "#ffffff" : "#0f766e",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Planned bonuses{activePlannedBonusCount > 0 ? ` (${activePlannedBonusCount})` : ""}
                </button>
              </>
            )}
          </div>
        </PortalMobileDrawer>
      )}

      {showQuickSumBar && (
        <PmaQuickSumBar
          scopeRef={budgetQuickSumScopeRef}
          resetKey={`${effectiveClientId}:${effectiveFyIdx}:${activeFyLabel}`}
        />
      )}

      <style jsx>{`
        .bud-ov-view-root :global(.perf-lbl-mobile) {
          display: none;
        }
        .budget-mobile-manage-btn {
          display: none;
        }
        .budget-salaries-table {
          --sal-font-size: 11px;
          --sal-num-font-size: 10.5px;
          --sal-header-font-size: 10.5px;
          --sal-date-font-size: 10px;
          --sal-cell-py: 5px;
          --sal-cell-px: 3.5px;
          --sal-name-max-w: 110px;
        }
        @media (max-width: 1440px) {
          .budget-salaries-table {
            --sal-font-size: 10.5px;
            --sal-num-font-size: 10px;
            --sal-header-font-size: 10px;
            --sal-date-font-size: 9.5px;
            --sal-cell-py: 4px;
            --sal-cell-px: 2.5px;
            --sal-name-max-w: 97px;
          }
        }
        @media (max-width: 1320px) {
          .budget-salaries-table {
            --sal-font-size: 9.5px;
            --sal-num-font-size: 9px;
            --sal-header-font-size: 9px;
            --sal-date-font-size: 9px;
            --sal-cell-py: 4px;
            --sal-cell-px: 2px;
            --sal-name-max-w: 86px;
          }
        }
        @media (max-width: 768px) {
          .budget-desktop-gov-actions,
          .budget-sal-desktop-actions,
          .budget-overview-edit-hint {
            display: none !important;
          }
          .budget-mobile-manage-btn {
            display: inline-flex !important;
          }
          .budget-sal-header-controls {
            width: 100%;
          }
          .budget-sal-header-controls :global(input:not([type="checkbox"])) {
            flex: 1 1 140px;
            min-width: 0;
          }
          .budget-salaries-table :global(th:nth-child(2)),
          .budget-salaries-table :global(td:nth-child(2)) {
            position: sticky;
            left: 0;
            z-index: 2;
            background: inherit;
          }
          .budget-salaries-table :global(thead th:nth-child(2)) {
            background: #312e81;
            z-index: 3;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .bud-ov-view-root :global(.perf-lbl-desktop) {
            display: none !important;
          }
          .bud-ov-view-root :global(.perf-lbl-mobile) {
            display: inline !important;
          }
          .bud-ov-view-root :global(.budget-drag-grip-col) {
            display: none !important;
          }
          .bud-ov-view-root :global(.budget-editable-pill) {
            display: none !important;
          }
          .bud-ov-view-root :global(.budget-spread-pill-btn) {
            padding: 1px 5px !important;
            font-size: 10px !important;
          }
          .bud-ov-matrix-scope {
            container-type: inline-size;
          }
          .bud-ov-matrix-scope > * {
            --bud-sticky-w: 135px;
            --bud-month-w: calc((100vw - 34px - 135px) / 3);
            --bud-total-w: calc((100vw - 34px - 135px) / 3);
          }
          @supports (width: 100cqi) {
            .bud-ov-matrix-scope > * {
              --bud-month-w: calc((100cqi - 2px - 135px) / 3);
              --bud-total-w: calc((100cqi - 2px - 135px) / 3);
            }
          }
          .bud-ov-view-root :global(.fy-main-table) {
            width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
            min-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
            max-width: calc(var(--bud-sticky-w, 135px) + 12 * var(--bud-month-w, 76px) + var(--bud-total-w, 76px)) !important;
          }
          .bud-ov-view-root :global(.fy-col-first),
          .bud-ov-view-root :global(.fy-main-table tr > th:first-child),
          .bud-ov-view-root :global(.fy-main-table tr > td:first-child) {
            width: var(--bud-sticky-w, 135px) !important;
            min-width: var(--bud-sticky-w, 135px) !important;
            max-width: var(--bud-sticky-w, 135px) !important;
            white-space: normal !important;
            line-height: 1.2 !important;
            overflow: visible !important;
            text-overflow: clip !important;
          }
          .bud-ov-view-root :global(.fy-col-month),
          .bud-ov-view-root :global(.fy-main-table tr > td:not(:first-child):not(:last-child)) {
            width: var(--bud-month-w, 76px) !important;
            min-width: var(--bud-month-w, 76px) !important;
            max-width: var(--bud-month-w, 76px) !important;
          }
          .bud-ov-view-root :global(.fy-col-total),
          .bud-ov-view-root :global(.fy-main-table tr > th:last-child),
          .bud-ov-view-root :global(.fy-main-table tr > td:last-child) {
            width: var(--bud-total-w, 76px) !important;
            min-width: var(--bud-total-w, 76px) !important;
            max-width: var(--bud-total-w, 76px) !important;
          }
          .budget-salaries-table :global(th:first-child),
          .budget-salaries-table :global(td:first-child) {
            position: sticky;
            left: 0;
            z-index: 2;
            background: inherit;
          }
          .budget-inline-add-form {
            display: grid !important;
            grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
            gap: 8px !important;
            padding: 12px !important;
          }
          .budget-inline-add-form > span:first-child,
          .budget-inline-add-form > input[type="text"],
          .budget-inline-add-form > button[type="submit"] {
            grid-column: 1 / -1;
            width: 100% !important;
            min-width: 0 !important;
            box-sizing: border-box;
          }
          .budget-inline-add-form > label {
            display: flex !important;
            flex-direction: column !important;
            align-items: stretch !important;
            gap: 3px !important;
            min-width: 0;
          }
          .budget-inline-add-form > label input,
          .budget-inline-add-form > label select {
            width: 100% !important;
            min-width: 0;
            box-sizing: border-box;
          }
        }
      `}</style>
    </div>
    );
  };

  if (isPortal) {
    return <BudgetContextBridge>{renderInnerContent}</BudgetContextBridge>;
  }

  return (
    <PulseNotesProvider
      clientId={effectiveClientId}
      clientName={effectiveClient?.clientName || ""}
      user={user}
      isReadOnly={isReadOnly}
      enabled={Boolean(effectiveClientId)}
      canWrite={!isReadOnly}
    >
      <PulseCompareProvider
        clientId={effectiveClientId}
        clientName={effectiveClient?.clientName || ""}
        budgetData={budgetData}
        hasBudget={Boolean(budgetData)}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
      >
        <BudgetContextBridge>{renderInnerContent}</BudgetContextBridge>
      </PulseCompareProvider>
    </PulseNotesProvider>
  );
}
