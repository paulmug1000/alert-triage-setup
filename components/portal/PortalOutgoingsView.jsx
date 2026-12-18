import React, { useState, useEffect, useMemo, useRef, useCallback } from "react";
import Spinner from "../Spinner";
import { PortalTableSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import { formatMoney, parseMoney, buildExpenseCategoryDeepDiveData } from "../../services/deepDiveHelper";
import { downloadCsv, isPlaceholderExpense, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { computeMonthlyContractorsKpis, computePortalMakingUpCosRow } from "../../utils/portalDirectCostsHelpers";
import { computeExpensesOverheadsKpis } from "../../utils/portalKeyDataKpis";
import {
  groupContractorsWithCategories,
  computeCategoryMonthlySubtotals,
  isContractorCategoryHeader,
  resolveContractorCategoryName,
  applyOptimisticCategoryReorder,
  applyOptimisticContractorReorder,
} from "../../utils/contractorCategoriesHelpers";
import AddContractorModal from "./AddContractorModal";
import AddExpenseModal from "./AddExpenseModal";
import ContractorExpenseModal from "./ContractorExpenseModal";
import PortalDirectCostsView from "./PortalDirectCostsView";
import OutgoingsEditVendorModal from "../OutgoingsEditVendorModal";
import ContractorCategoriesModal from "../ContractorCategoriesModal";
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
  data,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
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
  embedded = false,
  controlledSelectedYear = null,
  onControlledSelectYear = null,
  externalClearFocusTick = 0,
  onGridActivated = null,
  isGridFocused = true,
  sectionTitle = null,
  onToggleCollapse = null,
}) {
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
  const [saveError, setSaveError] = useState(null);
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
  const [gridNotice, setGridNotice] = useState("");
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
  const gridNoticeTimerRef = useRef(null);
  const applyDirectChangesRef = useRef(null);
  const commitInlineCellEditRef = useRef(null);

  // Modals for adding items in edit mode
  const [showAddContractorModal, setShowAddContractorModal] = useState(false);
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
  const [reorderSavedToast, setReorderSavedToast] = useState(false);
  const reorderSavedTimerRef = useRef(null);
  const [recentlyMovedId, setRecentlyMovedId] = useState(null);
  const recentlyMovedTimerRef = useRef(null);
  const [reorderError, setReorderError] = useState("");
  const [showAddExpenseModal, setShowAddExpenseModal] = useState(false);

  useEffect(() => {
    const clearDragArm = () => {
      dragArmedKeyRef.current = null;
    };
    window.addEventListener("mouseup", clearDragArm);
    return () => {
      window.removeEventListener("mouseup", clearDragArm);
      if (reorderSavedTimerRef.current) clearTimeout(reorderSavedTimerRef.current);
      if (recentlyMovedTimerRef.current) clearTimeout(recentlyMovedTimerRef.current);
      if (refreshDebounceTimerRef.current) clearTimeout(refreshDebounceTimerRef.current);
      if (gridNoticeTimerRef.current) clearTimeout(gridNoticeTimerRef.current);
    };
  }, []);
  const [localNewItems, setLocalNewItems] = useState([]);
  const [editingContractor, setEditingContractor] = useState(null);
  const [localContractorUpdates, setLocalContractorUpdates] = useState({});
  const [showUnusedItems, setShowUnusedItems] = useState(false);
  const [optimisticFyVis, setOptimisticFyVis] = useState({});
  const [togglingVisKey, setTogglingVisKey] = useState(null);
  const [contractorsSubMode, setContractorsSubMode] = useState("monthly"); // "monthly" | "jobs"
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
  }, [clientId, category]);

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
      });
      setActivePopover((prev) =>
        prev
          ? {
            ...prev,
            title: ddData.title,
            period: ddData.period,
            total: ddData.total,
            items: ddData.items || [],
            sections: null,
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
    if (embedded || !dataReady || urlHydratedKey === hydrateKey) return;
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
        setContractorsSubMode("jobs");
      } else if (rawMode === "monthly" || popstateTick > 0) {
        setContractorsSubMode("monthly");
      }
    }
    setUrlHydratedKey(hydrateKey);
  }, [embedded, dataReady, urlHydratedKey, hydrateKey, popstateTick, fyLabels, category]);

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
        return {
          ...it,
          name: update.name || it.name,
          vat: update.vatFlag || update.vat || it.vat,
          invoiceTiming: update.invTiming || update.invoiceTiming || it.invoiceTiming,
          paymentTiming: update.payTiming || update.paymentTiming || it.paymentTiming,
          deliveryPct: update.deliveryPct || it.deliveryPct,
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
        return {
          ...it,
          name: update.name || it.name,
          vat: update.vatFlag || update.vat || it.vat,
          invoiceTiming: update.invTiming || update.invoiceTiming || it.invoiceTiming,
          paymentTiming: update.payTiming || update.paymentTiming || it.paymentTiming,
          deliveryPct: update.deliveryPct || it.deliveryPct,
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

  const portalRelevanceInfo = useMemo(() => {
    const byKey = new Map();
    const unusedItems = [];
    if (category !== "contractors" && category !== "expenses") {
      return { byKey, unusedItems, visibleItemsList: itemsList };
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

      byKey.set(itemKey, rel);
      if (!rel.isRelevant) {
        unusedItems.push(item);
      }
      if (showUnusedItems || rel.isRelevant) {
        visible.push(item);
      }
    });

    return {
      byKey,
      unusedItems,
      visibleItemsList: visible,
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
  ]);

  const visibleItemsList = portalRelevanceInfo.visibleItemsList;
  const unusedMasterItems = portalRelevanceInfo.unusedItems;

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
    return visibleItemsList.filter((item) => item.isDelivery);
  }, [category, visibleItemsList]);

  const nonDeliveryExpenses = useMemo(() => {
    if (category !== "expenses") return [];
    return visibleItemsList.filter((item) => !item.isDelivery);
  }, [category, visibleItemsList]);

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
    setGridNotice(msg);
    if (gridNoticeTimerRef.current) clearTimeout(gridNoticeTimerRef.current);
    gridNoticeTimerRef.current = window.setTimeout(() => {
      setGridNotice("");
      gridNoticeTimerRef.current = null;
    }, 2800);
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

  const handleStartEdit = () => {
    if (isReadOnly) return;
    const initial = {};
    const initialDeliveryPcts = {};

    itemsList.forEach((item, idx) => {
      const itemKey = getOutgoingItemKey(item, idx);
      const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
      const yearAlloc = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
      initial[itemKey] = yearAlloc.slice(0, 12).map((val) => {
        const num = parseMoney(val, thousandsSeparator);
        return formatMoney(num, 0, currencySymbol, thousandsSeparator);
      });
      if (category === "dividends") {
        initialDeliveryPcts[itemKey] = optimisticDeliveryPcts[itemKey] || item.deliveryPct || "0%";
      }
    });

    if (category === "contractors") {
      setExpandedRows(new Set());
    }

    setActiveCell(null);
    setCopiedCell(null);
    setDragRange(null);
    setFocusedEditCell(null);
    setEditUndoStack([]);
    setEditRedoStack([]);
    inlineContractorEditRef.current = null;
    setInlineContractorEdit(null);

    setEditValues(initial);
    setEditDeliveryPcts(initialDeliveryPcts);
    setIsEditing(true);
    setSaveError(null);
  };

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
    if (category === "expenses" && outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]) {
      return;
    }
    const targetItem = itemsList.find((it, idx) => getOutgoingItemKey(it, idx) === itemKey);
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
    if (isAdmin && s.startsWith("=")) return s;
    const num = Math.round((parseMoney(s, thousandsSeparator) || 0) * 100) / 100;
    return Number.isFinite(num) ? String(num) : "";
  }, [isAdmin, thousandsSeparator]);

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
            allowFormula: Boolean(isAdmin && category !== "contractors"),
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
            const isPrevFormula = Boolean(isAdmin && prevTrim.startsWith("="));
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
          setSaveError(isAdmin ? firstMsg : sanitizeSpreadsheetTerms(firstMsg));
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
          (resData?.requiresFormulaOverride || resData?.formulaOverrideWarning) &&
          confirmFormulaOverride !== true
        ) {
          const rawMsg =
            resData?.error ||
            resData?.formulaOverrideWarning ||
            "This change will overwrite an automatically linked value. Do you want to continue?";
          const promptMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
          if (typeof window !== "undefined" && window.confirm(promptMsg)) {
            return await applyDirectChanges(rawChanges, {
              recordUndo,
              confirmFormulaOverride: true,
              prebuiltEntries: entries,
            });
          }
          applyOptimisticEntries(entries, true);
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
      setSaveError(isAdmin ? (err?.message || "Failed to save changes.") : sanitizeSpreadsheetTerms(err?.message || "Failed to save changes."));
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
    isAdmin,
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
    } else if (isAdmin && String(curVal ?? "").trim().startsWith("=")) {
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
    isAdmin,
    thousandsSeparator,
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
        allowFormula: Boolean(isAdmin && category !== "contractors"),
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
    isAdmin,
    showGridNotice,
    itemOrderMap,
    colCount,
    orderedVisibleItems,
    isCellLockedAt,
    resolveItemKey,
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
      : (isAdmin && String(rawVal ?? "").trim().startsWith("="))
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
  }, [activeCell, itemOrderMap, orderedVisibleItems, colCount, hasDeliveryPctCol, getCurrentCellDisplayValue, isAdmin, formatGBP, thousandsSeparator]);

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
          allowFormula: Boolean(isAdmin && category !== "contractors"),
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
    isAdmin,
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
          allowFormula: Boolean(isAdmin && category !== "contractors"),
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
    isAdmin,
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
            : (isAdmin && String(srcVal ?? "").trim().startsWith("="))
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
    isAdmin,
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
            const isFormulaOverride = Boolean(isAdmin && String(v ?? "").trim().startsWith("="));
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
          (resData?.requiresFormulaOverride || resData?.formulaOverrideWarning) &&
          confirmFormulaOverride !== true
        ) {
          const rawMsg =
            resData?.error ||
            resData?.formulaOverrideWarning ||
            "This change will overwrite an automatically linked value. Do you want to continue?";
          const promptMsg = isAdmin ? rawMsg : sanitizeSpreadsheetTerms(rawMsg);
          if (typeof window !== "undefined" && window.confirm(promptMsg)) {
            return await handleSaveData(true);
          }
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
      setSaveError(isAdmin ? (err?.message || "An error occurred while saving.") : sanitizeSpreadsheetTerms(err?.message || "An error occurred while saving."));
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
        setSaveError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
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
      isAdmin,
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
      const buildSectionRows = (list, sectionName) => {
        const rows = list.map((item, idx) => {
          const itemKey = getOutgoingItemKey(item, idx);
          const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
          const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v, thousandsSeparator), 0);
          return [
            item.name || "",
            ...monthHeaders.map((_, mIdx) => currentAllocs[mIdx] || `${currencySymbol}0`),
            formatGBP(liveTotal),
          ];
        });

        // Add section Total row
        const totalCols = monthHeaders.map((_, mIdx) => {
          const colSum = list.reduce((sum, item, idx) => {
            const itemKey = getOutgoingItemKey(item, idx);
            const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
            const val = isEditing ? (editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx]) : origAllocs[mIdx];
            return sum + parseMoney(val, thousandsSeparator);
          }, 0);
          return formatGBP(colSum);
        });

        const sectionGrandTotal = list.reduce((sum, item, idx) => {
          const itemKey = getOutgoingItemKey(item, idx);
          const origAllocs = item.allocations?.[selectedYear] || item.monthlyAllocations || [];
          const cur = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
          return sum + cur.reduce((rSum, v) => rSum + parseMoney(v, thousandsSeparator), 0);
        }, 0);

        return [
          [`--- ${sectionName} ---`, ...monthHeaders.map(() => ""), ""],
          ...rows,
          ["Total", ...totalCols, formatGBP(sectionGrandTotal)],
        ];
      };

      const delRows = buildSectionRows(deliveryExpenses, "Delivery expenses");
      const nonDelRows = buildSectionRows(nonDeliveryExpenses, "Non-delivery expenses");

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
      const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v), 0);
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

  const isContractorsStackedEligible = category === "contractors" && !isPassThroughMode;
  const hasNamedMonthlyContractors = itemsList.length > 0 || Boolean(contractorGrouping?.hasCategories);
  const hasMonthlyContractors = hasNamedMonthlyContractors || Boolean(makingUpCosRow?.hasAnyActiveMakingUpCos);
  const hasJobBasedContractors = Boolean(
    isContractorsStackedEligible && Number(directCostsData?.jobEntriesCount || 0) > 0
  );
  const waitingForInitialDirectCostsCheck = Boolean(
    isContractorsStackedEligible && !directCostsData && !directCostsError && loadingDirectCosts
  );
  const isWaitingForInitialDirectCostsCheck = Boolean(
    isContractorsStackedEligible && !hasMonthlyContractors && !directCostsData && loadingDirectCosts && !directCostsError
  );
  const showContractorsSwitcher = Boolean(
    isContractorsStackedEligible && hasMonthlyContractors && hasJobBasedContractors
  );
  const effectiveContractorsSubMode = useMemo(() => {
    if (!isContractorsStackedEligible) return "monthly";
    if (showContractorsSwitcher) return contractorsSubMode;
    if (hasJobBasedContractors && !hasMonthlyContractors) return "jobs";
    if (contractorsSubMode === "jobs" && waitingForInitialDirectCostsCheck) return "jobs";
    return "monthly";
  }, [
    isContractorsStackedEligible,
    showContractorsSwitcher,
    contractorsSubMode,
    hasJobBasedContractors,
    hasMonthlyContractors,
    waitingForInitialDirectCostsCheck,
  ]);
  const showMonthlyContractorsSection =
    category !== "contractors" || (hasMonthlyContractors && effectiveContractorsSubMode === "monthly");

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
    setGridNotice("");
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
      const el = typeof document !== "undefined" ? document.activeElement : null;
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
            (isAdmin && category !== "contractors" && e.key === "=")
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
        : (isAdmin && String(rawVal ?? "").trim().startsWith("="))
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
    isAdmin,
    getCurrentCellDisplayValue,
    formatGBP,
    thousandsSeparator,
    applyPasteToActiveCell,
  ]);

  useEffect(() => {
    if (embedded || !dataReady || urlHydratedKey !== hydrateKey) return;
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
    embedded,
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
    if (!outgoingsData || category !== "expenses") return null;
    return computeExpensesOverheadsKpis({
      expenses: itemsList,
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
  ]);

  const monthlyKpis = useMemo(() => {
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
    setReorderSavedToast(true);
    if (reorderSavedTimerRef.current) clearTimeout(reorderSavedTimerRef.current);
    reorderSavedTimerRef.current = window.setTimeout(() => {
      setReorderSavedToast(false);
      reorderSavedTimerRef.current = null;
    }, 2000);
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
      setReorderError("");
      setReorderSavedToast(false);
      if (reorderSavedTimerRef.current) {
        clearTimeout(reorderSavedTimerRef.current);
        reorderSavedTimerRef.current = null;
      }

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
          setReorderError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            optimisticOrderRef.current = null;
            setOptimisticOrder(null);
            await onRefresh?.();
          }
        });
    },
    [outgoingsData?.contractors, outgoingsData?.contractorCategories, clientId, clientName, isAdmin, onRefresh, flashMovedIndicator, triggerOrderSavedToast]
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
      setReorderError("");
      setReorderSavedToast(false);
      if (reorderSavedTimerRef.current) {
        clearTimeout(reorderSavedTimerRef.current);
        reorderSavedTimerRef.current = null;
      }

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
          setReorderError(isAdmin ? msg : sanitizeSpreadsheetTerms(msg));
          pendingReorderCountRef.current = Math.max(0, pendingReorderCountRef.current - 1);
          setPendingReorderCount(pendingReorderCountRef.current);
          if (pendingReorderCountRef.current === 0) {
            optimisticOrderRef.current = null;
            setOptimisticOrder(null);
            await onRefresh?.();
          }
        });
    },
    [outgoingsData?.contractors, outgoingsData?.contractorCategories, clientId, clientName, isAdmin, onRefresh, flashMovedIndicator, triggerOrderSavedToast]
  );

  if (category === "dividends" && outgoingsData?.dividends === null) {
    return null;
  }

  if (error && !outgoingsData) {
    return <PortalErrorCard title={`Unable to load ${pageTitle.toLowerCase()} data`} error={error} onRetry={onRefresh} />;
  }

  if (!outgoingsData) {
    return <PortalTableSkeleton title={pageTitle} columns={7} />;
  }

  // Helper component to render an outgoings table (supports top-left label, total row, and delivery % column)
  const renderTableSection = (tableItems, topLeftLabel = "", showTotalRow = false, showDeliveryPct = false) => {
    const isGroupedContractors = category === "contractors" && Boolean(contractorGrouping?.hasCategories);
    const showMakingUpCosInTable = category === "contractors" && Boolean(makingUpCosRow?.shouldShow);
    const totalColSpan = showDeliveryPct ? 15 : 14;

    // Grand total across all rows in this table (always excludes header rows because tableItems is real items)
    const grandTotal =
      tableItems.reduce((sum, item, idx) => {
        const itemKey = resolveItemKey(item, idx);
        const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
        const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
        const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;
        const rowSum = currentAllocs.reduce((rSum, v) => rSum + parseMoney(v, thousandsSeparator), 0);
        return sum + rowSum;
      }, 0) + (showMakingUpCosInTable ? makingUpCosRow.fyTotal : 0);

    return (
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
        <div data-portal-scroll-wrap="true" style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
          <table
            style={{
              width: "100%",
              minWidth: "860px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "12px",
              tableLayout: "fixed",
              userSelect: "none",
            }}
          >
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                <th
                  style={{
                    padding: "6px 8px",
                    textAlign: "left",
                    fontWeight: 700,
                    width: showDeliveryPct ? "14.8%" : "18.8%",
                    position: "sticky",
                    left: 0,
                    background: "#0047AB",
                    zIndex: 6,
                    fontSize: "11.5px",
                  }}
                >
                  {topLeftLabel}
                </th>

                {showDeliveryPct && (
                  <th
                    style={{
                      padding: "6px 6px",
                      textAlign: "center",
                      fontWeight: 700,
                      width: "7.0%",
                      fontSize: "11px",
                    }}
                  >
                    Delivery %
                  </th>
                )}

                {monthHeaders.map((m, idx) => {
                  const isMonthReconciled = Boolean(
                    (category === "expenses" || (category === "contractors" && !isAdmin)) &&
                    outgoingsData?.reconciledMonths?.[selectedYear]?.[idx]
                  );
                  return (
                    <th
                      key={idx}
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "11px",
                        width: showDeliveryPct ? "5.85%" : "6.1%",
                        background: isMonthReconciled ? "#003b8e" : "#0047AB",
                        color: isMonthReconciled ? "#e2e8f0" : "#ffffff",
                      }}
                      title={isMonthReconciled ? "This month contains actuals and is locked" : undefined}
                    >
                      <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "3px" }}>
                        {isMonthReconciled && (
                          <svg
                            width="10"
                            height="10"
                            viewBox="0 0 24 24"
                            fill="none"
                            stroke="currentColor"
                            strokeWidth="2.5"
                            strokeLinecap="round"
                            strokeLinejoin="round"
                            style={{ opacity: 0.85 }}
                          >
                            <rect x="3" y="11" width="18" height="11" rx="2" ry="2" />
                            <path d="M7 11V7a5 5 0 0 1 10 0v4" />
                          </svg>
                        )}
                        <span>{m}</span>
                      </div>
                    </th>
                  );
                })}

                <th
                  style={{
                    padding: "6px 8px",
                    textAlign: "right",
                    fontWeight: 800,
                    width: "8.0%",
                    background: "#0047AB",
                    fontSize: "11px",
                  }}
                >
                  Total
                </th>
              </tr>
            </thead>

            <tbody>
              {(() => {
                const renderSingleItemRow = (item, idx) => {
                  const itemKey = resolveItemKey(item, idx);
                  const rowIdx = itemOrderMap.get(itemKey);
                  const rel = portalRelevanceInfo.byKey.get(itemKey);
                  const isUnusedRow = Boolean(rel && !rel.isRelevant);
                  const isTogglingThis = togglingVisKey === itemKey;
                  const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
                  const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
                  const currentAllocs = isEditing ? editValues[itemKey] || origAllocs : origAllocs;

                  const liveTotal = currentAllocs.reduce((sum, v) => sum + parseMoney(v, thousandsSeparator), 0);

                  const delPct = isEditing
                    ? (editDeliveryPcts[itemKey] ?? optimisticDeliveryPcts[itemKey] ?? item.deliveryPct ?? "0%")
                    : (optimisticDeliveryPcts[itemKey] || item.deliveryPct || "0%");

                  const itemUuid = item.outgoingItemUuid || "";
                  const canDragThisItem = Boolean(canDragContractors && itemUuid);
                  const isDraggingThisItem =
                    contractorRowDrag?.kind === "contractor" && contractorRowDrag.id === itemUuid;
                  const isItemDropTarget =
                    contractorRowDrag?.kind === "contractor" &&
                    contractorRowDrag.id !== itemUuid &&
                    contractorRowDrag.overKind === "contractor" &&
                    contractorRowDrag.overId === itemUuid;
                  const dropItemBefore = isItemDropTarget && contractorRowDrag.position === "before";
                  const dropItemAfter = isItemDropTarget && contractorRowDrag.position === "after";
                  const itemDropBoxShadow = dropItemBefore
                    ? "inset 0 2.5px 0 #2563eb"
                    : dropItemAfter
                      ? "inset 0 -2.5px 0 #2563eb"
                      : undefined;
                  const isRecentlyMoved = Boolean(itemUuid && recentlyMovedId === itemUuid);
                  const rowBg = isDraggingThisItem
                    ? "#eff6ff"
                    : isRecentlyMoved
                      ? "#dbeafe"
                      : idx % 2 === 0
                        ? "#ffffff"
                        : "#fbfcfe";

                  return (
                    <tr
                      key={itemKey || idx}
                      className="pulse-note-row"
                      draggable={canDragThisItem}
                      onDragStart={(e) => {
                        if (!canDragThisItem || dragArmedKeyRef.current !== `item:${itemUuid}`) {
                          e.preventDefault();
                          return;
                        }
                        e.dataTransfer.effectAllowed = "move";
                        e.dataTransfer.setData("text/plain", itemUuid);
                        const dragPayload = {
                          kind: "contractor",
                          id: itemUuid,
                          categoryName: resolveContractorCategoryName(item),
                          overKind: null,
                          overId: null,
                          position: null,
                        };
                        contractorRowDragRef.current = dragPayload;
                        setContractorRowDrag(dragPayload);
                      }}
                      onDragOver={(e) => {
                        const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                        if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                        e.preventDefault();
                        e.dataTransfer.dropEffect = "move";
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        if (
                          activeDrag.overKind !== "contractor" ||
                          activeDrag.overId !== itemUuid ||
                          activeDrag.position !== pos
                        ) {
                          const updatedDrag = { ...activeDrag, overKind: "contractor", overId: itemUuid, position: pos };
                          contractorRowDragRef.current = updatedDrag;
                          setContractorRowDrag(updatedDrag);
                        }
                      }}
                      onDrop={(e) => {
                        const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                        if (!canDragThisItem || activeDrag?.kind !== "contractor" || activeDrag.id === itemUuid) return;
                        e.preventDefault();
                        contractorRowDragRef.current = null;
                        setContractorRowDrag(null);
                        dragArmedKeyRef.current = null;
                        const rect = e.currentTarget.getBoundingClientRect();
                        const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                        handleReorderContractorDrag({
                          contractorUuid: activeDrag.id,
                          targetCategoryName: isGroupedContractors ? resolveContractorCategoryName(item) : "",
                          beforeContractorUuid: pos === "before" ? itemUuid : "",
                          afterContractorUuid: pos === "after" ? itemUuid : "",
                        });
                      }}
                      onDragEnd={() => {
                        contractorRowDragRef.current = null;
                        setContractorRowDrag(null);
                        dragArmedKeyRef.current = null;
                      }}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: rowBg,
                        opacity: isDraggingThisItem ? 0.45 : 1,
                        boxShadow: itemDropBoxShadow,
                        transition: "background-color 0.35s ease",
                      }}
                    >
                      {/* Line Item name */}
                      <td
                        style={{
                          padding: "6px 8px",
                          fontWeight: 600,
                          color: "#0f172a",
                          position: "sticky",
                          left: 0,
                          background: rowBg,
                          zIndex: 5,
                          borderRight: "1px solid #e2e8f0",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          verticalAlign: "top",
                          boxShadow: itemDropBoxShadow,
                          transition: "background-color 0.35s ease",
                        }}
                        title={item.name}
                      >
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", paddingLeft: isGroupedContractors ? "8px" : 0, opacity: isUnusedRow ? 0.85 : 1 }}>
                          {category === "contractors" && !isReadOnly && !isEditing && itemUuid && (
                            <span
                              data-testid={`portal-contractor-grip-${itemUuid}`}
                              data-pma-sum-ignore="true"
                              onMouseDown={(e) => {
                                e.stopPropagation();
                                if (canDragThisItem) {
                                  dragArmedKeyRef.current = `item:${itemUuid}`;
                                }
                              }}
                              title={
                                isGroupedContractors
                                  ? "Drag to reorder or move to another category"
                                  : "Drag to reorder contractor"
                              }
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                padding: "2px 2px",
                                color: "#94a3b8",
                                cursor: "grab",
                                flexShrink: 0,
                                borderRadius: "3px",
                              }}
                            >
                              <DragGripIcon size={11} />
                            </span>
                          )}
                          {category === "contractors" && (
                            <button
                              type="button"
                              onClick={() => toggleRowExpand(itemKey || idx)}
                              style={{
                                background: "none",
                                border: "none",
                                cursor: "pointer",
                                color: "#0047AB",
                                fontSize: "11px",
                                padding: "2px 4px",
                                lineHeight: 1,
                                display: "inline-flex",
                                alignItems: "center",
                                justifyContent: "center",
                                borderRadius: "4px",
                              }}
                              title={expandedRows.has(itemKey || idx) ? "Collapse breakdown" : "Expand breakdown"}
                            >
                              {expandedRows.has(itemKey || idx) ? "▼" : "▶"}
                            </button>
                          )}
                          {category === "contractors" && !isReadOnly ? (
                            <span
                              onClick={() =>
                                setEditingContractor({
                                  outgoingItemUuid: item.outgoingItemUuid || null,
                                  name: item.name,
                                  vatFlag: item.vat || "Yes",
                                  invTiming: item.invoiceTiming || "Next",
                                  payTiming: item.paymentTiming || "Next",
                                  deliveryPct: item.deliveryPct || "100%",
                                  categoryName: resolveContractorCategoryName(item),
                                })
                              }
                              style={{
                                cursor: "pointer",
                                textDecoration: "underline",
                                textDecorationStyle: "dotted",
                                textDecorationColor: "#94a3b8",
                                textUnderlineOffset: "3px",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                color: isUnusedRow ? "#64748b" : undefined,
                              }}
                              title="Click to edit contractor details"
                            >
                              {item.name}
                            </span>
                          ) : (
                            <span style={{ overflow: "hidden", textOverflow: "ellipsis", color: isUnusedRow ? "#64748b" : undefined }}>{item.name}</span>
                          )}
                          {(() => {
                            const rKey = buildRowNoteKey(item.name);
                            const rSum = getEntitySummary(rKey);
                            return (
                              <PulseNoteTrigger
                                variant="row"
                                count={rSum?.count || 0}
                                openNotifyCount={rSum?.openNotifyCount || 0}
                                unreadReplyCount={rSum?.unreadReplyCount || 0}
                                latestSnippet={rSum?.latestSnippet || ""}
                                onClick={() =>
                                  openNotes({
                                    scopeType: "entity",
                                    entityType: rowEntityType,
                                    entityKey: rKey,
                                    entityLabel: `${item.name} (${pageTitle.slice(0, -1) || pageTitle})`,
                                    drawerTitle: `${pageTitle} notes`,
                                    contextMeta: { category, itemName: item.name },
                                  })
                                }
                              />
                            );
                          })()}
                          {(category === "contractors" || category === "expenses") && isUnusedRow && (
                            <span
                              style={{
                                fontSize: "10px",
                                fontWeight: 600,
                                color: "#64748b",
                                background: "#f1f5f9",
                                border: "1px solid #cbd5e1",
                                borderRadius: "999px",
                                padding: "0px 6px",
                                flexShrink: 0,
                              }}
                            >
                              Unused
                            </span>
                          )}
                          {(category === "contractors" || category === "expenses") && !isReadOnly && !isEditing && rel?.canPin && activeFyStartYm && (
                            <button
                              type="button"
                              disabled={Boolean(togglingVisKey)}
                              onClick={() => handleSetPortalFyVisibility([item], "pinned")}
                              title={`Keep visible in ${fyLabels[selectedYear] || "this financial year"}`}
                              style={{
                                background: "#eff6ff",
                                border: "1px solid #bfdbfe",
                                color: "#1d4ed8",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                cursor: togglingVisKey ? "wait" : "pointer",
                                flexShrink: 0,
                              }}
                            >
                              {isTogglingThis ? "..." : "Pin"}
                            </button>
                          )}
                          {(category === "contractors" || category === "expenses") && !isReadOnly && !isEditing && rel?.canHide && activeFyStartYm && (
                            <button
                              type="button"
                              disabled={Boolean(togglingVisKey)}
                              onClick={() => handleSetPortalFyVisibility([item], "hidden")}
                              title={`Hide unused item from ${fyLabels[selectedYear] || "this financial year"}`}
                              style={{
                                background: "#f8fafc",
                                border: "1px solid #cbd5e1",
                                color: "#475569",
                                borderRadius: "4px",
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                cursor: togglingVisKey ? "wait" : "pointer",
                                flexShrink: 0,
                              }}
                            >
                              {isTogglingThis ? "..." : "Hide"}
                            </button>
                          )}
                        </div>
                      </td>

                      {/* Delivery % column for Dividends */}
                      {showDeliveryPct && (() => {
                        const delColIdx = 0;
                        const isDelActive = !isEditing && activeCell?.itemKey === itemKey && activeCell?.colIdx === delColIdx;
                        const isDelInlineEditing = !isEditing && inlineContractorEdit?.itemKey === itemKey && inlineContractorEdit?.colIdx === delColIdx;
                        const isDelCopied = !isEditing && copiedCell?.itemKey === itemKey && copiedCell?.colIdx === delColIdx;
                        const delDragState = rowIdx !== undefined ? isCellInDragFillRange(dragRange, rowIdx, delColIdx) : { inRange: false, isSource: false, isTarget: false };
                        const isDelDragTarget = delDragState.isTarget;
                        const isDelFocusedEdit = isEditing && focusedEditCell?.itemKey === itemKey && focusedEditCell?.colIdx === delColIdx;
                        const delDragPreview = isDelDragTarget && dragRange
                          ? getCurrentCellDisplayValue(orderedVisibleItems[dragRange.startRow], resolveItemKey(orderedVisibleItems[dragRange.startRow], dragRange.startRow), dragRange.startCol)
                          : null;
                        const showDelFillHandle = !isReadOnly && !isDelInlineEditing && (isDelActive || isDelFocusedEdit);
                        const delNumVal = parseFloat(String(delPct || "0").replace(/%/g, "")) || 0;

                        return (
                          <td
                            data-portal-row-idx={rowIdx}
                            data-portal-col-idx={delColIdx}
                            data-portal-outgoings-active={isDelActive ? "true" : undefined}
                            data-sum-key={`div_pct:${selectedYear}:${itemKey}`}
                            data-sum-value={delNumVal}
                            data-sum-unit="percent"
                            data-sum-decimals="0"
                            onClick={() => {
                              if (isEditing || isDelInlineEditing) return;
                              const wasActive = isDelActive;
                              setActiveCell({ itemKey, colIdx: delColIdx });
                              if (wasActive && !isReadOnly) {
                                startInlineCellEdit(item, itemKey, delColIdx);
                              }
                            }}
                            onDoubleClick={() => {
                              if (isEditing || isReadOnly) return;
                              setActiveCell({ itemKey, colIdx: delColIdx });
                              startInlineCellEdit(item, itemKey, delColIdx);
                            }}
                            style={{
                              position: "relative",
                              padding: "4px 6px",
                              textAlign: "center",
                              fontSize: "11px",
                              fontWeight: isDelDragTarget ? 700 : 500,
                              color: isDelDragTarget ? "#1d4ed8" : "#334155",
                              background: isDelDragTarget ? "#dbeafe" : isDelActive ? "#eff6ff" : "transparent",
                              boxShadow: isDelDragTarget
                                ? "inset 0 0 0 1.5px #2563eb"
                                : isDelActive
                                  ? "inset 0 0 0 1.5px #0047AB"
                                  : "none",
                              outline: isDelCopied && !isDelActive ? "1.5px dashed #0047AB" : "none",
                              outlineOffset: "-2px",
                              cursor: isReadOnly ? "default" : "pointer",
                              verticalAlign: "top",
                            }}
                            title={isReadOnly ? undefined : "Click to select, double-click or type to edit, or drag corner handle to copy"}
                          >
                            {isEditing ? (
                              <input
                                type="text"
                                data-grid-id="portal-outgoings"
                                data-grid-row={rowIdx}
                                data-grid-col={delColIdx}
                                value={isDelDragTarget && delDragPreview !== null ? delDragPreview : delPct}
                                onFocus={(e) => {
                                  setFocusedEditCell({ rowIdx, colIdx: delColIdx, itemKey });
                                  e.target.select();
                                }}
                                onChange={(e) => handleDeliveryPctChange(itemKey, e.target.value)}
                                onKeyDown={(e) => {
                                  if (rowIdx === undefined) return;
                                  handleAlwaysRenderedGridKeyDown(e, {
                                    row: rowIdx,
                                    col: delColIdx,
                                    rowCount: orderedVisibleItems.length,
                                    colCount,
                                    gridId: "portal-outgoings",
                                    allowVertical: true,
                                    wrapHorizontal: e.key === "Tab",
                                  });
                                }}
                                onPaste={(e) => {
                                  if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, delColIdx);
                                }}
                                placeholder="e.g. 50%"
                                style={{ ...inlineInputStyle, textAlign: "center" }}
                              />
                            ) : isDelInlineEditing ? (
                              <input
                                type="text"
                                autoFocus
                                value={inlineContractorValue}
                                onMouseDown={() => {
                                  setInlineContractorEdit((prev) =>
                                    prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                  );
                                }}
                                onFocus={(e) => {
                                  if (inlineContractorEdit?.selectAllOnOpen) {
                                    e.target.select();
                                  } else if (inlineContractorEdit?.caretAtEnd) {
                                    const len = e.target.value.length;
                                    try {
                                      e.target.setSelectionRange(len, len);
                                    } catch { }
                                  }
                                }}
                                onChange={(e) => {
                                  inlineContractorValueRef.current = e.target.value;
                                  setInlineContractorValue(e.target.value);
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === "F2") {
                                    e.preventDefault();
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                    );
                                    return;
                                  }
                                  const navAction = resolveSpreadsheetKeyAction(e, {
                                    quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                    allowVertical: true,
                                    allowTab: true,
                                  });
                                  if (!navAction) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  committedByKeyRef.current = true;
                                  setTimeout(() => {
                                    committedByKeyRef.current = false;
                                  }, 0);
                                  if (navAction.action === "cancel") {
                                    inlineEditCancelledRef.current = true;
                                    inlineContractorEditRef.current = null;
                                    setInlineContractorEdit(null);
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                }}
                                onBlur={() => {
                                  if (committedByKeyRef.current) {
                                    committedByKeyRef.current = false;
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(null);
                                }}
                                placeholder="0%"
                                style={{ ...inlineInputStyle, textAlign: "center", border: "1.5px solid #0047AB", fontWeight: 600 }}
                              />
                            ) : isDelDragTarget && delDragPreview !== null ? (
                              delDragPreview
                            ) : (
                              delPct
                            )}

                            {showDelFillHandle && rowIdx !== undefined && (
                              <div
                                data-pma-sum-ignore="true"
                                onClick={(e) => e.stopPropagation()}
                                onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, delColIdx)}
                                style={{
                                  position: "absolute",
                                  bottom: "-3px",
                                  right: "-3px",
                                  width: "12px",
                                  height: "12px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "crosshair",
                                  zIndex: 4,
                                }}
                                title="Drag up or down to copy percentage"
                              >
                                <div
                                  style={{
                                    width: "7px",
                                    height: "7px",
                                    background: "#0047AB",
                                    border: "1.5px solid #ffffff",
                                    borderRadius: "1px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                  }}
                                />
                              </div>
                            )}
                          </td>
                        );
                      })()}

                      {/* 12 monthly columns */}
                      {monthHeaders.map((mLabel, mIdx) => {
                        const colIdx = hasDeliveryPctCol ? mIdx + 1 : mIdx;
                        const isRowExpanded = category === "contractors" && !isEditing && expandedRows.has(itemKey || idx);
                        const isMonthLockedForNonAdmin = !isAdmin && Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx]);
                        const isCellLocked = category === "expenses"
                          ? Boolean(outgoingsData?.reconciledMonths?.[selectedYear]?.[mIdx])
                          : category === "contractors"
                            ? (Boolean(item.lockedCells?.[selectedYear]?.[mIdx]) || isMonthLockedForNonAdmin)
                            : false;

                        const rawCell = currentAllocs[mIdx] !== undefined ? currentAllocs[mIdx] : `${currencySymbol}0`;
                        const val = (isEditing && typeof rawCell === "string" && rawCell.includes("£") && currencySymbol !== "£")
                          ? formatMoney(parseMoney(rawCell, thousandsSeparator), 0, currencySymbol, thousandsSeparator)
                          : rawCell;

                        const lockTooltip = category === "expenses" || isMonthLockedForNonAdmin
                          ? "This month contains actuals and is locked."
                          : "Contains synced or paid expenses. Only placeholder entries can be edited directly.";

                        const isActiveCell = !isEditing && activeCell?.itemKey === itemKey && activeCell?.colIdx === colIdx;
                        const isInlineEditingCell = !isEditing && inlineContractorEdit?.itemKey === itemKey && inlineContractorEdit?.colIdx === colIdx;
                        const isCopiedBox = !isEditing && copiedCell?.itemKey === itemKey && copiedCell?.colIdx === colIdx;
                        const dragState = rowIdx !== undefined ? isCellInDragFillRange(dragRange, rowIdx, colIdx) : { inRange: false, isSource: false, isTarget: false };
                        const isDragTarget = dragState.isTarget && !isCellLocked;
                        const isFocusedEdit = isEditing && !isCellLocked && focusedEditCell?.itemKey === itemKey && focusedEditCell?.colIdx === colIdx;
                        const dragPreviewVal = isDragTarget && dragRange
                          ? getCurrentCellDisplayValue(orderedVisibleItems[dragRange.startRow], resolveItemKey(orderedVisibleItems[dragRange.startRow], dragRange.startRow), dragRange.startCol)
                          : null;
                        const cellNum = parseMoney(val, thousandsSeparator);

                        if (category === "contractors" && isRowExpanded) {
                          const monthBlocks = optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? [];
                          const periodYm = outgoingsData?.monthYms?.[selectedYear]?.[mIdx] || resolveContractorPeriodYm(mLabel);
                          const cCellKey = buildCellNoteKey(item.name, mLabel);
                          const cCellSum = getEntitySummary(cCellKey);

                          return (
                            <td
                              key={mIdx}
                              className="pulse-note-cell"
                              data-sum-key={`out:${category}:${selectedYear}:${itemKey}:${mIdx}`}
                              data-sum-value={cellNum}
                              data-sum-currency={currencySymbol}
                              data-sum-thousands={thousandsSeparator}
                              data-sum-decimals="0"
                              style={{
                                position: "relative",
                                padding: "6px 4px",
                                verticalAlign: "top",
                                textAlign: "right",
                                fontSize: "11px",
                                background: isCellLocked ? "#f8fafc" : "#ffffff",
                                borderRight: "1px solid #f1f5f9",
                              }}
                            >
                              <PulseNoteTrigger
                                variant="cell"
                                count={cCellSum?.count || 0}
                                openNotifyCount={cCellSum?.openNotifyCount || 0}
                                unreadReplyCount={cCellSum?.unreadReplyCount || 0}
                                latestSnippet={cCellSum?.latestSnippet || ""}
                                onClick={() =>
                                  openNotes({
                                    scopeType: "entity",
                                    entityType: "contractor",
                                    entityKey: cCellKey,
                                    parentEntityKey: buildRowNoteKey(item.name),
                                    entityLabel: `${item.name} — ${mLabel}`,
                                    drawerTitle: "Contractor month notes",
                                    contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                                  })
                                }
                              />
                              {/* Breakdown Total at top */}
                              <div style={{ fontWeight: 700, fontSize: "11px", color: "#0047AB", marginBottom: "4px" }}>
                                {formatGBP(val)}
                              </div>

                              {/* Breakdown of items */}
                              <div style={{ display: "flex", flexDirection: "column", gap: "3px" }}>
                                {monthBlocks.map((b, bIdx) => {
                                  const cleanBlockAppId = String(b.appId || "").trim().toUpperCase();
                                  const isCommBlock = cleanBlockAppId.startsWith("PLACE-COMM-");
                                  const isCommBaseBlock = cleanBlockAppId.startsWith("PLACE-EXP-COMMBASE-");
                                  const status = b.status || (isPlaceholderExpense(b.appId, b.description, b.status) ? "Placeholder" : "Received");
                                  const isPaidComm = isCommBlock && String(status).trim().toLowerCase() === "paid";
                                  const statusDisplay = isCommBlock
                                    ? (isPaidComm ? "Paid · Comm." : "Comm.")
                                    : isCommBaseBlock
                                      ? "Base"
                                      : String(status).toLowerCase() === "placeholder"
                                        ? "Placeh."
                                        : status;
                                  const statusStyle =
                                    isCommBlock && !isPaidComm
                                      ? { background: "#eef2ff", color: "#3730a3", border: "1px solid #c7d2fe" }
                                      : getContractorStatusPill(status);
                                  const billKey = buildContractorBillNoteKey(item.name, mLabel, b, bIdx + 1);
                                  const billSum = getEntitySummary(billKey);
                                  return (
                                    <div
                                      key={b.appId || bIdx}
                                      onClick={() => {
                                        setContractorModalConfig({
                                          item: b,
                                          contractor: item,
                                          periodYm,
                                          monthLabel: mLabel,
                                          allBlocks: monthBlocks,
                                          selectedYear,
                                          mIdx,
                                          isMonthLocked: isMonthLockedForNonAdmin,
                                        });
                                      }}
                                      title={`${(isReadOnly || isMonthLockedForNonAdmin) ? "Click to view" : "Click to edit"} · ${b.description || "Expense"} · ${status}${billSum?.count ? ` · ${billSum.count} note${billSum.count === 1 ? "" : "s"}` : ""}`}
                                      style={{
                                        padding: "2px 5px",
                                        borderRadius: "4px",
                                        background: statusStyle.background,
                                        color: statusStyle.color,
                                        border: statusStyle.border,
                                        fontSize: "10px",
                                        cursor: "pointer",
                                        display: "flex",
                                        alignItems: "center",
                                        justifyContent: "space-between",
                                        gap: "4px",
                                        textAlign: "left",
                                        whiteSpace: "nowrap",
                                        overflow: "hidden",
                                        textOverflow: "ellipsis",
                                        boxShadow: "0 1px 2px rgba(0,0,0,0.02)",
                                      }}
                                    >
                                      <span style={{ fontWeight: 600, display: "inline-flex", alignItems: "center", gap: "3px" }}>
                                        {billSum?.count > 0 && (
                                          <span
                                            style={{
                                              width: "6px",
                                              height: "6px",
                                              borderRadius: "50%",
                                              background: billSum.unreadReplyCount > 0 ? "#dc2626" : billSum.openNotifyCount > 0 ? "#0047AB" : "#d97706",
                                              flexShrink: 0,
                                            }}
                                          />
                                        )}
                                        {formatGBP(b.amount)}
                                      </span>
                                      <span style={{ fontSize: "9px", opacity: 0.9 }}>{statusDisplay}</span>
                                    </div>
                                  );
                                })}

                                {/* Add amount / item button */}
                                {!isReadOnly && !isMonthLockedForNonAdmin && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setContractorModalConfig({
                                        item: null,
                                        contractor: item,
                                        periodYm,
                                        monthLabel: mLabel,
                                        allBlocks: monthBlocks,
                                        selectedYear,
                                        mIdx,
                                        isMonthLocked: isMonthLockedForNonAdmin,
                                      });
                                    }}
                                    title={`Add expense for ${item.name} (${mLabel})`}
                                    style={{
                                      marginTop: "2px",
                                      padding: "2px 4px",
                                      background: "#ffffff",
                                      border: "1px dashed #cbd5e1",
                                      borderRadius: "4px",
                                      color: "#0047AB",
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      cursor: "pointer",
                                      display: "flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      gap: "2px",
                                      width: "100%",
                                      boxSizing: "border-box",
                                    }}
                                  >
                                    <span>+</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          );
                        }

                        if (category === "contractors") {
                          const cCellKey = buildCellNoteKey(item.name, mLabel);
                          const cCellSum = getEntitySummary(cCellKey);
                          const showFillHandle = !isReadOnly && !isInlineEditingCell && (isActiveCell || isFocusedEdit);

                          return (
                            <td
                              key={mIdx}
                              className={!isEditing ? "pulse-note-cell" : ""}
                              data-portal-row-idx={rowIdx}
                              data-portal-col-idx={colIdx}
                              data-portal-outgoings-active={isActiveCell ? "true" : undefined}
                              data-sum-key={`out:contractors:${selectedYear}:${itemKey}:${mIdx}`}
                              data-sum-value={cellNum}
                              data-sum-currency={currencySymbol}
                              data-sum-thousands={thousandsSeparator}
                              data-sum-decimals="0"
                              onClick={() => {
                                if (isEditing || isInlineEditingCell) return;
                                const wasActive = isActiveCell;
                                setActiveCell({ itemKey, colIdx });
                                if (isReadOnly) {
                                  toggleRowExpand(itemKey || idx);
                                  return;
                                }
                                if (wasActive && !isCellLocked) {
                                  startInlineCellEdit(item, itemKey, colIdx);
                                }
                              }}
                              onDoubleClick={() => {
                                if (isEditing) return;
                                if (isReadOnly || isCellLocked) {
                                  toggleRowExpand(itemKey || idx);
                                  return;
                                }
                                setActiveCell({ itemKey, colIdx });
                                startInlineCellEdit(item, itemKey, colIdx);
                              }}
                              style={{
                                position: "relative",
                                padding: "4px 4px",
                                textAlign: "right",
                                fontSize: "11px",
                                fontWeight: isDragTarget ? 700 : 400,
                                background: isDragTarget
                                  ? "#dbeafe"
                                  : isCellLocked
                                    ? isActiveCell
                                      ? "#e2e8f0"
                                      : "#f8fafc"
                                    : isActiveCell
                                      ? "#eff6ff"
                                      : "transparent",
                                boxShadow: isDragTarget
                                  ? "inset 0 0 0 1.5px #2563eb"
                                  : isActiveCell
                                    ? "inset 0 0 0 1.5px #0047AB"
                                    : "none",
                                outline: isCopiedBox && !isActiveCell ? "1.5px dashed #0047AB" : "none",
                                outlineOffset: "-2px",
                                color: isDragTarget ? "#1d4ed8" : isCellLocked ? "#64748b" : "#0f172a",
                                cursor: isEditing && isCellLocked ? "not-allowed" : "pointer",
                                verticalAlign: "top",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                              title={
                                isEditing && isCellLocked
                                  ? lockTooltip
                                  : isCellLocked
                                    ? isMonthLockedForNonAdmin
                                      ? "This month contains actuals and is locked — double-click to view breakdown, or drag corner handle to copy"
                                      : "Contains synced or paid expenses — double-click to view breakdown, or drag corner handle to copy"
                                    : isReadOnly
                                      ? "Click to view breakdown"
                                      : "Click to select, double-click or type to edit, Ctrl+C/V to copy & paste, or drag corner handle to fill"
                              }
                            >
                              {!isEditing && (
                                <PulseNoteTrigger
                                  variant="cell"
                                  count={cCellSum?.count || 0}
                                  openNotifyCount={cCellSum?.openNotifyCount || 0}
                                  unreadReplyCount={cCellSum?.unreadReplyCount || 0}
                                  latestSnippet={cCellSum?.latestSnippet || ""}
                                  onClick={() =>
                                    openNotes({
                                      scopeType: "entity",
                                      entityType: "contractor",
                                      entityKey: cCellKey,
                                      parentEntityKey: buildRowNoteKey(item.name),
                                      entityLabel: `${item.name} — ${mLabel}`,
                                      drawerTitle: "Contractor month notes",
                                      contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                                    })
                                  }
                                />
                              )}
                              {isEditing && !isCellLocked ? (
                                <input
                                  type="text"
                                  data-grid-id="portal-outgoings"
                                  data-grid-row={rowIdx}
                                  data-grid-col={colIdx}
                                  value={isDragTarget && dragPreviewVal !== null ? formatGBP(dragPreviewVal) : val}
                                  onFocus={(e) => {
                                    setFocusedEditCell({ rowIdx, colIdx, itemKey });
                                    e.target.select();
                                  }}
                                  onChange={(e) => handleCellChange(itemKey, mIdx, e.target.value)}
                                  onKeyDown={(e) => {
                                    if (rowIdx === undefined) return;
                                    handleAlwaysRenderedGridKeyDown(e, {
                                      row: rowIdx,
                                      col: colIdx,
                                      rowCount: orderedVisibleItems.length,
                                      colCount,
                                      gridId: "portal-outgoings",
                                      allowVertical: true,
                                      wrapHorizontal: e.key === "Tab",
                                    });
                                  }}
                                  onPaste={(e) => {
                                    if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, colIdx);
                                  }}
                                  style={inlineInputStyle}
                                />
                              ) : isInlineEditingCell ? (
                                <input
                                  type="text"
                                  inputMode="decimal"
                                  autoFocus
                                  value={inlineContractorValue}
                                  onMouseDown={() => {
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                    );
                                  }}
                                  onFocus={(e) => {
                                    if (inlineContractorEdit?.selectAllOnOpen) {
                                      e.target.select();
                                    } else if (inlineContractorEdit?.caretAtEnd) {
                                      const len = e.target.value.length;
                                      try {
                                        e.target.setSelectionRange(len, len);
                                      } catch { }
                                    }
                                  }}
                                  onChange={(e) => {
                                    inlineContractorValueRef.current = e.target.value;
                                    setInlineContractorValue(e.target.value);
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => {
                                    if (e.key === "F2") {
                                      e.preventDefault();
                                      setInlineContractorEdit((prev) =>
                                        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                      );
                                      return;
                                    }
                                    const navAction = resolveSpreadsheetKeyAction(e, {
                                      quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                      allowVertical: true,
                                      allowTab: true,
                                    });
                                    if (!navAction) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    committedByKeyRef.current = true;
                                    setTimeout(() => {
                                      committedByKeyRef.current = false;
                                    }, 0);
                                    if (navAction.action === "cancel") {
                                      inlineEditCancelledRef.current = true;
                                      inlineContractorEditRef.current = null;
                                      setInlineContractorEdit(null);
                                      return;
                                    }
                                    commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                  }}
                                  onBlur={() => {
                                    if (committedByKeyRef.current) {
                                      committedByKeyRef.current = false;
                                      return;
                                    }
                                    commitInlineCellEditRef.current?.(null);
                                  }}
                                  placeholder="0"
                                  style={{ ...inlineInputStyle, border: "1.5px solid #0047AB", fontWeight: 600 }}
                                />
                              ) : isDragTarget && dragPreviewVal !== null ? (
                                formatGBP(dragPreviewVal)
                              ) : (
                                <>
                                  <span>{formatGBP(val)}</span>
                                  {(optimisticBlocks[selectedYear]?.[itemKey]?.[mIdx] ?? item.monthlyBlocks?.[selectedYear]?.[mIdx] ?? []).some((b) =>
                                    String(b?.appId || "").trim().toUpperCase().startsWith("PLACE-COMM-")
                                  ) && (
                                    <span
                                      title="Includes managed commission forecast"
                                      style={{
                                        display: "inline-block",
                                        marginLeft: "4px",
                                        padding: "0 4px",
                                        borderRadius: "4px",
                                        fontSize: "9px",
                                        fontWeight: 700,
                                        background: "#eef2ff",
                                        color: "#3730a3",
                                        border: "1px solid #c7d2fe",
                                        verticalAlign: "middle",
                                      }}
                                    >
                                      Comm.
                                    </span>
                                  )}
                                </>
                              )}

                              {showFillHandle && rowIdx !== undefined && (
                                <div
                                  data-pma-sum-ignore="true"
                                  onClick={(e) => e.stopPropagation()}
                                  onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, colIdx)}
                                  style={{
                                    position: "absolute",
                                    bottom: "-3px",
                                    right: "-3px",
                                    width: "12px",
                                    height: "12px",
                                    display: "flex",
                                    alignItems: "center",
                                    justifyContent: "center",
                                    cursor: "crosshair",
                                    zIndex: 4,
                                  }}
                                  title="Drag along row or column to copy"
                                >
                                  <div
                                    style={{
                                      width: "7px",
                                      height: "7px",
                                      background: "#0047AB",
                                      border: "1.5px solid #ffffff",
                                      borderRadius: "1px",
                                      boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                    }}
                                  />
                                </div>
                              )}
                            </td>
                          );
                        }

                        const cellNoteKey = buildCellNoteKey(item.name, mLabel);
                        const cellNoteSum = getEntitySummary(cellNoteKey);
                        const cellNoteTarget = {
                          scopeType: "entity",
                          entityType: rowEntityType,
                          entityKey: cellNoteKey,
                          parentEntityKey: buildRowNoteKey(item.name),
                          entityLabel: `${item.name} — ${mLabel}`,
                          drawerTitle: `${pageTitle} month notes`,
                          contextMeta: { category, itemName: item.name, monthLabel: mLabel },
                        };

                        const isClickable = Boolean(
                          category === "expenses" &&
                          !isEditing &&
                          isCellLocked &&
                          val &&
                          val !== "—" &&
                          val !== "" &&
                          Math.abs(parseMoney(val, thousandsSeparator)) >= 0.001
                        );
                        const showFillHandle = !isReadOnly && !isInlineEditingCell && (isActiveCell || isFocusedEdit);

                        return (
                          <td
                            key={mIdx}
                            className={!isEditing ? "pulse-note-cell" : ""}
                            data-portal-row-idx={rowIdx}
                            data-portal-col-idx={colIdx}
                            data-portal-outgoings-active={isActiveCell ? "true" : undefined}
                            data-sum-key={`out:${category}:${selectedYear}:${itemKey}:${mIdx}`}
                            data-sum-value={cellNum}
                            data-sum-currency={currencySymbol}
                            data-sum-thousands={thousandsSeparator}
                            data-sum-decimals="0"
                            onClick={(e) => {
                              if (isEditing || isInlineEditingCell) return;
                              const wasActive = isActiveCell;
                              setActiveCell({ itemKey, colIdx });
                              if (isClickable) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const ddData = buildExpenseCategoryDeepDiveData({
                                  categoryName: item.name,
                                  periodLabel: mLabel,
                                  monthIndex: mIdx,
                                  yearIndex: selectedYear,
                                  cellValue: val,
                                  outgoingsData,
                                });
                                setActivePopover({
                                  isOpen: true,
                                  targetRect: rect,
                                  title: ddData.title,
                                  period: ddData.period,
                                  total: ddData.total,
                                  items: ddData.items || [],
                                  sections: null,
                                  isLoading: Boolean(isLoading),
                                  noteTarget: cellNoteTarget,
                                  _clickParams: {
                                    categoryName: item.name,
                                    periodLabel: mLabel,
                                    mIdx,
                                    selectedYear,
                                    val,
                                    rect,
                                  },
                                });
                              } else if (wasActive && !isReadOnly && !isCellLocked) {
                                startInlineCellEdit(item, itemKey, colIdx);
                              }
                            }}
                            onDoubleClick={() => {
                              if (isEditing || isReadOnly || isCellLocked) return;
                              setActiveCell({ itemKey, colIdx });
                              startInlineCellEdit(item, itemKey, colIdx);
                            }}
                            onMouseEnter={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "none";
                            }}
                            style={{
                              position: "relative",
                              padding: "4px 4px",
                              textAlign: "right",
                              fontSize: "11px",
                              fontWeight: isDragTarget ? 700 : 400,
                              background: isDragTarget
                                ? "#dbeafe"
                                : isCellLocked
                                  ? isActiveCell
                                    ? "#e2e8f0"
                                    : "#f8fafc"
                                  : isActiveCell
                                    ? "#eff6ff"
                                    : "transparent",
                              boxShadow: isDragTarget
                                ? "inset 0 0 0 1.5px #2563eb"
                                : isActiveCell
                                  ? "inset 0 0 0 1.5px #0047AB"
                                  : "none",
                              outline: isCopiedBox && !isActiveCell ? "1.5px dashed #0047AB" : "none",
                              outlineOffset: "-2px",
                              color: isDragTarget ? "#1d4ed8" : isCellLocked ? "#64748b" : "#0f172a",
                              cursor: isEditing && isCellLocked ? "not-allowed" : isClickable ? "pointer" : isReadOnly ? "default" : "pointer",
                              textDecoration: isClickable ? "underline dashed #94a3b8 1px" : "none",
                              textUnderlineOffset: "2px",
                              verticalAlign: "top",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.12s ease",
                            }}
                            title={
                              isEditing && isCellLocked
                                ? lockTooltip
                                : isClickable
                                  ? `${mLabel} — click to view breakdown, Ctrl+C or drag corner handle to copy`
                                  : isCellLocked
                                    ? `${mLabel} is locked · Ctrl+C or drag corner handle to copy`
                                    : isReadOnly
                                      ? undefined
                                      : `${mLabel}: Click to select, double-click or type to edit, Ctrl+C/V to copy & paste, or drag corner handle to fill`
                            }
                          >
                            {!isEditing && (
                              <PulseNoteTrigger
                                variant="cell"
                                count={cellNoteSum?.count || 0}
                                openNotifyCount={cellNoteSum?.openNotifyCount || 0}
                                unreadReplyCount={cellNoteSum?.unreadReplyCount || 0}
                                latestSnippet={cellNoteSum?.latestSnippet || ""}
                                onClick={() => openNotes(cellNoteTarget)}
                              />
                            )}
                            {isEditing && !isCellLocked ? (
                              <input
                                type="text"
                                data-grid-id="portal-outgoings"
                                data-grid-row={rowIdx}
                                data-grid-col={colIdx}
                                value={isDragTarget && dragPreviewVal !== null ? formatGBP(dragPreviewVal) : val}
                                onFocus={(e) => {
                                  setFocusedEditCell({ rowIdx, colIdx, itemKey });
                                  e.target.select();
                                }}
                                onChange={(e) => handleCellChange(itemKey, mIdx, e.target.value)}
                                onKeyDown={(e) => {
                                  if (rowIdx === undefined) return;
                                  handleAlwaysRenderedGridKeyDown(e, {
                                    row: rowIdx,
                                    col: colIdx,
                                    rowCount: orderedVisibleItems.length,
                                    colCount,
                                    gridId: "portal-outgoings",
                                    allowVertical: true,
                                    wrapHorizontal: e.key === "Tab",
                                  });
                                }}
                                onPaste={(e) => {
                                  if (rowIdx !== undefined) handleBatchEditPaste(e, rowIdx, colIdx);
                                }}
                                style={inlineInputStyle}
                              />
                            ) : isInlineEditingCell ? (
                              <input
                                type="text"
                                inputMode="decimal"
                                autoFocus
                                value={inlineContractorValue}
                                onMouseDown={() => {
                                  setInlineContractorEdit((prev) =>
                                    prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                  );
                                }}
                                onFocus={(e) => {
                                  if (inlineContractorEdit?.selectAllOnOpen) {
                                    e.target.select();
                                  } else if (inlineContractorEdit?.caretAtEnd) {
                                    const len = e.target.value.length;
                                    try {
                                      e.target.setSelectionRange(len, len);
                                    } catch { }
                                  }
                                }}
                                onChange={(e) => {
                                  inlineContractorValueRef.current = e.target.value;
                                  setInlineContractorValue(e.target.value);
                                }}
                                onClick={(e) => e.stopPropagation()}
                                onDoubleClick={(e) => e.stopPropagation()}
                                onKeyDown={(e) => {
                                  if (e.key === "F2") {
                                    e.preventDefault();
                                    setInlineContractorEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                    );
                                    return;
                                  }
                                  const navAction = resolveSpreadsheetKeyAction(e, {
                                    quickEntryMode: Boolean(inlineContractorEdit?.quickEntry),
                                    allowVertical: true,
                                    allowTab: true,
                                  });
                                  if (!navAction) return;
                                  e.preventDefault();
                                  e.stopPropagation();
                                  committedByKeyRef.current = true;
                                  setTimeout(() => {
                                    committedByKeyRef.current = false;
                                  }, 0);
                                  if (navAction.action === "cancel") {
                                    inlineEditCancelledRef.current = true;
                                    inlineContractorEditRef.current = null;
                                    setInlineContractorEdit(null);
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                }}
                                onBlur={() => {
                                  if (committedByKeyRef.current) {
                                    committedByKeyRef.current = false;
                                    return;
                                  }
                                  commitInlineCellEditRef.current?.(null);
                                }}
                                placeholder="0"
                                style={{ ...inlineInputStyle, border: "1.5px solid #0047AB", fontWeight: 600 }}
                              />
                            ) : isDragTarget && dragPreviewVal !== null ? (
                              formatGBP(dragPreviewVal)
                            ) : (
                              formatGBP(val)
                            )}

                            {showFillHandle && rowIdx !== undefined && (
                              <div
                                data-pma-sum-ignore="true"
                                onClick={(e) => e.stopPropagation()}
                                onMouseDown={(e) => handleDragFillMouseDown(e, item, itemKey, rowIdx, colIdx)}
                                style={{
                                  position: "absolute",
                                  bottom: "-3px",
                                  right: "-3px",
                                  width: "12px",
                                  height: "12px",
                                  display: "flex",
                                  alignItems: "center",
                                  justifyContent: "center",
                                  cursor: "crosshair",
                                  zIndex: 4,
                                }}
                                title="Drag along row or column to copy"
                              >
                                <div
                                  style={{
                                    width: "7px",
                                    height: "7px",
                                    background: "#0047AB",
                                    border: "1.5px solid #ffffff",
                                    borderRadius: "1px",
                                    boxShadow: "0 1px 2px rgba(0,0,0,0.25)",
                                  }}
                                />
                              </div>
                            )}
                          </td>
                        );
                      })}

                      {/* Row Total */}
                      <td
                        data-sum-key={`out_tot:${category}:${selectedYear}:${itemKey}`}
                        data-sum-value={liveTotal}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        style={{
                          padding: "6px 8px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#0047AB",
                          fontSize: "11.5px",
                          background: idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                          verticalAlign: "top",
                        }}
                      >
                        {formatGBP(liveTotal)}
                      </td>
                    </tr>
                  );
                };

                if (isGroupedContractors) {
                  if (visibleContractorGroups.length === 0 && !showMakingUpCosInTable) {
                    return (
                      <tr>
                        <td
                          colSpan={totalColSpan}
                          style={{ padding: "2rem", textAlign: "center", color: "#64748b" }}
                        >
                          {unusedMasterItems.length > 0
                            ? `No active contractors in ${fyLabels[selectedYear] || "this financial year"}.`
                            : "No contractors found."}
                        </td>
                      </tr>
                    );
                  }
                  return visibleContractorGroups.map((grp) => {
                    const isCollapsed = collapsedCategories.has(grp.key);
                    const subtotals = computeCategoryMonthlySubtotals(grp.items, {
                      selectedYear,
                      monthCount: monthHeaders.length,
                      isEditing,
                      editValues,
                      optimisticAllocs,
                      thousandsSeparator,
                      getItemKey: (c, localIdx) => resolveItemKey(c, localIdx),
                      parseMoneyFn: parseMoney,
                    });

                    const catUuid = grp.outgoingItemUuid || "";
                    const canDragThisCat = Boolean(canDragContractors && !grp.isUncategorised && catUuid);
                    const isDraggingThisCat =
                      contractorRowDrag?.kind === "category" && contractorRowDrag.id === catUuid;
                    const isCatReorderDropTarget =
                      contractorRowDrag?.kind === "category" &&
                      !grp.isUncategorised &&
                      catUuid &&
                      contractorRowDrag.id !== catUuid &&
                      contractorRowDrag.overKind === "category" &&
                      contractorRowDrag.overId === catUuid;
                    const isContractorOverCatHeader =
                      contractorRowDrag?.kind === "contractor" &&
                      contractorRowDrag.overKind === "category" &&
                      contractorRowDrag.overId === grp.key;
                    const isContractorOverEmptyCat =
                      contractorRowDrag?.kind === "contractor" &&
                      contractorRowDrag.overKind === "category-empty" &&
                      contractorRowDrag.overId === grp.key;
                    const catDropBoxShadow = isContractorOverCatHeader
                      ? "inset 0 0 0 2px #2563eb"
                      : isCatReorderDropTarget && contractorRowDrag.position === "before"
                        ? "inset 0 2.5px 0 #1d4ed8"
                        : isCatReorderDropTarget && contractorRowDrag.position === "after"
                          ? "inset 0 -2.5px 0 #1d4ed8"
                          : undefined;
                    const isRecentlyMovedCat = Boolean(catUuid && recentlyMovedId === catUuid);
                    const catBg = isContractorOverCatHeader ? "#dbeafe" : isRecentlyMovedCat ? "#dbeafe" : "#eef4ff";

                    return (
                      <React.Fragment key={grp.key}>
                        <tr
                          draggable={canDragThisCat}
                          onDragStart={(e) => {
                            if (!canDragThisCat || dragArmedKeyRef.current !== `cat:${catUuid}`) {
                              e.preventDefault();
                              return;
                            }
                            e.dataTransfer.effectAllowed = "move";
                            e.dataTransfer.setData("text/plain", catUuid);
                            const dragPayload = {
                              kind: "category",
                              id: catUuid,
                              overKind: null,
                              overId: null,
                              position: null,
                            };
                            contractorRowDragRef.current = dragPayload;
                            setContractorRowDrag(dragPayload);
                          }}
                          onDragOver={(e) => {
                            const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                            if (!canDragContractors || !activeDrag) return;
                            if (activeDrag.kind === "category") {
                              if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (
                                activeDrag.overKind !== "category" ||
                                activeDrag.overId !== catUuid ||
                                activeDrag.position !== pos
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category", overId: catUuid, position: pos };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            } else if (activeDrag.kind === "contractor") {
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (
                                activeDrag.overKind !== "category" ||
                                activeDrag.overId !== grp.key ||
                                activeDrag.position !== "inside"
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category", overId: grp.key, position: "inside" };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            }
                          }}
                          onDrop={(e) => {
                            const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                            if (!canDragContractors || !activeDrag) return;
                            if (activeDrag.kind === "category") {
                              if (grp.isUncategorised || !catUuid || activeDrag.id === catUuid) return;
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderCategoryDrag(draggedId, catUuid, pos);
                            } else if (activeDrag.kind === "contractor") {
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderContractorDrag({
                                contractorUuid: draggedId,
                                targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                insertPosition: "start",
                                expandCategoryKey: grp.key,
                              });
                            }
                          }}
                          onDragEnd={() => {
                            contractorRowDragRef.current = null;
                            setContractorRowDrag(null);
                            dragArmedKeyRef.current = null;
                          }}
                          style={{
                            background: catBg,
                            borderTop: "1px solid #dbeafe",
                            borderBottom: "1px solid #dbeafe",
                            opacity: isDraggingThisCat ? 0.45 : 1,
                            boxShadow: catDropBoxShadow,
                            transition: "background-color 0.35s ease",
                          }}
                        >
                          <td
                            style={{
                              padding: "7px 8px",
                              position: "sticky",
                              left: 0,
                              background: catBg,
                              zIndex: 5,
                              borderRight: "1px solid #dbeafe",
                              color: "#1e3a8a",
                              fontWeight: 700,
                              fontSize: "12px",
                              boxShadow: catDropBoxShadow,
                              transition: "background-color 0.35s ease",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", justifyContent: "space-between" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "5px", minWidth: 0, flex: 1 }}>
                                {!isReadOnly && !isEditing && !grp.isUncategorised && catUuid && (
                                  <span
                                    data-testid={`portal-category-grip-${catUuid}`}
                                    data-pma-sum-ignore="true"
                                    onMouseDown={(e) => {
                                      e.stopPropagation();
                                      if (canDragThisCat) {
                                        dragArmedKeyRef.current = `cat:${catUuid}`;
                                      }
                                    }}
                                    title="Drag to reorder category"
                                    style={{
                                      display: "inline-flex",
                                      alignItems: "center",
                                      justifyContent: "center",
                                      padding: "2px 2px",
                                      color: "#64748b",
                                      cursor: "grab",
                                      flexShrink: 0,
                                      borderRadius: "3px",
                                    }}
                                  >
                                    <DragGripIcon size={11} />
                                  </span>
                                )}
                                <button
                                  type="button"
                                  onClick={() => toggleCategoryCollapse(grp.key)}
                                  style={{
                                    display: "inline-flex",
                                    alignItems: "center",
                                    gap: "6px",
                                    background: "none",
                                    border: "none",
                                    padding: 0,
                                    cursor: "pointer",
                                    color: "#1e3a8a",
                                    fontWeight: 700,
                                    fontSize: "12px",
                                    textAlign: "left",
                                    minWidth: 0,
                                  }}
                                  title={isCollapsed ? "Expand category" : "Collapse category"}
                                >
                                  <span style={{ fontSize: "10px", lineHeight: 1 }}>{isCollapsed ? "▶" : "▼"}</span>
                                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{grp.name}</span>
                                  <span
                                    style={{
                                      background: "#dbeafe",
                                      color: "#1e40af",
                                      borderRadius: "999px",
                                      padding: "1px 6px",
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      flexShrink: 0,
                                    }}
                                  >
                                    {grp.items.length}
                                  </span>
                                </button>
                              </div>
                              {!isReadOnly && !grp.isUncategorised && (
                                <button
                                  type="button"
                                  onClick={() => {
                                    setAddContractorDefaultCategory(grp.name);
                                    setShowAddContractorModal(true);
                                  }}
                                  style={{
                                    background: "#ffffff",
                                    border: "1px solid #bfdbfe",
                                    color: "#1d4ed8",
                                    borderRadius: "4px",
                                    padding: "1px 6px",
                                    fontSize: "10.5px",
                                    fontWeight: 600,
                                    cursor: "pointer",
                                    flexShrink: 0,
                                  }}
                                  title="Add contractor to this category"
                                >
                                  + Add
                                </button>
                              )}
                            </div>
                          </td>
                          {showDeliveryPct && <td style={{ background: catBg }} />}
                          {monthHeaders.map((_, mIdx) => {
                            const subVal = subtotals.monthlyTotals[mIdx] || 0;
                            return (
                              <td
                                key={mIdx}
                                data-sum-key={`out_sub:${grp.key}:${selectedYear}:${mIdx}`}
                                data-sum-value={subVal}
                                data-sum-currency={currencySymbol}
                                data-sum-thousands={thousandsSeparator}
                                data-sum-decimals="0"
                                style={{
                                  padding: "7px 4px",
                                  textAlign: "right",
                                  color: "#1e3a8a",
                                  fontWeight: 700,
                                  fontSize: "11px",
                                }}
                              >
                                {formatGBP(subVal)}
                              </td>
                            );
                          })}
                          <td
                            data-sum-key={`out_sub_tot:${grp.key}:${selectedYear}`}
                            data-sum-value={subtotals.fyTotal || 0}
                            data-sum-currency={currencySymbol}
                            data-sum-thousands={thousandsSeparator}
                            data-sum-decimals="0"
                            style={{
                              padding: "7px 8px",
                              textAlign: "right",
                              color: "#1e3a8a",
                              fontWeight: 800,
                              fontSize: "11.5px",
                              background: catBg,
                            }}
                          >
                            {formatGBP(subtotals.fyTotal || 0)}
                          </td>
                        </tr>
                        {!isCollapsed && grp.items.length === 0 && (
                          <tr
                            onDragOver={(e) => {
                              const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                              if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (
                                activeDrag.overKind !== "category-empty" ||
                                activeDrag.overId !== grp.key
                              ) {
                                const updatedDrag = { ...activeDrag, overKind: "category-empty", overId: grp.key, position: "inside" };
                                contractorRowDragRef.current = updatedDrag;
                                setContractorRowDrag(updatedDrag);
                              }
                            }}
                            onDrop={(e) => {
                              const activeDrag = contractorRowDragRef.current || contractorRowDrag;
                              if (!canDragContractors || activeDrag?.kind !== "contractor") return;
                              e.preventDefault();
                              const draggedId = activeDrag.id;
                              contractorRowDragRef.current = null;
                              setContractorRowDrag(null);
                              dragArmedKeyRef.current = null;
                              handleReorderContractorDrag({
                                contractorUuid: draggedId,
                                targetCategoryName: grp.isUncategorised ? "" : grp.name,
                                insertPosition: "start",
                                expandCategoryKey: grp.key,
                              });
                            }}
                            style={{
                              background: isContractorOverEmptyCat ? "#eff6ff" : "#fafcff",
                              borderBottom: "1px solid #f1f5f9",
                              boxShadow: isContractorOverEmptyCat ? "inset 0 0 0 2px #2563eb" : undefined,
                            }}
                          >
                            <td
                              colSpan={totalColSpan}
                              style={{
                                padding: "8px 24px",
                                color: isContractorOverEmptyCat ? "#1d4ed8" : "#64748b",
                                fontSize: "11.5px",
                                fontStyle: "italic",
                              }}
                            >
                              No contractors in this category yet.
                            </td>
                          </tr>
                        )}
                        {!isCollapsed &&
                          grp.items.map((item) => {
                            const globalIdx = tableItems.indexOf(item);
                            return renderSingleItemRow(item, globalIdx >= 0 ? globalIdx : 0);
                          })}
                      </React.Fragment>
                    );
                  });
                }

                if (tableItems.length === 0 && !showMakingUpCosInTable) {
                  return (
                    <tr>
                      <td
                        colSpan={totalColSpan}
                        style={{ padding: "2.5rem", textAlign: "center", color: "#64748b" }}
                      >
                        No {topLeftLabel ? topLeftLabel.toLowerCase() : pageTitle.toLowerCase()} items found.
                      </td>
                    </tr>
                  );
                }

                if (tableItems.length === 0) return null;

                return tableItems.map((item, idx) => renderSingleItemRow(item, idx));
              })()}

              {/* Making up CoS Row (non-editable, above Total) */}
              {showMakingUpCosInTable && (
                <tr
                  data-testid="portal-making-up-cos-row"
                  style={{
                    background: "#f8fafc",
                    borderTop: "1.5px solid #cbd5e1",
                    borderBottom: "1px solid #e2e8f0",
                  }}
                >
                  <td
                    style={{
                      padding: "7px 8px",
                      position: "sticky",
                      left: 0,
                      background: "#f8fafc",
                      zIndex: 5,
                      borderRight: "1px solid #e2e8f0",
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                      <span
                        style={{
                          fontWeight: 700,
                          color: "#1e293b",
                          fontSize: "11.5px",
                          lineHeight: 1.25,
                        }}
                      >
                        Making up CoS
                      </span>
                      <div style={{ display: "flex", alignItems: "center", gap: "4px" }}>
                        <span style={{ fontSize: "10.5px", color: "#64748b", fontWeight: 500 }}>
                          Target:
                        </span>
                        <span
                          data-testid="making-up-cos-target-pct"
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            background: "#eff6ff",
                            border: "1px solid #bfdbfe",
                            borderRadius: "4px",
                            padding: "0px 5px",
                            fontSize: "10.5px",
                            fontWeight: 700,
                            color: "#1d4ed8",
                            lineHeight: 1.4,
                          }}
                        >
                          {makingUpCosRow.targetPctLabel}
                        </span>
                      </div>
                    </div>
                  </td>

                  {showDeliveryPct && <td></td>}

                  {monthHeaders.map((_, mIdx) => {
                    const amt = makingUpCosRow.monthlyAmounts[mIdx] || 0;
                    const isHardZero = Boolean(makingUpCosRow.hardZeroMonths[mIdx]);
                    const isZeroAmt = Math.abs(amt) < 0.005;

                    return (
                      <td
                        key={mIdx}
                        data-sum-key={`out_making_up_cos:${selectedYear}:${mIdx}`}
                        data-sum-value={amt}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        title={isHardZero ? "Set to zero for this month" : undefined}
                        style={{
                          padding: "7px 4px",
                          textAlign: "right",
                          fontSize: "11px",
                          fontWeight: isZeroAmt ? 500 : 600,
                          color: isHardZero || isZeroAmt ? "#94a3b8" : "#334155",
                          fontVariantNumeric: "tabular-nums",
                          cursor: "default",
                        }}
                      >
                        {formatGBP(amt)}
                      </td>
                    );
                  })}

                  <td
                    data-sum-key={`out_making_up_cos_tot:${selectedYear}`}
                    data-sum-value={makingUpCosRow.fyTotal}
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="0"
                    style={{
                      padding: "7px 8px",
                      textAlign: "right",
                      fontWeight: 700,
                      fontSize: "11px",
                      color: Math.abs(makingUpCosRow.fyTotal) < 0.005 ? "#94a3b8" : "#1e293b",
                      background: "#f8fafc",
                      fontVariantNumeric: "tabular-nums",
                    }}
                  >
                    {formatGBP(makingUpCosRow.fyTotal)}
                  </td>
                </tr>
              )}

              {/* Total Row */}
              {showTotalRow && (tableItems.length > 0 || showMakingUpCosInTable) && (
                <tr
                  style={{
                    background: "#f8fafc",
                    borderTop: "2px solid #cbd5e1",
                    fontWeight: 700,
                  }}
                >
                  <td
                    style={{
                      padding: "8px 8px",
                      position: "sticky",
                      left: 0,
                      background: "#f8fafc",
                      zIndex: 5,
                      borderRight: "1px solid #e2e8f0",
                      color: "#0047AB",
                      fontWeight: 800,
                      fontSize: "11.5px",
                    }}
                  >
                    Total
                  </td>

                  {showDeliveryPct && <td></td>}

                  {monthHeaders.map((_, mIdx) => {
                    const colTotal =
                      tableItems.reduce((sum, item, idx) => {
                        const itemKey = getOutgoingItemKey(item, idx);
                        const optAllocs = optimisticAllocs[selectedYear]?.[itemKey];
                        const origAllocs = optAllocs || item.allocations?.[selectedYear] || item.monthlyAllocations || [];
                        const val = isEditing ? (editValues[itemKey]?.[mIdx] ?? origAllocs[mIdx]) : origAllocs[mIdx];
                        return sum + parseMoney(val, thousandsSeparator);
                      }, 0) + (showMakingUpCosInTable ? (makingUpCosRow.monthlyAmounts[mIdx] || 0) : 0);

                    return (
                      <td
                        key={mIdx}
                        data-sum-key={`out_coltot:${category}:${topLeftLabel || "main"}:${selectedYear}:${mIdx}`}
                        data-sum-value={colTotal}
                        data-sum-currency={currencySymbol}
                        data-sum-thousands={thousandsSeparator}
                        data-sum-decimals="0"
                        style={{
                          padding: "8px 4px",
                          textAlign: "right",
                          color: "#0047AB",
                          fontWeight: 700,
                          fontSize: "11px",
                        }}
                      >
                        {formatGBP(colTotal)}
                      </td>
                    );
                  })}

                  <td
                    data-sum-key={`out_grandtot:${category}:${topLeftLabel || "main"}:${selectedYear}`}
                    data-sum-value={grandTotal}
                    data-sum-currency={currencySymbol}
                    data-sum-thousands={thousandsSeparator}
                    data-sum-decimals="0"
                    style={{
                      padding: "8px 8px",
                      textAlign: "right",
                      color: "#0047AB",
                      fontWeight: 800,
                      fontSize: "11.5px",
                      background: "#f8fafc",
                    }}
                  >
                    {formatGBP(grandTotal)}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      </div>
    );
  };

  const renderContractorsSwitcher = () => (
    <div
      className="portal-contractors-switcher"
      role="tablist"
      aria-label="Contractors view"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: "4px",
        background: "#f1f5f9",
        border: "1px solid #cbd5e1",
        borderRadius: "8px",
        padding: "3px",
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
              setContractorsSubMode(opt.id);
            }}
            style={{
              border: "none",
              borderRadius: "6px",
              padding: "5px 12px",
              fontSize: "12.5px",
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
  );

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
      <span style={{ fontSize: "12px", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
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
          fontSize: "12px",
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
        fontSize: "12.5px",
        fontWeight: 600,
        cursor: "pointer",
        boxShadow: "0 1px 2px rgba(0, 71, 171, 0.08)",
        whiteSpace: "nowrap",
      }}
    >
      <span style={{ fontSize: "15px", lineHeight: "1", fontWeight: 700 }}>+</span>
      <span>Add new contractor</span>
    </button>
  );

  return (
    <div ref={quickSumScopeRef} style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
      {/* Deep Dive Popover for Expenses (only when not in edit mode) */}
      {category === "expenses" && !isEditing && (
        <DeepDivePopover
          isOpen={Boolean(activePopover?.isOpen)}
          targetRect={activePopover?.targetRect}
          title={activePopover?.title}
          period={activePopover?.period}
          total={activePopover?.total}
          items={activePopover?.items || []}
          sections={activePopover?.sections}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          onClose={() => setActivePopover(null)}
          isLoading={Boolean(isLoading || activePopover?.isLoading)}
          noteTarget={activePopover?.noteTarget || null}
        />
      )}

      {/* Action Bar */}
      <div
        className="portal-page-header"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: "8px",
          padding: embedded ? "0.25rem 0 0" : "0.25rem 0",
          ...(embedded ? { borderTop: "1px solid #e2e8f0", paddingTop: "1rem" } : {}),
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
          {embedded ? (
            <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
              <h3 style={{ margin: 0, fontSize: "1.15rem", fontWeight: 700, color: "#0047AB" }}>
                {sectionTitle || pageTitle}
              </h3>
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
                  style={{ width: "24px", height: "24px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear > 1 ? "#0047AB" : "#94a3b8", cursor: selectedYear > 1 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                </button>
                <span style={{ fontSize: "12px", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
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
                  style={{ width: "24px", height: "24px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear < maxOutgoingsYear ? "#0047AB" : "#94a3b8", cursor: selectedYear < maxOutgoingsYear ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                </button>
              </div>
            </div>
          ) : (
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              {pageTitle}
            </h2>
          )}

          {/* Controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            {!isReadOnly && showMonthlyContractorsSection && pendingDirectSavesCount > 0 && (
              <span
                style={{
                  fontSize: "11.5px",
                  fontWeight: 600,
                  color: "#0047AB",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "999px",
                  padding: "3px 9px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                }}
              >
                <Spinner size={11} color="#0047AB" />
                <span>Saving...</span>
              </span>
            )}

            {!isReadOnly && showMonthlyContractorsSection && (
              isEditing ? (editUndoStack.length > 0 || editRedoStack.length > 0) : (undoStack.length > 0 || redoStack.length > 0)
            ) && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                <button
                  type="button"
                  onClick={isEditing ? handleBatchEditUndo : handleDirectUndo}
                  disabled={isEditing ? editUndoStack.length === 0 : undoStack.length === 0}
                  title="Undo (Ctrl+Z)"
                  aria-label="Undo"
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: (isEditing ? editUndoStack.length === 0 : undoStack.length === 0) ? "#94a3b8" : "#334155",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: (isEditing ? editUndoStack.length === 0 : undoStack.length === 0) ? "default" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M3 7v6h6" />
                    <path d="M21 17a9 9 0 0 0-9-9 9 9 0 0 0-6 2.3L3 13" />
                  </svg>
                  <span>Undo</span>
                </button>
                <button
                  type="button"
                  onClick={isEditing ? handleBatchEditRedo : handleDirectRedo}
                  disabled={isEditing ? editRedoStack.length === 0 : redoStack.length === 0}
                  title="Redo (Ctrl+Y)"
                  aria-label="Redo"
                  style={{
                    background: "#ffffff",
                    border: "1px solid #cbd5e1",
                    color: (isEditing ? editRedoStack.length === 0 : redoStack.length === 0) ? "#94a3b8" : "#334155",
                    padding: "4px 8px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    fontWeight: 600,
                    cursor: (isEditing ? editRedoStack.length === 0 : redoStack.length === 0) ? "default" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "4px",
                  }}
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 7v6h-6" />
                    <path d="M3 17a9 9 0 0 1 9-9 9 9 0 0 1 6 2.3L21 13" />
                  </svg>
                  <span>Redo</span>
                </button>
              </div>
            )}
            {isEditing && (
              <>
                <button
                  type="button"
                  onClick={handleCancelEdit}
                  disabled={isSaving}
                  style={{
                    background: "#f1f5f9",
                    border: "1px solid #cbd5e1",
                    color: "#475569",
                    padding: "5px 12px",
                    borderRadius: "6px",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>

                <button
                  type="button"
                  onClick={() => handleSaveData(false)}
                  disabled={isSaving}
                  style={{
                    background: "#16a34a",
                    border: "none",
                    color: "#ffffff",
                    padding: "5px 16px",
                    borderRadius: "6px",
                    fontSize: "12.5px",
                    fontWeight: 700,
                    cursor: isSaving ? "wait" : "pointer",
                    display: "flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {isSaving ? <Spinner size={14} color="#ffffff" /> : <span>✓</span>}
                  <span>{isSaving ? "Saving..." : "Save"}</span>
                </button>
              </>
            )}

            {!isEditing && !isReadOnly && showMonthlyContractorsSection && (
              <button
                type="button"
                onClick={handleStartEdit}
                title={`Edit ${pageTitle.toLowerCase()}`}
                aria-label={`Edit ${pageTitle.toLowerCase()}`}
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
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
              </button>
            )}

            <PulseNoteTrigger
              variant="toolbar"
              title={
                category === "contractors"
                  ? effectiveContractorsSubMode === "jobs"
                    ? "Job-based contractor notes"
                    : "Monthly contractor notes"
                  : category === "dividends"
                    ? "Dividend notes"
                    : "Expense notes"
              }
              onClick={() =>
                openAllNotes({
                  entityType:
                    category === "contractors" && effectiveContractorsSubMode === "jobs"
                      ? "job_expense"
                      : rowEntityType,
                })
              }
            />

            {!embedded && (
              <button
                type="button"
                className="refresh-btn no-click-spinner"
                onClick={() => {
                  if (category === "contractors" && effectiveContractorsSubMode === "jobs") {
                    onRefreshDirectCosts?.();
                  } else {
                    onRefresh?.();
                    if (isContractorsStackedEligible) onRefreshDirectCosts?.();
                  }
                }}
                disabled={isLoading || isSaving || loadingDirectCosts}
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
                    animation: (isLoading || loadingDirectCosts) ? "spin 1s linear infinite" : "none",
                  }}
                >
                  <path d="M23 4v6h-6" />
                  <path d="M1 20v-6h6" />
                  <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                </svg>
              </button>
            )}

            {(showMonthlyContractorsSection || (category === "contractors" && effectiveContractorsSubMode === "jobs" && hasJobBasedContractors)) && (
              <button
                type="button"
                onClick={() => {
                  if (category === "contractors" && effectiveContractorsSubMode === "jobs") {
                    jobCsvExportRef.current?.download?.();
                  } else {
                    handleDownloadCSV();
                  }
                }}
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
            )}

            {embedded && typeof onToggleCollapse === "function" && !isEditing && (
              <button
                type="button"
                onClick={onToggleCollapse}
                style={{
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  color: "#475569",
                  padding: "4px 10px",
                  borderRadius: "6px",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  fontFamily: "inherit",
                }}
              >
                <span>Hide</span>
                <span aria-hidden="true" style={{ fontSize: "10px" }}>▴</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {saveError && (
        <div
          style={{
            background: "#fef2f2",
            border: "1px solid #fecaca",
            borderRadius: "6px",
            padding: "0.6rem 0.85rem",
            color: "#991b1b",
            fontSize: "12px",
          }}
        >
          {saveError}
        </div>
      )}

      {gridNotice && (
        <div
          role="status"
          aria-live="polite"
          style={{
            background: "#fffbeb",
            border: "1px solid #fde68a",
            borderRadius: "6px",
            padding: "0.5rem 0.85rem",
            color: "#92400e",
            fontSize: "12px",
            fontWeight: 600,
          }}
        >
          {gridNotice}
        </div>
      )}

      {/* Main Table(s) */}
      <div style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>

        <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%" }}>
          {category === "expenses" ? (
            <>
              {expensesKpis && (
                <div
                  className="portal-kpi-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                    gap: "12px",
                  }}
                >
                  {/* Card 1: Overheads this month */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      minHeight: "96px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Overheads this month
                      </span>
                      <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                        {expensesKpis.thisMonth.label || "Current month"}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15 }}>
                      {formatGBP(expensesKpis.thisMonth.netAmount)}
                      <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>
                      {expensesKpis.thisMonth.inWindow ? (
                        <>
                          {expensesKpis.thisMonth.activeCount}{" "}
                          {expensesKpis.thisMonth.activeCount === 1 ? "category" : "categories"} ·{" "}
                          {expensesKpis.thisMonth.isReconciled ? "Actual (reconciled)" : "Forecast"}
                        </>
                      ) : (
                        "Outside schedule window"
                      )}
                    </div>
                    {expensesKpis.thisMonth.inWindow && expensesKpis.thisMonth.prevMonthInWindow && (
                      <div
                        style={{
                          fontSize: "11.5px",
                          marginTop: "2px",
                          fontWeight: 600,
                          color:
                            Math.abs(expensesKpis.thisMonth.deltaVsPrevNet) < 0.5
                              ? "#64748b"
                              : expensesKpis.thisMonth.deltaVsPrevNet > 0
                                ? "#b91c1c"
                                : "#15803d",
                        }}
                      >
                        {Math.abs(expensesKpis.thisMonth.deltaVsPrevNet) < 0.5
                          ? `Flat vs ${expensesKpis.thisMonth.prevMonthLabel || "last month"}`
                          : `${expensesKpis.thisMonth.deltaVsPrevNet > 0 ? "+" : "-"}${formatGBP(Math.abs(expensesKpis.thisMonth.deltaVsPrevNet))}${
                            expensesKpis.thisMonth.deltaVsPrevPct !== null
                              ? ` (${expensesKpis.thisMonth.deltaVsPrevPct > 0 ? "+" : ""}${expensesKpis.thisMonth.deltaVsPrevPct}%)`
                              : ""
                          } vs ${expensesKpis.thisMonth.prevMonthLabel || "last month"}`}
                      </div>
                    )}
                  </div>

                  {/* Card 2: Next month overheads */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      minHeight: "96px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Next month overheads
                      </span>
                      <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                        {expensesKpis.nextMonth.label || "Next month"}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
                      {formatGBP(expensesKpis.nextMonth.netAmount)}
                      <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>
                      {expensesKpis.nextMonth.inWindow ? (
                        <>
                          {expensesKpis.nextMonth.activeCount}{" "}
                          {expensesKpis.nextMonth.activeCount === 1 ? "category" : "categories"} ·{" "}
                          {formatGBP(expensesKpis.nextMonth.grossAmount)} incl. VAT
                        </>
                      ) : (
                        "Outside schedule window"
                      )}
                    </div>
                    {expensesKpis.thisMonth.inWindow && expensesKpis.nextMonth.inWindow && (
                      <div
                        style={{
                          fontSize: "11.5px",
                          marginTop: "2px",
                          fontWeight: 600,
                          color:
                            Math.abs(expensesKpis.nextMonth.deltaNet) < 0.5
                              ? "#64748b"
                              : expensesKpis.nextMonth.deltaNet > 0
                                ? "#b91c1c"
                                : "#15803d",
                        }}
                      >
                        {Math.abs(expensesKpis.nextMonth.deltaNet) < 0.5
                          ? `Flat vs ${expensesKpis.thisMonth.label || "this month"}`
                          : `${expensesKpis.nextMonth.deltaNet > 0 ? "+" : "-"}${formatGBP(Math.abs(expensesKpis.nextMonth.deltaNet))}${
                            expensesKpis.nextMonth.deltaPct !== null
                              ? ` (${expensesKpis.nextMonth.deltaPct > 0 ? "+" : ""}${expensesKpis.nextMonth.deltaPct}%)`
                              : ""
                          } vs ${expensesKpis.thisMonth.label || "this month"}`}
                      </div>
                    )}
                  </div>

                  {/* Card 3: Selected FY overheads */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      minHeight: "96px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Selected FY overheads
                      </span>
                      <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: 600 }}>
                        {expensesKpis.selectedFy.fyLabel}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
                      {formatGBP(expensesKpis.selectedFy.netAmount)}
                      <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                        excl. VAT
                      </span>
                    </div>
                    <div style={{ fontSize: "12px", color: "#64748b" }}>
                      Avg {formatGBP(expensesKpis.selectedFy.avgMonthlyNet)} / month ·{" "}
                      {formatGBP(expensesKpis.selectedFy.grossAmount)} incl. VAT
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                      {formatGBP(expensesKpis.selectedFy.actualsNet)} actuals ·{" "}
                      {formatGBP(expensesKpis.selectedFy.forecastNet)} forecast remaining
                    </div>
                  </div>

                  {/* Card 4: Largest overhead category */}
                  <div
                    className="portal-kpi-card"
                    style={{
                      background: "#ffffff",
                      border: "1px solid #e2e8f0",
                      borderRadius: "10px",
                      padding: "10px 14px",
                      minHeight: "96px",
                      boxSizing: "border-box",
                      boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                      display: "flex",
                      flexDirection: "column",
                      gap: "2px",
                      minWidth: 0,
                    }}
                  >
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                        Largest overhead category
                      </span>
                      <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                        {expensesKpis.largestCategory.fyLabel}
                      </span>
                    </div>
                    <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15 }}>
                      {formatGBP(expensesKpis.largestCategory.netAmount)}
                      {expensesKpis.largestCategory.hasData && (
                        <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          {expensesKpis.largestCategory.sharePct}% of overheads
                        </span>
                      )}
                    </div>
                    <div
                      title={expensesKpis.largestCategory.name || undefined}
                      style={{
                        fontSize: "12px",
                        fontWeight: 700,
                        color: expensesKpis.largestCategory.hasData ? "#0f172a" : "#64748b",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      {expensesKpis.largestCategory.hasData
                        ? expensesKpis.largestCategory.name
                        : "No overheads recorded"}
                    </div>
                    <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                      {expensesKpis.largestCategory.hasData
                        ? `Avg ${formatGBP(expensesKpis.largestCategory.avgMonthlyNet)} / month · ${expensesKpis.largestCategory.activeCategoryCount} active ${expensesKpis.largestCategory.activeCategoryCount === 1 ? "category" : "categories"}`
                        : "0 active categories"}
                    </div>
                  </div>
                </div>
              )}
              <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
                {/* Row directly above expenses table: FY selector + Show unused (left) & Add new expense category (right) */}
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
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    {renderFySelector()}
                    {renderShowUnusedPill()}
                  </div>

                  {!isReadOnly && (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <button
                        type="button"
                        onClick={() => setShowAddExpenseModal(true)}
                        disabled={isSaving}
                        style={{
                          display: "flex",
                          alignItems: "center",
                          gap: "6px",
                          background: "#ffffff",
                          border: "1px solid #0047AB",
                          color: "#0047AB",
                          padding: "5px 12px",
                          borderRadius: "6px",
                          fontSize: "12.5px",
                          fontWeight: 600,
                          cursor: isSaving ? "not-allowed" : "pointer",
                          boxShadow: "0 1px 2px rgba(0, 71, 171, 0.08)",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span style={{ fontSize: "15px", lineHeight: "1", fontWeight: 700 }}>+</span>
                        <span>Add new expense category</span>
                      </button>
                    </div>
                  )}
                </div>

                {visibleItemsList.length === 0 && unusedMasterItems.length > 0 && !showUnusedItems && (
                  <div
                    style={{
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      borderRadius: "10px",
                      padding: "12px 16px",
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      flexWrap: "wrap",
                      gap: "10px",
                    }}
                  >
                    <div style={{ fontSize: "13px", fontWeight: 600, color: "#1e3a8a" }}>
                      No active expenses in {fyLabels[selectedYear] || "this financial year"} yet.
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {!isReadOnly && prevYearActiveCandidates.length > 0 && (
                        <button
                          type="button"
                          disabled={Boolean(togglingVisKey)}
                          onClick={() => handleSetPortalFyVisibility(prevYearActiveCandidates, "pinned")}
                          style={{
                            padding: "6px 12px",
                            background: "#0047AB",
                            color: "#ffffff",
                            border: "none",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: togglingVisKey ? "wait" : "pointer",
                          }}
                        >
                          Bring over active expenses from {fyLabels[selectedYear - 1]} ({prevYearActiveCandidates.length})
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => setShowUnusedItems(true)}
                        style={{
                          padding: "6px 12px",
                          background: "#ffffff",
                          color: "#334155",
                          border: "1px solid #cbd5e1",
                          borderRadius: "6px",
                          fontSize: "12px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Show unused ({unusedMasterItems.length})
                      </button>
                      {!isReadOnly && (
                        <button
                          type="button"
                          onClick={() => setShowAddExpenseModal(true)}
                          style={{
                            padding: "6px 12px",
                            background: "#ffffff",
                            color: "#0047AB",
                            border: "1px solid #93c5fd",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          + Add new expense category
                        </button>
                      )}
                    </div>
                  </div>
                )}
                <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
                <div style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%" }}>
                  {/* Delivery expenses table */}
                  {renderTableSection(deliveryExpenses, "Delivery expenses", true, false)}

                  {/* Non-delivery expenses table */}
                  {renderTableSection(nonDeliveryExpenses, "Non-delivery expenses", true, false)}
                </div>
              </div>
            </>
          ) : category === "contractors" ? (
            effectiveContractorsSubMode === "jobs" ? (
              waitingForInitialDirectCostsCheck && !directCostsData ? (
                <PortalTableSkeleton title="Job-based contractors" columns={8} />
              ) : (
                <PortalDirectCostsView
                  mode="contractors"
                  isStackedBelowMonthly={false}
                  hideHeaderActions={true}
                  hideTitleBar={true}
                  preserveContractorsModeParam={showContractorsSwitcher}
                  switcherSlot={showContractorsSwitcher ? renderContractorsSwitcher() : null}
                  rightActionsSlot={!isReadOnly ? renderAddContractorButton() : null}
                  csvExportRef={jobCsvExportRef}
                  clientName={clientName}
                  clientId={clientId}
                  data={directCostsData}
                  currencySymbol={currencySymbol}
                  thousandsSeparator={thousandsSeparator}
                  isLoading={loadingDirectCosts}
                  error={directCostsError}
                  onRefresh={() => onRefreshDirectCosts?.()}
                  onRefreshKeyData={() => onRefresh?.()}
                  onNavigateToJob={onNavigateToJob}
                  isReadOnly={isReadOnly}
                  isAdmin={isAdmin}
                />
              )
            ) : showMonthlyContractorsSection ? (
              <div style={{ display: "flex", flexDirection: "column", gap: "1rem" }}>
                {monthlyKpis && (
                  <div
                    className="portal-kpi-grid"
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                      gap: "12px",
                    }}
                  >
                    {/* Card 1: Costs this month */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        minHeight: "96px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                          Costs this month
                        </span>
                        <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                          {monthlyKpis.thisMonth.label || "Current month"}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15 }}>
                        {formatGBP(monthlyKpis.thisMonth.netAmount)}
                        <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        {monthlyKpis.thisMonth.inWindow ? (
                          <>
                            {monthlyKpis.thisMonth.activeCount}{" "}
                            {monthlyKpis.thisMonth.activeCount === 1 ? "contractor" : "contractors"} ·{" "}
                            {formatGBP(monthlyKpis.thisMonth.grossAmount)} incl. VAT
                          </>
                        ) : (
                          "Outside schedule window"
                        )}
                      </div>
                      {monthlyKpis.thisMonth.inWindow && (
                        <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                          {formatGBP(monthlyKpis.thisMonth.billedNet)} billed ·{" "}
                          {formatGBP(monthlyKpis.thisMonth.placeholderNet)} placeholder
                        </div>
                      )}
                    </div>

                    {/* Card 2: Next month forecast */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        minHeight: "96px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                          Next month forecast
                        </span>
                        <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                          {monthlyKpis.nextMonth.label || "Next month"}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
                        {formatGBP(monthlyKpis.nextMonth.netAmount)}
                        <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        {monthlyKpis.nextMonth.inWindow ? (
                          <>
                            {monthlyKpis.nextMonth.activeCount}{" "}
                            {monthlyKpis.nextMonth.activeCount === 1 ? "contractor" : "contractors"} ·{" "}
                            {formatGBP(monthlyKpis.nextMonth.grossAmount)} incl. VAT
                          </>
                        ) : (
                          "Outside schedule window"
                        )}
                      </div>
                      {monthlyKpis.thisMonth.inWindow && monthlyKpis.nextMonth.inWindow && (
                        <div
                          style={{
                            fontSize: "11.5px",
                            marginTop: "2px",
                            fontWeight: 600,
                            color:
                              Math.abs(monthlyKpis.nextMonth.deltaNet) < 0.5
                                ? "#64748b"
                                : monthlyKpis.nextMonth.deltaNet > 0
                                  ? "#b91c1c"
                                  : "#15803d",
                          }}
                        >
                          {Math.abs(monthlyKpis.nextMonth.deltaNet) < 0.5
                            ? `Flat vs ${monthlyKpis.thisMonth.label || "this month"}`
                            : `${monthlyKpis.nextMonth.deltaNet > 0 ? "+" : "-"}${formatGBP(Math.abs(monthlyKpis.nextMonth.deltaNet))}${
                              monthlyKpis.nextMonth.deltaPct !== null
                                ? ` (${monthlyKpis.nextMonth.deltaPct > 0 ? "+" : ""}${monthlyKpis.nextMonth.deltaPct}%)`
                                : ""
                            } vs ${monthlyKpis.thisMonth.label || "this month"}`}
                        </div>
                      )}
                    </div>

                    {/* Card 3: Selected FY total */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        minHeight: "96px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                          Selected FY total
                        </span>
                        <span style={{ fontSize: "11px", color: "#0369a1", fontWeight: 600 }}>
                          {monthlyKpis.selectedFy.fyLabel}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15 }}>
                        {formatGBP(monthlyKpis.selectedFy.netAmount)}
                        <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          excl. VAT
                        </span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        Avg {formatGBP(monthlyKpis.selectedFy.avgMonthlyNet)} / month ·{" "}
                        {formatGBP(monthlyKpis.selectedFy.grossAmount)} incl. VAT
                      </div>
                      <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                        {formatGBP(monthlyKpis.selectedFy.actualsNet)} actuals ·{" "}
                        {formatGBP(monthlyKpis.selectedFy.forecastNet)} forecast remaining
                      </div>
                    </div>

                    {/* Card 4: Delivery vs non-delivery */}
                    <div
                      className="portal-kpi-card"
                      style={{
                        background: "#ffffff",
                        border: "1px solid #e2e8f0",
                        borderRadius: "10px",
                        padding: "10px 14px",
                        minHeight: "96px",
                        boxSizing: "border-box",
                        boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
                        display: "flex",
                        flexDirection: "column",
                        gap: "2px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                        <span style={{ fontSize: "12px", fontWeight: 700, color: "#475569" }}>
                          Delivery vs non-delivery
                        </span>
                        <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 600 }}>
                          {monthlyKpis.deliverySplit.fyLabel}
                        </span>
                      </div>
                      <div className="portal-kpi-value" style={{ fontSize: "1.35rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15 }}>
                        {formatGBP(monthlyKpis.deliverySplit.deliveryNet)}
                        <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                          delivery ({monthlyKpis.deliverySplit.deliverySharePct}%)
                        </span>
                      </div>
                      <div style={{ fontSize: "12px", color: "#64748b" }}>
                        {formatGBP(monthlyKpis.deliverySplit.nonDeliveryNet)} non-delivery
                      </div>
                      <div style={{ fontSize: "11.5px", color: "#475569", marginTop: "2px", fontWeight: 600 }}>
                        {monthlyKpis.deliverySplit.deliveryCount} delivery ·{" "}
                        {monthlyKpis.deliverySplit.nonDeliveryCount} non-delivery
                      </div>
                    </div>
                  </div>
                )}
                <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
                  {/* Row directly above contractors table: switcher + FY + Show unused (left) & actions (right) */}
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
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {showContractorsSwitcher && renderContractorsSwitcher()}
                      {renderFySelector()}
                      {renderShowUnusedPill()}
                    </div>

                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      {!isReadOnly && (
                        <>
                          {renderAddContractorButton()}
                          <button
                            type="button"
                            onClick={() => setShowCategoriesModal(true)}
                            style={{
                              display: "flex",
                              alignItems: "center",
                              gap: "6px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              color: "#334155",
                              padding: "5px 12px",
                              borderRadius: "6px",
                              fontSize: "12.5px",
                              fontWeight: 600,
                              cursor: "pointer",
                              boxShadow: "0 1px 2px rgba(15, 23, 42, 0.05)",
                              whiteSpace: "nowrap",
                            }}
                          >
                            <span>Manage categories</span>
                          </button>
                        </>
                      )}
                      {contractorGrouping?.hasCategories && (
                        <button
                          type="button"
                          onClick={toggleAllCategories}
                          style={{
                            display: "flex",
                            alignItems: "center",
                            gap: "6px",
                            background: "#f8fafc",
                            border: "1px solid #cbd5e1",
                            color: "#475569",
                            padding: "5px 10px",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: "pointer",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <span>{allCategoriesCollapsed ? "Expand all" : "Collapse all"}</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {visibleItemsList.length === 0 && unusedMasterItems.length > 0 && !showUnusedItems && (
                    <div
                      style={{
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        borderRadius: "10px",
                        padding: "12px 16px",
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "space-between",
                        flexWrap: "wrap",
                        gap: "10px",
                      }}
                    >
                      <div style={{ fontSize: "13px", fontWeight: 600, color: "#1e3a8a" }}>
                        No active contractors in {fyLabels[selectedYear] || "this financial year"} yet.
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                        {!isReadOnly && prevYearActiveCandidates.length > 0 && (
                          <button
                            type="button"
                            disabled={Boolean(togglingVisKey)}
                            onClick={() => handleSetPortalFyVisibility(prevYearActiveCandidates, "pinned")}
                            style={{
                              padding: "6px 12px",
                              background: "#0047AB",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "6px",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: togglingVisKey ? "wait" : "pointer",
                            }}
                          >
                            Bring over active contractors from {fyLabels[selectedYear - 1]} ({prevYearActiveCandidates.length})
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowUnusedItems(true)}
                          style={{
                            padding: "6px 12px",
                            background: "#ffffff",
                            color: "#334155",
                            border: "1px solid #cbd5e1",
                            borderRadius: "6px",
                            fontSize: "12px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Show unused ({unusedMasterItems.length})
                        </button>
                        {!isReadOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              setAddContractorDefaultCategory("");
                              setShowAddContractorModal(true);
                            }}
                            style={{
                              padding: "6px 12px",
                              background: "#ffffff",
                              color: "#0047AB",
                              border: "1px solid #93c5fd",
                              borderRadius: "6px",
                              fontSize: "12px",
                              fontWeight: 600,
                              cursor: "pointer",
                            }}
                          >
                            + Add new contractor
                          </button>
                        )}
                      </div>
                    </div>
                  )}
                  <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
                  {renderTableSection(visibleItemsList, "Contractors", true, false)}
                </div>
              </div>
            ) : isWaitingForInitialDirectCostsCheck ? (
              <PortalTableSkeleton title="Contractors" columns={7} />
            ) : (
              <div
                style={{
                  background: "#ffffff",
                  border: "1px solid #e2e8f0",
                  borderRadius: "10px",
                  padding: "2.25rem 1.5rem",
                  textAlign: "center",
                  color: "#64748b",
                  display: "flex",
                  flexDirection: "column",
                  alignItems: "center",
                  gap: "12px",
                }}
              >
                <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>
                  No contractors recorded yet.
                </div>
                {!isReadOnly && (
                  <button
                    type="button"
                    onClick={() => {
                      setAddContractorDefaultCategory("");
                      setShowAddContractorModal(true);
                    }}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                      background: "#0047AB",
                      border: "none",
                      color: "#ffffff",
                      padding: "7px 14px",
                      borderRadius: "6px",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    <span>+</span>
                    <span>Add new contractor</span>
                  </button>
                )}
              </div>
            )
          ) : (
            // Dividends
            <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
              {!embedded && (
                <div
                  className="portal-subbar-row"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    flexWrap: "wrap",
                    gap: "8px 10px",
                    width: "100%",
                  }}
                >
                  {renderFySelector()}
                </div>
              )}
              <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
              {renderTableSection(itemsList, "Dividends", false, true)}
            </div>
          )}
        </div>
      </div>

      {/* Add Contractor Modal */}
      {showAddContractorModal && (
        <AddContractorModal
          clientId={clientId}
          clientName={clientName}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          defaultCategoryName={addContractorDefaultCategory}
          fyStartYm={activeFyStartYm}
          fyLabel={fyLabels[selectedYear] || ""}
          unusedItems={unusedMasterItems}
          onClose={() => {
            setShowAddContractorModal(false);
            setAddContractorDefaultCategory("");
          }}
          onSuccess={handleContractorCreated}
        />
      )}

      {/* Manage Contractor Categories Modal */}
      {showCategoriesModal && !isReadOnly && (
        <ContractorCategoriesModal
          isOpen={showCategoriesModal}
          surface="portal"
          clientId={clientId}
          clientName={clientName}
          fyStartYm={activeFyStartYm}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          contractors={itemsList}
          onClose={() => setShowCategoriesModal(false)}
          onChanged={() => {
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {/* Add Expense Modal */}
      {showAddExpenseModal && (
        <AddExpenseModal
          clientId={clientId}
          clientName={clientName}
          fyStartYm={activeFyStartYm}
          fyLabel={fyLabels[selectedYear] || ""}
          unusedItems={unusedMasterItems}
          onClose={() => setShowAddExpenseModal(false)}
          onSuccess={handleExpenseCreated}
        />
      )}

      {/* Contractor Expense Modal */}
      {contractorModalConfig && (
        <ContractorExpenseModal
          isOpen={true}
          item={contractorModalConfig.item}
          contractor={contractorModalConfig.contractor}
          periodYm={contractorModalConfig.periodYm}
          monthLabel={contractorModalConfig.monthLabel}
          allBlocks={contractorModalConfig.allBlocks}
          clientId={clientId}
          clientName={clientName}
          isReadOnly={isReadOnly}
          isMonthLocked={Boolean(contractorModalConfig.isMonthLocked)}
          thousandsSeparator={thousandsSeparator}
          currencySymbol={currencySymbol}
          onClose={() => setContractorModalConfig(null)}
          onSaveSuccess={(updatedBlocks) => {
            const { contractor, selectedYear: sYr, mIdx } = contractorModalConfig;
            if (contractor) {
              const contractorKey = getOutgoingItemKey(contractor);
              setOptimisticBlocks((prev) => ({
                ...prev,
                [sYr]: {
                  ...(prev[sYr] || {}),
                  [contractorKey]: {
                    ...(prev[sYr]?.[contractorKey] || {}),
                    [mIdx]: updatedBlocks,
                  },
                },
              }));

              const newTotal = updatedBlocks.reduce((sum, b) => sum + (parseFloat(b.amount) || 0), 0);
              const formattedVal = formatGBP(newTotal);

              setOptimisticAllocs((prev) => {
                const yrAllocs = prev[sYr] || {};
                const curRowAllocs = [...(yrAllocs[contractorKey] || contractor.allocations?.[sYr] || contractor.monthlyAllocations || [])];
                curRowAllocs[mIdx] = formattedVal;
                return {
                  ...prev,
                  [sYr]: {
                    ...yrAllocs,
                    [contractorKey]: curRowAllocs,
                  },
                };
              });
            }
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {editingContractor && !isReadOnly && (
        <OutgoingsEditVendorModal
          contractor={editingContractor}
          outgoingItemUuid={editingContractor.outgoingItemUuid || null}
          categories={contractorGrouping?.categories || outgoingsData?.contractorCategories || []}
          outgoingsClient={{
            clientId,
            clientName,
          }}
          surface="portal"
          isReadOnly={isReadOnly}
          onClose={() => setEditingContractor(null)}
          onUpdated={(updated) => {
            if (updated) {
              const updKey = getOutgoingItemKey(updated) || getOutgoingItemKey(editingContractor);
              if (updKey) {
                setLocalContractorUpdates((prev) => ({
                  ...prev,
                  [updKey]: updated,
                }));
              }
            }
            if (onRefresh) onRefresh();
          }}
        />
      )}

      {category === "contractors" && (pendingReorderCount > 0 || reorderSavedToast || reorderError) && (
        <div
          role="status"
          aria-live="polite"
          style={{
            position: "fixed",
            bottom: "20px",
            right: "20px",
            zIndex: 2400,
            display: "inline-flex",
            alignItems: "center",
            gap: "8px",
            padding: "9px 14px",
            borderRadius: "8px",
            fontSize: "12.5px",
            fontWeight: 600,
            boxShadow: "0 10px 25px -5px rgba(15, 23, 42, 0.18), 0 4px 10px -2px rgba(15, 23, 42, 0.08)",
            background: reorderError ? "#fef2f2" : pendingReorderCount > 0 ? "#ffffff" : "#f0fdf4",
            border: reorderError
              ? "1px solid #fecaca"
              : pendingReorderCount > 0
                ? "1px solid #bfdbfe"
                : "1px solid #bbf7d0",
            color: reorderError ? "#b91c1c" : pendingReorderCount > 0 ? "#1e40af" : "#166534",
          }}
        >
          {pendingReorderCount > 0 ? (
            <>
              <Spinner size={13} color="#1d4ed8" />
              <span>Saving order...</span>
            </>
          ) : reorderError ? (
            <>
              <span>{reorderError}</span>
              <button
                type="button"
                onClick={() => setReorderError("")}
                style={{
                  background: "none",
                  border: "none",
                  color: "#b91c1c",
                  cursor: "pointer",
                  fontSize: "15px",
                  fontWeight: 700,
                  lineHeight: 1,
                  padding: "0 2px",
                }}
                aria-label="Dismiss message"
              >
                ×
              </button>
            </>
          ) : (
            <>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
              <span>Order saved</span>
            </>
          )}
        </div>
      )}

      {!embedded && (
        <PmaQuickSumBar
          scopeRef={quickSumScopeRef}
          resetKey={`${clientId || ""}_${category}_${selectedYear}_${isEditing}_${effectiveContractorsSubMode}`}
        />
      )}

      <style jsx global>{`
        body.pma-quick-sum-dragging,
        body.pma-quick-sum-dragging * {
          user-select: none !important;
          -webkit-user-select: none !important;
        }
        td[data-pma-sum-selected="true"] {
          background-image: linear-gradient(rgba(37, 99, 235, 0.16), rgba(37, 99, 235, 0.16)) !important;
          box-shadow: inset 0 0 0 1.5px #2563eb !important;
        }
      `}</style>

      <style jsx>{`
        .portal-table-scroll-hint {
          display: none;
        }
        @media (max-width: 768px) {
          .portal-table-scroll-hint {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: -6px;
          }
          .portal-kpi-grid {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .portal-kpi-card {
            min-height: auto !important;
            padding: 9px 11px !important;
          }
          .portal-kpi-value {
            font-size: 1.18rem !important;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .portal-contractors-switcher {
            max-width: 100% !important;
          }
          .portal-contractors-switcher button {
            padding: 5px 9px !important;
            font-size: 12px !important;
          }
        }
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
          .portal-contractors-switcher {
            width: 100% !important;
          }
          .portal-contractors-switcher button {
            flex: 1 1 0 !important;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) {
          .fy-table-scroll-wrapper {
            margin: 0 !important;
            width: 100% !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .fy-table-scroll-wrapper {
            margin: 0 !important;
            width: 100% !important;
          }
        }
      `}</style>
    </div>
  );
}

const inlineInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "2px 4px",
  borderRadius: "4px",
  border: "1px solid #94a3b8",
  fontSize: "11px",
  textAlign: "right",
  background: "#ffffff",
  color: "#0f172a",
};
