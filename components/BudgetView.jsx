import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../utils/searchHelpers";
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
import { downloadCsv, sanitizeSpreadsheetTerms, stripCurrency } from "../utils/helpers";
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

import { computeBudgetViewModel } from "./budget/computeBudgetViewModel";
import { BudgetOverviewAndHeaderSection } from "./budget/BudgetOverviewAndHeaderSection";
import { BudgetSalariesSection } from "./budget/BudgetSalariesSection";
import { computePortalOverviewModel, computeBudgetOverviewTableRows } from "./budget/computeBudgetOverviewModel";
import { BudgetMobileDrawersAndStyles } from "./budget/BudgetMobileDrawersAndStyles";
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
  managedClient = undefined,
  onClearManagedClient = undefined,
  initialClient = undefined,
  onSelectClient = undefined,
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
  showQuickSumBar: showQuickSumBarProp = undefined,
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
      const hydratedFromStale = Boolean(cached?.data && cached.isStale);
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
        const cachedKdForBudget = !bypassCache && !portalKeyDataProp && typeof getCachedClientData === "function"
          ? getCachedClientData(cleanId, "portal_key_data")?.data
          : null;
        const shouldFetchKeyData = bypassCache || (!portalKeyDataProp && !cachedKdForBudget);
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
        if ((silent || hydratedFromStale) && hasConcurrentLocalEdits()) return;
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
        } else if (cachedKdForBudget) {
          setKeyData(hydratePortalKeyDataPayload(cachedKdForBudget));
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
    client: effectiveClient,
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
    const parsedSearch = compileSearchQuery(clientSearch);
    if (parsedSearch.isEmpty) return allOutgoingsClients;
    return allOutgoingsClients.filter((c) => matchesCompiledSearchQuery(c.clientName || "", parsedSearch));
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
    const indices = Array.isArray(fyConfigs) && fyConfigs.length > 0 ? fyConfigs.map((_, idx) => idx) : [0, 1, 2];
    return indices.map((idx) => {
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
    return computeBudgetViewModel({
      activeFyStartYm,
      activeMetaCols,
      allSalaryIncreaseRules,
      budgetData,
      canViewSalaries,
      desCosPct,
      directCostsMode,
      fyCols,
      fyConfigs,
      isRevMode,
      matrix,
      payrollTaxTable,
      perFyListsEnabled,
      row0,
      selectedFyIdx,
    });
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
    perFyListsEnabled,
    allSalaryIncreaseRules,
    canViewSalaries,
    activeMetaCols,
    budgetData,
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
    return computePortalOverviewModel({
      allFYData,
      canManageBudget,
      canViewSalaries,
      data,
      effectiveDirectCostsMode,
      effectiveFyIdx,
      effectiveIsRevMode,
      hasTypedPortalBudget,
      isSeniorRestricted,
      keyData,
      portalMathVals,
      portalRawVals,
      thousandsSeparator,
    });
  }, [canManageBudget, data, hasTypedPortalBudget, portalRawVals, portalMathVals, effectiveFyIdx, effectiveIsRevMode, effectiveDirectCostsMode, keyData, allFYData, thousandsSeparator, isSeniorRestricted, canViewSalaries]);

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
    return computeBudgetOverviewTableRows({
      activeOverviewModel,
      allFYData,
      budgetData,
      canManageBudget,
      data,
      effectiveDirectCostsMode,
      effectiveIsRevMode,
      showBelowOpProfit,
    });
  }, [activeOverviewModel, canManageBudget, effectiveIsRevMode, effectiveDirectCostsMode, budgetData, allFYData, data, showBelowOpProfit]);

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
      if (strVal.startsWith("=")) {
        return isSysAdmin ? strVal : (isMthCol ? formatMoney(parseNum(strVal)) : "");
      }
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
    [formatMoney, formatMoney2, isSysAdmin]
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
            const metaKey = u.sheetRow != null ? u.sheetRow : (u.budgetItemUuid || u.id || null);
            const patchMetaMap = (metaMap) => {
              if (!metaMap || metaKey == null) return null;
              const existingMeta = metaMap[metaKey] || metaMap[String(metaKey)] || {};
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
                const cleaned = stripCurrency(u.value, thousandsSeparator);
                nextFteSalary = cleaned === "" ? 0 : Math.max(0, Math.round(parseMoney(u.value, thousandsSeparator) * 100) / 100);
              } else if (u.field === "fte") {
                const parsedF = Number(u.value);
                nextFte = Number.isFinite(parsedF) && parsedF > 0 ? Math.min(2, parsedF) : resolved.fte;
              } else if (u.field === "pensionOptIn") {
                nextPen = parsePensionOptInFlag(u.value, true);
              }
              const nextEquiv = Math.round(nextFteSalary * nextFte * 100) / 100;
              metaMap[metaKey] = {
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
              const staticMetaKey = u.sheetRow != null ? u.sheetRow : (u.budgetItemUuid || u.id || null);
              if (!metaMap || staticMetaKey == null) return;
              const existingMeta = metaMap[staticMetaKey] || metaMap[String(staticMetaKey)];
              if (existingMeta) {
                const staticList = Array.isArray(existingMeta.staticMonthCols) ? [...existingMeta.staticMonthCols] : [];
                const filtered = staticList.filter((c) => c !== u.colIdx);
                if (!isF && String(u.value ?? "").trim() !== "") filtered.push(u.colIdx);
                metaMap[staticMetaKey] = { ...existingMeta, staticMonthCols: filtered };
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
    [formatOptimisticDisplayVal, getClientId, setCachedClientData, activeFyStartYm, perFyListsEnabled, activeMetaCols.equivCol, formatMoney2, thousandsSeparator]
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
          setSaveStatus("idle");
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
            setSaveStatus((prev) => (prev === "error" || prev === "idle" ? prev : "saved"));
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
      if (!isSysAdmin && String(newValue ?? "").trim().startsWith("=")) {
        toast.warning("Formulas are restricted to administrators. Enter a numeric value instead.");
        return;
      }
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
    [isAdmin, isSysAdmin, selectedClient, budgetData?.matrix, queueBatchSave]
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
          fyIdx: selectedFyIdx,
          ...(activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          ...(Array.isArray(currentFy?.months) && currentFy.months.length > 0
            ? { monthKeys: currentFy.months.map((m) => m?.parsed?.isoMonth || "").filter(Boolean) }
            : {}),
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
      if (str === "") return str;
      if (str.startsWith("=")) return isSysAdmin ? str : "";
      if (!str.includes("%")) {
        const n = parseFloat(str.replace(/[,\s]/g, ""));
        if (Number.isFinite(n) && n >= 0 && n <= 1) {
          return String(Math.round(n * 10000) / 100);
        }
      }
      val = str.replace(/%/g, "").trim();
    } else if (isBudgetMonthColIdx(colIdx) || (sheetRow >= 58 && sheetRow <= 112 && canonColIdx === 1)) {
      val = stripCurrency(val, thousandsSeparator);
    }
    return val;
  }, [isSysAdmin, thousandsSeparator]);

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
    const parsedSearch = compileSearchQuery(salariesSearch);
    const filtered = salaryRows.filter(({ hasContent, name }) => {
      if (!hasContent) return false;
      if (!parsedSearch.isEmpty) {
        return matchesCompiledSearchQuery(name, parsedSearch);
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
        const rowKey = s.sheetRow != null ? s.sheetRow : (s.budgetItemUuid || s.id || null);
        const meta = rowKey != null ? (itemMetaByRow[rowKey] || itemMetaByRow[String(rowKey)] || null) : null;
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
    const parsedSearch = compileSearchQuery(contractorsSearch);
    return contractorRows.filter(({ hasContent, name }) => {
      if (!hasContent) return false;
      if (!parsedSearch.isEmpty) {
        return matchesCompiledSearchQuery(name, parsedSearch);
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
    const parsedSearch = compileSearchQuery(expensesSearch);
    return expenseRows.filter(({ hasContent, name, row }) => {
      if (!hasContent) return false;
      if (expensesFilter !== "all") {
        const isDel = parsePct(row[activeMetaCols.delCol]?.v) > 0;
        if (expensesFilter === "delivery" && !isDel) return false;
        if (expensesFilter === "non-delivery" && isDel) return false;
      }
      if (!parsedSearch.isEmpty) {
        return matchesCompiledSearchQuery(name, parsedSearch);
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
        ? stripCurrency(cellValue, thousandsSeparator)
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
    const rawSalNum = parseMoney(newEmpSalary || 0, thousandsSeparator);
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
      const allFyCols = Array.isArray(fyConfigs) && fyConfigs.length > 0
        ? fyConfigs.map((fc) => (Array.isArray(fc?.monthCols) ? fc.monthCols : []))
        : [Array.from({ length: 12 }, (_, i) => 6 + i), Array.from({ length: 12 }, (_, i) => 21 + i), Array.from({ length: 12 }, (_, i) => 36 + i)];
      for (let f = 0; f < allFyCols.length; f++) {
        if (f === selectedFyIdx) continue;
        for (const c of allFyCols[f]) {
          if (Math.abs(parseNum(row[c]?.v)) > 0.005) return true;
        }
      }
      return false;
    },
    [matrix, selectedFyIdx, fyConfigs]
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
      const ae = /** @type {HTMLElement | null} */ (document.activeElement);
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
      const ae = /** @type {HTMLElement | null} */ (document.activeElement);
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
            fontSize: "var(--pma-text-base, 13px)",
          }
        : {
            padding: "6px 12px",
            fontSize: "var(--pma-text-sm, 12.5px)",
          };
      return (
        <>
          {mobileStacked && budgetData && (
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px", padding: "6px 2px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 600, color: "#475569" }}>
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
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#065f46", background: "#ecfdf5", border: "1px solid #a7f3d0", borderRadius: "999px", padding: "2px 9px" }}>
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
                fontSize: "var(--pma-text-sm, 12px)",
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
                fontSize: "var(--pma-text-sm, 12px)",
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
                fontSize: "var(--pma-text-sm, 12px)",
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
                  fontSize: "var(--pma-text-xs, 11px)",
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

    const mobileDrawersCtx = {
      activeBudgetTempAdjCount,
      activeFyLabel,
      activeFyStartYm,
      activePlannedBonusCount,
      activeSalaryIncreaseRuleCount,
      budgetQuickSumScopeRef,
      canEditSalaries,
      canManageBudget,
      canViewSalaries,
      effectiveClientId,
      effectiveFyIdx,
      fyConfigs,
      handleToggleSalaryLiveSync,
      isActiveFyLocked,
      isActiveFySalarySynced,
      isAdmin,
      mobileManageBudgetOpen,
      mobileManageSalOpen,
      renderGovActionButtons,
      salarySyncBusy,
      selectedFyIdx,
      setCopySectionModal,
      setMobileManageBudgetOpen,
      setMobileManageSalOpen,
      setPlannedBonusesOpen,
      setPullEmployeesOpen,
      setSalaryIncreasesOpen,
      setTempAdjustmentsOpen,
      showQuickSumBar,
    };

    const overviewAndSalariesCtx = {
      COMPOSITE_METRIC_KEYS,
      renderResponsiveFinLabel,
      activeBudgetTempAdjCount,
      activeEmployeeCount,
      activeFyLabel,
      activeFyLock,
      activeFyStartYm,
      activeItemMetaByRow,
      activeMetaCols,
      activeOverviewModel,
      activePlannedBonusCount,
      activeSalaryIncreaseRuleCount,
      activeSalaryToolsBadge,
      addingEmp,
      allOutgoingsClients,
      budgetData,
      buildBudgetCellCompareSnapshot,
      buildBudgetSubCompareSnapshot,
      canEditSalaries,
      canManageBudget,
      canMoveNextFy,
      canMovePrevFy,
      canViewSalaries,
      compareApi,
      computedModel,
      currencySymbol,
      directCostsMode,
      effectiveClient,
      effectiveClientId,
      effectiveFyIdx,
      effectiveFyLabel,
      effectiveMonthHeaders,
      error,
      expandedRows,
      expandedSubNodes,
      expansionsEnabled,
      fillDragRef,
      fillDragState,
      filteredSalaryRows,
      formatMoney,
      formatMoney2,
      formatPctDisplay,
      fyCols,
      fyConfigs,
      getBudgetRowExpNodes,
      getEditableOpts,
      getMarginColor,
      handleAddSalaryEmployee,
      handleBackToClients,
      handleDownloadCSV,
      handleExpandedCellPopover,
      handleOpenNoteModal,
      handleOverviewCellClick,
      handleReorderSalaryRows,
      handleToggleSalaryLiveSync,
      handleToggleSalarySort,
      handleUnifiedRefresh,
      handleUpdateSemanticSalaryField,
      isActiveFyLocked,
      isActiveFySalarySynced,
      isAdmin,
      isAnyLoading,
      isIncomeMode,
      isPortal,
      isSalaryParityFy,
      isSysAdmin,
      lockActionBusy,
      managedClient,
      matrix,
      monthHeaders,
      newEmpDelPct,
      newEmpEndDate,
      newEmpFte,
      newEmpName,
      newEmpPension,
      newEmpSalary,
      newEmpStartDate,
      onSelectClient,
      onVisibilityChanged,
      overviewScrollRef,
      pageTitle,
      portalIsApproved,
      queueBatchSave,
      renderGovActionButtons,
      renderNotesTrigger,
      renderSaveStatusPill,
      reorderingSalaries,
      row0,
      salDragArmedRowRef,
      salDragClientYRef,
      salRowDragState,
      salTableWrapperRef,
      salariesSearch,
      salarySort,
      salarySyncBusy,
      selectedClient,
      selectedExpCell,
      selectedFyIdx,
      setBudgetData,
      setCachedClientData,
      setCopySectionModal,
      setDeleteEmpPrompt,
      setError,
      setExpandedRows,
      setExpandedSubNodes,
      setFillDragState,
      setLoading,
      setMobileManageBudgetOpen,
      setMobileManageSalOpen,
      setNewEmpDelPct,
      setNewEmpEndDate,
      setNewEmpFte,
      setNewEmpName,
      setNewEmpPension,
      setNewEmpSalary,
      setNewEmpStartDate,
      setPlannedBonusesOpen,
      setPullEmployeesOpen,
      setSalRowDragState,
      setSalariesSearch,
      setSalaryIncreasesOpen,
      setSalarySort,
      setSelectedClient,
      setSelectedFyIdx,
      setShowBelowOpProfit,
      setSpreadModal,
      setTempAdjustmentsOpen,
      setUnlockModalOpen,
      showBelowOpProfit,
      spreadInitialRef,
      stepFy,
      tableRows,
      thousandsSeparator,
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
      <BudgetOverviewAndHeaderSection ctx={overviewAndSalariesCtx} />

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
            isAdmin={isAdmin} isSysAdmin={isSysAdmin} isIncomeMode={isIncomeMode}
            useGpMethod={computedModel.useGpMethod}
            useDirectContractorCosts={Boolean(budgetData?.useDirectContractorCosts ?? computedModel?.useDirectContractorCosts)}
            useDirectPassthroughCosts={Boolean(budgetData?.useDirectPassthroughCosts ?? computedModel?.useDirectPassthroughCosts)}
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

          <BudgetSalariesSection ctx={overviewAndSalariesCtx} />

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

      <BudgetMobileDrawersAndStyles ctx={mobileDrawersCtx} />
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
