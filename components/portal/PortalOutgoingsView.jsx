import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { PortalTableSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import { InlineRowTooltipBadge } from "./PerformanceExpandedRows";
import PortalErrorCard from "./PortalErrorCard";
import { formatMoney, parseMoney, buildExpenseCategoryDeepDiveData } from "../../services/deepDiveHelper";
import { buildPortalExpensesCommissionViewModel } from "../../utils/commissionExpenseFolding";
import { downloadCsv, isPlaceholderExpense, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { toast, dismissToast } from "../../utils/toastManager";
import {
  computeMonthlyContractorsKpis,
  computePortalMakingUpCosRow,
  resolveContractorDisplayMeta,
} from "../../utils/portalDirectCostsHelpers";
import { computeExpensesOverheadsKpis } from "../../utils/portalKeyDataKpis";
import {
  groupContractorsWithCategories,
  hasMonthlyContractorsInOutgoings,
  computeCategoryMonthlySubtotals,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
  applyOptimisticCategoryReorder,
  applyOptimisticContractorReorder,
} from "../../utils/contractorCategoriesHelpers";
import AddContractorModal from "./AddContractorModal";
import AddExpenseModal from "./AddExpenseModal";
import FormulaOverrideConfirmModal from "../FormulaOverrideConfirmModal";
import ImportExpensesSpreadsheetModal from "../expenses/ImportExpensesSpreadsheetModal";
import {
  ExpensesPowerToolbarButtons,
  ExpensesEmptyFyQuickBanner,
  CopyExpensesModal,
  EditExpenseCategoryModal,
} from "../expenses/ExpensesRoleExtensions";
import { getExpenseCashTimingBadge } from "../expenses/CashTimingVatSection";
import {
  normalizeExpensesPayload,
  adaptPortalOutgoingsToExpensesData,
  computeBulkCopyPlan,
  buildExpenseCopyBatchPayload,
} from "../expenses/expensesCopyHelpers";
import ContractorExpenseModal from "./ContractorExpenseModal";
import PortalDirectCostsView from "./PortalDirectCostsView";
import PortalDirectCostDetailModal from "./PortalDirectCostDetailModal";
import OutgoingsEditVendorModal from "../OutgoingsEditVendorModal";
import ContractorCategoriesModal from "../ContractorCategoriesModal";
import UnassignedItemsModal, { UnassignedAssignButton } from "../inbox/UnassignedItemsModal";
import { filterIgnoredItemsForInboxDomain } from "../../utils/ignoredAccountingItemsHelpers";
import OptionAJobAssignModal from "../inbox/OptionAJobAssignModal";
import {
  doesContractorMatchSelectedBills,
  checkVendorMismatchForPlacement,
  executeMonthlyContractorBillPlacement,
  resolveEffectiveContractorMonthState,
  normalizeMonthlyContractorsList,
  VendorMismatchConfirmModal,
  ContractorPlaceholderReplaceModal,
  MakingUpCosAdminBar,
  MakingUpCosInlineTargetEditor,
  MakingUpCosZeroMonthsTableRow,
} from "../outgoings/ContractorsRoleExtensions";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { useTriage } from "../../contexts/TriageContext";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import {
  buildContractorRowNoteKey,
  buildContractorCellNoteKey,
  buildContractorBillNoteKey,
  buildOutgoingRowNoteKey,
  buildOutgoingCellNoteKey,
  buildDividendRowNoteKey,
  buildDividendCellNoteKey,
} from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findYearNumberByParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import {
  resolveSpreadsheetKeyAction,
  findNextGridCoordinate,
  handleAlwaysRenderedGridKeyDown,
  scrollGridCellIntoView,
} from "../../utils/spreadsheetNav";
import {
  parseClipboardTsvGrid,
  computeDragFillRange,
  isCellInDragFillRange,
  buildDragFillTargets,
  buildTsvPasteTargets,
  normalizeOutgoingGridValue,
  normalizeDeliveryPctValue,
} from "../../utils/portalGridHelpers";
import PmaQuickSumBar from "../PmaQuickSumBar";
import {
  evaluatePortalOutgoingFyRelevance,
  isOutgoingPinnedInFy,
  normalizeOutgoingMatchName,
  normalizeTxnCatKey,
} from "../../utils/outgoingFyVisibilityHelpers";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { useIsMobileViewport, useMobileMatrixColSizes, findAutoScrollMonthIndex } from "../../hooks/useMobilePortrait";

import { renderOutgoingsTableSection } from "./outgoings/OutgoingsTableSection";
import { OutgoingsSurfaceAndModals } from "./outgoings/OutgoingsSurfaceAndModals";
const CONTRACTOR_MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

function DragGripIcon({ size = 12, color = "currentColor" }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 16" fill="none" aria-hidden="true">
      <circle cx="3.5" cy="3" r="1.25" fill={color} />
      <circle cx="8.5" cy="3" r="1.25" fill={color} />
      <circle cx="3.5" cy="8" r="1.25" fill={color} />
      <circle cx="8.5" cy="8" r="1.25" fill={color} />
      <circle cx="3.5" cy="13" r="1.25" fill={color} />
      <circle cx="8.5" cy="13" r="1.25" fill={color} />
    </svg>
  );
}

function computeDefaultContractorDates(monthLabel, recTimingStr, payTimingStr) {
  const mMatch = String(monthLabel || "").trim().match(/([a-zA-Z]{3})[\s\-]?(\d{2,4})/);
  if (!mMatch) return { rec: "", pay: "" };
  const mIdx = CONTRACTOR_MONTH_NAMES.findIndex((m) => m.toLowerCase() === mMatch[1].toLowerCase());
  let yr = parseInt(mMatch[2], 10);
  if (yr < 100) yr += 2000;
  if (mIdx === -1 || isNaN(yr)) return { rec: "", pay: "" };

  const today = new Date();
  const currentMonthStart = new Date(today.getFullYear(), today.getMonth(), 1);

  const recDate = new Date(yr, mIdx, 1);
  if (String(recTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    recDate.setMonth(recDate.getMonth() + 1);
  }
  recDate.setDate(5);
  if (recDate < currentMonthStart) {
    recDate.setFullYear(today.getFullYear(), today.getMonth(), 5);
  }

  const payDate = new Date(yr, mIdx, 1);
  if (String(payTimingStr || "Curr").trim().toLowerCase().includes("next")) {
    payDate.setMonth(payDate.getMonth() + 1);
  }
  payDate.setDate(28);
  if (payDate < currentMonthStart) {
    const targetPayMonth = today.getDate() > 20 ? today.getMonth() + 1 : today.getMonth();
    payDate.setFullYear(today.getFullYear(), targetPayMonth, 28);
  }

  const fmt = (d) => `${d.getDate()}-${CONTRACTOR_MONTH_NAMES[d.getMonth()]}-${String(d.getFullYear()).slice(-2)}`;
  return { rec: fmt(recDate), pay: fmt(payDate) };
}

function generateContractorPlaceholderId(contractorName, monthLabel) {
  const cleanName = String(contractorName || "Row").trim().replace(/[^a-zA-Z0-9]/g, "");
  const shortCode = cleanName.slice(0, 5) || "Vend";
  const dateMatch = String(monthLabel || "").match(/([a-zA-Z]{3})[\s\-]?(\d{2,4})/);
  const dateStr = dateMatch ? `${dateMatch[1]}-${dateMatch[2].slice(-2)}` : "Entry";
  const rand = Math.floor(1000 + Math.random() * 9000);
  return `PLACE-EXP-${dateStr}-${shortCode}-${rand}`;
}

function resolvePortalHeaderYm(hdr) {
  const s = String(hdr || "").trim();
  const m = /^([A-Za-z]{3})[\s-]+(\d{2,4})$/.exec(s);
  if (!m) return null;
  const mNames = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];
  const mIdx = mNames.indexOf(m[1].toLowerCase());
  if (mIdx < 0) return null;
  const yr = m[2].length === 2 ? 2000 + parseInt(m[2], 10) : parseInt(m[2], 10);
  return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
}

function resolveContractorPeriodYm(monthLabel) {
  const raw = String(monthLabel || "").trim();
  if (/^\d{4}-\d{2}$/.test(raw)) return raw;
  const m = raw.match(/([a-zA-Z]{3})[\s'\-]*(\d{2,4})/);
  if (!m) return "";
  const mIdx = CONTRACTOR_MONTH_NAMES.findIndex((x) => x.toLowerCase() === m[1].toLowerCase());
  if (mIdx === -1) return "";
  let yr = parseInt(m[2], 10);
  if (yr < 100) yr += 2000;
  return `${yr}-${String(mIdx + 1).padStart(2, "0")}`;
}

function buildInlineContractorBlocks(existingBlocks = [], newAmount, contractor, monthLabel) {
  const roundedAmt = Math.round((parseFloat(newAmount) || 0) * 100) / 100;
  const cleanExisting = Array.isArray(existingBlocks)
    ? existingBlocks.filter((b) => !String(b?.appId || "").startsWith("UNRECON-GAP"))
    : [];
  const commBlocks = cleanExisting.filter((b) =>
    String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-")
  );
  const nonCommBlocks = cleanExisting.filter(
    (b) => !String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-")
  );

  if (commBlocks.length > 0) {
    if (Number.isNaN(roundedAmt) || roundedAmt <= 0) return [...commBlocks];
    const commSum = Math.round(commBlocks.reduce((s, b) => s + (parseFloat(b?.amount) || 0), 0) * 100) / 100;
    const remainder = Math.max(0, Math.round((roundedAmt - commSum) * 100) / 100);
    if (remainder <= 0.004) return [...commBlocks];
    const defaults = computeDefaultContractorDates(
      monthLabel,
      contractor?.invoiceTiming || contractor?.invTiming || "Curr",
      contractor?.paymentTiming || contractor?.payTiming || "Curr"
    );
    const existingBase = nonCommBlocks.find(
      (b) => isPlaceholderExpense(b?.appId, b?.description, b?.status)
    );
    const baseBlock = existingBase
      ? { ...existingBase, amount: remainder }
      : {
          appId: generateContractorPlaceholderId(contractor?.name, monthLabel),
          amount: remainder,
          status: "",
          recDate: defaults.rec,
          payDate: defaults.pay,
          description: `Base forecast - ${contractor?.name || "Contractor"}`,
          vat: contractor?.vat || "Yes",
        };
    return [...commBlocks, baseBlock];
  }

  if (Number.isNaN(roundedAmt) || roundedAmt <= 0) return [];
  const st = String(cleanExisting[0]?.status || "").trim().toLowerCase();
  const isSingleEditablePlaceholder =
    cleanExisting.length === 1 &&
    isPlaceholderExpense(cleanExisting[0]?.appId, cleanExisting[0]?.description, cleanExisting[0]?.status) &&
    st !== "paid" &&
    !st.includes("part-paid (paid)");
  if (isSingleEditablePlaceholder) {
    return [{ ...cleanExisting[0], amount: roundedAmt }];
  }
  const defaults = computeDefaultContractorDates(
    monthLabel,
    contractor?.invoiceTiming || contractor?.invTiming || "Curr",
    contractor?.paymentTiming || contractor?.payTiming || "Curr"
  );
  const firstPh = cleanExisting.find((b) => isPlaceholderExpense(b?.appId, b?.description, b?.status));
  return [{
    appId: generateContractorPlaceholderId(contractor?.name, monthLabel),
    amount: roundedAmt,
    status: "",
    recDate: firstPh?.recDate || defaults.rec,
    payDate: firstPh?.payDate || defaults.pay,
    description: `Placeholder Entry - ${contractor?.name || "Contractor"}`,
    vat: contractor?.vat || "Yes",
  }];
}

/** @param {any} item @param {string | number} [fallbackIdx] */
function getOutgoingItemKey(item, fallbackIdx = "") {
  return String(item?.outgoingItemUuid || item?.id || item?.name || fallbackIdx);
}

const getContractorStatusPill = (status) => {
  const s = String(status || "").trim().toLowerCase();
  if (s === "paid") {
    return { background: "#dcfce7", color: "#166534", border: "1px solid #bbf7d0" };
  }
  if (s === "received" || s === "sent") {
    return { background: "#e0f2fe", color: "#0369a1", border: "1px solid #bae6fd" };
  }
  return { background: "#f1f5f9", color: "#475569", border: "1px solid #e2e8f0" };
};

export default function PortalOutgoingsView({
  clientName,
  clientId,
  category = "contractors", // 'contractors' | 'expenses' | 'dividends'
  data: rawDataProp,
  currencySymbol: propCurrencySymbol = undefined,
  thousandsSeparator: propThousandsSeparator = undefined,
  isLoading,
  error,
  onRefresh,
  directCostsData = null,
  loadingDirectCosts = false,
  directCostsError = null,
  onRefreshDirectCosts = null,
  onNavigateToJob = null,
  isPassThroughMode = false,
  isReadOnly = false,
  isAdmin = false,
  canSelfManageAccounting = false,
  embedded = false,
  controlledSelectedYear = null,
  onControlledSelectYear = null,
  externalClearFocusTick = 0,
  onGridActivated = null,
  isGridFocused = true,
  sectionTitle = null,
  onToggleCollapse = null,
  showKpis = true,
  showQuickSumBar = undefined,
  user = null,
  surface = "portal",
  isModalOverlay = false,
  hasCash = true,
  initialSubMode = "",
  initialSubModeSeq = 0,
  pmaHeaderActionsEl = null,
  extraMobileManageItems = [],
}) {
  const data =
    rawDataProp &&
    typeof rawDataProp === "object" &&
    rawDataProp.data &&
    typeof rawDataProp.data === "object" &&
    !rawDataProp.outgoings &&
    !rawDataProp.salaries
      ? rawDataProp.data
      : rawDataProp;
  const isSysAdmin = Boolean(
    !isReadOnly &&
    user?.role !== "ClientManager" &&
    (isAdmin || user?.isAdmin || user?.role === "Admin")
  );
  const canEnterFormula = Boolean(isSysAdmin && surface !== "portal");
  const isSeniorUser = Boolean(
    user?.isSenior ||
      user?.role === "Senior (Restricted)" ||
      String(user?.role || "").toLowerCase().includes("senior")
  );
  const canManageExpenses = Boolean(!isReadOnly && (isSysAdmin || user?.role === "ClientManager"));
  const canManageMakingUpCos = canManageExpenses;
  const canManageContractors = Boolean(
    !isReadOnly && !isSeniorUser && (canManageExpenses || canSelfManageAccounting)
  );
  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData;
  const setCachedClientData = appGlobals?.setCachedClientData;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch;
  const triageCtx = useTriage();
  const shouldRenderQuickSumBar = showQuickSumBar !== undefined ? Boolean(showQuickSumBar) : !embedded;
  const disableUrlSync = Boolean(embedded || surface === "pma");
  const outgoingsData = data?.outgoings;
  const defaultYear = outgoingsData?.currentYear || 1;
  const [userSelectedYear, setUserSelectedYear] = useState(null); // 1, 2, 3...
  const selectedYear =
    controlledSelectedYear !== null
      ? controlledSelectedYear
      : userSelectedYear !== null
        ? userSelectedYear
        : defaultYear;
  const setSelectedYear = useCallback((next) => {
    if (typeof onControlledSelectYear === "function") {
      onControlledSelectYear((prev) => {
        const base = prev !== null ? prev : defaultYear;
        return typeof next === "function" ? next(base) : next;
      });
      return;
    }
    setUserSelectedYear((prev) => {
      const base = prev !== null ? prev : defaultYear;
      return typeof next === "function" ? next(base) : next;
    });
  }, [defaultYear, onControlledSelectYear]);
  const [expandedRows, setExpandedRows] = useState(() => new Set());
  const [contractorModalConfig, setContractorModalConfig] = useState(null);

  const toggleRowExpand = (rowKey) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };
  const [isEditing, setIsEditing] = useState(false);
  const [activePopover, setActivePopover] = useState(null);
  const [editValues, setEditValues] = useState({}); // { [itemKey]: string[] (12 months) }
  const [editDeliveryPcts, setEditDeliveryPcts] = useState({}); // { [itemKey]: string } (for Dividends)
  const [optimisticDeliveryPcts, setOptimisticDeliveryPcts] = useState({});
  const [isSaving, setIsSaving] = useState(false);
  const setSaveError = useCallback((msg) => {
    if (msg) {
      toast.error(msg, { id: "portal-outgoings-save-error" });
    } else {
      dismissToast("portal-outgoings-save-error");
    }
  }, []);
  const [optimisticAllocs, setOptimisticAllocs] = useState({}); // { [year]: { [itemKey]: string[] } }
  const [optimisticBlocks, setOptimisticBlocks] = useState({}); // { [year]: { [itemKey]: { [mIdx]: blocks[] } } }
  const [activeCell, setActiveCell] = useState(null); // { itemKey, colIdx }
  const [inlineContractorEdit, setInlineContractorEdit] = useState(null); // { itemKey, colIdx, mIdx, item, contractor, monthLabel, isDeliveryPct, quickEntry, selectAllOnOpen, caretAtEnd }
  const [inlineContractorValue, setInlineContractorValue] = useState("");
  const [copiedCell, setCopiedCell] = useState(null); // { itemKey, colIdx, value, isDeliveryPct }
  const [dragRange, setDragRange] = useState(null); // { startRow, startCol, endRow, endCol, axis }
  const [focusedEditCell, setFocusedEditCell] = useState(null); // { rowIdx, colIdx, itemKey }
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [editUndoStack, setEditUndoStack] = useState([]);
  const [editRedoStack, setEditRedoStack] = useState([]);
  const quickSumScopeRef = useRef(null);
  const inlineContractorEditRef = useRef(null);
  const inlineContractorValueRef = useRef("");
  const inlineEditCancelledRef = useRef(false);
  const committedByKeyRef = useRef(false);
  const internalClipboardRef = useRef(null);
  const isDraggingFillRef = useRef(false);
  const latestDragRangeRef = useRef(null);
  const pendingDirectSavesRef = useRef(0);
  const [pendingDirectSavesCount, setPendingDirectSavesCount] = useState(0);
  const cellEditGenRef = useRef(new Map());
  const cellSaveQueueRef = useRef(new Map());
  const batchSaveQueueRef = useRef(Promise.resolve());
  const refreshDebounceTimerRef = useRef(null);
  const applyDirectChangesRef = useRef(null);
  const commitInlineCellEditRef = useRef(null);

  // Modals for adding items in edit mode
  const [showAddContractorModal, setShowAddContractorModal] = useState(false);
  const [mobileManageOpen, setMobileManageOpen] = useState(false);
  const isMobileMatrixSurface = !isModalOverlay;
  const isStandaloneMobileSurface = !embedded && !isModalOverlay;
  const isMobileViewport = useIsMobileViewport(768);
  const isMobileMatrix = useIsMobileViewport(640);
  const mobileCols = useMobileMatrixColSizes(quickSumScopeRef, isMobileMatrixSurface && isMobileMatrix, {
    baseStickyW: 140,
    visibleCols: 3,
    childSelector: '[data-portal-scroll-wrap="true"]',
  });
  const [addContractorDefaultCategory, setAddContractorDefaultCategory] = useState("");
  const [showCategoriesModal, setShowCategoriesModal] = useState(false);
  const [collapsedCategories, setCollapsedCategories] = useState(() => new Set());
  const dragArmedKeyRef = useRef(null);
  const contractorRowDragRef = useRef(null);
  const [contractorRowDrag, setContractorRowDrag] = useState(null);
  const [optimisticOrder, setOptimisticOrder] = useState(null);
  const optimisticOrderRef = useRef(null);
  const reorderQueueRef = useRef(Promise.resolve());
  const pendingReorderCountRef = useRef(0);
  const [pendingReorderCount, setPendingReorderCount] = useState(0);
  const reorderOutcomeRef = useRef("none"); // "none" | "saved" | "error"
  const wasPendingReorderRef = useRef(false);
  const [recentlyMovedId, setRecentlyMovedId] = useState(null);
  const recentlyMovedTimerRef = useRef(null);
  const [showAddExpenseModal, setShowAddExpenseModal] = useState(false);
  const [editingExpenseCategory, setEditingExpenseCategory] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [pmaExpensesData, setPmaExpensesData] = useState(null);
  const [budgetExpensesData, setBudgetExpensesData] = useState(null);
  const [budgetLoading, setBudgetLoading] = useState(false);
  const [budgetError, setBudgetError] = useState(null);
  const [copyModalState, setCopyModalState] = useState({ isOpen: false, initialOverrides: null });
  const [importSpreadsheetOpen, setImportSpreadsheetOpen] = useState(false);
  const [bulkCopySaving, setBulkCopySaving] = useState(false);
  const pmaExpFetchedForClientRef = useRef("");
  const budgetExpFetchedForClientRef = useRef("");

  useEffect(() => {
    const clearDragArm = () => {
      dragArmedKeyRef.current = null;
    };
    window.addEventListener("mouseup", clearDragArm);
    return () => {
      window.removeEventListener("mouseup", clearDragArm);
      if (recentlyMovedTimerRef.current) clearTimeout(recentlyMovedTimerRef.current);
      if (refreshDebounceTimerRef.current) clearTimeout(refreshDebounceTimerRef.current);
      if (wasPendingReorderRef.current) {
        dismissToast("portal-contractor-reorder");
      }
    };
  }, []);

  useEffect(() => {
    if (category === "contractors" && pendingReorderCount > 0) {
      if (!wasPendingReorderRef.current) {
        reorderOutcomeRef.current = "none";
      }
      wasPendingReorderRef.current = true;
      toast.loading("Saving order...", { id: "portal-contractor-reorder" });
    } else if (wasPendingReorderRef.current) {
      wasPendingReorderRef.current = false;
      if (reorderOutcomeRef.current === "none") {
        dismissToast("portal-contractor-reorder");
      }
    }
  }, [category, pendingReorderCount]);
  const [localNewItems, setLocalNewItems] = useState([]);
  const [editingContractor, setEditingContractor] = useState(null);
  const [localContractorUpdates, setLocalContractorUpdates] = useState({});
  const [showUnusedItems, setShowUnusedItems] = useState(false);
  const [optimisticFyVis, setOptimisticFyVis] = useState({});
  const [togglingVisKey, setTogglingVisKey] = useState(null);
  const [contractorsSubMode, setContractorsSubMode] = useState(() =>
    initialSubMode === "jobs" || initialSubMode === "monthly" ? initialSubMode : "monthly"
  ); // "monthly" | "jobs"
  const [contractorsSubModeExplicit, setContractorsSubModeExplicit] = useState(() =>
    Boolean(initialSubMode === "jobs" || initialSubMode === "monthly")
  );
  const contractorsSubModeExplicitRef = useRef(Boolean(initialSubMode === "jobs" || initialSubMode === "monthly"));
  const [selectedContractorBillKeys, setSelectedContractorBillKeys] = useState(() => new Set());
  const [unassignedContractorModalOpen, setUnassignedContractorModalOpen] = useState(false);
  const [unassignedContractorModalTab, setUnassignedContractorModalTab] = useState("unassigned");
  const [trayDetailItemId, setTrayDetailItemId] = useState(null);
  const [jobAssignModalState, setJobAssignModalState] = useState(null);
  const [addContractorSeed, setAddContractorSeed] = useState(null); // { name, vat }
  const [vendorMismatchPrompt, setVendorMismatchPrompt] = useState(null);
  const [contractorReplacePrompt, setContractorReplacePrompt] = useState(null);
  const [isPlacingBill, setIsPlacingBill] = useState(false);
  const jobCsvExportRef = useRef(null);
  const { openNotes, openAllNotes, getEntitySummary } = usePulseNotes();

  const rowEntityType = category === "contractors" ? "contractor" : category === "dividends" ? "dividend" : "outgoing";
  const buildRowNoteKey = useCallback(
    (name) =>
      category === "contractors"
        ? buildContractorRowNoteKey(name)
        : category === "dividends"
          ? buildDividendRowNoteKey(name)
          : buildOutgoingRowNoteKey(name),
    [category]
  );
  const buildCellNoteKey = useCallback(
    (name, monthLabel) =>
      category === "contractors"
        ? buildContractorCellNoteKey(name, monthLabel)
        : category === "dividends"
          ? buildDividendCellNoteKey(name, monthLabel)
          : buildOutgoingCellNoteKey(name, monthLabel),
    [category]
  );

  useEffect(() => {
    setShowUnusedItems(false);
    setOptimisticFyVis({});
    setTogglingVisKey(null);
    setSelectedContractorBillKeys(new Set());
    setUnassignedContractorModalOpen(false);
    setTrayDetailItemId(null);
    setJobAssignModalState(null);
    setAddContractorSeed(null);
    setVendorMismatchPrompt(null);
    setContractorReplacePrompt(null);
    const nextExplicit = Boolean(initialSubMode === "jobs" || initialSubMode === "monthly");
    contractorsSubModeExplicitRef.current = nextExplicit;
    setContractorsSubModeExplicit(nextExplicit);
    if (nextExplicit) {
      setContractorsSubMode(initialSubMode);
    }
  }, [clientId, category, initialSubMode, initialSubModeSeq]);

  // Clear optimistic allocations and local new items when fresh server data arrives,
  // without wiping active inline edits, in-flight direct saves, or bulk edit mode mid-typing.
  useEffect(() => {
    if (pendingDirectSavesRef.current === 0) {
      setOptimisticAllocs({});
      setOptimisticBlocks({});
      setOptimisticDeliveryPcts({});
      setLocalNewItems([]);
      setLocalContractorUpdates({});
      if (!togglingVisKey) {
        setOptimisticFyVis({});
      }
    }
    if (pendingReorderCountRef.current === 0) {
      setOptimisticOrder(null);
      optimisticOrderRef.current = null;
    }
    if (!inlineContractorEditRef.current && !isEditing) {
      inlineContractorEditRef.current = null;
      setInlineContractorEdit(null);
    }
  }, [outgoingsData, isEditing, togglingVisKey]);

  // Keep open popover updated when outgoingsData refreshes
  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && outgoingsData) {
      const p = activePopover._clickParams;
      const ddData = buildExpenseCategoryDeepDiveData({
        categoryName: p.categoryName,
        periodLabel: p.periodLabel,
        monthIndex: p.mIdx,
        yearIndex: p.selectedYear,
        cellValue: p.val,
        outgoingsData,
        commissionBreakdown: p.commissionBreakdown || null,
      });
      setActivePopover((prev) =>
        prev
          ? {
            ...prev,
            title: ddData.title,
            period: ddData.period,
            total: ddData.total,
            items: ddData.items || [],
            sections: ddData.sections || null,
            isLoading: false,
          }
          : null
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [outgoingsData]);

  // Close popover when entering edit mode, changing financial year, or switching category
  useEffect(() => {
    if (isEditing || category !== "expenses") {
      setActivePopover(null);
    }
  }, [isEditing, selectedYear, category]);

  const fyLabels = useMemo(() => {
    if (outgoingsData?.fyLabels) return outgoingsData.fyLabels;
    const hdrKeys = Object.keys(outgoingsData?.headers || {})
      .map(Number)
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
    const years = hdrKeys.length > 0 ? hdrKeys : [1, 2, 3];
    const out = {};
    years.forEach((yr) => {
      const hdrs = outgoingsData?.headers?.[yr] || [];
      const last = hdrs[hdrs.length - 1] || hdrs[0];
      const m = String(last).match(/(\d{2,4})/);
      out[yr] = m ? `FY${m[1].slice(-2)}` : `FY${24 + yr}`;
    });
    return out;
  }, [outgoingsData]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(outgoingsData && Object.keys(fyLabels || {}).length > 0);

  useEffect(() => {
    if (disableUrlSync || !dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    if (rawFy) {
      const yrNum = findYearNumberByParam(fyLabels, rawFy);
      if (yrNum !== null) {
        setUserSelectedYear(yrNum);
      }
    } else if (popstateTick > 0) {
      setUserSelectedYear(null);
    }
    if (category === "contractors") {
      const rawMode = String(sp.get("mode") || sp.get("tab") || "").trim().toLowerCase();
      if (rawMode === "jobs") {
        contractorsSubModeExplicitRef.current = true;
        setContractorsSubModeExplicit(true);
        setContractorsSubMode("jobs");
      } else if (rawMode === "monthly" || popstateTick > 0) {
        const exp = Boolean(rawMode === "monthly");
        contractorsSubModeExplicitRef.current = exp;
        setContractorsSubModeExplicit(exp);
        setContractorsSubMode("monthly");
      }
    }
    setUrlHydratedKey(hydrateKey);
  }, [disableUrlSync, dataReady, urlHydratedKey, hydrateKey, popstateTick, fyLabels, category]);

  const maxOutgoingsYear = useMemo(() => {
    const k1 = Object.keys(outgoingsData?.headers || {}).length;
    const k2 = Object.keys(fyLabels || {}).length;
    return Math.max(3, k1, k2);
  }, [outgoingsData?.headers, fyLabels]);

  const rawContractorsList = useMemo(() => {
    if (category !== "contractors" || !outgoingsData) return [];
    const list = optimisticOrder?.contractors ?? outgoingsData.contractors ?? [];
    const relevantLocal = localNewItems.filter((it) => it.isContractor);
    return [...list, ...relevantLocal].map((it) => {
      if (isContractorCategoryHeader(it)) return it;
      const itemKey = getOutgoingItemKey(it);
      const update = localContractorUpdates[itemKey] || localContractorUpdates[it.name];
      if (update) {
        const nextDeliveryPct =
          update.deliveryPct !== undefined && update.deliveryPct !== null && update.deliveryPct !== ""
            ? update.deliveryPct
            : it.deliveryPct;
        const hasDeliveryUpdate =
          update.deliveryPct !== undefined && update.deliveryPct !== null && update.deliveryPct !== "";
        return {
          ...it,
          name: update.name || it.name,
          vat: update.vatFlag || update.vat || it.vat,
          invoiceTiming: update.invTiming || update.invoiceTiming || it.invoiceTiming,
          paymentTiming: update.payTiming || update.paymentTiming || it.paymentTiming,
          deliveryPct: nextDeliveryPct,
          ...(hasDeliveryUpdate
            ? { isDelivery: resolveContractorDisplayMeta({ deliveryPct: nextDeliveryPct, isDelivery: it.isDelivery }).isDelivery }
            : {}),
          categoryName: update.categoryName !== undefined ? update.categoryName : it.categoryName,
        };
      }
      return it;
    });
  }, [outgoingsData, optimisticOrder, category, localNewItems, localContractorUpdates]);

  const contractorGrouping = useMemo(() => {
    if (category !== "contractors") return null;
    return groupContractorsWithCategories(
      rawContractorsList,
      optimisticOrder?.categories ?? outgoingsData?.contractorCategories ?? []
    );
  }, [category, rawContractorsList, optimisticOrder, outgoingsData?.contractorCategories]);

  const itemsList = useMemo(() => {
    if (!outgoingsData) return [];
    let list = [];
    if (category === "contractors") {
      return contractorGrouping?.realContractors || [];
    } else if (category === "expenses") {
      list = (outgoingsData.expenses || []).filter(
        (item) =>
          !item.isSystemRow &&
          !/^recharged expenses\s*\((forecast|recovery)\)$/i.test(String(item.name || "").trim()) &&
          String(item.name || "").trim().toLowerCase() !== "recharged expenses recovery"
      );
    } else if (category === "dividends") list = outgoingsData.dividends || [];

    if (category === "dividends") {
      list = list.filter((item) => !String(item.name || "").toLowerCase().includes("total"));
    }

    const relevantLocal = localNewItems.filter((it) => !it.isContractor);

    const combined = [...list, ...relevantLocal];
    return combined.map((it) => {
      const itemKey = getOutgoingItemKey(it);
      const update = localContractorUpdates[itemKey] || localContractorUpdates[it.name];
      if (update) {
        const nextDeliveryPct =
          update.deliveryPct !== undefined && update.deliveryPct !== null && update.deliveryPct !== ""
            ? update.deliveryPct
            : it.deliveryPct;
        return {
          ...it,
          name: update.name || it.name,
          vat: update.vatFlag || update.vat || it.vat,
          invoiceTiming: update.invTiming || update.invoiceTiming || it.invoiceTiming,
          paymentTiming: update.payTiming || update.paymentTiming || it.paymentTiming,
          deliveryPct: nextDeliveryPct,
          ...(update.isDelivery !== undefined ? { isDelivery: Boolean(update.isDelivery) } : {}),
        };
      }
      return it;
    });
  }, [outgoingsData, category, contractorGrouping, localNewItems, localContractorUpdates]);

  const monthHeaders = useMemo(() => {
    if (!outgoingsData?.headers) return [];
    return outgoingsData.headers[selectedYear] || [];
  }, [outgoingsData, selectedYear]);

  // Page title mapping matching original WebApp
  const getPageTitle = () => {
    if (category === "contractors") return "Contractors";
    if (category === "expenses") return "Expenses";
    if (category === "dividends") return "Dividends";
    return "Outgoings";
  };

  const pageTitle = getPageTitle();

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

  const formatGBP = useCallback((val) => {
    return formatMoney(val, 0, currencySymbol, thousandsSeparator);
  }, [currencySymbol, thousandsSeparator]);

  const itemKeyByRef = useMemo(() => {
    const map = new Map();
    itemsList.forEach((item, idx) => {
      map.set(item, getOutgoingItemKey(item, idx));
    });
    return map;
  }, [itemsList]);

  const resolveItemKey = useCallback((item, fallbackIdx = 0) => {
    if (!item) return String(fallbackIdx);
    return itemKeyByRef.get(item) || getOutgoingItemKey(item, fallbackIdx);
  }, [itemKeyByRef]);

  const activeFyStartYm = useMemo(() => {
    return (
      outgoingsData?.fyStartYms?.[selectedYear] ||
      outgoingsData?.monthYms?.[selectedYear]?.[0] ||
      resolvePortalHeaderYm(outgoingsData?.headers?.[selectedYear]?.[0] || "") ||
      resolveContractorPeriodYm(outgoingsData?.headers?.[selectedYear]?.[0] || "") ||
      ""
    );
  }, [outgoingsData, selectedYear]);

  const txnCategorySetForSelectedYear = useMemo(() => {
    const set = new Set();
    if (category !== "expenses") return set;
    const monthsMap = outgoingsData?.transactionsByMonth?.[selectedYear];
    if (!monthsMap || typeof monthsMap !== "object") return set;
    const vals = Array.isArray(monthsMap) ? monthsMap : Object.values(monthsMap);
    for (const txList of vals) {
      if (!Array.isArray(txList)) continue;
      for (const tx of txList) {
        const norm = normalizeTxnCatKey(tx?.c || tx?.category || tx?.accountName || "");
        if (norm) set.add(norm);
      }
    }
    return set;
  }, [category, outgoingsData?.transactionsByMonth, selectedYear]);

  const unassignedContractorBills = useMemo(() => {
    if (category !== "contractors" || !canManageContractors) return [];
    if (isPassThroughMode || directCostsData?.isPassThroughMode) {
      return Array.isArray(directCostsData?.unassignedContractorItems)
        ? directCostsData.unassignedContractorItems
        : [];
    }
    const dcItems = Array.isArray(directCostsData?.items) ? directCostsData.items : [];
    return dcItems.filter((it) => it?.isUnassigned && !it?.isPrePulse);
  }, [category, canManageContractors, isPassThroughMode, directCostsData]);

  const unassignedContractorBillsNetTotal = useMemo(
    () => unassignedContractorBills.reduce((sum, b) => sum + (Number(b.netAmount ?? b.amount) || 0), 0),
    [unassignedContractorBills]
  );
  const ignoredContractorBills = useMemo(
    () =>
      canManageContractors
        ? filterIgnoredItemsForInboxDomain(
            Array.isArray(directCostsData?.ignoredItems) ? directCostsData.ignoredItems : [],
            "contractors"
          )
        : [],
    [canManageContractors, directCostsData?.ignoredItems]
  );

  const selectedContractorBills = useMemo(
    () => unassignedContractorBills.filter((b) => selectedContractorBillKeys.has(b.id)),
    [unassignedContractorBills, selectedContractorBillKeys]
  );

  const portalRelevanceInfo = useMemo(() => {
    const byKey = new Map();
    const unusedItems = [];
    const matchedSelectedKeys = new Set();
    if (category !== "contractors" && category !== "expenses") {
      return { byKey, unusedItems, visibleItemsList: itemsList, matchedSelectedKeys };
    }

    const visible = [];
    itemsList.forEach((item, idx) => {
      const itemKey = resolveItemKey(item, idx);
      const currentAllocs =
        isEditing && editValues[itemKey]
          ? editValues[itemKey]
          : optimisticAllocs[selectedYear]?.[itemKey] || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
      const blocksForYear = optimisticBlocks[selectedYear]?.[itemKey] || item.monthlyBlocks?.[selectedYear] || null;
      const rKey = buildRowNoteKey(item.name);
      const hasRowNote = (getEntitySummary(rKey)?.count || 0) > 0;
      const hasCellNote =
        !hasRowNote &&
        monthHeaders.some((mLbl) => (getEntitySummary(buildCellNoteKey(item.name, mLbl))?.count || 0) > 0);

      const rel = evaluatePortalOutgoingFyRelevance(item, {
        category,
        selectedYear,
        fyStartYm: activeFyStartYm,
        allocations: currentAllocs,
        rawAllocations: item.rawAllocations?.[selectedYear] || null,
        totalVal: isEditing || optimisticAllocs[selectedYear]?.[itemKey] ? null : item.totals?.[selectedYear],
        monthlyBlocksForYear: blocksForYear,
        hasNoteActivity: Boolean(hasRowNote || hasCellNote),
        txnCategorySetForYear: txnCategorySetForSelectedYear,
        optimisticVis: optimisticFyVis[itemKey] || null,
        thousandsSeparator,
      });

      const matchesSelectedBill =
        category === "contractors" &&
        selectedContractorBills.length > 0 &&
        doesContractorMatchSelectedBills(item, selectedContractorBills);
      if (matchesSelectedBill) {
        matchedSelectedKeys.add(itemKey);
      }

      byKey.set(itemKey, rel);
      if (!rel.isRelevant) {
        unusedItems.push(item);
      }
      if (showUnusedItems || rel.isRelevant || matchesSelectedBill) {
        visible.push(item);
      }
    });

    return {
      byKey,
      unusedItems,
      visibleItemsList: visible,
      matchedSelectedKeys,
    };
  }, [
    category,
    itemsList,
    resolveItemKey,
    isEditing,
    editValues,
    optimisticAllocs,
    selectedYear,
    optimisticBlocks,
    buildRowNoteKey,
    buildCellNoteKey,
    getEntitySummary,
    monthHeaders,
    activeFyStartYm,
    txnCategorySetForSelectedYear,
    optimisticFyVis,
    thousandsSeparator,
    showUnusedItems,
    selectedContractorBills,
  ]);

  const visibleItemsList = portalRelevanceInfo.visibleItemsList;

  const expenseCommissionViewModel = useMemo(() => {
    if (category !== "expenses" || !outgoingsData) return null;
    return buildPortalExpensesCommissionViewModel({
      allExpenses: outgoingsData.expenses || [],
      userItems: itemsList,
      commissionsMeta: outgoingsData.commissionsMeta || null,
      selectedYear,
      monthHeaders,
      monthYms:
        outgoingsData.monthYms?.[selectedYear]?.length > 0
          ? outgoingsData.monthYms[selectedYear]
          : monthHeaders.map((h) => resolvePortalHeaderYm(h) || ""),
      transactionsByMonthForYear: outgoingsData.transactionsByMonth?.[selectedYear] || [],
      commissionExpenseDetails: outgoingsData.commissionExpenseDetails || null,
      optimisticAllocs,
      isEditing,
      showUnusedItems,
      relevanceByKey: portalRelevanceInfo.byKey,
      getItemKey: getOutgoingItemKey,
      parseMoney,
      formatGBP,
      thousandsSeparator,
    });
  }, [
    category,
    outgoingsData,
    itemsList,
    selectedYear,
    monthHeaders,
    optimisticAllocs,
    isEditing,
    showUnusedItems,
    portalRelevanceInfo.byKey,
    formatGBP,
    thousandsSeparator,
  ]);

  const phasedExpenseItemKeySet = useMemo(() => {
    const s = new Set();
    if (!expenseCommissionViewModel) return s;
    for (const k of expenseCommissionViewModel.delivery.phasedOriginalItemKeys) s.add(k);
    for (const k of expenseCommissionViewModel.nonDelivery.phasedOriginalItemKeys) s.add(k);
    return s;
  }, [expenseCommissionViewModel]);

  const unusedMasterItems = useMemo(() => {
    if (category !== "expenses" || phasedExpenseItemKeySet.size === 0) {
      return portalRelevanceInfo.unusedItems;
    }
    return portalRelevanceInfo.unusedItems.filter((it) => !phasedExpenseItemKeySet.has(resolveItemKey(it)));
  }, [category, phasedExpenseItemKeySet, portalRelevanceInfo.unusedItems, resolveItemKey]);

  const categoryHeaderByName = useMemo(() => {
    const map = new Map();
    for (const cat of contractorGrouping?.categories || outgoingsData?.contractorCategories || []) {
      const nm = normalizeOutgoingMatchName(cat?.name);
      if (nm) map.set(nm, cat);
    }
    return map;
  }, [contractorGrouping?.categories, outgoingsData?.contractorCategories]);

  const visibleContractorGroups = useMemo(() => {
    if (category !== "contractors" || !contractorGrouping?.hasCategories) return [];
    const visibleSet = new Set(visibleItemsList);
    const out = [];
    for (const grp of contractorGrouping.groups) {
      const filteredItems = grp.items.filter((it) => visibleSet.has(it));
      const headerObj = !grp.isUncategorised ? categoryHeaderByName.get(normalizeOutgoingMatchName(grp.name)) : null;
      const isHeaderPinned = Boolean(
        headerObj && activeFyStartYm && isOutgoingPinnedInFy(headerObj, activeFyStartYm)
      );
      if (
        filteredItems.length === 0 &&
        !showUnusedItems &&
        !Boolean(contractorRowDrag) &&
        !isHeaderPinned
      ) {
        continue;
      }
      out.push({ ...grp, items: filteredItems });
    }
    return out;
  }, [
    category,
    contractorGrouping,
    visibleItemsList,
    categoryHeaderByName,
    activeFyStartYm,
    showUnusedItems,
    contractorRowDrag,
  ]);

  const prevYearActiveCandidates = useMemo(() => {
    if ((category !== "contractors" && category !== "expenses") || selectedYear <= 1 || unusedMasterItems.length === 0) {
      return [];
    }
    const prevYr = selectedYear - 1;
    const prevFyStartYm =
      outgoingsData?.fyStartYms?.[prevYr] ||
      outgoingsData?.monthYms?.[prevYr]?.[0] ||
      resolvePortalHeaderYm(outgoingsData?.headers?.[prevYr]?.[0] || "") ||
      resolveContractorPeriodYm(outgoingsData?.headers?.[prevYr]?.[0] || "") ||
      "";
    const prevTxnSet = new Set();
    if (category === "expenses") {
      const prevTxMap = outgoingsData?.transactionsByMonth?.[prevYr];
      if (prevTxMap && typeof prevTxMap === "object") {
        const vals = Array.isArray(prevTxMap) ? prevTxMap : Object.values(prevTxMap);
        for (const txList of vals) {
          if (!Array.isArray(txList)) continue;
          for (const tx of txList) {
            const norm = normalizeTxnCatKey(tx?.c || tx?.category || tx?.accountName || "");
            if (norm) prevTxnSet.add(norm);
          }
        }
      }
    }
    const prevHeaders = outgoingsData?.headers?.[prevYr] || [];
    return unusedMasterItems.filter((item) => {
      const hasPrevRowNote = (getEntitySummary(buildRowNoteKey(item.name))?.count || 0) > 0;
      const hasPrevCellNote =
        !hasPrevRowNote &&
        prevHeaders.some((mLbl) => (getEntitySummary(buildCellNoteKey(item.name, mLbl))?.count || 0) > 0);
      const prevRel = evaluatePortalOutgoingFyRelevance(item, {
        category,
        selectedYear: prevYr,
        fyStartYm: prevFyStartYm,
        hasNoteActivity: Boolean(hasPrevRowNote || hasPrevCellNote),
        txnCategorySetForYear: prevTxnSet,
        thousandsSeparator,
      });
      return prevRel.isRelevant;
    });
  }, [
    category,
    selectedYear,
    unusedMasterItems,
    outgoingsData,
    getEntitySummary,
    buildRowNoteKey,
    buildCellNoteKey,
    thousandsSeparator,
  ]);

  const deliveryExpenses = useMemo(() => {
    if (category !== "expenses") return [];
    return expenseCommissionViewModel
      ? expenseCommissionViewModel.delivery.displayRows
      : visibleItemsList.filter((item) => item.isDelivery);
  }, [category, expenseCommissionViewModel, visibleItemsList]);

  const nonDeliveryExpenses = useMemo(() => {
    if (category !== "expenses") return [];
    return expenseCommissionViewModel
      ? expenseCommissionViewModel.nonDelivery.displayRows
      : visibleItemsList.filter((item) => !item.isDelivery);
  }, [category, expenseCommissionViewModel, visibleItemsList]);

  const buildExpenseCellCommissionBreakdown = useCallback((item, mIdx) => {
    if (!item || mIdx < 0) return null;
    if (item._commissionMode === "single_external") {
      return {
        baselineAmount: Number(item._unphasedBaselineNums?.[mIdx]) || 0,
        phasingAmount: Number(item._phasingNums?.[mIdx]) || 0,
        ...(item._commissionTopBreakdownByMonth?.[mIdx]
          ? { topBreakdown: item._commissionTopBreakdownByMonth[mIdx] }
          : {}),
      };
    }
    if (item._commissionMode === "unified_commissions") {
      return {
        externalItems: (item._externalSubItems || []).map((ext) => ({
          name: ext.name,
          baselineAmount: Number(ext.baseline?.[mIdx]) || 0,
        })),
        employeeCommAmount: Number(item._empCommNums?.[mIdx]) || 0,
        phasingAmount: Number(item._phasingNums?.[mIdx]) || 0,
        ...(item._commissionTopBreakdownByMonth?.[mIdx]
          ? { topBreakdown: item._commissionTopBreakdownByMonth[mIdx] }
          : {}),
      };
    }
    if (item._commissionMode === "employee_only") {
      return {
        externalItems: [],
        employeeCommAmount: Number(item._empCommNums?.[mIdx]) || 0,
        phasingAmount: 0,
      };
    }
    return null;
  }, []);

  const makingUpCosRow = useMemo(() => {
    if (category !== "contractors") return null;
    return computePortalMakingUpCosRow({
      outgoingsMeta: data?.outgoingsMeta,
      selectedYear,
      monthCount: monthHeaders.length || 12,
      thousandsSeparator,
    });
  }, [category, data?.outgoingsMeta, selectedYear, monthHeaders.length, thousandsSeparator]);

  const showGridNotice = useCallback((msg) => {
    toast.warning(msg, { id: "portal-outgoings-grid-notice", duration: 3200 });
  }, []);

  const hasDeliveryPctCol = category === "dividends";
  const colCount = hasDeliveryPctCol ? monthHeaders.length + 1 : monthHeaders.length;
  const colIdxToMonthIdx = useCallback((colIdx) => (hasDeliveryPctCol ? colIdx - 1 : colIdx), [hasDeliveryPctCol]);

  const orderedVisibleItems = useMemo(() => {
    if (category === "expenses") {
      return [...deliveryExpenses, ...nonDeliveryExpenses];
    }
    if (category === "contractors" && contractorGrouping?.hasCategories) {
      const out = [];
      for (const grp of visibleContractorGroups) {
        if (collapsedCategories.has(grp.key)) continue;
        for (const it of grp.items) out.push(it);
      }
      return out;
    }
    return visibleItemsList;
  }, [category, deliveryExpenses, nonDeliveryExpenses, contractorGrouping, visibleContractorGroups, collapsedCategories, visibleItemsList]);

  const itemOrderMap = useMemo(() => {
    const map = new Map();
    orderedVisibleItems.forEach((item, idx) => {
      map.set(resolveItemKey(item, idx), idx);
    });
    return map;
  }, [orderedVisibleItems, resolveItemKey]);

  const isCellLockedAt = useCallback((item, itemKey, colIdx) => {
    if (isReadOnly || !item) return true;
    if (hasDeliveryPctCol && colIdx === 0) return false;
    const mIdx = colIdxToMonthIdx(colIdx);
    if (mIdx < 0 || mIdx >= monthHeaders.length) return true;
    if (category === "expenses") {
      if (Boolean(item._isReadOnlyCommissionRow || item._isPhasedCommissionRow || item.commissionExclusiveRow)) {
        return true;
      }
      return Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]);
    }
    if (category === "contractors") {
      const isExpanded = !isEditing && expandedRows.has(itemKey);
      return (
        Boolean(item.lockedCells?.[selectedYear]?.[mIdx]) ||
        (!isAdmin && Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx])) ||
        isExpanded
      );
    }
    return false;
  }, [isReadOnly, hasDeliveryPctCol, colIdxToMonthIdx, monthHeaders.length, category, outgoingsData?.reconciledMonths, selectedYear, isEditing, expandedRows, isAdmin]);

  const getCurrentCellDisplayValue = useCallback((item, itemKey, colIdx) => {
    if (!item) return "";
    if (hasDeliveryPctCol && colIdx === 0) {
      if (isEditing) {
        return editDeliveryPcts[itemKey] ?? optimisticDeliveryPcts[itemKey] ?? item.deliveryPct ?? "0%";
      }
      return optimisticDeliveryPcts[itemKey] ?? item.deliveryPct ?? "0%";
    }
    const mIdx = colIdxToMonthIdx(colIdx);
    if (mIdx < 0) return "";
    const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
    const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
    if (isEditing) {
      const rawCell = editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx] ?? `${currencySymbol}0`;
      return (typeof rawCell === "string" && rawCell.includes("£") && currencySymbol !== "£")
        ? formatMoney(parseMoney(rawCell, thousandsSeparator), 0, currencySymbol, thousandsSeparator)
        : rawCell;
    }
    return origAllocs[mIdx] !== undefined ? origAllocs[mIdx] : `${currencySymbol}0`;
  }, [hasDeliveryPctCol, isEditing, editDeliveryPcts, optimisticDeliveryPcts, colIdxToMonthIdx, optimisticAllocs, selectedYear, editValues, currencySymbol, thousandsSeparator]);

  const effectiveExpensesPayload = useMemo(() => {
    if (category !== "expenses") return null;
    return pmaExpensesData || adaptPortalOutgoingsToExpensesData(outgoingsData, { currencySymbol });
  }, [category, pmaExpensesData, outgoingsData, currencySymbol]);

  const pmaExpReqSeqRef = useRef(0);
  const pmaExpAbortRef = useRef(null);
  const budgetExpReqSeqRef = useRef(0);
  const budgetExpAbortRef = useRef(null);

  useEffect(() => () => {
    if (pmaExpAbortRef.current) pmaExpAbortRef.current.abort();
    if (budgetExpAbortRef.current) budgetExpAbortRef.current.abort();
  }, []);

  const loadPmaExpenses = useCallback(
    async (bypass = false) => {
      if (!canManageExpenses || category !== "expenses" || (!clientId && !clientName)) return null;
      const targetClientId = clientId;
      const targetClientName = clientName;
      const cidKey = String(targetClientId || targetClientName || "").trim();
      if (!bypass && pmaExpFetchedForClientRef.current === cidKey && pmaExpensesData) {
        return pmaExpensesData;
      }
      if (!bypass && clientId && typeof getCachedClientData === "function") {
        const cached = getCachedClientData(clientId, "expenses");
        if (cached?.data) {
          const normalized = normalizeExpensesPayload(cached.data);
          setPmaExpensesData(normalized);
          pmaExpFetchedForClientRef.current = cidKey;
          if (!cached.isStale) return normalized;
        }
      }
      const seq = ++pmaExpReqSeqRef.current;
      if (pmaExpAbortRef.current) pmaExpAbortRef.current.abort();
      const controller = new AbortController();
      pmaExpAbortRef.current = controller;
      pmaExpFetchedForClientRef.current = cidKey;
      try {
        if (!bypass && targetClientId && typeof getInFlightPrefetch === "function") {
          const inFlight = getInFlightPrefetch(`expenses_${targetClientId}`);
          if (inFlight) {
            try {
              await inFlight;
              if (pmaExpReqSeqRef.current !== seq) return null;
              const fresh = getCachedClientData?.(targetClientId, "expenses")?.data;
              if (fresh) {
                const normalized = normalizeExpensesPayload(fresh);
                setPmaExpensesData(normalized);
                return normalized;
              }
            } catch {}
          }
        }
        const params = new URLSearchParams();
        if (targetClientId) params.set("clientId", targetClientId);
        if (targetClientName) params.set("clientName", targetClientName);
        if (bypass) params.set("bypassCache", "true");
        const res = await fetch(`/api/pma/expenses?${params.toString()}`, { signal: controller.signal });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json?.success) return null;
        if (pmaExpReqSeqRef.current !== seq) return null;
        if (clientId && targetClientId === clientId && typeof setCachedClientData === "function") {
          setCachedClientData(clientId, "expenses", json);
        }
        const normalized = normalizeExpensesPayload(json);
        setPmaExpensesData(normalized);
        return normalized;
      } catch (err) {
        if (err?.name === "AbortError") return null;
        console.warn("Lazy load PMA expenses error:", err);
        return null;
      }
    },
    [canManageExpenses, category, clientId, clientName, pmaExpensesData, getCachedClientData, setCachedClientData, getInFlightPrefetch]
  );

  const loadBudgetExpensesForCopy = useCallback(
    async (bypass = false) => {
      if (!canManageExpenses || category !== "expenses" || (!clientId && !clientName)) return null;
      const targetClientId = clientId;
      const targetClientName = clientName;
      const cidKey = String(targetClientId || targetClientName || "").trim();
      if (!bypass && budgetExpFetchedForClientRef.current === cidKey && budgetExpensesData) {
        return budgetExpensesData;
      }
      const seq = ++budgetExpReqSeqRef.current;
      if (budgetExpAbortRef.current) budgetExpAbortRef.current.abort();
      const controller = new AbortController();
      budgetExpAbortRef.current = controller;
      budgetExpFetchedForClientRef.current = cidKey;
      setBudgetLoading(true);
      setBudgetError(null);
      try {
        const params = new URLSearchParams({ mode: "budget" });
        if (targetClientId) params.set("clientId", targetClientId);
        if (targetClientName) params.set("clientName", targetClientName);
        if (bypass) params.set("bypassCache", "true");
        const res = await fetch(`/api/pma/expenses?${params.toString()}`, { signal: controller.signal });
        const json = await res.json().catch(() => ({}));
        if (budgetExpReqSeqRef.current !== seq) return null;
        if (!res.ok || !json?.success) {
          throw new Error(json?.error || "Failed to load budget expenses.");
        }
        setBudgetExpensesData(json);
        return json;
      } catch (err) {
        if (err?.name === "AbortError" || budgetExpReqSeqRef.current !== seq) return null;
        const msg = err?.message || "Failed to load budget expenses.";
        setBudgetError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return null;
      } finally {
        if (budgetExpReqSeqRef.current === seq) setBudgetLoading(false);
      }
    },
    [canManageExpenses, category, clientId, clientName, budgetExpensesData, isSysAdmin]
  );

  useEffect(() => {
    pmaExpReqSeqRef.current += 1;
    budgetExpReqSeqRef.current += 1;
    if (pmaExpAbortRef.current) {
      pmaExpAbortRef.current.abort();
      pmaExpAbortRef.current = null;
    }
    if (budgetExpAbortRef.current) {
      budgetExpAbortRef.current.abort();
      budgetExpAbortRef.current = null;
    }
    setBudgetLoading(false);
    setPmaExpensesData(null);
    setBudgetExpensesData(null);
    setBudgetError(null);
    pmaExpFetchedForClientRef.current = "";
    budgetExpFetchedForClientRef.current = "";
  }, [clientId, clientName, category]);

  useEffect(() => {
    if (canManageExpenses && category === "expenses" && (clientId || clientName)) {
      loadPmaExpenses(false);
    }
  }, [canManageExpenses, category, clientId, clientName, loadPmaExpenses]);

  useEffect(() => {
    if (!canManageExpenses || category !== "expenses" || !effectiveExpensesPayload) return;
    const fyIdx = Math.max(0, selectedYear - 1);
    const fy = effectiveExpensesPayload.fyConfigs?.[fyIdx];
    const unlocked = (fy?.monthCols || []).map((m, i) => (!m.isReconciled ? i : -1)).filter((i) => i >= 0);
    const editable = (effectiveExpensesPayload.expenses || []).filter((e) => e.isPopulated && !e.isSystemRow);
    const isEmpty =
      fy &&
      unlocked.length > 0 &&
      editable.length > 0 &&
      editable.every((exp) => unlocked.every((mi) => parseMoney(exp.fyData?.[fy.id]?.months?.[mi]?.value || 0, thousandsSeparator) === 0));
    const cidKey = String(clientId || clientName || "").trim();
    if (isEmpty && cidKey && budgetExpFetchedForClientRef.current !== cidKey) {
      loadBudgetExpensesForCopy(false);
    }
  }, [canManageExpenses, category, effectiveExpensesPayload, selectedYear, thousandsSeparator, clientId, clientName, loadBudgetExpensesForCopy]);

  const openCopyModalWithOverrides = useCallback(
    (overrides = null) => {
      if (!canManageExpenses) return;
      loadPmaExpenses(false);
      setCopyModalState({ isOpen: true, initialOverrides: overrides });
    },
    [canManageExpenses, loadPmaExpenses]
  );

  const executeBulkCopyBatch = useCallback(
    async (plan, summaryLabel, switchToFyIdx = null, confirmFormulaOverride = false) => {
      if (!canManageExpenses || !plan?.changes?.length) {
        if (plan && !plan.changes?.length) {
          setSaveError("No unlocked expense amounts matched to update.");
        }
        return false;
      }
      const expPayload = effectiveExpensesPayload;
      const targetFy = expPayload?.fyConfigs?.[switchToFyIdx ?? Math.max(0, selectedYear - 1)];
      const { fyStartYm, updates } = buildExpenseCopyBatchPayload(targetFy, plan);

      setBulkCopySaving(true);
      setSaveError(null);
      try {
        const res = await fetch("/api/pma/expenses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_batch",
            clientId,
            clientName,
            ...(fyStartYm ? { fyStartYm } : {}),
            updates,
            cellNotes: [],
            ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const dataRes = await res.json().catch(() => ({}));
        if (dataRes?.requiresFormulaOverride && !confirmFormulaOverride) {
          setCopyModalState((prev) => ({ ...prev, isOpen: false }));
          setFormulaOverridePrompt({
            conflicts: dataRes.formulaConflicts || [],
            message: isSysAdmin ? (dataRes.error || "") : sanitizeSpreadsheetTerms(dataRes.error || ""),
            onConfirmAction: () => executeBulkCopyBatch(plan, summaryLabel, switchToFyIdx, true),
            onCancelAction: () => {},
          });
          return false;
        }
        if (!res.ok || !dataRes?.success) {
          throw new Error(dataRes?.error || "Failed to apply copied expenses.");
        }
        if (switchToFyIdx !== null && Number.isInteger(switchToFyIdx) && switchToFyIdx + 1 !== selectedYear) {
          setSelectedYear(switchToFyIdx + 1);
        }
        const extraParts = [];
        if (plan.unmatchedExpenseNames?.length > 0) extraParts.push(`${plan.unmatchedExpenseNames.length} unmatched left as-is`);
        if (plan.skippedBudgetOnlyItems?.length > 0) extraParts.push(`${plan.skippedBudgetOnlyItems.length} budget-only skipped`);
        const suffix = extraParts.length > 0 ? ` (${extraParts.join(", ")})` : "";
        toast.success(`${summaryLabel}${suffix}.`, { duration: 3600 });
        await loadPmaExpenses(true);
        if (onRefresh) onRefresh();
        return true;
      } catch (err) {
        const msg = err?.message || "Failed to apply copied expenses.";
        setSaveError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return false;
      } finally {
        setBulkCopySaving(false);
      }
    },
    [canManageExpenses, effectiveExpensesPayload, selectedYear, setSelectedYear, clientId, clientName, isSysAdmin, loadPmaExpenses, onRefresh, setSaveError]
  );

  const executeBudgetCopyWithNewCategories = useCallback(
    async (plan, { targetFyIdx = undefined, targetFyLabel = undefined, confirmFormulaOverride = false } = {}) => {
      if (!canManageExpenses || !plan) return false;
      const expPayload = effectiveExpensesPayload;
      const targetFy = expPayload?.fyConfigs?.[targetFyIdx ?? Math.max(0, selectedYear - 1)];
      const { fyStartYm, updates, newCategories } = buildExpenseCopyBatchPayload(targetFy, plan);

      setBulkCopySaving(true);
      setSaveError(null);
      try {
        const res = await fetch("/api/pma/expenses", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_batch",
            clientId,
            clientName,
            ...(fyStartYm ? { fyStartYm } : {}),
            updates,
            cellNotes: [],
            newCategories,
            ...(confirmFormulaOverride ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const dataRes = await res.json().catch(() => ({}));
        if (dataRes?.requiresFormulaOverride && !confirmFormulaOverride) {
          setCopyModalState((prev) => ({ ...prev, isOpen: false }));
          setFormulaOverridePrompt({
            conflicts: dataRes.formulaConflicts || [],
            message: isSysAdmin ? (dataRes.error || "") : sanitizeSpreadsheetTerms(dataRes.error || ""),
            onConfirmAction: () => executeBudgetCopyWithNewCategories(plan, { targetFyIdx, targetFyLabel, confirmFormulaOverride: true }),
            onCancelAction: () => {},
          });
          return false;
        }
        if (!res.ok || !dataRes?.success) {
          throw new Error(dataRes?.error || "Failed to apply budget copy.");
        }
        if (targetFyIdx !== undefined && targetFyIdx !== null && targetFyIdx + 1 !== selectedYear) {
          setSelectedYear(targetFyIdx + 1);
        }
        setCopyModalState({ isOpen: false, initialOverrides: null });
        const createdCount = Number(dataRes.createdCategoriesCount ?? newCategories.length);
        toast.success(`Created ${createdCount} budget ${createdCount === 1 ? "category" : "categories"} in ${targetFyLabel || "selected financial year"}.`, { duration: 3600 });
        await loadPmaExpenses(true);
        if (onRefresh) onRefresh();
        return true;
      } catch (err) {
        const msg = err?.message || "Failed to apply budget copy.";
        setSaveError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return false;
      } finally {
        setBulkCopySaving(false);
      }
    },
    [canManageExpenses, effectiveExpensesPayload, selectedYear, setSelectedYear, clientId, clientName, isSysAdmin, loadPmaExpenses, onRefresh, setSaveError]
  );

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditValues({});
    setEditDeliveryPcts({});
    setEditUndoStack([]);
    setEditRedoStack([]);
    setFocusedEditCell(null);
    setDragRange(null);
    setSaveError(null);
  };

  const handleCellChange = (itemKey, mIdx, val) => {
    if (isReadOnly) return;
    const targetItem = itemsList.find((it, idx) => getOutgoingItemKey(it, idx) === itemKey);
    if (category === "expenses" && (outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx] || targetItem?.commissionExclusiveRow)) {
      return;
    }
    if (
      category === "contractors" &&
      (targetItem?.lockedCells?.[selectedYear]?.[mIdx] || (!isAdmin && outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]))
    ) {
      return;
    }
    setEditValues((prev) => {
      const current = prev[itemKey] ? [...prev[itemKey]] : new Array(12).fill(`${currencySymbol}0`);
      current[mIdx] = val;
      return {
        ...prev,
        [itemKey]: current,
      };
    });
  };

  const handleDeliveryPctChange = (itemKey, val) => {
    if (isReadOnly) return;
    setEditDeliveryPcts((prev) => ({
      ...prev,
      [itemKey]: val,
    }));
  };

  const serializeOutgoingAmountForSave = useCallback((val) => {
    if (val === undefined || val === null) return "";
    const s = String(val).trim();
    if (!s || s === "—" || s === "-") return "";
    if (canEnterFormula && s.startsWith("=")) return s;
    const num = Math.round((parseMoney(s, thousandsSeparator) || 0) * 100) / 100;
    return Number.isFinite(num) ? String(num) : "";
  }, [canEnterFormula, thousandsSeparator]);

  const scheduleDebouncedRefresh = useCallback(() => {
    if (refreshDebounceTimerRef.current) {
      clearTimeout(refreshDebounceTimerRef.current);
    }
    refreshDebounceTimerRef.current = window.setTimeout(() => {
      refreshDebounceTimerRef.current = null;
      if (pendingDirectSavesRef.current === 0 && !inlineContractorEditRef.current) {
        onRefresh?.();
      }
    }, 450);
  }, [onRefresh]);

  const applyDirectChanges = useCallback(async (
    rawChanges,
    { recordUndo = true, confirmFormulaOverride = false, prebuiltEntries = null } = {}
  ) => {
    if (isReadOnly || !Array.isArray(rawChanges) || rawChanges.length === 0) return false;

    const entries = prebuiltEntries || [];
    if (!prebuiltEntries) {
      for (const ch of rawChanges) {
        const item = ch?.item;
        const itemKey = ch?.itemKey || resolveItemKey(item);
        const colIdx = Number(ch?.colIdx);
        if (!item || !itemKey || !Number.isInteger(colIdx) || colIdx < 0 || colIdx >= colCount) continue;
        if (isCellLockedAt(item, itemKey, colIdx)) continue;

        const isDeliveryPct = hasDeliveryPctCol && colIdx === 0;
        const mIdx = colIdxToMonthIdx(colIdx);
        const prevValue = getCurrentCellDisplayValue(item, itemKey, colIdx);

        if (isDeliveryPct) {
          const norm = normalizeDeliveryPctValue(ch.nextValue);
          if (!norm.valid) continue;
          const prevNorm = normalizeDeliveryPctValue(prevValue);
          if (prevNorm.valid && norm.formatted === prevNorm.formatted) continue;
          entries.push({
            item,
            itemKey,
            colIdx,
            mIdx: -1,
            isDeliveryPct: true,
            prevValue: prevNorm.valid ? prevNorm.formatted : String(prevValue || "0%"),
            nextValue: norm.formatted,
            displayValue: norm.formatted,
          });
        } else {
          const norm = normalizeOutgoingGridValue(ch.nextValue, {
            thousandsSeparator,
            parseMoneyFn: parseMoney,
            allowNegative: category !== "contractors",
            allowFormula: Boolean(canEnterFormula && category !== "contractors"),
          });
          if (!norm.valid) continue;

          if (category === "contractors") {
            const mLabel = monthHeaders[mIdx] || "";
            const prevBlocks = optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? [];
            const prevNum = Math.round(parseMoney(prevValue, thousandsSeparator) * 100) / 100;
            const nextBlocks = Array.isArray(ch.nextBlocks)
              ? ch.nextBlocks
              : buildInlineContractorBlocks(prevBlocks, norm.numeric, item, mLabel);
            if (!Array.isArray(ch.nextBlocks) && Math.abs(norm.numeric - prevNum) < 0.005) continue;
            if (Array.isArray(ch.nextBlocks) && JSON.stringify(prevBlocks) === JSON.stringify(nextBlocks)) continue;
            const displayAmount = nextBlocks.reduce((s, b) => s + (parseFloat(b?.amount) || 0), 0);
            entries.push({
              item,
              itemKey,
              colIdx,
              mIdx,
              mLabel,
              isDeliveryPct: false,
              prevValue: formatGBP(prevNum),
              nextValue: formatGBP(displayAmount),
              displayValue: formatGBP(displayAmount),
              prevBlocks,
              nextBlocks,
              numericAmount: displayAmount,
            });
          } else {
            const prevTrim = String(prevValue ?? "").trim();
            const isPrevFormula = Boolean(canEnterFormula && prevTrim.startsWith("="));
            const prevNum = isPrevFormula ? NaN : Math.round((parseMoney(prevTrim, thousandsSeparator) || 0) * 100) / 100;
            if (norm.isFormula) {
              if (norm.raw === prevTrim) continue;
            } else if (!isPrevFormula && Math.abs(norm.numeric - prevNum) < 0.005) {
              continue;
            }
            const displayValue = norm.isFormula ? norm.raw : formatGBP(norm.numeric);
            entries.push({
              item,
              itemKey,
              colIdx,
              mIdx,
              isDeliveryPct: false,
              prevValue: isPrevFormula ? prevTrim : formatGBP(prevNum),
              nextValue: norm.isFormula ? norm.raw : String(norm.numeric),
              displayValue,
            });
          }
        }
      }
    }

    if (entries.length === 0) return false;

    if (!prebuiltEntries) {
      for (const e of entries) {
        const genKey = `${selectedYear}:${e.itemKey}:${e.colIdx}`;
        const nextGen = (cellEditGenRef.current.get(genKey) || 0) + 1;
        cellEditGenRef.current.set(genKey, nextGen);
        e._genKey = genKey;
        e._gen = nextGen;
      }
    }

    const applyOptimisticEntries = (list, usePrev = false) => {
      const effectiveList = usePrev
        ? list.filter((e) => !e._genKey || cellEditGenRef.current.get(e._genKey) === e._gen)
        : list;
      if (effectiveList.length === 0) return;
      const allocList = effectiveList.filter((e) => !e.isDeliveryPct && e.mIdx >= 0);
      const pctList = effectiveList.filter((e) => e.isDeliveryPct);
      const blockList = effectiveList.filter((e) => category === "contractors" && e.mIdx >= 0);

      if (allocList.length > 0) {
        setOptimisticAllocs((prev) => {
          const yrAllocs = { ...(prev[selectedYear] || {}) };
          for (const e of allocList) {
            const baseArr = [...(yrAllocs[e.itemKey] || e.item.allocations?.[selectedYear] || e.item.monthlyAllocations || [])];
            baseArr[e.mIdx] = usePrev ? e.prevValue : e.displayValue;
            yrAllocs[e.itemKey] = baseArr;
          }
          return { ...prev, [selectedYear]: yrAllocs };
        });
      }
      if (pctList.length > 0) {
        setOptimisticDeliveryPcts((prev) => {
          const next = { ...prev };
          for (const e of pctList) {
            next[e.itemKey] = usePrev ? e.prevValue : e.nextValue;
          }
          return next;
        });
      }
      if (blockList.length > 0) {
        setOptimisticBlocks((prev) => {
          const yrBlocks = { ...(prev[selectedYear] || {}) };
          for (const e of blockList) {
            yrBlocks[e.itemKey] = {
              ...(yrBlocks[e.itemKey] || {}),
              [e.mIdx]: usePrev ? e.prevBlocks : e.nextBlocks,
            };
          }
          return { ...prev, [selectedYear]: yrBlocks };
        });
      }
    };

    if (!prebuiltEntries) {
      applyOptimisticEntries(entries, false);
    }

    pendingDirectSavesRef.current += 1;
    setPendingDirectSavesCount(pendingDirectSavesRef.current);
    setSaveError(null);

    let anySuccess = false;
    try {
      if (category === "contractors") {
        const succeeded = [];
        const failed = [];
        const queue = [...entries];
        const workerCount = Math.min(3, queue.length);
        const runWorker = async () => {
          while (queue.length > 0) {
            const e = queue.shift();
            if (!e) break;
            const periodYm = outgoingsData?.monthYms?.[selectedYear]?.[e.mIdx] || resolveContractorPeriodYm(e.mLabel);
            const genKey = e._genKey || `${selectedYear}:${e.itemKey}:${e.colIdx}`;
            const prevChain = cellSaveQueueRef.current.get(genKey) || Promise.resolve();
            const taskPromise = prevChain
              .catch(() => {})
              .then(async () => {
                const res = await fetch("/api/portal/update-outgoing-note", {
                  method: "POST",
                  headers: { "Content-Type": "application/json" },
                  body: JSON.stringify({
                    clientId,
                    clientName,
                    contractorName: e.item.name,
                    ...(e.item.outgoingItemUuid ? { outgoingItemUuid: e.item.outgoingItemUuid } : {}),
                    ...(periodYm ? { periodYm } : {}),
                    blocks: e.nextBlocks,
                  }),
                });
                const resData = await res.json().catch(() => ({}));
                if (!res.ok || !resData?.success) {
                  throw new Error(resData?.error || "Failed to update contractor expense.");
                }
              });
            const tailPromise = taskPromise.catch(() => {});
            cellSaveQueueRef.current.set(genKey, tailPromise);
            tailPromise.finally(() => {
              if (cellSaveQueueRef.current.get(genKey) === tailPromise) {
                cellSaveQueueRef.current.delete(genKey);
              }
            });
            try {
              await taskPromise;
              succeeded.push(e);
            } catch (err) {
              failed.push({ entry: e, err });
            }
          }
        };
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

        if (failed.length > 0) {
          applyOptimisticEntries(failed.map((f) => f.entry), true);
          const firstMsg = failed[0]?.err?.message || "Failed to update contractor expense.";
          setSaveError(isSysAdmin ? firstMsg : sanitizeSpreadsheetTerms(firstMsg));
        }
        if (succeeded.length > 0) {
          anySuccess = true;
          if (recordUndo) {
            setUndoStack((prev) => [...prev.slice(-29), { year: selectedYear, entries: succeeded }]);
            setRedoStack([]);
          }
        }
        return failed.length === 0;
      }

      // Expenses or Dividends: single batched write via /api/portal/save-table-data
      const runExpenseBatch = async () => {
        const monthYmsForYr = outgoingsData?.monthYms?.[selectedYear] || [];
        const monthHeadersForYr = outgoingsData?.headers?.[selectedYear] || [];
        const writesByKey = new Map();
        for (const e of entries) {
          let bucket = writesByKey.get(e.itemKey);
          if (!bucket) {
            const itemIdx = itemsList.indexOf(e.item);
            bucket = {
              outgoingItemUuid: e.item.outgoingItemUuid || "",
              monthlyYmValues: {},
              ...(category === "dividends" ? { isDividend: true, dividendSlot: (itemIdx >= 0 ? itemIdx : 0) + 1 } : {}),
            };
            writesByKey.set(e.itemKey, bucket);
          }
          if (e.isDeliveryPct) {
            bucket.deliveryPct = e.nextValue;
          } else if (e.mIdx >= 0) {
            const ym = monthYmsForYr[e.mIdx] || resolvePortalHeaderYm(monthHeadersForYr[e.mIdx]);
            if (ym) {
              bucket.monthlyYmValues[ym] = serializeOutgoingAmountForSave(e.nextValue);
            }
          }
        }
        const entityWrites = Array.from(writesByKey.values()).filter(
          (ew) => (ew.outgoingItemUuid || category === "dividends") && (Object.keys(ew.monthlyYmValues).length > 0 || ew.deliveryPct !== undefined)
        );

        if (entityWrites.length === 0) {
          applyOptimisticEntries(entries, true);
          return false;
        }

        const res = await fetch("/api/portal/save-table-data", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            section: "outgoings",
            entityWrites,
            ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (
          res.status === 409 &&
          resData?.requiresFormulaOverride &&
          confirmFormulaOverride !== true
        ) {
          const rawMsg =
            resData?.error ||
            "This change will overwrite an automatically linked value. Do you want to continue?";
          const promptMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
          setFormulaOverridePrompt({
            conflicts: Array.isArray(resData?.formulaConflicts) ? resData.formulaConflicts : [],
            message: promptMsg,
            onConfirmAction: () =>
              applyDirectChanges(rawChanges, {
                recordUndo,
                confirmFormulaOverride: true,
                prebuiltEntries: entries,
              }),
            onCancelAction: () => applyOptimisticEntries(entries, true),
          });
          return false;
        }
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to save changes.");
        }

        anySuccess = true;
        if (recordUndo) {
          setUndoStack((prev) => [...prev.slice(-29), { year: selectedYear, entries }]);
          setRedoStack([]);
        }
        return true;
      };
      if (prebuiltEntries) {
        return await runExpenseBatch();
      }
      const queued = batchSaveQueueRef.current.catch(() => {}).then(runExpenseBatch);
      batchSaveQueueRef.current = queued.catch(() => {});
      return await queued;
    } catch (err) {
      console.error("Direct save outgoings error:", err);
      applyOptimisticEntries(entries, true);
      setSaveError(isSysAdmin ? (err?.message || "Failed to save changes.") : sanitizeSpreadsheetTerms(err?.message || "Failed to save changes."));
      return false;
    } finally {
      pendingDirectSavesRef.current = Math.max(0, pendingDirectSavesRef.current - 1);
      setPendingDirectSavesCount(pendingDirectSavesRef.current);
      if (anySuccess) {
        scheduleDebouncedRefresh();
      }
    }
  }, [
    isReadOnly,
    resolveItemKey,
    colCount,
    isCellLockedAt,
    hasDeliveryPctCol,
    colIdxToMonthIdx,
    getCurrentCellDisplayValue,
    thousandsSeparator,
    category,
    canEnterFormula,
    isSysAdmin,
    monthHeaders,
    optimisticBlocks,
    selectedYear,
    formatGBP,
    outgoingsData?.monthYms,
    outgoingsData?.headers,
    clientId,
    clientName,
    itemsList,
    serializeOutgoingAmountForSave,
    scheduleDebouncedRefresh,
    setSaveError,
  ]);

  useEffect(() => {
    applyDirectChangesRef.current = applyDirectChanges;
  }, [applyDirectChanges]);

  const handleDirectUndo = useCallback(async () => {
    if (isReadOnly || undoStack.length === 0) return;
    const lastBatch = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    if (!lastBatch || lastBatch.year !== selectedYear) return;
    const inverseChanges = lastBatch.entries.map((e) => {
      const freshItem = orderedVisibleItems.find((it, idx) => resolveItemKey(it, idx) === e.itemKey) || e.item;
      return {
        item: freshItem,
        itemKey: e.itemKey,
        colIdx: e.colIdx,
        nextValue: e.prevValue,
        ...(category === "contractors" ? { nextBlocks: e.prevBlocks } : {}),
      };
    });
    const ok = await applyDirectChanges(inverseChanges, { recordUndo: false });
    if (ok) {
      setRedoStack((prev) => [...prev.slice(-29), lastBatch]);
    }
  }, [isReadOnly, undoStack, selectedYear, orderedVisibleItems, resolveItemKey, category, applyDirectChanges]);

  const handleDirectRedo = useCallback(async () => {
    if (isReadOnly || redoStack.length === 0) return;
    const nextBatch = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    if (!nextBatch || nextBatch.year !== selectedYear) return;
    const forwardChanges = nextBatch.entries.map((e) => {
      const freshItem = orderedVisibleItems.find((it, idx) => resolveItemKey(it, idx) === e.itemKey) || e.item;
      return {
        item: freshItem,
        itemKey: e.itemKey,
        colIdx: e.colIdx,
        nextValue: e.nextValue,
        ...(category === "contractors" ? { nextBlocks: e.nextBlocks } : {}),
      };
    });
    const ok = await applyDirectChanges(forwardChanges, { recordUndo: false });
    if (ok) {
      setUndoStack((prev) => [...prev.slice(-29), nextBatch]);
    }
  }, [isReadOnly, redoStack, selectedYear, orderedVisibleItems, resolveItemKey, category, applyDirectChanges]);

  const startInlineCellEdit = useCallback((item, itemKey, colIdx, {
    initialText = null,
    quickEntry = false,
    selectAllOnOpen = true,
    caretAtEnd = false,
  } = {}) => {
    if (isReadOnly || isEditing || !item || isCellLockedAt(item, itemKey, colIdx)) return;
    const isDeliveryPct = hasDeliveryPctCol && colIdx === 0;
    const mIdx = colIdxToMonthIdx(colIdx);
    const monthLabel = isDeliveryPct ? "Delivery %" : (monthHeaders[mIdx] || "");
    const curVal = getCurrentCellDisplayValue(item, itemKey, colIdx);

    let seedVal = "";
    if (initialText !== null) {
      seedVal = String(initialText);
    } else if (isDeliveryPct) {
      seedVal = String(curVal || "0%");
    } else if (canEnterFormula && String(curVal ?? "").trim().startsWith("=")) {
      seedVal = String(curVal).trim();
    } else {
      const curNum = Math.round(parseMoney(curVal, thousandsSeparator) * 100) / 100;
      seedVal = Math.abs(curNum) >= 0.005 ? String(curNum) : "";
    }

    const nextEdit = {
      itemKey,
      colIdx,
      mIdx,
      item,
      contractor: item,
      monthLabel,
      isDeliveryPct,
      quickEntry,
      selectAllOnOpen,
      caretAtEnd,
    };
    setActivePopover(null);
    inlineEditCancelledRef.current = false;
    committedByKeyRef.current = false;
    inlineContractorEditRef.current = nextEdit;
    inlineContractorValueRef.current = seedVal;
    setInlineContractorEdit(nextEdit);
    setInlineContractorValue(seedVal);
    setSaveError(null);
  }, [
    isReadOnly,
    isEditing,
    isCellLockedAt,
    hasDeliveryPctCol,
    colIdxToMonthIdx,
    monthHeaders,
    getCurrentCellDisplayValue,
    canEnterFormula,
    thousandsSeparator,
    setSaveError,
  ]);

  const commitInlineCellEdit = useCallback((navDir = null, { wrapHorizontal = false } = {}) => {
    const activeEdit = inlineContractorEditRef.current;
    if (!activeEdit) return;
    inlineContractorEditRef.current = null;
    setInlineContractorEdit(null);

    if (inlineEditCancelledRef.current) {
      inlineEditCancelledRef.current = false;
      return;
    }

    const rawVal = String(inlineContractorValueRef.current ?? "").trim();
    const { itemKey, colIdx, item, isDeliveryPct } = activeEdit;

    if (isDeliveryPct) {
      const norm = normalizeDeliveryPctValue(rawVal);
      if (!norm.valid) {
        setSaveError("Delivery % must be between 0 and 100.");
      } else {
        applyDirectChangesRef.current?.([{ item, itemKey, colIdx, nextValue: norm.formatted }]);
      }
    } else {
      const norm = normalizeOutgoingGridValue(rawVal, {
        thousandsSeparator,
        parseMoneyFn: parseMoney,
        allowNegative: category !== "contractors",
        allowFormula: Boolean(canEnterFormula && category !== "contractors"),
      });
      if (!norm.valid) {
        if (rawVal !== "") showGridNotice("Enter a valid numeric amount.");
      } else {
        applyDirectChangesRef.current?.([{
          item,
          itemKey,
          colIdx,
          nextValue: norm.isFormula ? norm.raw : String(norm.numeric),
        }]);
      }
    }

    if (navDir) {
      const curRowIdx = itemOrderMap.get(itemKey);
      if (curRowIdx !== undefined && colCount > 0) {
        const nextCoord = findNextGridCoordinate({
          row: curRowIdx,
          col: colIdx,
          rowCount: orderedVisibleItems.length,
          colCount,
          dir: navDir,
          wrapHorizontal,
          isEditable: (r, c) => {
            const candItem = orderedVisibleItems[r];
            return Boolean(candItem && !isCellLockedAt(candItem, resolveItemKey(candItem, r), c));
          },
        });
        if (nextCoord) {
          const nextItem = orderedVisibleItems[nextCoord.row];
          const nextKey = resolveItemKey(nextItem, nextCoord.row);
          setActiveCell({ itemKey: nextKey, colIdx: nextCoord.col });
          scrollGridCellIntoView('[data-portal-outgoings-active="true"]');
        }
      }
    }
  }, [
    thousandsSeparator,
    category,
    canEnterFormula,
    showGridNotice,
    itemOrderMap,
    colCount,
    orderedVisibleItems,
    isCellLockedAt,
    resolveItemKey,
    setSaveError,
  ]);

  useEffect(() => {
    commitInlineCellEditRef.current = commitInlineCellEdit;
  }, [commitInlineCellEdit]);

  const handleCopyActiveCell = useCallback((target = activeCell, writeSystemClipboard = true) => {
    if (!target) return false;
    const rIdx = itemOrderMap.get(target.itemKey);
    const item = rIdx !== undefined ? orderedVisibleItems[rIdx] : null;
    if (!item || target.colIdx < 0 || target.colIdx >= colCount) return false;
    const isDeliveryPct = hasDeliveryPctCol && target.colIdx === 0;
    const rawVal = getCurrentCellDisplayValue(item, target.itemKey, target.colIdx);
    const copyStr = isDeliveryPct
      ? String(rawVal || "0%")
      : (canEnterFormula && String(rawVal ?? "").trim().startsWith("="))
        ? String(rawVal).trim()
        : formatGBP(parseMoney(rawVal, thousandsSeparator));

    const clipEntry = { value: copyStr, isDeliveryPct, syncedToSystem: false };
    internalClipboardRef.current = clipEntry;
    setCopiedCell({
      itemKey: target.itemKey,
      colIdx: target.colIdx,
      value: copyStr,
      isDeliveryPct,
    });
    if (writeSystemClipboard && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(copyStr).then(() => {
        if (internalClipboardRef.current === clipEntry) {
          clipEntry.syncedToSystem = true;
        }
      }).catch(() => { });
    }
    return true;
  }, [activeCell, itemOrderMap, orderedVisibleItems, colCount, hasDeliveryPctCol, getCurrentCellDisplayValue, canEnterFormula, formatGBP, thousandsSeparator]);

  const applyPasteToActiveCell = useCallback((clipText = "") => {
    if (isReadOnly || !activeCell) return;
    const startRow = itemOrderMap.get(activeCell.itemKey);
    if (startRow === undefined) return;
    const startCol = activeCell.colIdx;
    const internal = internalClipboardRef.current;
    const trimmedClip = String(clipText ?? "").trim();

    let effectiveText = clipText;
    if ((!trimmedClip || (internal && (!internal.syncedToSystem || trimmedClip === String(internal.value).trim()))) && internal) {
      effectiveText = internal.value;
    }

    const { grid, truncated } = parseClipboardTsvGrid(effectiveText);
    if (grid.length === 0) return;

    const { targets, skippedLocked } = buildTsvPasteTargets(grid, {
      startRow,
      startCol,
      rowCount: orderedVisibleItems.length,
      colCount,
      isEditable: (r, c) => {
        const it = orderedVisibleItems[r];
        return Boolean(it && !isCellLockedAt(it, resolveItemKey(it, r), c));
      },
    });

    const changes = [];
    let skippedInvalid = 0;
    for (const t of targets) {
      const it = orderedVisibleItems[t.row];
      const itKey = resolveItemKey(it, t.row);
      if (hasDeliveryPctCol && t.col === 0) {
        const norm = normalizeDeliveryPctValue(t.rawValue);
        if (!norm.valid) {
          skippedInvalid += 1;
          continue;
        }
        changes.push({ item: it, itemKey: itKey, colIdx: t.col, nextValue: norm.formatted });
      } else {
        const norm = normalizeOutgoingGridValue(t.rawValue, {
          thousandsSeparator,
          parseMoneyFn: parseMoney,
          allowNegative: category !== "contractors",
          allowFormula: Boolean(canEnterFormula && category !== "contractors"),
        });
        if (!norm.valid) {
          skippedInvalid += 1;
          continue;
        }
        changes.push({ item: it, itemKey: itKey, colIdx: t.col, nextValue: norm.isFormula ? norm.raw : String(norm.numeric) });
      }
    }

    if (changes.length > 0) {
      applyDirectChangesRef.current?.(changes);
    }

    const notes = [];
    if (skippedLocked > 0) notes.push(`Skipped ${skippedLocked} locked ${skippedLocked === 1 ? "entry" : "entries"}`);
    if (skippedInvalid > 0) notes.push(`Skipped ${skippedInvalid} invalid ${skippedInvalid === 1 ? "value" : "values"}`);
    if (truncated) notes.push("Paste capped at 500 entries");
    if (notes.length > 0) {
      showGridNotice(notes.join(" · "));
    }
  }, [
    isReadOnly,
    activeCell,
    itemOrderMap,
    orderedVisibleItems,
    colCount,
    isCellLockedAt,
    resolveItemKey,
    hasDeliveryPctCol,
    thousandsSeparator,
    category,
    canEnterFormula,
    showGridNotice,
  ]);

  const pushEditSnapshot = useCallback((snapshotEditValues, snapshotEditDeliveryPcts) => {
    setEditUndoStack((prev) => [
      ...prev.slice(-29),
      {
        editValues: structuredClone ? structuredClone(snapshotEditValues) : JSON.parse(JSON.stringify(snapshotEditValues)),
        editDeliveryPcts: { ...snapshotEditDeliveryPcts },
      },
    ]);
    setEditRedoStack([]);
  }, []);

  const handleBatchEditUndo = useCallback(() => {
    if (!isEditing || editUndoStack.length === 0) return;
    const prevSnap = editUndoStack[editUndoStack.length - 1];
    setEditUndoStack((prev) => prev.slice(0, -1));
    setEditRedoStack((prev) => [
      ...prev.slice(-29),
      {
        editValues: structuredClone ? structuredClone(editValues) : JSON.parse(JSON.stringify(editValues)),
        editDeliveryPcts: { ...editDeliveryPcts },
      },
    ]);
    setEditValues(prevSnap.editValues || {});
    setEditDeliveryPcts(prevSnap.editDeliveryPcts || {});
  }, [isEditing, editUndoStack, editValues, editDeliveryPcts]);

  const handleBatchEditRedo = useCallback(() => {
    if (!isEditing || editRedoStack.length === 0) return;
    const nextSnap = editRedoStack[editRedoStack.length - 1];
    setEditRedoStack((prev) => prev.slice(0, -1));
    setEditUndoStack((prev) => [
      ...prev.slice(-29),
      {
        editValues: structuredClone ? structuredClone(editValues) : JSON.parse(JSON.stringify(editValues)),
        editDeliveryPcts: { ...editDeliveryPcts },
      },
    ]);
    setEditValues(nextSnap.editValues || {});
    setEditDeliveryPcts(nextSnap.editDeliveryPcts || {});
  }, [isEditing, editRedoStack, editValues, editDeliveryPcts]);

  const applyBatchEditUpdates = useCallback((updates) => {
    if (!isEditing || isReadOnly || updates.length === 0) return;
    pushEditSnapshot(editValues, editDeliveryPcts);
    const nextVals = { ...editValues };
    const nextPcts = { ...editDeliveryPcts };
    for (const u of updates) {
      if (u.isDeliveryPct) {
        nextPcts[u.itemKey] = u.formattedValue;
      } else if (u.mIdx >= 0) {
        const curArr = nextVals[u.itemKey]
          ? [...nextVals[u.itemKey]]
          : [...(optimisticAllocs[selectedYear]?.[u.itemKey] || u.item.allocations?.[selectedYear] || u.item.monthlyAllocations || new Array(12).fill(`${currencySymbol}0`))];
        curArr[u.mIdx] = u.formattedValue;
        nextVals[u.itemKey] = curArr;
      }
    }
    setEditValues(nextVals);
    setEditDeliveryPcts(nextPcts);
  }, [isEditing, isReadOnly, pushEditSnapshot, editValues, editDeliveryPcts, optimisticAllocs, selectedYear, currencySymbol]);

  const handleBatchEditPaste = useCallback((e, startRow, startCol) => {
    const clipText = e.clipboardData?.getData("text/plain") ?? "";
    if (!clipText.includes("\t") && !clipText.includes("\n") && !clipText.includes("\r")) {
      return;
    }
    e.preventDefault();
    const { grid, truncated } = parseClipboardTsvGrid(clipText);
    if (grid.length === 0) return;

    const { targets, skippedLocked } = buildTsvPasteTargets(grid, {
      startRow,
      startCol,
      rowCount: orderedVisibleItems.length,
      colCount,
      isEditable: (r, c) => {
        const it = orderedVisibleItems[r];
        return Boolean(it && !isCellLockedAt(it, resolveItemKey(it, r), c));
      },
    });

    const updates = [];
    let skippedInvalid = 0;
    for (const t of targets) {
      const it = orderedVisibleItems[t.row];
      const itKey = resolveItemKey(it, t.row);
      if (hasDeliveryPctCol && t.col === 0) {
        const norm = normalizeDeliveryPctValue(t.rawValue);
        if (!norm.valid) {
          skippedInvalid += 1;
          continue;
        }
        updates.push({ item: it, itemKey: itKey, mIdx: -1, isDeliveryPct: true, formattedValue: norm.formatted });
      } else {
        const norm = normalizeOutgoingGridValue(t.rawValue, {
          thousandsSeparator,
          parseMoneyFn: parseMoney,
          allowNegative: category !== "contractors",
          allowFormula: Boolean(canEnterFormula && category !== "contractors"),
        });
        if (!norm.valid) {
          skippedInvalid += 1;
          continue;
        }
        updates.push({
          item: it,
          itemKey: itKey,
          mIdx: colIdxToMonthIdx(t.col),
          isDeliveryPct: false,
          formattedValue: norm.isFormula ? norm.raw : formatGBP(norm.numeric),
        });
      }
    }

    if (updates.length > 0) {
      applyBatchEditUpdates(updates);
    }
    const notes = [];
    if (skippedLocked > 0) notes.push(`Skipped ${skippedLocked} locked ${skippedLocked === 1 ? "entry" : "entries"}`);
    if (skippedInvalid > 0) notes.push(`Skipped ${skippedInvalid} invalid ${skippedInvalid === 1 ? "value" : "values"}`);
    if (truncated) notes.push("Paste capped at 500 entries");
    if (notes.length > 0) showGridNotice(notes.join(" · "));
  }, [
    orderedVisibleItems,
    colCount,
    isCellLockedAt,
    resolveItemKey,
    hasDeliveryPctCol,
    thousandsSeparator,
    category,
    canEnterFormula,
    colIdxToMonthIdx,
    formatGBP,
    applyBatchEditUpdates,
    showGridNotice,
  ]);

  const handleDragFillMouseDown = useCallback((e, item, itemKey, rowIdx, colIdx) => {
    if (isReadOnly || rowIdx === undefined || rowIdx < 0) return;
    e.stopPropagation();
    e.preventDefault();
    setActivePopover(null);
    dragArmedKeyRef.current = null;

    const startTd = e.currentTarget.closest("td");
    const startTable = startTd?.closest("table") || null;
    const scroller = startTd?.closest("[data-portal-scroll-wrap]") || null;

    const dragOpts = hasDeliveryPctCol
      ? (colIdx === 0
        ? { allowHorizontal: false, allowVertical: true, clampColMin: 0, clampColMax: 0 }
        : { allowHorizontal: true, allowVertical: true, clampColMin: 1, clampColMax: colCount - 1 })
      : { allowHorizontal: true, allowVertical: true, clampColMin: 0, clampColMax: colCount - 1 };

    isDraggingFillRef.current = true;
    const initialRange = {
      startRow: rowIdx,
      startCol: colIdx,
      endRow: rowIdx,
      endCol: colIdx,
      axis: "row",
    };
    latestDragRangeRef.current = initialRange;
    setDragRange(initialRange);

    const handleWindowMouseMove = (moveEvent) => {
      if (!isDraggingFillRef.current) return;
      if (scroller) {
        const rect = scroller.getBoundingClientRect();
        if (moveEvent.clientX > rect.right - 40) scroller.scrollLeft += 18;
        else if (moveEvent.clientX < rect.left + 40) scroller.scrollLeft -= 18;
      }
      if (typeof window !== "undefined") {
        if (moveEvent.clientY > window.innerHeight - 48) window.scrollBy(0, 18);
        else if (moveEvent.clientY < 64) window.scrollBy(0, -18);
      }

      const targetElem = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const cellElem = targetElem?.closest("[data-portal-row-idx][data-portal-col-idx]");
      if (cellElem && (!startTable || cellElem.closest("table") === startTable)) {
        const hoverRow = parseInt(cellElem.getAttribute("data-portal-row-idx"), 10);
        const hoverCol = parseInt(cellElem.getAttribute("data-portal-col-idx"), 10);
        if (!Number.isNaN(hoverRow) && !Number.isNaN(hoverCol)) {
          const nextRange = computeDragFillRange(rowIdx, colIdx, hoverRow, hoverCol, dragOpts);
          latestDragRangeRef.current = nextRange;
          setDragRange(nextRange);
        }
      }
    };

    const handleWindowMouseUp = () => {
      isDraggingFillRef.current = false;
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);

      const finalRange = latestDragRangeRef.current;
      latestDragRangeRef.current = null;
      setDragRange(null);

      if (!finalRange) return;
      const srcVal = getCurrentCellDisplayValue(item, itemKey, colIdx);
      const { targets, skippedLocked } = buildDragFillTargets(finalRange, {
        rowCount: orderedVisibleItems.length,
        colCount,
        isEditable: (r, c) => {
          const cand = orderedVisibleItems[r];
          if (!cand) return false;
          if (startTable && category === "expenses") {
            const sameDelivery = Boolean(cand.isDelivery) === Boolean(item.isDelivery);
            if (!sameDelivery) return false;
          }
          return !isCellLockedAt(cand, resolveItemKey(cand, r), c);
        },
      });

      if (targets.length > 0) {
        if (isEditing) {
          const isPct = hasDeliveryPctCol && colIdx === 0;
          const updates = targets.map((t) => {
            const tgtItem = orderedVisibleItems[t.row];
            const tgtKey = resolveItemKey(tgtItem, t.row);
            return {
              item: tgtItem,
              itemKey: tgtKey,
              mIdx: colIdxToMonthIdx(t.col),
              isDeliveryPct: isPct,
              formattedValue: isPct ? String(srcVal || "0%") : formatGBP(parseMoney(srcVal, thousandsSeparator)),
            };
          });
          applyBatchEditUpdates(updates);
        } else {
          const isPct = hasDeliveryPctCol && colIdx === 0;
          const normVal = isPct
            ? String(srcVal || "0%")
            : (canEnterFormula && String(srcVal ?? "").trim().startsWith("="))
              ? String(srcVal).trim()
              : String(Math.round(parseMoney(srcVal, thousandsSeparator) * 100) / 100);
          const changes = targets.map((t) => {
            const tgtItem = orderedVisibleItems[t.row];
            const tgtKey = resolveItemKey(tgtItem, t.row);
            return {
              item: tgtItem,
              itemKey: tgtKey,
              colIdx: t.col,
              nextValue: normVal,
            };
          });
          applyDirectChangesRef.current?.(changes);
        }
      }

      if (skippedLocked > 0) {
        showGridNotice(`Skipped ${skippedLocked} locked ${skippedLocked === 1 ? "entry" : "entries"}`);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
  }, [
    isReadOnly,
    hasDeliveryPctCol,
    colCount,
    getCurrentCellDisplayValue,
    orderedVisibleItems,
    category,
    isCellLockedAt,
    resolveItemKey,
    isEditing,
    colIdxToMonthIdx,
    formatGBP,
    thousandsSeparator,
    applyBatchEditUpdates,
    canEnterFormula,
    showGridNotice,
  ]);

  const handleSaveData = async (confirmFormulaOverride = false) => {
    if (isReadOnly) return;
    setIsSaving(true);
    setSaveError(null);

    try {
      if (category === "contractors") {
        const contractorUpdates = [];
        for (let i = 0; i < itemsList.length; i++) {
          const item = itemsList[i];
          const itemKey = getOutgoingItemKey(item, i);
          const edits = editValues[itemKey];
          if (!edits) continue;
          const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
          const origAlloc = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          for (let mIdx = 0; mIdx < monthHeaders.length; mIdx++) {
            const isLocked =
              Boolean(item.lockedCells?.[selectedYear]?.[mIdx]) ||
              (!isAdmin && Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]));
            if (isLocked) continue;
            const newRaw = edits[mIdx];
            const origRaw = origAlloc[mIdx] !== undefined ? origAlloc[mIdx] : `${currencySymbol}0`;
            const hasDigitOrBlank = String(newRaw ?? "").trim() === "" || /[0-9]/.test(String(newRaw ?? ""));
            if (!hasDigitOrBlank) continue;
            const newNum = Math.round(parseMoney(newRaw, thousandsSeparator) * 100) / 100;
            const origNum = Math.round(parseMoney(origRaw, thousandsSeparator) * 100) / 100;
            if (newNum < 0 || Number.isNaN(newNum) || Math.abs(newNum - origNum) < 0.005) continue;

            const mLabel = monthHeaders[mIdx] || "";
            const periodYm = outgoingsData?.monthYms?.[selectedYear]?.[mIdx] || resolveContractorPeriodYm(mLabel);
            const existingBlocks = optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? [];
            const updatedBlocks = buildInlineContractorBlocks(existingBlocks, newNum, item, mLabel);
            contractorUpdates.push({
              item,
              itemKey,
              mIdx,
              mLabel,
              periodYm,
              updatedBlocks,
              newNum,
            });
          }
        }

        if (contractorUpdates.length > 0) {
          for (const upd of contractorUpdates) {
            const res = await fetch("/api/portal/update-outgoing-note", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({
                clientId,
                clientName,
                contractorName: upd.item.name,
                ...(upd.item.outgoingItemUuid ? { outgoingItemUuid: upd.item.outgoingItemUuid } : {}),
                ...(upd.periodYm ? { periodYm: upd.periodYm } : {}),
                blocks: upd.updatedBlocks,
              }),
            });
            const resData = await res.json().catch(() => ({}));
            if (!res.ok || !resData?.success) {
              throw new Error(resData?.error || "Failed to update contractor expenses");
            }
            setOptimisticBlocks((prev) => ({
              ...prev,
              [selectedYear]: {
                ...(prev[selectedYear] || {}),
                [upd.itemKey]: {
                  ...(prev[selectedYear]?.[upd.itemKey] || {}),
                  [upd.mIdx]: upd.updatedBlocks,
                },
              },
            }));
            setOptimisticAllocs((prev) => {
              const yrAllocs = prev[selectedYear] || {};
              const curRowAllocs = [...(yrAllocs[upd.itemKey] || upd.item.allocations?.[selectedYear] || upd.item.monthlyAllocations || [])];
              curRowAllocs[upd.mIdx] = formatGBP(upd.newNum);
              return {
                ...prev,
                [selectedYear]: {
                  ...yrAllocs,
                  [upd.itemKey]: curRowAllocs,
                },
              };
            });
          }
        }

        setIsEditing(false);
        if (onRefresh) onRefresh();
        return;
      }

      const entityWrites = [];
      const monthYmsForYr = outgoingsData?.monthYms?.[selectedYear] || [];
      const monthHeadersForYr = outgoingsData?.headers?.[selectedYear] || [];

      itemsList.forEach((item, itemIdx) => {
        const itemKey = getOutgoingItemKey(item, itemIdx);
        const edits = editValues[itemKey];
        const ymChanges = {};
        if (edits) {
          const origAlloc = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          edits.forEach((v, idx) => {
            const isLocked = category === "expenses"
              ? Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[idx])
              : category === "contractors"
                ? Boolean(item.lockedCells?.[selectedYear]?.[idx])
                : false;
            if (isLocked) return;
            const origVal = origAlloc[idx] !== undefined ? origAlloc[idx] : `${currencySymbol}0`;
            const isFormulaOverride = Boolean(canEnterFormula && String(v ?? "").trim().startsWith("="));
            const newNum = isFormulaOverride ? NaN : Math.round((parseMoney(v, thousandsSeparator) || 0) * 100) / 100;
            const origNum = Math.round((parseMoney(origVal, thousandsSeparator) || 0) * 100) / 100;
            const changed = isFormulaOverride
              ? String(v ?? "").trim() !== String(origVal ?? "").trim()
              : (v !== origVal && Math.abs(newNum - origNum) >= 0.005);
            if (changed) {
              const ym = monthYmsForYr[idx] || resolvePortalHeaderYm(monthHeadersForYr[idx]);
              if (ym) ymChanges[ym] = serializeOutgoingAmountForSave(v);
            }
          });
        }

        // For Dividends: Check if Delivery % changed
        let changedPct = undefined;
        if (category === "dividends") {
          const newPct = editDeliveryPcts[itemKey];
          const origPct = optimisticDeliveryPcts[itemKey] || item.deliveryPct || "0%";
          if (newPct !== undefined && newPct !== origPct) {
            let pctFormatted = String(newPct).trim();
            if (pctFormatted && !pctFormatted.endsWith("%") && !isNaN(Number(pctFormatted))) {
              pctFormatted = `${pctFormatted}%`;
            }
            changedPct = pctFormatted;
          }
        }

        if ((item.outgoingItemUuid || category === "dividends") && (Object.keys(ymChanges).length > 0 || changedPct !== undefined)) {
          entityWrites.push({
            outgoingItemUuid: item.outgoingItemUuid || "",
            monthlyYmValues: ymChanges,
            ...(category === "dividends" ? { isDividend: true, dividendSlot: itemIdx + 1 } : {}),
            ...(changedPct !== undefined ? { deliveryPct: changedPct } : {}),
          });
        }
      });

      if (entityWrites.length > 0) {
        const res = await fetch("/api/portal/save-table-data", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            section: "outgoings",
            entityWrites,
            ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
          }),
        });

        const resData = await res.json().catch(() => ({}));
        if (
          res.status === 409 &&
          resData?.requiresFormulaOverride &&
          confirmFormulaOverride !== true
        ) {
          const rawMsg =
            resData?.error ||
            "This change will overwrite an automatically linked value. Do you want to continue?";
          const promptMsg = isSysAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
          setFormulaOverridePrompt({
            conflicts: Array.isArray(resData?.formulaConflicts) ? resData.formulaConflicts : [],
            message: promptMsg,
            onConfirmAction: () => handleSaveData(true),
            onCancelAction: () => {},
          });
          setIsSaving(false);
          return;
        }
        if (!res.ok || !resData.success) {
          throw new Error(resData.error || "Failed to save outgoings data");
        }

        // Optimistically update local allocations
        setOptimisticAllocs((prev) => ({
          ...prev,
          [selectedYear]: {
            ...(prev[selectedYear] || {}),
            ...editValues,
          },
        }));

        if (category === "dividends") {
          setOptimisticDeliveryPcts((prev) => ({
            ...prev,
            ...editDeliveryPcts,
          }));
        }
      }

      setIsEditing(false);
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Save outgoings error:", err);
      setSaveError(isSysAdmin ? (err?.message || "An error occurred while saving.") : sanitizeSpreadsheetTerms(err?.message || "An error occurred while saving."));
    } finally {
      setIsSaving(false);
    }
  };

  const handleSetPortalFyVisibility = useCallback(
    async (targetItems = [], visibility = "pinned") => {
      if (isReadOnly || !activeFyStartYm || !Array.isArray(targetItems) || targetItems.length === 0) {
        return false;
      }
      const cleanVis = visibility === "hidden" ? "hidden" : "pinned";
      const sec = category === "contractors" ? "contractor" : "expense";
      const payloadItems = targetItems.map((it) => ({
        ...(it?.outgoingItemUuid ? { outgoingItemUuid: it.outgoingItemUuid } : {}),
        section: sec,
        name: it?.name || "",
      }));

      const prevSnap = {};
      const keyLabel = targetItems.length === 1 ? resolveItemKey(targetItems[0], 0) : `batch:${targetItems.length}`;
      setTogglingVisKey(keyLabel);
      setSaveError(null);

      setOptimisticFyVis((prev) => {
        const next = { ...prev };
        for (const it of targetItems) {
          const k = resolveItemKey(it, 0);
          prevSnap[k] = prev[k];
          next[k] = { ...(prev[k] || {}), [activeFyStartYm]: cleanVis };
        }
        return next;
      });

      try {
        const res = await fetch("/api/portal/outgoing-fy-visibility", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            clientId,
            clientName,
            fyStartYm: activeFyStartYm,
            visibility: cleanVis,
            items: payloadItems,
          }),
        });
        const resData = await res.json().catch(() => ({}));
        if (!res.ok || !resData?.success) {
          throw new Error(resData?.error || "Failed to update visibility.");
        }
        if (targetItems.length === 1) {
          showGridNotice(
            cleanVis === "pinned"
              ? `Pinned "${targetItems[0].name}" to ${fyLabels[selectedYear] || "this financial year"}.`
              : `Hid "${targetItems[0].name}" from ${fyLabels[selectedYear] || "this financial year"}.`
          );
        } else {
          showGridNotice(
            cleanVis === "pinned"
              ? `Brought over ${payloadItems.length} ${payloadItems.length === 1 ? "item" : "items"} to ${fyLabels[selectedYear] || "this financial year"}.`
              : `Updated ${payloadItems.length} items.`
          );
        }
        scheduleDebouncedRefresh();
        return true;
      } catch (err) {
        console.error("Portal outgoing FY visibility error:", err);
        setOptimisticFyVis((prev) => {
          const next = { ...prev };
          for (const [k, oldVal] of Object.entries(prevSnap)) {
            if (oldVal === undefined) delete next[k];
            else next[k] = oldVal;
          }
          return next;
        });
        const msg = err?.message || "Failed to update visibility.";
        setSaveError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
        return false;
      } finally {
        setTogglingVisKey(null);
      }
    },
    [
      isReadOnly,
      activeFyStartYm,
      category,
      resolveItemKey,
      clientId,
      clientName,
      fyLabels,
      selectedYear,
      showGridNotice,
      scheduleDebouncedRefresh,
      isSysAdmin,
      setSaveError,
    ]
  );

  const handleContractorCreated = (newItem) => {
    const newNorm = normalizeOutgoingMatchName(newItem?.name);
    const existingMatch = itemsList.find(
      (it) =>
        (newItem?.outgoingItemUuid && it.outgoingItemUuid === newItem.outgoingItemUuid) ||
        (newNorm && normalizeOutgoingMatchName(it.name) === newNorm)
    );
    if (category === "contractors") {
      setContractorsSubMode("monthly");
    }
    if (existingMatch) {
      const existingKey = resolveItemKey(existingMatch, 0);
      if (activeFyStartYm) {
        setOptimisticFyVis((prev) => ({
          ...prev,
          [existingKey]: { ...(prev[existingKey] || {}), [activeFyStartYm]: "pinned" },
        }));
      }
      setLocalContractorUpdates((prev) => ({
        ...prev,
        [existingKey]: { ...existingMatch, ...newItem },
      }));
      if (isEditing && existingKey) {
        setEditValues((prev) => ({
          ...prev,
          [existingKey]: prev[existingKey] || (existingMatch.allocations?.[selectedYear] || new Array(12).fill(`${currencySymbol}0`)),
        }));
      }
      onRefresh?.();
      return;
    }

    const itemWithCategory = {
      ...newItem,
      isContractor: true,
      ...(activeFyStartYm && !newItem?.fyVisibility ? { fyVisibility: { [activeFyStartYm]: "pinned" } } : {}),
      allocations: newItem?.allocations || {
        1: new Array(12).fill(`${currencySymbol}0`),
        2: new Array(12).fill(`${currencySymbol}0`),
        3: new Array(12).fill(`${currencySymbol}0`),
      },
    };
    const newKey = getOutgoingItemKey(itemWithCategory);
    setLocalNewItems((prev) => [...prev, itemWithCategory]);
    // Initialize in editValues so user can immediately edit monthly values
    if (newKey) {
      setEditValues((prev) => ({
        ...prev,
        [newKey]: new Array(12).fill(`${currencySymbol}0`),
      }));
    }
    if (!isEditing) {
      onRefresh?.();
    }
  };

  const handleExpenseCreated = (newItem) => {
    const newNorm = normalizeOutgoingMatchName(newItem?.name);
    const existingMatch = itemsList.find(
      (it) =>
        (newItem?.outgoingItemUuid && it.outgoingItemUuid === newItem.outgoingItemUuid) ||
        (newNorm && normalizeOutgoingMatchName(it.name) === newNorm)
    );
    if (existingMatch) {
      const existingKey = resolveItemKey(existingMatch, 0);
      if (activeFyStartYm) {
        setOptimisticFyVis((prev) => ({
          ...prev,
          [existingKey]: { ...(prev[existingKey] || {}), [activeFyStartYm]: "pinned" },
        }));
      }
      setLocalContractorUpdates((prev) => ({
        ...prev,
        [existingKey]: { ...existingMatch, ...newItem },
      }));
      if (isEditing && existingKey) {
        setEditValues((prev) => ({
          ...prev,
          [existingKey]: prev[existingKey] || (existingMatch.allocations?.[selectedYear] || new Array(12).fill(`${currencySymbol}0`)),
        }));
      }
      onRefresh?.();
      return;
    }

    const itemWithCategory = {
      ...newItem,
      isContractor: false,
      ...(activeFyStartYm && !newItem?.fyVisibility ? { fyVisibility: { [activeFyStartYm]: "pinned" } } : {}),
      allocations: newItem?.allocations || {
        1: new Array(12).fill(`${currencySymbol}0`),
        2: new Array(12).fill(`${currencySymbol}0`),
        3: new Array(12).fill(`${currencySymbol}0`),
      },
    };
    const newKey = getOutgoingItemKey(itemWithCategory);
    setLocalNewItems((prev) => [...prev, itemWithCategory]);
    if (category === "contractors") {
      setContractorsSubMode("monthly");
    }
    // Initialize in editValues so user can immediately edit monthly values
    if (newKey) {
      setEditValues((prev) => ({
        ...prev,
        [newKey]: new Array(12).fill(`${currencySymbol}0`),
      }));
    }
    if (!isEditing) {
      onRefresh?.();
    }
  };

  const handleDownloadCSV = () => {
    if ((!itemsList || itemsList.length === 0) && !(category === "contractors" && makingUpCosRow?.shouldShow)) return;
    const fyName = fyLabels[selectedYear] || `FY${selectedYear}`;
    const dateStr = new Date().toISOString().split("T")[0];

    if (category === "expenses") {
      // Export Delivery expenses and Non-delivery expenses sections
      const header = ["Category", ...(monthHeaders || []), "Total"];
      const buildSectionRows = (list, sectionName, isDeliverySec) => {
        const sysSummaryRows =
          isEditing && expenseCommissionViewModel
            ? (isDeliverySec
                ? expenseCommissionViewModel.delivery.editSystemSummaryRows
                : expenseCommissionViewModel.nonDelivery.editSystemSummaryRows)
            : [];
        const rows = [];
        list.forEach((item, idx) => {
          const itemKey = getOutgoingItemKey(item, idx);
          const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
          const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v, thousandsSeparator), 0);
          rows.push([
            item.name || "",
            ...monthHeaders.map((_, mIdx) => currentAllocs[mIdx] || `${currencySymbol}0`),
            formatGBP(liveTotal),
          ]);
          if (!isEditing && expandedRows.has(itemKey) && Array.isArray(item._subRows) && item._subRows.length > 0) {
            item._subRows.forEach((sub) => {
              rows.push([
                `  - ${sub.label}`,
                ...monthHeaders.map((_, mIdx) => formatGBP(sub.monthlyNums?.[mIdx] || 0)),
                formatGBP(sub.total || 0),
              ]);
            });
          }
        });
        sysSummaryRows.forEach((sr) => {
          rows.push([
            sr.label,
            ...monthHeaders.map((_, mIdx) => formatGBP(sr.monthlyNums?.[mIdx] || 0)),
            formatGBP(sr.total || 0),
          ]);
        });

        // Add section Total row
        const totalCols = monthHeaders.map((_, mIdx) => {
          const colSum =
            list.reduce((sum, item, idx) => {
              const itemKey = getOutgoingItemKey(item, idx);
              const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
              const val = isEditing ? (editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx]) : origAllocs[mIdx];
              return sum + parseMoney(val, thousandsSeparator);
            }, 0) + sysSummaryRows.reduce((s, sr) => s + (Number(sr.monthlyNums?.[mIdx]) || 0), 0);
          return formatGBP(colSum);
        });

        const sectionGrandTotal =
          list.reduce((sum, item, idx) => {
            const itemKey = getOutgoingItemKey(item, idx);
            const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
            const cur = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
            return sum + cur.reduce((rSum, v) => rSum + parseMoney(v, thousandsSeparator), 0);
          }, 0) + sysSummaryRows.reduce((s, sr) => s + (Number(sr.total) || 0), 0);

        return [
          [`--- ${sectionName} ---`, ...monthHeaders.map(() => ""), ""],
          ...rows,
          ["Total", ...totalCols, formatGBP(sectionGrandTotal)],
        ];
      };

      const delRows = buildSectionRows(deliveryExpenses, "Delivery expenses", true);
      const nonDelRows = buildSectionRows(nonDeliveryExpenses, "Non-delivery expenses", false);

      downloadCsv(`Pulse_${pageTitle}_${fyName}_${dateStr}.csv`, [
        header,
        ...delRows,
        ["", ...monthHeaders.map(() => ""), ""],
        ...nonDelRows,
      ]);
      return;
    }

    const isDividends = category === "dividends";
    const includeCategoryCol = category === "contractors" && Boolean(contractorGrouping?.hasCategories);
    const header = [
      pageTitle,
      ...(includeCategoryCol ? ["Category"] : []),
      ...(isDividends ? ["Delivery %"] : []),
      ...(monthHeaders || []),
      "Total",
    ];

    const exportList = category === "contractors" ? visibleItemsList : itemsList;
    const rowsData = exportList.map((item, idx) => {
      const itemKey = resolveItemKey(item, idx);
      const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
      const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
      const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v, thousandsSeparator), 0);
      const delPct = isDividends
        ? (editDeliveryPcts[itemKey] ?? optimisticDeliveryPcts[itemKey] ?? item.deliveryPct ?? "0%")
        : null;

      return [
        item.name || "",
        ...(includeCategoryCol ? [resolveContractorCategoryName(item) || "Uncategorised"] : []),
        ...(isDividends ? [delPct] : []),
        ...monthHeaders.map((_, mIdx) => currentAllocs[mIdx] || `${currencySymbol}0`),
        formatGBP(liveTotal),
      ];
    });

    // Total row for contractors
    if (category === "contractors") {
      const includeMakingUpCos = Boolean(makingUpCosRow?.shouldShow);
      if (includeMakingUpCos) {
        rowsData.push([
          `Making up CoS (Target: ${makingUpCosRow.targetPctLabel})`,
          ...(includeCategoryCol ? [""] : []),
          ...monthHeaders.map((_, mIdx) => formatGBP(makingUpCosRow.monthlyAmounts[mIdx] || 0)),
          formatGBP(makingUpCosRow.fyTotal),
        ]);
      }

      const totalCols = monthHeaders.map((_, mIdx) => {
        const colSum =
          exportList.reduce((sum, item, idx) => {
            const itemKey = resolveItemKey(item, idx);
            const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
            const val = isEditing ? (editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx]) : origAllocs[mIdx];
            return sum + parseMoney(val, thousandsSeparator);
          }, 0) + (includeMakingUpCos ? (makingUpCosRow.monthlyAmounts[mIdx] || 0) : 0);
        return formatGBP(colSum);
      });
      const grandTotal =
        exportList.reduce((sum, item, idx) => {
          const itemKey = resolveItemKey(item, idx);
          const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          const cur = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
          return sum + cur.reduce((rSum, v) => rSum + parseMoney(v, thousandsSeparator), 0);
        }, 0) + (includeMakingUpCos ? makingUpCosRow.fyTotal : 0);

      rowsData.push(["Total", ...(includeCategoryCol ? [""] : []), ...totalCols, formatGBP(grandTotal)]);
    }

    downloadCsv(`Pulse_${pageTitle}_${fyName}_${dateStr}.csv`, [header, ...rowsData]);
  };

  const contrW10Active = Boolean(
    data?.isDualDirectCostsV2 ??
      directCostsData?.isDualDirectCostsV2 ??
      data?.customisation?.wave10DirectCostsActive
  );
  const contrW10UseContr = (() => {
    const raw =
      data?.useDirectContractorCosts ??
      directCostsData?.useDirectContractorCosts ??
      data?.customisation?.useDirectContractorCosts;
    return raw === true || String(raw || "").trim().toLowerCase() === "yes";
  })();
  const isContractorsStackedEligible =
    category === "contractors" &&
    (contrW10Active
      ? Boolean(contrW10UseContr || Number(directCostsData?.jobContractorEntriesCount ?? 0) > 0)
      : !isPassThroughMode);
  const hasNamedMonthlyContractors = itemsList.length > 0 || Boolean(contractorGrouping?.hasCategories);
  const hasRealMonthlyContractors = hasMonthlyContractorsInOutgoings(outgoingsData) || Boolean(makingUpCosRow?.hasAnyActiveMakingUpCos);
  const hasMonthlyContractors = hasNamedMonthlyContractors || Boolean(makingUpCosRow?.hasAnyActiveMakingUpCos);
  const hasJobBasedContractors = Boolean(
    isContractorsStackedEligible &&
      Number(
        contrW10Active
          ? (directCostsData?.jobContractorEntriesCount ?? 0)
          : (directCostsData?.jobEntriesCount || 0)
      ) > 0
  );
  const waitingForInitialDirectCostsCheck = Boolean(
    isContractorsStackedEligible && !directCostsData && !directCostsError && loadingDirectCosts
  );
  const isWaitingForInitialDirectCostsCheck = Boolean(
    isContractorsStackedEligible && !hasMonthlyContractors && !directCostsData && loadingDirectCosts && !directCostsError
  );
  const showContractorsSwitcher = Boolean(
    isContractorsStackedEligible && (canManageContractors || (hasMonthlyContractors && hasJobBasedContractors))
  );
  useEffect(() => {
    if (!isContractorsStackedEligible || !dataReady || contractorsSubModeExplicitRef.current) return;
    if (waitingForInitialDirectCostsCheck) return;
    setContractorsSubMode(hasRealMonthlyContractors ? "monthly" : "jobs");
  }, [isContractorsStackedEligible, dataReady, waitingForInitialDirectCostsCheck, hasRealMonthlyContractors]);
  const effectiveContractorsSubMode = useMemo(() => {
    if (!isContractorsStackedEligible) return "monthly";
    if (!contractorsSubModeExplicit && dataReady && !waitingForInitialDirectCostsCheck) {
      return hasRealMonthlyContractors ? "monthly" : "jobs";
    }
    if (showContractorsSwitcher) return contractorsSubMode;
    if (hasJobBasedContractors && !hasMonthlyContractors) return "jobs";
    if (contractorsSubMode === "jobs" && waitingForInitialDirectCostsCheck) return "jobs";
    return "monthly";
  }, [
    isContractorsStackedEligible,
    contractorsSubModeExplicit,
    dataReady,
    waitingForInitialDirectCostsCheck,
    hasRealMonthlyContractors,
    showContractorsSwitcher,
    contractorsSubMode,
    hasJobBasedContractors,
    hasMonthlyContractors,
  ]);
  const showMonthlyContractorsSection =
    category !== "contractors" || !isContractorsStackedEligible || (hasMonthlyContractors && effectiveContractorsSubMode === "monthly");

  useEffect(() => {
    if (!isMobileMatrixSurface || !isMobileMatrix || !quickSumScopeRef.current) return;
    if (!Array.isArray(monthHeaders) || monthHeaders.length === 0) return;
    if (category === "contractors" && effectiveContractorsSubMode === "jobs") return;
    const colW = mobileCols.monthColW || 0;
    if (colW <= 0) return;
    const recArr = outgoingsData?.reconciledMonths?.[selectedYear] || [];
    const statuses = monthHeaders.map((_, idx) => (recArr[idx] ? "Actual" : "Forecast"));
    const targetIdx = findAutoScrollMonthIndex(monthHeaders, statuses);
    const applyScroll = () => {
      const targetLeft = targetIdx > 0 ? targetIdx * colW : 0;
      const wraps = quickSumScopeRef.current?.querySelectorAll('[data-portal-scroll-wrap="true"]') || [];
      wraps.forEach((el) => {
        el.scrollLeft = targetLeft;
      });
    };
    applyScroll();
    const rafId = typeof window !== "undefined" && typeof window.requestAnimationFrame === "function"
      ? window.requestAnimationFrame(applyScroll)
      : null;
    return () => {
      if (rafId !== null && typeof window !== "undefined" && typeof window.cancelAnimationFrame === "function") {
        window.cancelAnimationFrame(rafId);
      }
    };
  }, [isMobileMatrixSurface, isMobileMatrix, mobileCols.monthColW, clientId, category, selectedYear, effectiveContractorsSubMode, monthHeaders, outgoingsData?.reconciledMonths]);

  const availableContractorMonthsForModal = useMemo(() => {
    if (category !== "contractors" || !outgoingsData) return [];
    const monthYmsMap = outgoingsData?.monthYms || {};
    const sortedYears = Object.keys(monthYmsMap)
      .map((k) => Number(k))
      .filter((n) => Number.isInteger(n) && n >= 1)
      .sort((a, b) => a - b);
    const seen = new Set();
    const out = [];
    for (const yr of sortedYears) {
      const yms = Array.isArray(monthYmsMap[yr]) ? monthYmsMap[yr] : [];
      const hdrs = outgoingsData?.headers?.[yr] || (yr === selectedYear ? monthHeaders || [] : []);
      const recs = outgoingsData?.reconciledMonths?.[yr] || [];
      const fyLabel = outgoingsData?.fyLabels?.[yr] || "";
      yms.forEach((ym, idx) => {
        if (!ym || seen.has(ym)) return;
        seen.add(ym);
        out.push({
          periodYm: ym,
          ym,
          monthLabel: hdrs[idx] || ym,
          label: hdrs[idx] || ym,
          isReconciled: Boolean(recs[idx]),
          fyIndex: yr,
          fyLabel,
        });
      });
    }
    return out;
  }, [category, outgoingsData, selectedYear, monthHeaders]);

  const executePlacementWithMode = useCallback(
    async ({ contractor, periodYm, monthLabel, existingBlocks, bills, mode = "add", showLoadingToast = true }) => {
      if (isPlacingBill) return;
      setIsPlacingBill(true);
      try {
        const res = await executeMonthlyContractorBillPlacement({
          clientId,
          clientName,
          contractor,
          periodYm,
          existingBlocks,
          bills,
          mode,
          thousandsSeparator,
          appGlobals,
          triageCtx,
          isSysAdmin,
          showLoadingToast,
        });
        if (res?.success) {
          await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
          setVendorMismatchPrompt(null);
          setContractorReplacePrompt(null);
          const placedIds = new Set(bills.map((b) => b.id));
          setSelectedContractorBillKeys((prev) => {
            const next = new Set(prev);
            for (const id of placedIds) next.delete(id);
            return next;
          });
        }
        return res;
      } finally {
        setIsPlacingBill(false);
      }
    },
    [isPlacingBill, clientId, clientName, thousandsSeparator, appGlobals, triageCtx, isSysAdmin, onRefresh, onRefreshDirectCosts]
  );

  const checkPlaceholderAndExecutePlacement = useCallback(
    ({ contractor, periodYm, monthLabel, existingBlocks, bills }) => {
      let explicitAmount = null;
      const monthYmsMap = outgoingsData?.monthYms || {};
      for (const yrStr of Object.keys(monthYmsMap)) {
        const yms = Array.isArray(monthYmsMap[yrStr]) ? monthYmsMap[yrStr] : [];
        const idx = yms.indexOf(periodYm);
        if (idx >= 0) {
          const yrNum = Number(yrStr);
          const rawVal = contractor?.rawAllocations?.[yrNum]?.[idx] ?? contractor?.allocations?.[yrNum]?.[idx];
          if (rawVal !== undefined && rawVal !== null && rawVal !== "") {
            explicitAmount = rawVal;
          }
          break;
        }
      }
      const monthState = resolveEffectiveContractorMonthState(
        contractor,
        periodYm,
        monthLabel,
        thousandsSeparator,
        existingBlocks || [],
        explicitAmount
      );
      if (monthState.hasPlaceholder) {
        setContractorReplacePrompt({
          contractor,
          periodYm,
          monthLabel,
          existingBlocks: monthState.effectiveBlocks,
          bills,
          placeholderTotal: monthState.placeholderTotal,
        });
        return;
      }
      executePlacementWithMode({
        contractor,
        periodYm,
        monthLabel,
        existingBlocks: monthState.effectiveBlocks,
        bills,
        mode: "add",
      });
    },
    [outgoingsData?.monthYms, thousandsSeparator, executePlacementWithMode]
  );

  const initiateMonthlyCellPlacement = useCallback(
    (contractor, periodYm, monthLabel, existingBlocks, bills) => {
      if (!canManageContractors || !contractor || !periodYm || !Array.isArray(bills) || bills.length === 0) return;
      const mismatchedBills = checkVendorMismatchForPlacement(contractor.name, bills);
      if (mismatchedBills.length > 0) {
        setVendorMismatchPrompt({
          contractor,
          periodYm,
          monthLabel,
          existingBlocks: existingBlocks || [],
          bills,
          mismatchedBills,
        });
        return;
      }
      checkPlaceholderAndExecutePlacement({
        contractor,
        periodYm,
        monthLabel,
        existingBlocks: existingBlocks || [],
        bills,
      });
    },
    [canManageContractors, checkPlaceholderAndExecutePlacement]
  );

  const handleReturnContractorBillToInbox = useCallback(
    async ({ contractor, item: billBlock, periodYm, updatedBlocks }) => {
      if (!contractor?.outgoingItemUuid || !periodYm) {
        throw new Error("Missing contractor period details.");
      }
      const res = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: contractor.name,
          outgoingItemUuid: contractor.outgoingItemUuid,
          periodYm,
          blocks: updatedBlocks,
        }),
      });
      const json = await res.json().catch(() => ({}));
      if (!res.ok || !json?.success) {
        throw new Error(json?.error || "Failed to return bill to unassigned.");
      }
      if (billBlock?.appId) {
        appGlobals?.removeAssignedAppId?.(billBlock.appId, clientName);
      }
      appGlobals?.invalidateCachedClientData?.(clientId);
      if (triageCtx?.outgoingsPullPendingRef) {
        triageCtx.outgoingsPullPendingRef.current = { clientId, clientName };
      }
      toast.success("Returned bill to unassigned inbox", { duration: 2400 });
      await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
    },
    [clientId, clientName, appGlobals, triageCtx, onRefresh, onRefreshDirectCosts]
  );

  const handleMoveContractorBillMonth = useCallback(
    async ({ contractor, item: billBlock, fromPeriodYm, toPeriodYm, remainingBlocks }) => {
      if (!contractor?.outgoingItemUuid || !fromPeriodYm || !toPeriodYm || !billBlock) {
        throw new Error("Missing target month details.");
      }
      const ymIdx = (outgoingsData?.monthYms?.[selectedYear] || []).findIndex((ym) => ym === toPeriodYm);
      const itemKey = getOutgoingItemKey(contractor);
      const destExisting =
        ymIdx >= 0
          ? optimisticBlocks[selectedYear]?.[itemKey]?.[ymIdx] ?? contractor.monthlyBlocks?.[selectedYear]?.[ymIdx] ?? []
          : [];
      const destBlocks = [...(Array.isArray(destExisting) ? destExisting : []), billBlock];

      const resDest = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: contractor.name,
          outgoingItemUuid: contractor.outgoingItemUuid,
          periodYm: toPeriodYm,
          blocks: destBlocks,
        }),
      });
      const destJson = await resDest.json().catch(() => ({}));
      if (!resDest.ok || !destJson?.success) {
        throw new Error(destJson?.error || "Failed to add bill to target month.");
      }

      const resSrc = await fetch("/api/portal/update-outgoing-note", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          contractorName: contractor.name,
          outgoingItemUuid: contractor.outgoingItemUuid,
          periodYm: fromPeriodYm,
          blocks: remainingBlocks,
        }),
      });
      const srcJson = await resSrc.json().catch(() => ({}));
      if (!resSrc.ok || !srcJson?.success) {
        throw new Error(srcJson?.error || "Added bill to target month, but failed removing from source month.");
      }

      toast.success("Moved bill to target month", { duration: 2400 });
      await Promise.all([onRefresh?.(), onRefreshDirectCosts?.()]);
    },
    [outgoingsData, selectedYear, optimisticBlocks, clientId, clientName, onRefresh, onRefreshDirectCosts]
  );

  const trayDetailItem = useMemo(() => {
    if (!trayDetailItemId) return null;
    return unassignedContractorBills.find((b) => b.id === trayDetailItemId) || null;
  }, [trayDetailItemId, unassignedContractorBills]);

  const directCostsJobsById = useMemo(() => directCostsData?.jobsById || {}, [directCostsData?.jobsById]);

  const allDirectCostsById = useMemo(() => {
    const map = new Map();
    for (const it of directCostsData?.items || []) {
      if (it?.id) map.set(it.id, it);
    }
    for (const it of unassignedContractorBills) {
      if (it?.id) map.set(it.id, it);
    }
    return map;
  }, [directCostsData?.items, unassignedContractorBills]);

  useEffect(() => {
    setActiveCell(null);
    inlineContractorEditRef.current = null;
    setInlineContractorEdit(null);
    setCopiedCell(null);
    setDragRange(null);
    setFocusedEditCell(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditUndoStack([]);
    setEditRedoStack([]);
    dismissToast("portal-outgoings-grid-notice");
  }, [clientId, category, selectedYear, effectiveContractorsSubMode]);

  const onGridActivatedRef = useRef(onGridActivated);
  onGridActivatedRef.current = onGridActivated;

  useEffect(() => {
    if (!embedded || externalClearFocusTick <= 0) return;
    setActiveCell(null);
    setCopiedCell(null);
    setDragRange(null);
  }, [embedded, externalClearFocusTick]);

  useEffect(() => {
    if (embedded && (activeCell || inlineContractorEdit)) {
      onGridActivatedRef.current?.();
    }
  }, [embedded, activeCell, inlineContractorEdit]);

  // Unified keyboard navigation, direct-type editing, copy/paste, and undo/redo (default view)
  useEffect(() => {
    if (isEditing || (category === "contractors" && effectiveContractorsSubMode === "jobs")) return undefined;

    const hasOpenDialog = () =>
      Boolean(
        contractorModalConfig ||
        showAddContractorModal ||
        showCategoriesModal ||
        showAddExpenseModal ||
        editingContractor ||
        inlineContractorEdit ||
        (typeof document !== "undefined" && document.querySelector('[role="dialog"]'))
      );

    const isTypingInFormControl = () => {
      const el = /** @type {HTMLElement | null} */ (typeof document !== "undefined" ? document.activeElement : null);
      if (!el) return false;
      const tag = el.tagName;
      return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || el.isContentEditable;
    };

    const handleKeyDown = (e) => {
      if (hasOpenDialog() || isTypingInFormControl()) return;

      if (e.key === "Escape") {
        if (activePopover?.isOpen) {
          setActivePopover(null);
          return;
        }
        if (copiedCell) {
          setCopiedCell(null);
          return;
        }
        if (activeCell) {
          setActiveCell(null);
        }
        return;
      }

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (isReadOnly || (embedded && !isGridFocused && !activeCell)) return;
        e.preventDefault();
        handleDirectUndo();
        return;
      }

      if (
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")
      ) {
        if (isReadOnly || (embedded && !isGridFocused && !activeCell)) return;
        e.preventDefault();
        handleDirectRedo();
        return;
      }

      if (!activeCell) return;

      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c") {
        const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
        if (!selection) {
          handleCopyActiveCell(activeCell, true);
        }
        return;
      }

      if (activePopover?.isOpen) return;

      const curRowIdx = itemOrderMap.get(activeCell.itemKey);
      if (curRowIdx !== undefined && colCount > 0) {
        let navDir = null;
        if (e.key === "Tab") navDir = e.shiftKey ? "left" : "right";
        else if (e.key === "ArrowRight") navDir = "right";
        else if (e.key === "ArrowLeft") navDir = "left";
        else if (e.key === "ArrowDown") navDir = "down";
        else if (e.key === "ArrowUp") navDir = "up";

        if (navDir) {
          const nextCoord = findNextGridCoordinate({
            row: curRowIdx,
            col: activeCell.colIdx,
            rowCount: orderedVisibleItems.length,
            colCount,
            dir: navDir,
            wrapHorizontal: e.key === "Tab",
            isEditable: () => true,
          });
          if (nextCoord) {
            e.preventDefault();
            const nextItem = orderedVisibleItems[nextCoord.row];
            setActiveCell({
              itemKey: resolveItemKey(nextItem, nextCoord.row),
              colIdx: nextCoord.col,
            });
            scrollGridCellIntoView('[data-portal-outgoings-active="true"]');
          }
          return;
        }
      }

      if (isReadOnly || curRowIdx === undefined) return;
      const item = orderedVisibleItems[curRowIdx];
      if (!item) return;

      if (e.key === "Enter" || e.key === "F2") {
        if (isCellLockedAt(item, activeCell.itemKey, activeCell.colIdx)) {
          if (category === "contractors" && e.key === "Enter") {
            e.preventDefault();
            toggleRowExpand(activeCell.itemKey);
          }
          return;
        }
        e.preventDefault();
        startInlineCellEdit(item, activeCell.itemKey, activeCell.colIdx, {
          quickEntry: e.key === "Enter",
          selectAllOnOpen: e.key === "Enter",
          caretAtEnd: e.key === "F2",
        });
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (isCellLockedAt(item, activeCell.itemKey, activeCell.colIdx)) {
          showGridNotice("This entry is locked and cannot be cleared.");
          return;
        }
        const isPct = hasDeliveryPctCol && activeCell.colIdx === 0;
        applyDirectChangesRef.current?.([{
          item,
          itemKey: activeCell.itemKey,
          colIdx: activeCell.colIdx,
          nextValue: isPct ? "0%" : "0",
        }]);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        const isPct = hasDeliveryPctCol && activeCell.colIdx === 0;
        const canStartDirect = isPct
          ? /^[0-9.%]$/.test(e.key)
          : (
            /^[0-9.]$/.test(e.key) ||
            e.key === currencySymbol ||
            (category !== "contractors" && e.key === "-") ||
            (canEnterFormula && category !== "contractors" && e.key === "=")
          );
        if (canStartDirect) {
          if (isCellLockedAt(item, activeCell.itemKey, activeCell.colIdx)) {
            showGridNotice("This entry is locked.");
            return;
          }
          e.preventDefault();
          startInlineCellEdit(item, activeCell.itemKey, activeCell.colIdx, {
            initialText: e.key === currencySymbol ? "" : e.key,
            quickEntry: true,
            selectAllOnOpen: false,
            caretAtEnd: true,
          });
        }
      }
    };

    const handleCopyEvent = (e) => {
      if (hasOpenDialog() || isTypingInFormControl() || !activeCell) return;
      const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (selection) return;

      const rIdx = itemOrderMap.get(activeCell.itemKey);
      const item = rIdx !== undefined ? orderedVisibleItems[rIdx] : null;
      if (!item) return;

      const isPct = hasDeliveryPctCol && activeCell.colIdx === 0;
      const rawVal = getCurrentCellDisplayValue(item, activeCell.itemKey, activeCell.colIdx);
      const copyStr = isPct
        ? String(rawVal || "0%")
        : (canEnterFormula && String(rawVal ?? "").trim().startsWith("="))
          ? String(rawVal).trim()
          : formatGBP(parseMoney(rawVal, thousandsSeparator));

      if (e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData("text/plain", copyStr);
      }
      internalClipboardRef.current = { value: copyStr, isDeliveryPct: isPct, syncedToSystem: true };
      setCopiedCell({
        itemKey: activeCell.itemKey,
        colIdx: activeCell.colIdx,
        value: copyStr,
        isDeliveryPct: isPct,
      });
    };

    const handlePasteEvent = (e) => {
      if (hasOpenDialog() || isTypingInFormControl() || !activeCell || isReadOnly) return;
      e.preventDefault();
      const clipText = e.clipboardData?.getData("text/plain") ?? "";
      applyPasteToActiveCell(clipText);
    };

    window.addEventListener("keydown", handleKeyDown);
    window.addEventListener("copy", handleCopyEvent);
    window.addEventListener("paste", handlePasteEvent);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
      window.removeEventListener("copy", handleCopyEvent);
      window.removeEventListener("paste", handlePasteEvent);
    };
  }, [
    isEditing,
    category,
    effectiveContractorsSubMode,
    contractorModalConfig,
    showAddContractorModal,
    showCategoriesModal,
    showAddExpenseModal,
    editingContractor,
    inlineContractorEdit,
    activePopover?.isOpen,
    copiedCell,
    activeCell,
    isReadOnly,
    embedded,
    isGridFocused,
    handleDirectUndo,
    handleDirectRedo,
    handleCopyActiveCell,
    itemOrderMap,
    colCount,
    orderedVisibleItems,
    resolveItemKey,
    isCellLockedAt,
    startInlineCellEdit,
    showGridNotice,
    hasDeliveryPctCol,
    currencySymbol,
    canEnterFormula,
    getCurrentCellDisplayValue,
    formatGBP,
    thousandsSeparator,
    applyPasteToActiveCell,
  ]);

  useEffect(() => {
    if (disableUrlSync || !dataReady || urlHydratedKey !== hydrateKey) return;
    if (category === "contractors") {
      if (effectiveContractorsSubMode === "jobs") {
        // PortalDirectCostsView owns the jobs URL parameters when mounted
        return;
      }
      if (contractorsSubMode === "jobs" && waitingForInitialDirectCostsCheck) {
        return;
      }
      syncPortalViewParams("contractors", {
        fy: hasMonthlyContractors ? formatFyParam(fyLabels?.[selectedYear] || "") : "",
      });
      return;
    }
    syncPortalViewParams(category, {
      fy: formatFyParam(fyLabels?.[selectedYear] || ""),
    });
  }, [
    disableUrlSync,
    dataReady,
    urlHydratedKey,
    hydrateKey,
    category,
    fyLabels,
    selectedYear,
    effectiveContractorsSubMode,
    contractorsSubMode,
    waitingForInitialDirectCostsCheck,
    hasMonthlyContractors,
  ]);

  const vatRate = Number(data?.vatRate ?? data?.clientInfo?.vatRate ?? 0.2);

  const expensesKpis = useMemo(() => {
    if (!showKpis) return null;
    if (!outgoingsData || category !== "expenses") return null;
    return computeExpensesOverheadsKpis({
      expenses: itemsList,
      allExpenses: outgoingsData?.expenses || [],
      commissionsMeta: outgoingsData?.commissionsMeta || null,
      monthYms: outgoingsData?.monthYms || {},
      headers: outgoingsData?.headers || {},
      reconciledMonths: outgoingsData?.reconciledMonths || {},
      selectedYear,
      fyLabel: fyLabels?.[selectedYear] || `FY${selectedYear}`,
      vatRate,
      thousandsSeparator,
      getItemAllocations: (item, yr, idx) => {
        const itemKey = getOutgoingItemKey(item, idx);
        if (isEditing && yr === selectedYear && editValues[itemKey]) {
          return editValues[itemKey];
        }
        return optimisticAllocs[yr]?.[itemKey] || item.allocations?.[yr] || item.monthlyAllocations || [];
      },
    });
  }, [
    outgoingsData,
    category,
    itemsList,
    selectedYear,
    fyLabels,
    vatRate,
    thousandsSeparator,
    isEditing,
    editValues,
    optimisticAllocs,
    showKpis,
  ]);

  const monthlyKpis = useMemo(() => {
    if (!showKpis) return null;
    if (!outgoingsData || category !== "contractors" || !hasNamedMonthlyContractors) return null;
    return computeMonthlyContractorsKpis({
      contractors: itemsList,
      monthYms: outgoingsData?.monthYms || {},
      headers: outgoingsData?.headers || {},
      reconciledMonths: outgoingsData?.reconciledMonths || {},
      selectedYear,
      fyLabel: fyLabels?.[selectedYear] || `FY${selectedYear}`,
      vatRate,
      thousandsSeparator,
      getItemAllocations: (item, yr, idx) => {
        const itemKey = getOutgoingItemKey(item, idx);
        if (isEditing && yr === selectedYear && editValues[itemKey]) {
          return editValues[itemKey];
        }
        return optimisticAllocs[yr]?.[itemKey] || item.allocations?.[yr] || item.monthlyAllocations || [];
      },
      getItemBlocks: (item, yr, idx, mIdx) => {
        const itemKey = getOutgoingItemKey(item, idx);
        return optimisticBlocks[yr]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[yr]?.[mIdx];
      },
    });
  }, [
    outgoingsData,
    category,
    hasNamedMonthlyContractors,
    itemsList,
    selectedYear,
    fyLabels,
    vatRate,
    thousandsSeparator,
    isEditing,
    editValues,
    optimisticAllocs,
    optimisticBlocks,
    showKpis,
  ]);

  const toggleCategoryCollapse = useCallback((catKey) => {
    setCollapsedCategories((prev) => {
      const next = new Set(prev);
      if (next.has(catKey)) next.delete(catKey);
      else next.add(catKey);
      return next;
    });
  }, []);

  const allContractorCategoryKeys = useMemo(
    () => (visibleContractorGroups || contractorGrouping?.groups || []).map((g) => g.key),
    [visibleContractorGroups, contractorGrouping]
  );

  const allCategoriesCollapsed = useMemo(
    () => allContractorCategoryKeys.length > 0 && allContractorCategoryKeys.every((k) => collapsedCategories.has(k)),
    [allContractorCategoryKeys, collapsedCategories]
  );

  const toggleAllCategories = useCallback(() => {
    if (allContractorCategoryKeys.length === 0) return;
    setCollapsedCategories((prev) => {
      const allNow = allContractorCategoryKeys.every((k) => prev.has(k));
      return allNow ? new Set() : new Set(allContractorCategoryKeys);
    });
  }, [allContractorCategoryKeys]);

  const canDragContractors = Boolean(
    category === "contractors" && !isReadOnly && !isEditing
  );

  const flashMovedIndicator = useCallback((movedId) => {
    if (!movedId) return;
    setRecentlyMovedId(movedId);
    if (recentlyMovedTimerRef.current) clearTimeout(recentlyMovedTimerRef.current);
    recentlyMovedTimerRef.current = window.setTimeout(() => {
      setRecentlyMovedId(null);
      recentlyMovedTimerRef.current = null;
    }, 800);
  }, []);

  const triggerOrderSavedToast = useCallback(() => {
    reorderOutcomeRef.current = "saved";
    toast.success("Order saved", { id: "portal-contractor-reorder", duration: 2500 });
  }, []);

  const handleReorderCategoryDrag = useCallback(
    (draggedCategoryUuid, targetCategoryUuid, position) => {
      if (!draggedCategoryUuid || !targetCategoryUuid || draggedCategoryUuid === targetCategoryUuid) return;
      const curState = optimisticOrderRef.current || {
        contractors: outgoingsData?.contractors || [],
        categories: outgoingsData?.contractorCategories || [],
      };
      const next = applyOptimisticCategoryReorder(curState.contractors, curState.categories, {
        draggedCategoryUuid,
        targetCategoryUuid,
        position,
      });
      if (!next.changed) return;

      const nextState = { contractors: next.contractors, categories: next.categories };
      optimisticOrderRef.current = nextState;
      setOptimisticOrder(nextState);
      flashMovedIndicator(draggedCategoryUuid);
      reorderOutcomeRef.current = "none";

      pendingReorderCountRef.current += 1;
      setPendingReorderCount(pendingReorderCountRef.current);

      const orderedCategoryUuids = next.orderedCategoryUuids;
      reorderQueueRef.current = reorderQueueRef.current
        .then(async () => {
          const res = await fetch("/api/portal/contractor-categories", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId,
              clientName,
              action: "reorder",
              orderedCategoryUuids,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.success) {
            throw new Error(data?.error || "Failed to reorder categories.");
          }
        })
        .then(async () => {
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            triggerOrderSavedToast();
            await onRefresh?.();
          }
        })
        .catch(async (err) => {
          const msg = err?.message || "Failed to reorder categories.";
          reorderOutcomeRef.current = "error";
          toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-contractor-reorder" });
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            optimisticOrderRef.current = null;
            setOptimisticOrder(null);
            await onRefresh?.();
          }
        });
    },
    [outgoingsData?.contractors, outgoingsData?.contractorCategories, clientId, clientName, isSysAdmin, onRefresh, flashMovedIndicator, triggerOrderSavedToast]
  );

  const handleReorderContractorDrag = useCallback(
    ({
      contractorUuid,
      targetCategoryName = "",
      beforeContractorUuid = "",
      afterContractorUuid = "",
      insertPosition = "end",
      expandCategoryKey = "",
    }) => {
      if (!contractorUuid) return;
      const curState = optimisticOrderRef.current || {
        contractors: outgoingsData?.contractors || [],
        categories: outgoingsData?.contractorCategories || [],
      };
      const next = applyOptimisticContractorReorder(curState.contractors, curState.categories, {
        contractorUuid,
        targetCategoryName,
        beforeContractorUuid,
        afterContractorUuid,
        insertPosition,
      });
      if (!next.changed) return;

      const nextState = { contractors: next.contractors, categories: next.categories };
      optimisticOrderRef.current = nextState;
      setOptimisticOrder(nextState);
      if (expandCategoryKey) {
        setCollapsedCategories((prev) => {
          if (!prev.has(expandCategoryKey)) return prev;
          const n = new Set(prev);
          n.delete(expandCategoryKey);
          return n;
        });
      }
      flashMovedIndicator(contractorUuid);
      reorderOutcomeRef.current = "none";

      pendingReorderCountRef.current += 1;
      setPendingReorderCount(pendingReorderCountRef.current);

      reorderQueueRef.current = reorderQueueRef.current
        .then(async () => {
          const res = await fetch("/api/portal/contractor-categories", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              clientId,
              clientName,
              action: "reorder_contractor",
              contractorUuid,
              targetCategoryName,
              beforeContractorUuid,
              afterContractorUuid,
              insertPosition,
            }),
          });
          const data = await res.json().catch(() => ({}));
          if (!res.ok || !data?.success) {
            throw new Error(data?.error || "Failed to reorder contractor.");
          }
        })
        .then(async () => {
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            triggerOrderSavedToast();
            await onRefresh?.();
          }
        })
        .catch(async (err) => {
          const msg = err?.message || "Failed to reorder contractor.";
          reorderOutcomeRef.current = "error";
          toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-contractor-reorder" });
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            optimisticOrderRef.current = null;
            setOptimisticOrder(null);
            await onRefresh?.();
          }
        });
    },
    [outgoingsData?.contractors, outgoingsData?.contractorCategories, clientId, clientName, isSysAdmin, onRefresh, flashMovedIndicator, triggerOrderSavedToast]
  );

  if (category === "dividends" && outgoingsData?.dividends === null) {
    return null;
  }

  if (error && !outgoingsData) {
    return <PortalErrorCard title={`Unable to load ${pageTitle.toLowerCase()} data`} error={error} onRetry={onRefresh} />;
  }

  if (!outgoingsData) {
    return <PortalTableSkeleton title={pageTitle} columns={7} embedded={embedded || surface === "pma"} />;
  }

  const renderTableSection = (tableItems, topLeftLabel = "", showTotalRow = false, showDeliveryPct = false) =>
    renderOutgoingsTableSection(outgoingsRenderCtx, tableItems, topLeftLabel, showTotalRow, showDeliveryPct);

  const renderContractorsSwitcher = () => (
    <div
      style={{
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        flexWrap: "wrap",
        gap: "10px",
        width: "100%",
      }}
    >
      <div
        className="portal-contractors-switcher"
        role="tablist"
        aria-label="Contractors view"
        style={{
          display: "inline-flex",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "4px",
          background: "#f1f5f9",
          border: "1px solid #cbd5e1",
          borderRadius: "9px",
          padding: "4px",
        }}
      >
        {[
          { id: "monthly", label: "Monthly contractors" },
          { id: "jobs", label: "Job-based contractors" },
        ].map((opt) => {
          const active = effectiveContractorsSubMode === opt.id;
          return (
            <button
              key={opt.id}
              type="button"
              role="tab"
              aria-selected={active}
              onClick={() => {
                if (opt.id === "jobs" && isEditing) {
                  handleCancelEdit();
                }
                contractorsSubModeExplicitRef.current = true;
                setContractorsSubModeExplicit(true);
                setContractorsSubMode(opt.id);
              }}
              style={{
                border: "none",
                borderRadius: "6px",
                padding: "7px 16px",
                fontSize: "14px",
                lineHeight: 1.25,
                fontWeight: active ? 700 : 600,
                color: active ? "#ffffff" : "#475569",
                background: active ? "#0047AB" : "transparent",
                cursor: "pointer",
                boxShadow: active ? "0 1px 2px rgba(0, 71, 171, 0.18)" : "none",
                whiteSpace: "nowrap",
                fontFamily: "inherit",
              }}
            >
              {opt.label}
            </button>
          );
        })}
      </div>

      {canManageContractors && unassignedContractorBills.length > 0 && (
        <UnassignedAssignButton
          domain="contractors"
          count={unassignedContractorBills.length}
          netTotal={unassignedContractorBillsNetTotal}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onClick={() => {
            setUnassignedContractorModalTab("unassigned");
            setUnassignedContractorModalOpen(true);
          }}
        />
      )}
      {canManageContractors && unassignedContractorBills.length === 0 && ignoredContractorBills.length > 0 && (
        <span className="contractors-ignored-pill-desktop" style={{ display: "inline-flex" }}>
          <button
            type="button"
            onClick={() => {
              setUnassignedContractorModalTab("ignored");
              setUnassignedContractorModalOpen(true);
            }}
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
              padding: "5px 11px",
              borderRadius: "999px",
              border: "1px solid #cbd5e1",
              background: "#f8fafc",
              color: "#475569",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {`Ignored (${ignoredContractorBills.length})`}
          </button>
        </span>
      )}
    </div>
  );

  const renderDirectCostsSwitcherSlot = () =>
    showContractorsSwitcher
      ? renderContractorsSwitcher()
      : canManageContractors && unassignedContractorBills.length > 0
        ? (
          <div style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
            <UnassignedAssignButton
              domain="contractors"
              count={unassignedContractorBills.length}
              netTotal={unassignedContractorBillsNetTotal}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              onClick={() => {
                setUnassignedContractorModalTab("unassigned");
                setUnassignedContractorModalOpen(true);
              }}
            />
          </div>
        )
        : canManageContractors && ignoredContractorBills.length > 0
          ? (
            <div style={{ display: "flex", justifyContent: "flex-end", width: "100%" }}>
              <button
                type="button"
                onClick={() => {
                  setUnassignedContractorModalTab("ignored");
                  setUnassignedContractorModalOpen(true);
                }}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "5px 11px",
                  borderRadius: "999px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#475569",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {`Ignored (${ignoredContractorBills.length})`}
              </button>
            </div>
          )
          : null;

  const renderFySelector = () => (
    <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
      <button
        type="button"
        onClick={() => {
          setSelectedYear((prev) => Math.max(1, prev - 1));
          setIsEditing(false);
          setActiveCell(null);
          setCopiedCell(null);
          setDragRange(null);
          inlineContractorEditRef.current = null;
          setInlineContractorEdit(null);
        }}
        disabled={selectedYear <= 1}
        aria-label="Previous year"
        title="Previous year"
        style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear > 1 ? "#0047AB" : "#94a3b8", cursor: selectedYear > 1 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
      </button>
      <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
        {fyLabels[selectedYear]}
      </span>
      <button
        type="button"
        onClick={() => {
          setSelectedYear((prev) => Math.min(maxOutgoingsYear, prev + 1));
          setIsEditing(false);
          setActiveCell(null);
          setCopiedCell(null);
          setDragRange(null);
          inlineContractorEditRef.current = null;
          setInlineContractorEdit(null);
        }}
        disabled={selectedYear >= maxOutgoingsYear}
        aria-label="Next year"
        title="Next year"
        style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear < maxOutgoingsYear ? "#0047AB" : "#94a3b8", cursor: selectedYear < maxOutgoingsYear ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
      >
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
      </button>
    </div>
  );

  const renderShowUnusedPill = () => {
    if (!((category === "contractors" || category === "expenses") && unusedMasterItems.length > 0)) {
      return null;
    }
    return (
      <button
        type="button"
        onClick={() => setShowUnusedItems((prev) => !prev)}
        style={{
          background: showUnusedItems ? "#eff6ff" : "#ffffff",
          border: `1px solid ${showUnusedItems ? "#93c5fd" : "#cbd5e1"}`,
          color: showUnusedItems ? "#1d4ed8" : "#475569",
          borderRadius: "999px",
          padding: "4px 11px",
          fontSize: "var(--pma-text-sm, 12px)",
          fontWeight: 600,
          cursor: "pointer",
          whiteSpace: "nowrap",
        }}
      >
        {showUnusedItems
          ? `Hide unused (${unusedMasterItems.length})`
          : `Show unused (${unusedMasterItems.length})`}
      </button>
    );
  };

  const renderAddContractorButton = () => (
    <button
      type="button"
      onClick={() => {
        setAddContractorDefaultCategory("");
        setShowAddContractorModal(true);
      }}
      style={{
        display: "flex",
        alignItems: "center",
        gap: "6px",
        background: "#ffffff",
        border: "1px solid #0047AB",
        color: "#0047AB",
        padding: "5px 12px",
        borderRadius: "6px",
        fontSize: "var(--pma-text-sm, 12.5px)",
        fontWeight: 600,
        cursor: "pointer",
        boxShadow: "0 1px 2px rgba(0, 71, 171, 0.08)",
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ fontSize: "var(--pma-text-lg, 15px)", lineHeight: "1", fontWeight: 700 }}>+</span>
      <span>Add new contractor</span>
    </button>
  );
  const outgoingsRenderCtx = {
    activeCell,
    activeFyStartYm,
    activePopover,
    addContractorDefaultCategory,
    addContractorSeed,
    allCategoriesCollapsed,
    allDirectCostsById,
    availableContractorMonthsForModal,
    budgetError,
    budgetExpensesData,
    budgetLoading,
    buildCellNoteKey,
    buildExpenseCellCommissionBreakdown,
    buildRowNoteKey,
    bulkCopySaving,
    canDragContractors,
    canManageContractors,
    canManageExpenses,
    canManageMakingUpCos,
    canSelfManageAccounting,
    category,
    checkPlaceholderAndExecutePlacement,
    clientId,
    clientName,
    colCount,
    collapsedCategories,
    commitInlineCellEditRef,
    committedByKeyRef,
    contractorGrouping,
    contractorModalConfig,
    contractorReplacePrompt,
    contractorRowDrag,
    contractorRowDragRef,
    controlledSelectedYear,
    copiedCell,
    copyModalState,
    currencySymbol,
    deliveryExpenses,
    directCostsData,
    directCostsError,
    directCostsJobsById,
    dragArmedKeyRef,
    dragRange,
    editDeliveryPcts,
    editRedoStack,
    editUndoStack,
    editValues,
    editingContractor,
    editingExpenseCategory,
    effectiveContractorsSubMode,
    effectiveExpensesPayload,
    embedded,
    executeBudgetCopyWithNewCategories,
    executeBulkCopyBatch,
    executePlacementWithMode,
    expandedRows,
    expenseCommissionViewModel,
    expensesKpis,
    extraMobileManageItems,
    focusedEditCell,
    formatGBP,
    formulaOverridePrompt,
    fyLabels,
    getCurrentCellDisplayValue,
    getEntitySummary,
    handleBatchEditPaste,
    handleBatchEditRedo,
    handleBatchEditUndo,
    handleCancelEdit,
    handleCellChange,
    handleContractorCreated,
    handleDeliveryPctChange,
    handleDirectRedo,
    handleDirectUndo,
    handleDownloadCSV,
    handleDragFillMouseDown,
    handleExpenseCreated,
    handleMoveContractorBillMonth,
    handleReorderCategoryDrag,
    handleReorderContractorDrag,
    handleReturnContractorBillToInbox,
    handleSaveData,
    handleSetPortalFyVisibility,
    hasDeliveryPctCol,
    hasJobBasedContractors,
    ignoredContractorBills,
    importSpreadsheetOpen,
    initiateMonthlyCellPlacement,
    inlineContractorEdit,
    inlineContractorEditRef,
    inlineContractorValue,
    inlineContractorValueRef,
    inlineEditCancelledRef,
    isAdmin,
    isContractorsStackedEligible,
    isEditing,
    isLoading,
    isMobileMatrixSurface,
    isModalOverlay,
    isPlacingBill,
    isReadOnly,
    isSaving,
    isStandaloneMobileSurface,
    isSysAdmin,
    isWaitingForInitialDirectCostsCheck,
    itemOrderMap,
    itemsList,
    jobAssignModalState,
    jobCsvExportRef,
    loadBudgetExpensesForCopy,
    loadPmaExpenses,
    loadingDirectCosts,
    makingUpCosRow,
    maxOutgoingsYear,
    mobileCols,
    mobileManageOpen,
    monthHeaders,
    monthlyKpis,
    nonDeliveryExpenses,
    onNavigateToJob,
    onRefresh,
    onRefreshDirectCosts,
    onToggleCollapse,
    openAllNotes,
    openCopyModalWithOverrides,
    openNotes,
    optimisticAllocs,
    optimisticBlocks,
    optimisticDeliveryPcts,
    optimisticFyVis,
    orderedVisibleItems,
    outgoingsData,
    pageTitle,
    pendingDirectSavesCount,
    phasedExpenseItemKeySet,
    pmaHeaderActionsEl,
    portalRelevanceInfo,
    prevYearActiveCandidates,
    quickSumScopeRef,
    recentlyMovedId,
    redoStack,
    renderAddContractorButton,
    renderContractorsSwitcher,
    renderDirectCostsSwitcherSlot,
    renderFySelector,
    renderShowUnusedPill,
    resolveItemKey,
    rowEntityType,
    sectionTitle,
    selectedContractorBills,
    selectedYear,
    setActiveCell,
    setActivePopover,
    setAddContractorDefaultCategory,
    setAddContractorSeed,
    setContractorModalConfig,
    setContractorReplacePrompt,
    setContractorRowDrag,
    setCopiedCell,
    setCopyModalState,
    setDragRange,
    setEditingContractor,
    setEditingExpenseCategory,
    setFocusedEditCell,
    setFormulaOverridePrompt,
    setImportSpreadsheetOpen,
    setInlineContractorEdit,
    setInlineContractorValue,
    setIsEditing,
    setJobAssignModalState,
    setLocalContractorUpdates,
    setMobileManageOpen,
    setOptimisticAllocs,
    setOptimisticBlocks,
    setSelectedContractorBillKeys,
    setSelectedYear,
    setShowAddContractorModal,
    setShowAddExpenseModal,
    setShowCategoriesModal,
    setShowUnusedItems,
    setTrayDetailItemId,
    setUnassignedContractorModalOpen,
    setUnassignedContractorModalTab,
    setVendorMismatchPrompt,
    shouldRenderQuickSumBar,
    showAddContractorModal,
    showAddExpenseModal,
    hasCash,
    showCategoriesModal,
    showContractorsSwitcher,
    showKpis,
    showMonthlyContractorsSection,
    showQuickSumBar,
    showUnusedItems,
    startInlineCellEdit,
    surface,
    thousandsSeparator,
    toggleAllCategories,
    toggleCategoryCollapse,
    toggleRowExpand,
    togglingVisKey,
    trayDetailItem,
    unassignedContractorBills,
    unassignedContractorModalOpen,
    unassignedContractorModalTab,
    undoStack,
    unusedMasterItems,
    user,
    vendorMismatchPrompt,
    visibleContractorGroups,
    visibleItemsList,
    waitingForInitialDirectCostsCheck,
    renderTableSection,
  };
  return <OutgoingsSurfaceAndModals ctx={outgoingsRenderCtx} />;
}

const inlineInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "2px 4px",
  borderRadius: "4px",
  border: "1px solid #94a3b8",
  fontSize: "var(--pma-text-xs, 11px)",
  textAlign: "right",
  background: "#ffffff",
  color: "#0f172a",
};
