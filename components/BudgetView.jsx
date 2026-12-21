import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import DeferredSearchInput from "./DeferredSearchInput";
import { BudgetSkeleton } from "./Skeleton";
import DateInput from "./DateInput";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { formatMoney as universalFormatMoney, buildBudgetDeepDiveData } from "../services/deepDiveHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../utils/helpers";
import { toast, dismissToast } from "../utils/toastManager";
import {
  extractPayrollTaxTable,
  computeEmployerMonthlyCost,
  computeSalaryRowMonthValue,
  parseBudgetDateToSerial,
  formatBudgetDateDMmmYy,
  solveMakingUpCosMonth,
  computeBudgetDefaultFyIndex,
  formatCleanFyLabel,
  computeDragEdgeScrollDelta,
  computeSteppedMonthlySpread,
  buildRevenueSpreadSuggestions,
  filterSalaryIncreaseRulesForFy,
  getBudgetFyMetaCols,
  mapBudgetColToCanonicalScalar,
  normalizeBudgetCategoryName,
  DEFAULT_SALARY_PARITY_MIN_FY_START_YM,
  buildMonthMetaFromSerial,
  buildMonthMetaFromYm,
  computeBudgetCommissionMonth,
  computeEmploymentAllowanceSchedule,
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
import CellNoteIndicator from "./CellNoteIndicator";
import CellNoteModal from "./CellNoteModal";
import EditClientSelector from "./EditClientSelector";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import DeepDivePopover from "./portal/DeepDivePopover";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./portal/BelowOperatingProfitToggle";
import BudgetNonOperatingSection from "./budget/BudgetNonOperatingSection";
import {
  buildCorpTaxDeepDiveData,
  computeFyBelowOperatingProfit,
  normalizeBudgetNonOperatingByFy,
  redactBelowOperatingProfitForRestrictedUser,
} from "../utils/corpTaxCalcHelper";
import { CopyBudgetSectionModal, PullEmployeesModal, SalaryIncreasesModal } from "./budget/BudgetSalaryModals";
import BudgetAssumptionsBar from "./budget/BudgetAssumptionsBar";
import BudgetPlannedBonusesModal from "./budget/BudgetPlannedBonusesModal";
import TemporaryAdjustmentsModal from "./salaries/TemporaryAdjustmentsModal";
import ImportBudgetSpreadsheetModal from "./budget/ImportBudgetSpreadsheetModal";
import {
  resolveSpreadsheetKeyAction,
  resolveReadyCellKeyAction,
  findNextGridCoordinate,
  scrollGridCellIntoView,
} from "../utils/spreadsheetNav";
import { ISO_YM_RE, parseFiniteTargetNumber } from "../utils/clientTargetsHelper";
import {
  computeBudgetExpenseBulkCopyPlan,
  PullCurrentExpensesModal,
  PullPrevFyActualsModal,
} from "./budget/BudgetExpensesModals";

// ─────────────────────────────────────────────────────────────────────────────
// HELPERS
// ─────────────────────────────────────────────────────────────────────────────
function colIndexToLetter(colNum) {
  let letter = "";
  let n = colNum;
  while (n > 0) {
    const rem = (n - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    n = Math.floor((n - 1) / 26);
  }
  return letter;
}

const BUDGET_SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SEMANTIC_COL_FTE_SALARY = -101;
const SEMANTIC_COL_FTE = -102;

export const parseSheetDate = (dStr) => {
  if (dStr === null || dStr === undefined || dStr === "") return null;
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr;
  if (typeof dStr === "number" && Number.isFinite(dStr) && dStr >= 20000 && dStr <= 75000) {
    const utc = new Date(Math.round((Math.floor(dStr) - 25569) * 86400 * 1000));
    return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
  }
  const s = String(dStr).trim();
  if (!s) return null;
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  // 0. Serial number (Google Sheets date integer/float)
  if (/^\d{5}(?:\.\d+)?$/.test(s)) {
    const serial = parseFloat(s);
    if (serial >= 20000 && serial <= 75000) {
      const utc = new Date(Math.round((Math.floor(serial) - 25569) * 86400 * 1000));
      return new Date(utc.getUTCFullYear(), utc.getUTCMonth(), utc.getUTCDate());
    }
  }

  // 1. ISO format: YYYY-MM-DD
  const isoMatch = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (isoMatch) {
    const yr = parseInt(isoMatch[1], 10);
    const mIdx = parseInt(isoMatch[2], 10) - 1;
    const day = parseInt(isoMatch[3], 10);
    return new Date(yr, mIdx, day);
  }

  // 2. DD-Mon-YY or DD-Mon-YYYY or D Mon YYYY or DD/Mon/YYYY
  const m = s.match(/^(\d{1,2})[-/\s]([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (m) {
    const mIdx = months[m[2].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(m[3], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, parseInt(m[1], 10));
    }
  }

  // 3. Mon-YY or Mon YYYY
  const myMatch = s.match(/^([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
      return new Date(yr, mIdx, 1);
    }
  }

  // 4. DD/MM/YYYY
  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += yr <= 69 ? 2000 : 1900;
    return new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  if (/^\d+$/.test(s)) return null;

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

function formatBudgetSalaryDate(val, { parseAllDates = false } = {}) {
  if (val === null || val === undefined || val === "") return "";
  const isSerial =
    (typeof val === "number" && Number.isFinite(val) && val >= 20000 && val <= 75000) ||
    (typeof val === "string" && /^\d{5}(?:\.\d+)?$/.test(val.trim()) && Number(val.trim()) >= 20000 && Number(val.trim()) <= 75000);
  if (isSerial || parseAllDates) {
    return formatBudgetDateDMmmYy(val) || String(val);
  }
  return String(val);
}

function parseNum(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
}

function parsePct(val) {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return val > 1 ? val / 100 : val;
  const str = String(val).trim();
  const hasPct = str.includes("%");
  const clean = str.replace(/[%\s,]/g, "");
  const num = parseFloat(clean);
  if (isNaN(num)) return 0;
  return hasPct || num > 1 ? num / 100 : num;
}

function formatBudgetPctDisplay(val) {
  if (val === null || val === undefined || String(val).trim() === "") return "";
  const str = String(val).trim();
  if (str.startsWith("=")) return str;
  const pct = parsePct(str);
  const rounded = Math.round(pct * 10000) / 100;
  return `${rounded}%`;
}

function isBudgetMonthColIdx(colIdx) {
  return (
    (colIdx >= 6 && colIdx <= 17) ||
    (colIdx >= 21 && colIdx <= 32) ||
    (colIdx >= 36 && colIdx <= 47)
  );
}

export function isBudgetCellEditable(sheetRow, colIdx) {
  const isMonthCol = isBudgetMonthColIdx(colIdx);

  // Rows 5-7: months
  if (sheetRow >= 5 && sheetRow <= 7) return isMonthCol;
  // Rows 13-15: months
  if (sheetRow >= 13 && sheetRow <= 15) return isMonthCol;
  // Employees: Rows 58-112, FY1 A-E (0-4), FY2 U (20) & BP:BS (67-70), FY3 AJ (35) & BU:BX (72-75)
  if (sheetRow >= 58 && sheetRow <= 112) {
    return (
      (colIdx >= 0 && colIdx <= 4) ||
      colIdx === 20 ||
      colIdx === 35 ||
      (colIdx >= 67 && colIdx <= 70) ||
      (colIdx >= 72 && colIdx <= 75)
    );
  }
  // Dividends: Row 119, Col E (4) + months
  if (sheetRow === 119) return colIdx === 4 || isMonthCol;
  // Contractors: Rows 126-140, Cols A/E (0, 4), FY2 U/BS (20, 70), FY3 AJ/BX (35, 75) + months
  if (sheetRow >= 126 && sheetRow <= 140) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }
  // Making up CoS: B142 (Col B = 1), BP142 (Col BP = 67), BU142 (Col BU = 72)
  if (sheetRow === 142) return colIdx === 1 || colIdx === 67 || colIdx === 72;
  // Other expenses: Rows 149-251, Cols A/E (0, 4), FY2 U/BS (20, 70), FY3 AJ/BX (35, 75) + months
  if (sheetRow >= 149 && sheetRow <= 251) {
    return colIdx === 0 || colIdx === 4 || colIdx === 20 || colIdx === 35 || colIdx === 70 || colIdx === 75 || isMonthCol;
  }

  return false;
}

// ─────────────────────────────────────────────────────────────────────────────
// MAIN BUDGET VIEW COMPONENT
// ─────────────────────────────────────────────────────────────────────────────
export default function BudgetView({
  allOutgoingsClients = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const canManageBudget = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager"));
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const canViewSalaries = useMemo(() => {
    if (!user) return false;
    if (user.isAdmin || user.role === "Admin" || user.role === "ClientManager") return true;
    if (user.isSenior || String(user.role || "").toLowerCase().includes("senior")) return false;
    return true;
  }, [user]);
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  // Client State (synchronous initial selection from managedClient or initialClient to eliminate flash)
  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient) {
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase();
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
    }
    return null;
  });
  const [clientSearch, setClientSearch] = useState("");

  // Data State (instant initialization from memory cache if preloaded)
  const [budgetData, setBudgetData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const targetKey = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (targetKey) {
      const cached = getCachedClientData(targetKey, "budget");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [keyData, setKeyData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const targetKey = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (targetKey) {
      const cached = getCachedClientData(targetKey, "portal_key_data");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  // Cell Note Modal State
  const [noteModalData, setNoteModalData] = useState(null); // { sheetRow, colIdx, title, subtitle, initialNote }

  // FY Navigation (defaults to NEXT FY from Month 6 onwards)
  const [selectedFyIdx, setSelectedFyIdx] = useState(() =>
    budgetData?.fyConfigs?.length
      ? computeBudgetDefaultFyIndex(budgetData.fyConfigs)
      : (budgetData?.defaultFyIndex ?? 0)
  );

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
  const currencySymbol = keyData?.currencySymbol || "£";
  const thousandsSeparator = keyData?.thousandsSeparator || ",";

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
    const t = keyData?.thresholds || [];
    const parseT = (idx, def) => {
      const v = t[idx];
      if (v === undefined || v === null || v === "") return def;
      if (typeof v === "number") return v > 1 ? v / 100 : v;
      const n = parseFloat(String(v).replace(/%/g, "").trim());
      return isNaN(n) ? def : String(v).includes("%") || n > 1 ? n / 100 : n;
    };

    if (label.includes("Gross profit margin") || label.includes("Gross profit %")) {
      const z42 = parseT(0, 0.495);
      const z43 = parseT(1, 0.445);
      if (numVal < z43) return "#f4cccc";
      if (numVal <= z42) return "#fce5cd";
      return "#d9ead3";
    }
    if (
      label.includes("Overheads as %") ||
      label.includes("Outgoings as %") ||
      label.includes("Outgoings %")
    ) {
      const z47 = parseT(5, 0.309);
      const z48 = parseT(6, 0.2);
      if (numVal > z47) return "#f4cccc";
      if (numVal >= z48) return "#d9ead3";
      return "#fce5cd";
    }
    if (label.includes("Operating profit %")) {
      const z52 = parseT(10, 0.145);
      const z53 = parseT(11, 0.05);
      if (numVal < z53) return "#f4cccc";
      if (numVal <= z52) return "#fce5cd";
      return "#d9ead3";
    }
    if (label.includes("Staff costs to")) {
      const z57 = parseT(15, 0.705);
      const z58 = parseT(16, 0.66);
      const z59 = parseT(17, 0.54);
      if (numVal < z59) return "#fce5cd";
      if (numVal <= z58) return "#d9ead3";
      if (numVal <= z57) return "#fce5cd";
      return "#f4cccc";
    }
    return null;
  };

  // Synchronize client selection
  useEffect(() => {
    if (managedClient) {
      const match =
        (allOutgoingsClients || []).find(
          (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
        ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setBudgetData(null);
          setLoading(true);
        }
        return match;
      });
      return;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase();
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient((prev) => {
          if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
            setBudgetData(null);
            setLoading(true);
          }
          return match;
        });
        return;
      }
    }
  }, [managedClient, initialClient, allOutgoingsClients]);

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
  const selectedClientRef = useRef(selectedClient);
  selectedClientRef.current = selectedClient;
  activeClientIdRef.current = getClientId(selectedClient);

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
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  useEffect(() => {
    setActivePopover(null);
    setSelectedExpCell(null);
    setSelectedTargetMIdx(null);
    setEditingTargetCell(null);
    setTargetFillDragState(null);
    targetFillDragRef.current = null;
  }, [selectedFyIdx, selectedClient?.clientId]);

  // Fetch Budget Data & Key Data with caching
  const fetchBudgetData = useCallback(async (client, bypassCache = false, silent = false) => {
    const cleanId = getClientId(client);
    if (!client || !cleanId) return;
    const expectedKey = cleanId;
    const reqSeq = ++fetchReqSeqRef.current;
    const seqAtStart = mutationSeqRef.current;
    const isStale = () => fetchReqSeqRef.current !== reqSeq || activeClientIdRef.current !== expectedKey;
    const hasConcurrentLocalEdits = () =>
      mutationSeqRef.current !== seqAtStart ||
      pendingUpdatesRef.current.size > 0 ||
      pendingNotesRef.current.size > 0 ||
      inFlightSavesRef.current > 0;

    const cached = (!bypassCache && !silent) ? getCachedClientData(cleanId, "budget") : null;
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
        } catch { }
      }
    }
    if (isStale()) return;
    if (!silent) setError(null);
    try {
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
        fetch(
          `/api/portal/key-data?clientId=${encodeURIComponent(cleanId)}&clientName=${encodeURIComponent(
            client.clientName || ""
          )}${bypassCache ? "&bypassCache=true" : ""}`
        ).catch(() => null),
      ]);

      const data = await res.json();
      if (isStale()) return;
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load budget data");
      }
      if (silent && hasConcurrentLocalEdits()) return;
      setBudgetData(data);
      if (!silent) {
        if (data.fyConfigs?.length) {
          setSelectedFyIdx(computeBudgetDefaultFyIndex(data.fyConfigs));
        } else if (data.defaultFyIndex !== undefined) {
          setSelectedFyIdx(data.defaultFyIndex);
        }
      }
      setCachedClientData(cleanId, "budget", data);

      if (keyRes && keyRes.ok) {
        const kData = await keyRes.json();
        if (isStale()) return;
        if (kData.success && kData.data) {
          setKeyData(kData.data);
          setCachedClientData(cleanId, "portal_key_data", kData.data);
        }
      }
    } catch (err) {
      if (isStale()) return;
      console.error("fetchBudgetData error:", err);
      if (!silent) setError(err.message || "Failed to load budget data");
    } finally {
      if (!silent && !isStale()) setLoading(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    if (selectedClient) {
      if (typeof window !== "undefined") {
        sessionStorage.setItem("pma_budget_client", selectedClient.clientName);
      }
      fetchBudgetData(selectedClient);
    }
  }, [selectedClient, fetchBudgetData]);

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
    enabled: Boolean(getClientId(selectedClient)),
    resetKey: getClientId(selectedClient),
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
      if (selectedClient) {
        fetchBudgetData(selectedClient, true, true);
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

  // Construct Top Table Rows
  const tableRows = useMemo(() => {
    if (!computedModel) return [];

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
        isEditable,
        sheetRow,
        ddType,
      });
    };

    const showExtraRows = budgetData?.showStaffCostsRatio !== false;
    const isOutgoingsMode = computedModel.useGpMethod === false;

    addSpacer(10);
    addSectionHeader(isRevMode ? "Revenue" : "Income");
    // Confirmed Revenue / Income (Sheet Row 5) - EDITABLE!
    if (!isRevMode && computedModel.assumedDcActive) {
      addDataRow(
        "Confirmed gross revenue",
        computedModel.revConf,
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
        computedModel.dcConf.map((v) => -(Number(v) || 0)),
        true,
        false,
        false,
        "#ffffff",
        "#64748b"
      );
      addDataRow(
        "Confirmed income",
        computedModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        true
      );
    } else {
      addDataRow(
        isRevMode ? "Confirmed revenue" : "Confirmed income",
        computedModel.conf,
        true,
        false,
        false,
        "#ffffff",
        "#0047AB",
        false,
        true,
        5
      );
    }
    addDataRow(
      isRevMode ? "Pipeline revenue" : "Pipeline income",
      computedModel.pipe,
      true,
      false,
      false,
      "#ffffff",
      "#94a3b8"
    );
    addDataRow(
      isRevMode ? "New business to find revenue" : "New business to find income",
      computedModel.nb,
      true,
      false,
      false,
      "#ffffff",
      "#94a3b8"
    );
    addSpacer(6);
    addDataRow(
      isRevMode ? "Total revenue" : "Total income",
      computedModel.totalRev,
      true,
      true,
      false,
      "#9900ff",
      "#ffffff"
    );
    addSpacer(18);

    if (!isOutgoingsMode) {
      addSectionHeader("Costs of sale");
      addDataRow("Staff costs - delivery", computedModel.staffDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffDel");
      if (isRevMode && directCostsMode === "Pass-through") {
        // Pass-through Costs (Sheet Row 13) - editable only when Assumed Direct Costs % is inactive
        addDataRow(
          computedModel.assumedDcActive ? "Pass-through costs (assumed %)" : "Pass-through costs",
          computedModel.dirCosts,
          true,
          false,
          false,
          "#ffffff",
          "#0047AB",
          false,
          !computedModel.assumedDcActive,
          computedModel.assumedDcActive ? null : 13
        );
      }
      addDataRow("Other expenses - delivery", computedModel.expDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expDel");
      addSpacer(4);
      addDataRow("Total costs of sale", computedModel.totalCoS, true, false, false, "#ffffff", "#0047AB", true);
      addSpacer(10);
      addDataRow("Gross profit", computedModel.gp, true, true, false, "#e69138", "#ffffff");
      addSpacer(8);
      addDataRow("Gross profit margin %", computedModel.gpMargin, false, false, true, "#ffffff", "#0047AB");
      addSpacer(16);

      addSectionHeader("Overheads");
      addDataRow("Staff costs - non-delivery", computedModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel");
      addDataRow("Other expenses - non-delivery", computedModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total overheads", computedModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        isRevMode ? "Overheads as % of revenue" : "Overheads as % of income",
        computedModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    } else {
      addSectionHeader("Outgoings");
      addDataRow("Staff costs", computedModel.staffNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "staffNonDel");
      addDataRow("Other expenses", computedModel.expNonDel, true, false, false, "#ffffff", "#0047AB", false, false, null, "expNonDel");
      addSpacer(16);
      addDataRow("Total outgoings", computedModel.totalOverheads, true, true, false, "#45818e", "#ffffff");
      addSpacer(10);
      addDataRow(
        isRevMode ? "Outgoings as % of revenue" : "Outgoings as % of income",
        computedModel.overheadsPct,
        false,
        false,
        true,
        "#ffffff",
        "#0047AB"
      );
      addSpacer(16);
    }

    addDataRow("Operating profit", computedModel.opProfit, true, true, false, "#1155cc", "#ffffff");
    addSpacer(10);
    addDataRow("Operating profit %", computedModel.opProfitPct, false, false, true, "#ffffff", "#0047AB");

    if (showExtraRows) {
      addSpacer(10);
      addDataRow(
        isRevMode ? "Staff costs to revenue %" : "Staff costs to income %",
        canViewSalaries ? computedModel.staffToIncPct : new Array(13).fill(null),
        false,
        false,
        true,
        "#ffffff",
        "#0047AB",
        false,
        false,
        null,
        null,
        !canViewSalaries
      );
    }

    if (showBelowOpProfit && computedModel?.belowOperatingProfit) {
      const bop = computedModel.belowOperatingProfit;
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
  }, [computedModel, isRevMode, directCostsMode, budgetData?.showStaffCostsRatio, canViewSalaries, showBelowOpProfit]);

  const handleOverviewCellClick = useCallback(
    (e, row, val, mIdx, periodLabel) => {
      const ddType = row?.ddType;
      if (!ddType) return;
      const isStaffType = ddType === "staffDel" || ddType === "staffNonDel";
      if ((isStaffType && !canViewSalaries) || (ddType !== "corpTax" && Math.abs(Number(val) || 0) < 0.001)) return;

      const ddData =
        ddType === "corpTax"
          ? buildCorpTaxDeepDiveData({
              bop: computedModel?.belowOperatingProfit,
              monthIndex: mIdx,
              periodLabel,
              taxKind: "modelled",
              isRestricted: !canViewSalaries,
            })
          : buildBudgetDeepDiveData({
              ddType,
              periodLabel,
              yearIndex: 0,
              monthIndex: mIdx,
              cellValue: val,
              breakdown: computedModel?.breakdown || null,
              isRestricted: !canViewSalaries,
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
      });
    },
    [canViewSalaries, computedModel?.breakdown, computedModel?.belowOperatingProfit]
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
              invalidateCachedClientData(targetKey, ["views", "nbtofind", "dashboard", "expenses", "cash"]);
            }
            return merged;
          });
        } else {
          invalidateCachedClientData(targetKey, "budget");
          invalidateCachedClientData(targetKey, ["views", "nbtofind", "dashboard", "expenses", "cash"]);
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
    [getClientId, fetchBudgetData, invalidateCachedClientData, isAdmin, isSysAdmin, setCachedClientData, selectedFyIdx, activeFyStartYm]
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
    const cleanTitle = !isSysAdmin && title ? title.replace(/^Cell note:\s*/i, "Note: ") : (title || (isSysAdmin ? "Cell note" : "Note"));
    const cleanSubtitle = isSysAdmin
      ? (subtitle || `Budget row ${sheetRow}, column ${colIndexToLetter(colIdx + 1)}`)
      : (subtitle || "").replace(/\s*\(?Row\s+\d+,\s*Col\s+[A-Z]+\)?/gi, "").trim();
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
      invalidateCachedClientData(targetKey, ["views", "nbtofind", "dashboard", "expenses", "cash"]);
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
          invalidateCachedClientData(targetKey, ["views", "nbtofind", "dashboard"]);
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
    const yearLabel = activeFyLabel.replace(/\s+/g, "_");
    const exportRows = [];

    exportRows.push([`Budget overview: ${activeFyLabel}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...monthHeaders, "", "Total"]);

    tableRows.forEach((r) => {
      if (r.type === "section") {
        exportRows.push([r.label]);
      } else if (r.type !== "spacer") {
        const rowVals = Array.from({ length: 12 }).map((_, mIdx) => {
          const val = r.data[mIdx];
          return r.isCurrency ? formatMoney(val) : formatPctDisplay(val);
        });
        const totalVal = r.isCurrency ? formatMoney(r.data[12]) : formatPctDisplay(r.data[12]);
        exportRows.push([r.label, ...rowVals, "", totalVal]);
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
          invalidateCachedClientData(targetKey, ["views", "nbtofind", "dashboard", "expenses", "cash"]);
        }
        return nextData;
      });
      if (message) {
        toast.success(message, { id: "budget-save-success", duration: 3500 });
      }
    },
    [getClientId, setCachedClientData, invalidateCachedClientData]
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

  return (
    <div
      className="pma-page-container"
      style={{
        width: "100%",
        maxWidth: "100%",
        margin: "0 auto",
        padding: "20px 32px 110px",
        boxSizing: "border-box",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* ACTION BAR / TOP HEADER CARD                                          */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      <div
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
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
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
            <h1
              style={{
                margin: 0,
                fontSize: "20px",
                fontWeight: 700,
                color: "#1e293b",
                display: "flex",
                alignItems: "center",
                gap: "8px",
              }}
            >
              <span>Budget</span>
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
          <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
            {/* FY Navigator */}
            {fyConfigs.length > 0 && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                <button
                  type="button"
                  onClick={() => setSelectedFyIdx((prev) => Math.max(0, prev - 1))}
                  disabled={selectedFyIdx <= 0}
                  style={{
                    background: "#fff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "5px 8px",
                    cursor: selectedFyIdx <= 0 ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    color: selectedFyIdx <= 0 ? "#cbd5e1" : "#1e293b",
                    fontWeight: 700,
                  }}
                  title="Previous financial year"
                >
                  ◀
                </button>

                <select
                  value={selectedFyIdx}
                  onChange={(e) => setSelectedFyIdx(parseInt(e.target.value, 10))}
                  style={{
                    padding: "6px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#fff",
                    fontSize: "13px",
                    fontWeight: 700,
                    color: "#0047AB",
                    cursor: "pointer",
                    outline: "none",
                  }}
                >
                  {fyConfigs.map((fy, idx) => (
                    <option key={idx} value={idx}>
                      {fy.label || `FY${idx + 1}`}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => setSelectedFyIdx((prev) => Math.min(maxFyIdx, prev + 1))}
                  disabled={selectedFyIdx >= maxFyIdx}
                  style={{
                    background: "#fff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "5px 8px",
                    cursor: selectedFyIdx >= maxFyIdx ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    color: selectedFyIdx >= maxFyIdx ? "#cbd5e1" : "#1e293b",
                    fontWeight: 700,
                  }}
                  title="Next financial year"
                >
                  ▶
                </button>
              </div>
            )}

            {/* Refresh Button */}
            <button
              type="button"
              onClick={() => selectedClient && fetchBudgetData(selectedClient, true)}
              disabled={loading}
              title={isSysAdmin ? "Refresh budget data from master sheet" : "Refresh budget data"}
              style={{
                padding: "6px 12px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                color: "#334155",
                cursor: loading ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {loading ? <Spinner size={14} color="#0066cc" /> : "↻"} Refresh
            </button>

            {/* Import Spreadsheet Button (Admin only) */}
            {isAdmin && (
              <button
                type="button"
                onClick={() => setImportSpreadsheetOpen(true)}
                title={`Import budget amounts for ${activeFyLabel} from an Excel or CSV file`}
                style={{
                  padding: "6px 12px",
                  background: "#eff6ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#1d4ed8",
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                <span>Import spreadsheet</span>
              </button>
            )}

            {/* Lock / Unlock / Revert Approved Budget Controls */}
            {canManageBudget && activeFyStartYm && (
              <>
                {!isActiveFyLocked ? (
                  <>
                    <button
                      type="button"
                      disabled={lockActionBusy || loading}
                      onClick={() => handleSetBudgetLockState({ locked: true })}
                      title={`Lock approved budget for ${activeFyLabel}`}
                      style={{
                        padding: "6px 12px",
                        background: "#ecfdf5",
                        border: "1px solid #6ee7b7",
                        borderRadius: "6px",
                        fontSize: "13px",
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
                        onClick={handleRevertApprovedSnapshot}
                        title={`Revert ${activeFyLabel} changes back to the last locked approved budget`}
                        style={{
                          padding: "6px 12px",
                          background: "#fffbeb",
                          border: "1px solid #fcd34d",
                          borderRadius: "6px",
                          fontSize: "13px",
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
                ) : (
                  <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <span
                      title={
                        activeFyLock?.lockedAt
                          ? `Approved and locked on ${new Date(activeFyLock.lockedAt).toLocaleDateString("en-GB")}`
                          : "Approved and locked"
                      }
                      style={{
                        padding: "5px 10px",
                        borderRadius: "999px",
                        background: "#d1fae5",
                        border: "1px solid #6ee7b7",
                        color: "#065f46",
                        fontSize: "12px",
                        fontWeight: 700,
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                    >
                      <span>Approved &amp; locked</span>
                    </span>
                    <button
                      type="button"
                      disabled={lockActionBusy || loading}
                      onClick={() => setUnlockModalOpen(true)}
                      style={{
                        padding: "6px 12px",
                        background: "#ffffff",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: 600,
                        color: "#334155",
                        cursor: lockActionBusy ? "wait" : "pointer",
                      }}
                    >
                      Unlock budget
                    </button>
                  </div>
                )}
              </>
            )}

            {/* CSV Export Button */}
            <button
              type="button"
              onClick={handleDownloadCSV}
              title="Export budget overview to CSV"
              style={{
                padding: "6px 12px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                color: "#334155",
                cursor: "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              <span>Export CSV</span>
            </button>

            {/* Live Save Status Indicator */}
            {saveStatus === "saving" && (
              <span
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  padding: "5px 10px",
                  borderRadius: "6px",
                  background: "#fef9c3",
                  border: "1px solid #fde047",
                  color: "#854d0e",
                  fontSize: "12px",
                  fontWeight: 600,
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
                  padding: "5px 10px",
                  borderRadius: "6px",
                  background: "#f0fdf4",
                  border: "1px solid #bbf7d0",
                  color: "#15803d",
                  fontSize: "12px",
                  fontWeight: 600,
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
                  padding: "5px 10px",
                  borderRadius: "6px",
                  background: "#fef2f2",
                  border: "1px solid #fecaca",
                  color: "#b91c1c",
                  fontSize: "12px",
                  fontWeight: 600,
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
          </div>
        )}
      </div>

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED) ── */}
      {!selectedClient && !managedClient && (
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
      {selectedClient && error && (
        <div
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
          }}
        >
          <span>⚠️ {error}</span>
          <button
            onClick={() => setError(null)}
            style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "14px" }}
          >
            ✕
          </button>
        </div>
      )}

      {/* Main Loading Skeleton */}
      {(selectedClient || managedClient) && (loading || !budgetData) && !budgetData && !error && (
        <BudgetSkeleton />
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* 1. TOP FULL-YEAR BUDGET OVERVIEW TABLE                                */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {selectedClient && budgetData && computedModel && isActiveFyLocked && (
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
          {canManageBudget && (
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
          )}
        </div>
      )}

      {selectedClient && budgetData && computedModel && (
        <div
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflow: "hidden",
            width: "100%",
            marginBottom: "32px",
          }}
        >
          {/* Table Header Bar with Instructions */}
          <div
            style={{
              padding: "10px 16px",
              background: "#f8fafc",
              borderBottom: "1px solid #e2e8f0",
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "10px",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              <span style={{ fontSize: "13px", fontWeight: 700, color: "#1e293b" }}>
                Full-year budget overview
              </span>
              <span style={{ fontSize: "12px", color: "#64748b" }}>
                · Showing {activeFyLabel} (months sync with all sections below)
              </span>
              {budgetData?.profitShareNone === false && Number(budgetData?.profitSharePct) > 0 && canViewSalaries && (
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
            <div style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "12px", color: "#475569" }}>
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
                  ? (computedModel.assumedDcActive ? "Confirmed gross revenue is editable" : "Confirmed income is editable")
                  : directCostsMode === "Pass-through" && !computedModel.assumedDcActive
                    ? "Confirmed revenue and pass-through costs are editable"
                    : "Confirmed revenue is editable"}
              </span>
              <span>Click any highlighted figure to edit, or use spread</span>
            </div>
          </div>

          <div style={{ overflowX: "auto", width: "100%", contain: "layout style" }}>
            <table
              data-sum-currency={currencySymbol}
              data-sum-thousands={thousandsSeparator}
              style={{
                width: "100%",
                minWidth: "1040px",
                tableLayout: "fixed",
                borderCollapse: "separate",
                borderSpacing: 0,
                fontSize: "11.5px",
                fontFamily: "var(--font-pulse-sans)",
              }}
            >
              <thead>
                <tr style={{ background: "#0047AB", color: "#ffffff", height: "32px" }}>
                  <th
                    style={{
                      padding: "6px 12px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: "20%",
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 3,
                      fontSize: "12px",
                    }}
                  />
                  {monthHeaders.map((mLabel, idx) => (
                    <th
                      key={idx}
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "11.5px",
                        width: "6.0%",
                        background: "#0047AB",
                      }}
                    >
                      {mLabel}
                    </th>
                  ))}
                  <th
                    style={{
                      padding: "6px 12px",
                      textAlign: "right",
                      fontWeight: 800,
                      fontSize: "12px",
                      width: "8.0%",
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
                            padding: "5px 12px",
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
                          {r.label}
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
                  const rowHeight = isBigTotal ? "32px" : isMargin ? "22px" : "26px";
                  const fontSize = isBigTotal ? "13px" : isMargin ? "11px" : "11.5px";
                  const borderBottom = isBigTotal ? "2px solid #cbd5e1" : "1px solid #f1f5f9";

                  return (
                    <tr
                      key={rIdx}
                      style={{
                        height: rowHeight,
                        background: isBigTotal ? rowBg : r.isEditable ? "#fdfefe" : "#ffffff",
                        borderBottom,
                        fontWeight: isBold ? 700 : 400,
                      }}
                    >
                      {/* Metric Label Column */}
                      <td
                        style={{
                          padding: isMargin ? "2px 12px" : "4.5px 12px",
                          paddingLeft: isMargin ? "22px" : isBigTotal ? "12px" : "16px",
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
                          boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                          <span>{r.label}</span>
                          {isAdmin && r.isEditable && (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px" }}>
                              <span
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
                                onClick={() => {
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
                        const displayVal = r.isCurrency ? formatMoney(val) : formatPctDisplay(val);
                        const cIdx = fyCols[mIdx];

                        if (isBigTotal) {
                          return (
                            <td
                              key={mIdx}
                              data-sum-key={`bud_pl:${selectedFyIdx}:${rIdx}:${mIdx}`}
                              data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                              data-sum-unit={r.isCurrency ? undefined : "percent"}
                              data-sum-decimals={r.isCurrency ? undefined : "1"}
                              style={{
                                padding: "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: "13px",
                                fontWeight: 700,
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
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
                                  height: "22px",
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
                              data-sum-key={`bud_pl:${selectedFyIdx}:${rIdx}:${mIdx}`}
                              data-sum-value={(val || 0) * 100}
                              data-sum-unit="percent"
                              data-sum-decimals="1"
                              style={{
                                padding: "1px 2px",
                                background: "#ffffff",
                                textAlign: "right",
                                height: "22px",
                              }}
                            >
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

                        // Editable month cell for Row 5 or Row 13
                        if (r.isEditable && r.sheetRow) {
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
                                "data-sum-key": `bud_pl:${selectedFyIdx}:${rIdx}:${mIdx}`,
                                "data-sum-value": val,
                              }}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  r.sheetRow,
                                  cIdx,
                                  `Cell note: ${r.label}`,
                                  `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${r.sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                )
                              }
                            />
                          );
                        }

                        // Regular read-only cell
                        const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                        const isClickable = Boolean(
                          r.ddType && (!isStaffType || canViewSalaries) && (r.ddType === "corpTax" || Math.abs(Number(val) || 0) >= 0.001)
                        );
                        const monthLabel = monthHeaders[mIdx] || `Month ${mIdx + 1}`;
                        return (
                          <td
                            key={mIdx}
                            onClick={(e) => isClickable && handleOverviewCellClick(e, r, val, mIdx, monthLabel)}
                            data-sum-key={`bud_pl:${selectedFyIdx}:${rIdx}:${mIdx}`}
                            data-sum-value={r.isCurrency ? val : (val || 0) * 100}
                            data-sum-unit={r.isCurrency ? undefined : "percent"}
                            data-sum-decimals={r.isCurrency ? undefined : "1"}
                            style={{
                              padding: "4px 4px",
                              textAlign: "right",
                              color: rowColor,
                              fontSize: "11.5px",
                              cursor: isClickable ? "pointer" : "default",
                              textDecoration: isClickable ? "underline dashed #94a3b8 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                            }}
                            onMouseEnter={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable) e.currentTarget.style.filter = "none";
                            }}
                          >
                            {displayVal}
                          </td>
                        );
                      })}

                      {/* 13th Column: FY Total */}
                      {(() => {
                        const totalVal = r.data[12];
                        if (isMargin) {
                          if (r.isRedacted) {
                            return (
                              <td
                                style={{
                                  padding: "1px 6px",
                                  background: "#ffffff",
                                  borderLeft: "1px solid #cbd5e1",
                                  textAlign: "right",
                                  color: "#94a3b8",
                                  fontSize: "11px",
                                  height: "22px",
                                }}
                              >
                                —
                              </td>
                            );
                          }
                          const threshBg = getMarginColor(r.label, totalVal);
                          return (
                            <td
                              data-sum-key={`bud_pl_tot:${selectedFyIdx}:${rIdx}`}
                              data-sum-value={(totalVal || 0) * 100}
                              data-sum-unit="percent"
                              data-sum-decimals="1"
                              style={{
                                padding: "1px 6px",
                                background: "#ffffff",
                                borderLeft: "1px solid #cbd5e1",
                                textAlign: "right",
                                height: "22px",
                              }}
                            >
                              <div
                                style={{
                                  display: "inline-block",
                                  width: "100%",
                                  padding: "1.5px 4px",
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
                                {formatPctDisplay(totalVal)}
                              </div>
                            </td>
                          );
                        }
                        const isStaffType = r.ddType === "staffDel" || r.ddType === "staffNonDel";
                        const isTotalClickable = Boolean(
                          !isBigTotal &&
                            !isMargin &&
                            r.ddType &&
                            (!isStaffType || canViewSalaries) &&
                            (r.ddType === "corpTax" || Math.abs(Number(totalVal) || 0) >= 0.001)
                        );
                        return (
                          <td
                            onClick={(e) =>
                              isTotalClickable &&
                              handleOverviewCellClick(e, r, totalVal, -1, `${activeFyLabel} total`)
                            }
                            data-sum-key={`bud_pl_tot:${selectedFyIdx}:${rIdx}`}
                            data-sum-value={r.isCurrency ? totalVal : (totalVal || 0) * 100}
                            data-sum-unit={r.isCurrency ? undefined : "percent"}
                            data-sum-decimals={r.isCurrency ? undefined : "1"}
                            style={{
                              padding: "4.5px 12px",
                              textAlign: "right",
                              fontWeight: 700,
                              fontSize: isBigTotal ? "13px" : "12px",
                              color: isBigTotal ? "#ffffff" : rowColor,
                              background: isBigTotal ? rowBg : "rgba(0, 71, 171, 0.04)",
                              borderLeft: "1px solid #cbd5e1",
                              cursor: isTotalClickable ? "pointer" : "default",
                              textDecoration: isTotalClickable ? "underline dashed #0047AB 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                            }}
                            onMouseEnter={(e) => {
                              if (isTotalClickable) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isTotalClickable) e.currentTarget.style.filter = "none";
                            }}
                          >
                            {r.isCurrency ? formatMoney(totalVal) : formatPctDisplay(totalVal)}
                          </td>
                        );
                      })()}
                    </tr>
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
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* SUB-SECTIONS (MIRRORING BUDGET TAB)                                  */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {budgetData && (
        <div style={{ display: "flex", flexDirection: "column", gap: "24px" }}>
          <BudgetAssumptionsBar
            selectedClient={selectedClient}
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

              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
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
                <div ref={salTableWrapperRef} style={{ overflowX: "auto" }}>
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
                            key={sheetRow}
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

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 3. CONTRACTORS SUB-SECTION (Rows 126 to 140 + Making up CoS 142) */}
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
                  Contractors & subcontractors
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
                  {activeContractorCount} active
                </span>

                {/* Prominent "Making up CoS" Target Setting Control */}
                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    background: "#faf5ff",
                    border: "1px solid #e9d5ff",
                    padding: "3px 10px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    marginLeft: "8px",
                  }}
                >
                  <span style={{ fontWeight: 600, color: "#7e22ce" }}>Making up CoS target{isSysAdmin ? ` (${colIndexToLetter(desCosColIdx + 1)}142)` : ""}:</span>
                  {savingKey === `142_${desCosColIdx}` ? (
                    <Spinner size={12} color="#7e22ce" />
                  ) : isAdmin && isEditingCosTarget ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", border: cosTargetError ? "1px solid #dc2626" : "1px solid #a855f7", borderRadius: "4px", background: "#ffffff", overflow: "hidden" }}>
                        <input
                          type="number"
                          min={0}
                          max={100}
                          step="0.5"
                          value={cosTargetInput}
                          autoFocus
                          onChange={(e) => {
                            setCosTargetInput(e.target.value);
                            if (cosTargetError) setCosTargetError("");
                          }}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              e.currentTarget.blur();
                            } else if (e.key === "Escape") {
                              e.currentTarget.dataset.cancelled = "true";
                              setCosTargetError("");
                              setIsEditingCosTarget(false);
                            }
                          }}
                          onBlur={(e) => {
                            if (e.currentTarget.dataset.cancelled === "true") {
                              delete e.currentTarget.dataset.cancelled;
                              return;
                            }
                            const cleaned = String(cosTargetInput ?? "").replace(/[%\s,]/g, "").trim();
                            const num = cleaned === "" ? 0 : Number(cleaned);
                            if (!Number.isFinite(num) || num < 0 || num > 100) {
                              setCosTargetError("Enter 0 to 100");
                              return;
                            }
                            const rounded = Math.round(num * 100) / 100;
                            setCosTargetError("");
                            setIsEditingCosTarget(false);
                            queueBatchSave([{ sheetRow: 142, colIdx: desCosColIdx, value: `${rounded}%` }], [], { immediate: true });
                          }}
                          style={{
                            width: "56px",
                            padding: "2px 4px",
                            fontSize: "12px",
                            border: "none",
                            textAlign: "right",
                            outline: "none",
                          }}
                        />
                        <span style={{ padding: "2px 5px", background: "#f3e8ff", color: "#6b21a8", fontWeight: 700, fontSize: "11.5px", borderLeft: "1px solid #e9d5ff" }}>
                          %
                        </span>
                      </div>
                      {cosTargetError && (
                        <span style={{ fontSize: "11px", color: "#dc2626", fontWeight: 600 }}>{cosTargetError}</span>
                      )}
                    </div>
                  ) : isAdmin ? (
                    <button
                      type="button"
                      onClick={() => {
                        const num = Math.round(desCosPct * 10000) / 100;
                        setCosTargetInput(Number.isFinite(num) ? String(num) : "0");
                        setCosTargetError("");
                        setIsEditingCosTarget(true);
                      }}
                      style={{
                        background: "#f3e8ff",
                        border: "1px solid #d8b4fe",
                        color: "#6b21a8",
                        fontWeight: 700,
                        fontSize: "12px",
                        padding: "1px 8px",
                        borderRadius: "4px",
                        cursor: "pointer",
                      }}
                      title="Click to edit target CoS %"
                    >
                      {`${Math.round(desCosPct * 10000) / 100}%`}
                    </button>
                  ) : (
                    <span
                      style={{
                        background: "#f3e8ff",
                        border: "1px solid #d8b4fe",
                        color: "#6b21a8",
                        fontWeight: 700,
                        fontSize: "12px",
                        padding: "1px 8px",
                        borderRadius: "4px",
                      }}
                    >
                      {`${Math.round(desCosPct * 10000) / 100}%`}
                    </span>
                  )}
                </div>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
                {isAdmin && fyConfigs.length > 1 && (
                  <button
                    type="button"
                    onClick={() => setCopySectionModal({ isOpen: true, section: "contractor" })}
                    style={{
                      padding: "4px 9px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#164e63",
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
                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search contractors..."
                  value={contractorsSearch}
                  onChange={(e) => setContractorsSearch(e.target.value)}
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
            <div ref={expTableWrapperRef} style={{ overflowX: "auto" }}>
              <table
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  borderCollapse: "collapse",
                  fontSize: "12px",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#0e7490", color: "#ffffff" }}>
                    <th style={{ padding: "8px 10px", textAlign: "left", minWidth: "240px" }}>Contractor name</th>
                    <th style={{ padding: "8px 6px", textAlign: "center", width: "70px" }}>Del %</th>
                    {fyCols.map((cIdx) => (
                      <th
                        key={cIdx}
                        style={{
                          padding: "8px 6px",
                          textAlign: "right",
                          minWidth: "75px",
                          borderLeft: "1px solid #155e75",
                        }}
                      >
                        {row0[cIdx]?.v || `M${cIdx}`}
                      </th>
                    ))}
                    <th
                      style={{
                        padding: "8px 8px",
                        textAlign: "right",
                        minWidth: "85px",
                        background: "#164e63",
                        borderLeft: "1px solid #155e75",
                      }}
                    >
                      Total
                    </th>
                    {isAdmin && (
                      <th
                        style={{
                          padding: "8px 6px",
                          textAlign: "center",
                          width: "48px",
                          background: "#164e63",
                          borderLeft: "1px solid #155e75",
                        }}
                      />
                    )}
                  </tr>
                </thead>
                <tbody>
                  {filteredContractorRows.length === 0 && (
                    <tr>
                      <td colSpan={isAdmin ? 16 : 15} style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}>
                        <span>
                          No contractors listed for {activeFyLabel}.
                          {isAdmin && " Use Add contractor below"}
                        </span>
                        {isAdmin && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                          <>
                            <span> or </span>
                            <button
                              type="button"
                              onClick={() => setCopySectionModal({ isOpen: true, section: "contractor" })}
                              style={{
                                background: "none",
                                border: "none",
                                color: "#0e7490",
                                fontWeight: 700,
                                textDecoration: "underline",
                                cursor: "pointer",
                                fontSize: "12.5px",
                              }}
                            >
                              copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                            </button>
                          </>
                        )}
                      </td>
                    </tr>
                  )}
                  {filteredContractorRows.map(({ sheetRow, row, hasContent }) => {
                    const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                    const name = row[activeMetaCols.nameCol]?.v || "";
                    const delPct = row[activeMetaCols.delCol]?.v ?? "";

                    return (
                      <tr
                        key={sheetRow}
                        style={{
                          borderBottom: "1px solid #f1f5f9",
                          background: hasContent ? "#ffffff" : "#fafafa",
                        }}
                      >
                        {/* Contractor Name */}
                          <EditableGridCell
                            sheetRow={sheetRow}
                            colIdx={activeMetaCols.nameCol}
                            value={name}
                            align="left"
                            isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                            editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                            note={row[activeMetaCols.nameCol]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(
                                sheetRow,
                                activeMetaCols.nameCol,
                                `Cell note: ${name || "Contractor"} (Name)`,
                                `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                              )
                            }
                          />

                          {/* Del % */}
                          <EditableGridCell
                            sheetRow={sheetRow}
                            colIdx={activeMetaCols.delCol}
                            value={delPct}
                            align="center"
                            isPercent={true}
                            isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                            editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                            note={row[activeMetaCols.delCol]?.note || ""}
                            onNoteClick={() =>
                              handleOpenNoteModal(
                                sheetRow,
                                activeMetaCols.delCol,
                                `Cell note: ${name || "Contractor"} (Delivery %)`,
                                `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                              )
                            }
                          />

                          {/* Monthly Columns (Editable + Drag Fill) */}
                          {fyCols.map((cIdx, mIdx) => {
                            const cell = row[cIdx];
                            const opts = getEditableOpts(sheetRow, cIdx, cell?.v);
                            const isConFillTarget = (() => {
                              if (fillDragState?.section !== "contractor") return false;
                              const d = fillDragState;
                              const rSpan = Math.abs(d.targetRow - d.startRow);
                              const cSpan = Math.abs(d.targetMIdx - d.startMIdx);
                              if (cSpan >= rSpan) {
                                return (
                                  sheetRow === d.startRow &&
                                  mIdx >= Math.min(d.startMIdx, d.targetMIdx) &&
                                  mIdx <= Math.max(d.startMIdx, d.targetMIdx)
                                );
                              }
                              const visRows = filteredContractorRows.map((x) => x.sheetRow);
                              const sP = visRows.indexOf(d.startRow);
                              const tP = visRows.indexOf(d.targetRow);
                              const curP = visRows.indexOf(sheetRow);
                              return (
                                cIdx === d.startCol &&
                                sP !== -1 &&
                                tP !== -1 &&
                                curP >= Math.min(sP, tP) &&
                                curP <= Math.max(sP, tP)
                              );
                            })();
                            return (
                              <EditableGridCell
                                key={cIdx}
                                sheetRow={sheetRow}
                                colIdx={cIdx}
                                value={cell?.v}
                                align="right"
                                isCurrency={true}
                                formatDisplay={formatMoney}
                                isSysAdmin={isSysAdmin}
                                isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === cIdx}
                                editableOpts={opts}
                                note={cell?.note || ""}
                                isInFillRange={isConFillTarget}
                                dragCellProps={{
                                  "data-budget-drag-section": "contractor",
                                  "data-budget-row": sheetRow,
                                  "data-budget-col": cIdx,
                                  "data-budget-midx": mIdx,
                                }}
                                onMouseEnterCell={() => {
                                  if (!fillDragRef.current || fillDragRef.current.section !== "contractor") return;
                                  const updated = { ...fillDragRef.current, targetRow: sheetRow, targetCol: cIdx, targetMIdx: mIdx };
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
                                            section: "contractor",
                                            startRow: sheetRow,
                                            startCol: cIdx,
                                            startMIdx: mIdx,
                                            targetRow: sheetRow,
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
                                  cell?.v !== undefined && cell?.v !== null && cell?.v !== ""
                                    ? {
                                        "data-sum-key": `bud_con:${selectedFyIdx}:${sheetRow}:${cIdx}`,
                                        "data-sum-value": parseNum(cell?.v),
                                      }
                                    : null
                                }
                                onNoteClick={() =>
                                  handleOpenNoteModal(
                                    sheetRow,
                                    cIdx,
                                    `Cell note: ${name || "Contractor"}`,
                                    `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                  )
                                }
                              />
                            );
                          })}

                          {/* FY Total (live) */}
                          {(() => {
                            const liveContTotal = fyCols.reduce((s, cIdx) => s + parseNum(row[cIdx]?.v), 0);
                            const showTot = hasContent || liveContTotal !== 0;
                            return (
                              <td
                                data-sum-key={showTot ? `bud_con_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                                data-sum-value={showTot ? liveContTotal : undefined}
                                style={{
                                  padding: "5px 8px",
                                  textAlign: "right",
                                  fontWeight: 700,
                                  background: "#f8fafc",
                                  borderLeft: "1px solid #e2e8f0",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {showTot ? formatMoney(liveContTotal) : ""}
                              </td>
                            );
                          })()}
                          {isAdmin && (
                            <td style={{ padding: "4px 6px", textAlign: "center", borderLeft: "1px solid #f1f5f9" }}>
                              <button
                                type="button"
                                onClick={() => openDeleteBudgetRowPrompt("contractor", sheetRow, name, rowMeta?.id || null)}
                                title={`Delete ${name || "contractor"}`}
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#94a3b8",
                                  cursor: "pointer",
                                  fontSize: "13px",
                                  padding: "3px 6px",
                                  borderRadius: "4px",
                                  fontWeight: 700,
                                }}
                                onMouseEnter={(e) => {
                                  e.currentTarget.style.color = "#dc2626";
                                  e.currentTarget.style.background = "#fef2f2";
                                }}
                                onMouseLeave={(e) => {
                                  e.currentTarget.style.color = "#94a3b8";
                                  e.currentTarget.style.background = "none";
                                }}
                              >
                                ✕
                              </button>
                            </td>
                          )}
                        </tr>
                      );
                    })}

                    {/* ── Making up CoS Row (Row 142) ── */}
                    {matrix[141] && (
                      <tr style={{ background: "#faf5ff", borderTop: "2px solid #e9d5ff", fontWeight: 600 }}>
                        <td style={{ padding: "6px 10px", color: "#7e22ce" }}>
                          <span>{matrix[141][0]?.v || "Making up CoS"}</span>
                          <span
                            style={{
                              fontSize: "10px",
                              background: "#e9d5ff",
                              color: "#6b21a8",
                              padding: "1px 6px",
                              borderRadius: "4px",
                              marginLeft: "8px",
                            }}
                          >
                            {isSysAdmin ? "Formula top-up" : "Target top-up"}
                          </span>
                        </td>

                        {/* Del % (100%) */}
                        <td style={{ padding: "6px 6px", textAlign: "center", color: "#6b21a8" }}>
                          {matrix[141][4]?.v || "100%"}
                        </td>

                        {/* Calculated monthly Making up CoS values */}
                        {fyCols.map((cIdx, mIdx) => (
                          <td
                            key={cIdx}
                            data-sum-key={`bud_con_cos:${selectedFyIdx}:${mIdx}`}
                            data-sum-value={computedModel?.makingUpCosVals?.[mIdx] ?? 0}
                            style={{
                              padding: "6px 6px",
                              textAlign: "right",
                              borderLeft: "1px solid #f3e8ff",
                              color: "#7e22ce",
                              fontVariantNumeric: "tabular-nums",
                            }}
                          >
                            {formatMoney(computedModel?.makingUpCosVals?.[mIdx] ?? 0)}
                          </td>
                        ))}

                        <td
                          data-sum-key={`bud_con_cos_tot:${selectedFyIdx}`}
                          data-sum-value={computedModel?.makingUpCosVals?.[12] ?? 0}
                          style={{
                            padding: "6px 8px",
                            textAlign: "right",
                            fontWeight: 700,
                            background: "#f3e8ff",
                            fontVariantNumeric: "tabular-nums",
                          }}
                        >
                          {formatMoney(computedModel?.makingUpCosVals?.[12] ?? 0)}
                        </td>
                        {isAdmin && <td style={{ background: "#faf5ff" }} />}
                      </tr>
                    )}
                  </tbody>
                  <tfoot>
                    {(() => {
                      const totMonths = fyCols.map((cIdx, mIdx) =>
                        filteredContractorRows.reduce((s, { row }) => s + parseNum(row[cIdx]?.v), 0) +
                        (matrix[141] ? (computedModel?.makingUpCosVals?.[mIdx] ?? 0) : 0)
                      );
                      const grandTotal = totMonths.reduce((s, v) => s + v, 0);
                      return (
                        <tr
                          style={{
                            background: "#ecfeff",
                            borderTop: "2px solid #0e7490",
                            color: "#164e63",
                            fontWeight: 700,
                          }}
                        >
                          <td style={{ padding: "8px 10px" }}>Total contractors</td>
                          <td style={{ padding: "8px 6px" }} />
                          {totMonths.map((mv, mIdx) => (
                            <td
                              key={fyCols[mIdx]}
                              data-sum-key={`bud_con_gtot:${selectedFyIdx}:${mIdx}`}
                              data-sum-value={mv}
                              style={{
                                padding: "8px 6px",
                                textAlign: "right",
                                borderLeft: "1px solid #a5f3fc",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {formatMoney(mv)}
                            </td>
                          ))}
                          <td
                            data-sum-key={`bud_con_gtot_fy:${selectedFyIdx}`}
                            data-sum-value={grandTotal}
                            style={{
                              padding: "8px 8px",
                              textAlign: "right",
                              background: "#cffafe",
                              borderLeft: "1px solid #67e8f9",
                              fontVariantNumeric: "tabular-nums",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {formatMoney(grandTotal)}
                          </td>
                          {isAdmin && <td style={{ background: "#ecfeff" }} />}
                        </tr>
                      );
                    })()}
                  </tfoot>
                </table>
              </div>

              {/* Inline Add Contractor Bar */}
              {isAdmin && (
                <form
                  onSubmit={handleAddContractor}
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
                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#0e7490" }}>
                    Add contractor:
                  </span>
                  <input
                    type="text"
                    value={newContractorName}
                    onChange={(e) => setNewContractorName(e.target.value)}
                    placeholder="Contractor name..."
                    maxLength={150}
                    style={{
                      padding: "5px 9px",
                      borderRadius: "5px",
                      border: "1px solid #cbd5e1",
                      fontSize: "12.5px",
                      minWidth: "200px",
                      background: "#ffffff",
                    }}
                  />
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                    <span>Delivery %:</span>
                    <input
                      type="number"
                      min={0}
                      max={100}
                      value={newContractorDelPct}
                      onChange={(e) => setNewContractorDelPct(e.target.value)}
                      style={{
                        width: "64px",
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
                    disabled={addingContractor || !newContractorName.trim()}
                    style={{
                      padding: "6px 12px",
                      borderRadius: "5px",
                      border: "none",
                      background: newContractorName.trim() ? "#0e7490" : "#94a3b8",
                      color: "#ffffff",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: newContractorName.trim() && !addingContractor ? "pointer" : "not-allowed",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {addingContractor && <Spinner size={12} color="#ffffff" />}
                    <span>Add contractor</span>
                  </button>
                </form>
              )}
          </div>

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 4. OTHER EXPENSES SUB-SECTION (Rows 149 to 251)                  */}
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
                  Other expenses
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
                  {activeExpenseCount} active
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                {/* Delivery / Non-delivery grouping filter */}
                <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", gap: "2px" }}>
                  {[
                    { id: "all", label: "All" },
                    { id: "delivery", label: "Delivery" },
                    { id: "non-delivery", label: "Non-delivery" },
                  ].map((tab) => (
                    <button
                      key={tab.id}
                      type="button"
                      onClick={() => setExpensesFilter(tab.id)}
                      style={{
                        padding: "3px 9px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "11.5px",
                        fontWeight: expensesFilter === tab.id ? 700 : 500,
                        background: expensesFilter === tab.id ? "#ffffff" : "transparent",
                        color: expensesFilter === tab.id ? "#0047AB" : "#475569",
                        cursor: "pointer",
                      }}
                    >
                      {tab.label}
                    </button>
                  ))}
                </div>

                {isAdmin && (
                  <>
                    <div style={{ display: "inline-flex", gap: "4px" }}>
                      <button
                        type="button"
                        disabled={expHistory.undoStack.length === 0}
                        onClick={handleExpUndo}
                        title={
                          expHistory.undoStack.length > 0
                            ? `Undo: ${expHistory.undoStack[expHistory.undoStack.length - 1].label} (Ctrl+Z)`
                            : "Nothing to undo"
                        }
                        style={{
                          padding: "4px 8px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: expHistory.undoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: expHistory.undoStack.length > 0 ? "pointer" : "not-allowed",
                        }}
                      >
                        Undo
                      </button>
                      <button
                        type="button"
                        disabled={expHistory.redoStack.length === 0}
                        onClick={handleExpRedo}
                        title={
                          expHistory.redoStack.length > 0
                            ? `Redo: ${expHistory.redoStack[expHistory.redoStack.length - 1].label} (Ctrl+Y)`
                            : "Nothing to redo"
                        }
                        style={{
                          padding: "4px 8px",
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: expHistory.redoStack.length > 0 ? "#1e293b" : "#94a3b8",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: expHistory.redoStack.length > 0 ? "pointer" : "not-allowed",
                        }}
                      >
                        Redo
                      </button>
                    </div>

                    <button
                      type="button"
                      onClick={() => {
                        setPullCurrentExpensesTarget(null);
                        setPullCurrentExpensesOpen(true);
                      }}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "4px",
                        border: "1px solid #93c5fd",
                        background: "#eff6ff",
                        color: "#1d4ed8",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Copy from actual expenses
                    </button>

                    <button
                      type="button"
                      onClick={() => setPullPrevFyOpen(true)}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "4px",
                        border: "1px solid #0f766e",
                        background: "#f0fdfa",
                        color: "#115e59",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Pull previous FY actuals
                    </button>

                    {fyConfigs.length > 1 && (
                      <button
                        type="button"
                        onClick={() => setCopySectionModal({ isOpen: true, section: "expense" })}
                        style={{
                          padding: "4px 9px",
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
                  </>
                )}

                <DeferredSearchInput
                  resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                  type="text"
                  placeholder="Search expenses..."
                  value={expensesSearch}
                  onChange={(e) => setExpensesSearch(e.target.value)}
                  showClearButton
                  spinnerSize={11}
                  spinnerRight="6px"
                  style={{
                    padding: "4px 8px",
                    borderRadius: "4px",
                    border: "1px solid #cbd5e1",
                    fontSize: "12px",
                    outline: "none",
                    width: "150px",
                  }}
                />
              </div>
            </div>

            {copiedExpColumn && (
              <div
                style={{
                  padding: "7px 18px",
                  background: "#eff6ff",
                  borderBottom: "1px solid #bfdbfe",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  fontSize: "12px",
                  color: "#1d4ed8",
                }}
              >
                <span>
                  Copied column: <strong>{copiedExpColumn.label}</strong> ({fyConfigs[copiedExpColumn.fyIdx]?.label || `FY${copiedExpColumn.fyIdx + 1}`}). Click any month column header below to paste into that month.
                </span>
                <button
                  type="button"
                  onClick={() => setCopiedExpColumn(null)}
                  style={{ background: "none", border: "none", color: "#1d4ed8", fontWeight: 700, cursor: "pointer" }}
                >
                  Clear
                </button>
              </div>
            )}

            {/* Content Table */}
            <div ref={expTableWrapperRef} style={{ overflowX: "auto" }}>
              <table
                className="budget-expenses-table"
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  minWidth: "940px",
                  tableLayout: "fixed",
                  borderCollapse: "collapse",
                  fontSize: "var(--exp-font-size, 11.5px)",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <thead>
                  <tr style={{ background: "#334155", color: "#ffffff" }}>
                    {isAdmin && (
                      <th
                        aria-label="Reorder"
                        style={{ width: "var(--exp-grip-w, 22px)", padding: "7px 2px" }}
                      />
                    )}
                    <th
                      style={{
                        padding: "7px 8px",
                        textAlign: "left",
                        fontSize: "var(--exp-header-font-size, 11px)",
                        whiteSpace: "nowrap",
                        overflow: "hidden",
                        textOverflow: "ellipsis",
                      }}
                    >
                      Expense category
                    </th>
                        <th
                          style={{
                            padding: "7px 3px",
                            textAlign: "center",
                            width: "var(--exp-del-w, 48px)",
                            fontSize: "var(--exp-header-font-size, 11px)",
                            whiteSpace: "nowrap",
                          }}
                        >
                          Del %
                        </th>
                        {fyCols.map((cIdx, mIdx) => {
                          const mLbl = row0[cIdx]?.v || `M${mIdx + 1}`;
                          return (
                            <th
                              key={cIdx}
                              onClick={(e) => {
                                if (!isAdmin) return;
                                e.stopPropagation();
                                const rect = e.currentTarget.getBoundingClientRect();
                                setExpCellCtxMenu(null);
                                setExpColMenu({
                                  fyIdx: selectedFyIdx,
                                  monthIdx: mIdx,
                                  colIdx: cIdx,
                                  label: mLbl,
                                  left: Math.min(rect.left, window.innerWidth - 230),
                                  top: rect.bottom + 4,
                                });
                              }}
                              title={isAdmin ? "Click for copy & paste month actions" : undefined}
                              style={{
                                padding: "7px var(--exp-cell-px, 4px)",
                                textAlign: "right",
                                width: "var(--exp-month-w, 72px)",
                                fontSize: "var(--exp-header-font-size, 11px)",
                                whiteSpace: "nowrap",
                                borderLeft: "1px solid #475569",
                                cursor: isAdmin ? "pointer" : "default",
                                userSelect: "none",
                              }}
                            >
                              <span style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                                <span>{mLbl}</span>
                                {isAdmin && <span style={{ fontSize: "8.5px", opacity: 0.75 }}>▾</span>}
                              </span>
                            </th>
                          );
                        })}
                        <th
                          style={{
                            padding: "7px var(--exp-cell-px, 4px)",
                            textAlign: "right",
                            width: "var(--exp-total-w, 84px)",
                            fontSize: "var(--exp-header-font-size, 11px)",
                            whiteSpace: "nowrap",
                            background: "#1e293b",
                            borderLeft: "1px solid #475569",
                          }}
                        >
                          Total
                        </th>
                        {isAdmin && (
                          <th
                            style={{
                              padding: "7px 2px",
                              textAlign: "center",
                              width: "var(--exp-actions-w, 28px)",
                              background: "#1e293b",
                              borderLeft: "1px solid #475569",
                            }}
                          />
                        )}
                      </tr>
                    </thead>
                    <tbody>
                      {filteredExpenseRows.length === 0 && (
                        <tr>
                          <td colSpan={isAdmin ? 17 : 15} style={{ padding: "14px 12px", textAlign: "center", color: "#64748b", fontSize: "12.5px" }}>
                            <span>
                              No expense categories listed for {activeFyLabel}.
                              {isAdmin && " Use Add expense category below"}
                            </span>
                            {isAdmin && fyConfigs.length > 1 && selectedFyIdx > 0 && (
                              <>
                                <span> or </span>
                                <button
                                  type="button"
                                  onClick={() => setCopySectionModal({ isOpen: true, section: "expense" })}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#1e293b",
                                    fontWeight: 700,
                                    textDecoration: "underline",
                                    cursor: "pointer",
                                    fontSize: "12.5px",
                                  }}
                                >
                                  copy from {formatCleanFyLabel(fyConfigs[selectedFyIdx - 1]?.label, `FY${selectedFyIdx}`)}
                                </button>
                              </>
                            )}
                          </td>
                        </tr>
                      )}
                      {filteredExpenseRows.map(({ sheetRow, row, hasContent }) => {
                        const rowMeta = activeItemMetaByRow?.[sheetRow] || activeItemMetaByRow?.[String(sheetRow)] || null;
                        const name = row[activeMetaCols.nameCol]?.v || "";
                        const delPct = row[activeMetaCols.delCol]?.v ?? "";
                        const liveRowTotal = fyCols.reduce((s, cIdx) => s + parseNum(row[cIdx]?.v), 0);
                        const canDragExpRow = isAdmin && !reorderingExpenses;
                        const isDraggingExpRow = expRowDragState?.draggedRow === sheetRow;
                        const isDropTarget =
                          expRowDragState &&
                          expRowDragState.draggedRow !== sheetRow &&
                          expRowDragState.overRow === sheetRow;
                        const dropBefore = isDropTarget && expRowDragState.position === "before";
                        const dropAfter = isDropTarget && expRowDragState.position === "after";

                        return (
                          <tr
                            key={sheetRow}
                            draggable={canDragExpRow}
                            onDragStart={(e) => {
                              if (!canDragExpRow || fillDragRef.current || expDragArmedRowRef.current !== sheetRow) {
                                e.preventDefault();
                                return;
                              }
                              e.dataTransfer.effectAllowed = "move";
                              e.dataTransfer.setData("text/plain", String(sheetRow));
                              expDragClientYRef.current = typeof e.clientY === "number" ? e.clientY : null;
                              setExpRowDragState({ draggedRow: sheetRow, overRow: sheetRow, position: "before" });
                            }}
                            onDragOver={(e) => {
                              if (!expRowDragState) return;
                              e.preventDefault();
                              e.dataTransfer.dropEffect = "move";
                              if (!(e.clientX === 0 && e.clientY === 0)) {
                                expDragClientYRef.current = e.clientY;
                              }
                              if (expRowDragState.draggedRow === sheetRow) return;
                              const rect = e.currentTarget.getBoundingClientRect();
                              const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                              if (expRowDragState.overRow !== sheetRow || expRowDragState.position !== pos) {
                                setExpRowDragState((prev) =>
                                  prev ? { ...prev, overRow: sheetRow, position: pos } : prev
                                );
                              }
                            }}
                            onDrop={(e) => {
                              e.preventDefault();
                              const drag = expRowDragState;
                              setExpRowDragState(null);
                              expDragArmedRowRef.current = null;
                              expDragClientYRef.current = null;
                              if (drag?.draggedRow && drag.draggedRow !== sheetRow) {
                                const rect = e.currentTarget.getBoundingClientRect();
                                const pos = e.clientY < rect.top + rect.height / 2 ? "before" : "after";
                                handleReorderExpenseRows(drag.draggedRow, sheetRow, pos);
                              }
                            }}
                            onDragEnd={() => {
                              setExpRowDragState(null);
                              expDragArmedRowRef.current = null;
                              expDragClientYRef.current = null;
                            }}
                            style={{
                              borderBottom: "1px solid #f1f5f9",
                              background: isDraggingExpRow ? "#eff6ff" : hasContent ? "#ffffff" : "#fafafa",
                              opacity: isDraggingExpRow ? 0.45 : 1,
                              boxShadow: dropBefore
                                ? "inset 0 2px 0 #2563eb"
                                : dropAfter
                                  ? "inset 0 -2px 0 #2563eb"
                                  : undefined,
                            }}
                          >
                            {isAdmin && (
                              <td
                                data-testid={`budget-exp-grip-${sheetRow}`}
                                onMouseDown={(e) => {
                                  e.stopPropagation();
                                  if (!reorderingExpenses) {
                                    expDragArmedRowRef.current = sheetRow;
                                  }
                                }}
                                title={reorderingExpenses ? "Reordering..." : "Drag to reorder row"}
                                style={{
                                  width: "var(--exp-grip-w, 22px)",
                                  padding: "2px",
                                  textAlign: "center",
                                  cursor: reorderingExpenses ? "wait" : "grab",
                                  color: "#94a3b8",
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
                            {/* Expense Name */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.nameCol}
                              value={name}
                              align="left"
                              compact={true}
                              compactVarPrefix="exp"
                              truncate={true}
                              truncateFullWidth={true}
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.nameCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.nameCol, name)}
                              note={row[activeMetaCols.nameCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.nameCol,
                                  `Cell note: ${name || "Expense"} (Name)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.nameCol + 1)}`
                                )
                              }
                            />

                            {/* Del % */}
                            <EditableGridCell
                              sheetRow={sheetRow}
                              colIdx={activeMetaCols.delCol}
                              value={delPct}
                              align="center"
                              isPercent={true}
                              compact={true}
                              compactVarPrefix="exp"
                              isSelected={selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === activeMetaCols.delCol}
                              editableOpts={getEditableOpts(sheetRow, activeMetaCols.delCol, delPct)}
                              note={row[activeMetaCols.delCol]?.note || ""}
                              onNoteClick={() =>
                                handleOpenNoteModal(
                                  sheetRow,
                                  activeMetaCols.delCol,
                                  `Cell note: ${name || "Expense"} (Delivery %)`,
                                  `Row ${sheetRow}, Col ${colIndexToLetter(activeMetaCols.delCol + 1)}`
                                )
                              }
                            />

                            {/* Monthly Columns (Editable with selection, copy/paste, context menu & drag-fill) */}
                            {fyCols.map((cIdx, mIdx) => {
                              const cell = row[cIdx];
                              const opts = getEditableOpts(sheetRow, cIdx, cell?.v);
                              const isSel = selectedExpCell?.sheetRow === sheetRow && selectedExpCell?.colIdx === cIdx;
                              const isFillTarget = (() => {
                                if (!fillDragState || (fillDragState.section && fillDragState.section !== "expense")) return false;
                                const d = fillDragState;
                                const rSpan = Math.abs(d.targetRow - d.startRow);
                                const cSpan = Math.abs(d.targetMIdx - d.startMIdx);
                                if (cSpan >= rSpan) {
                                  return (
                                    sheetRow === d.startRow &&
                                    mIdx >= Math.min(d.startMIdx, d.targetMIdx) &&
                                    mIdx <= Math.max(d.startMIdx, d.targetMIdx)
                                  );
                                }
                                const visRows = filteredExpenseRows.map((x) => x.sheetRow);
                                const sP = visRows.indexOf(d.startRow);
                                const tP = visRows.indexOf(d.targetRow);
                                const curP = visRows.indexOf(sheetRow);
                                return (
                                  cIdx === d.startCol &&
                                  sP !== -1 &&
                                  tP !== -1 &&
                                  curP >= Math.min(sP, tP) &&
                                  curP <= Math.max(sP, tP)
                                );
                              })();

                              return (
                                <EditableGridCell
                                  key={cIdx}
                                  sheetRow={sheetRow}
                                  colIdx={cIdx}
                                  value={cell?.v}
                                  align="right"
                                  isCurrency={true}
                                  compact={true}
                                  compactVarPrefix="exp"
                                  formatDisplay={formatMoney}
                                  isSysAdmin={isSysAdmin}
                                  editableOpts={opts}
                                  note={cell?.note || ""}
                                  isSelected={isSel}
                                  dragCellProps={{
                                    "data-budget-drag-section": "expense",
                                    "data-budget-row": sheetRow,
                                    "data-budget-col": cIdx,
                                    "data-budget-midx": mIdx,
                                  }}
                                  sumProps={
                                    cell?.v !== undefined && cell?.v !== null && cell?.v !== ""
                                      ? {
                                          "data-sum-key": `bud_exp:${selectedFyIdx}:${sheetRow}:${cIdx}`,
                                          "data-sum-value": parseNum(cell?.v),
                                        }
                                      : null
                                  }
                                  isInFillRange={isFillTarget}
                                  onSelectCell={() => {
                                    setSelectedExpCell({ sheetRow, colIdx: cIdx });
                                    setSelectedTargetMIdx(null);
                                    setExpColMenu(null);
                                    setExpCellCtxMenu(null);
                                  }}
                                  onContextMenu={(e) => {
                                    if (!isAdmin) return;
                                    e.preventDefault();
                                    e.stopPropagation();
                                    setSelectedExpCell({ sheetRow, colIdx: cIdx });
                                    setSelectedTargetMIdx(null);
                                    setExpColMenu(null);
                                    setExpCellCtxMenu({
                                      sheetRow,
                                      colIdx: cIdx,
                                      mIdx,
                                      value: parseNum(cell?.v),
                                      name: name || "Expense",
                                      left: Math.min(e.clientX, window.innerWidth - 230),
                                      top: Math.min(e.clientY, window.innerHeight - 220),
                                    });
                                  }}
                                  onMouseEnterCell={() => {
                                    if (!fillDragRef.current || (fillDragRef.current.section && fillDragRef.current.section !== "expense")) return;
                                    const updated = { ...fillDragRef.current, targetRow: sheetRow, targetCol: cIdx, targetMIdx: mIdx };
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
                                              section: "expense",
                                              startRow: sheetRow,
                                              startCol: cIdx,
                                              startMIdx: mIdx,
                                              targetRow: sheetRow,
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
                                  onNoteClick={() =>
                                    handleOpenNoteModal(
                                      sheetRow,
                                      cIdx,
                                      `Cell note: ${name || "Expense"}`,
                                      `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(cIdx + 1)})`
                                    )
                                  }
                                />
                              );
                            })}

                            {/* Live FY Total */}
                            <td
                              data-sum-key={hasContent || liveRowTotal !== 0 ? `bud_exp_tot:${selectedFyIdx}:${sheetRow}` : undefined}
                              data-sum-value={hasContent || liveRowTotal !== 0 ? liveRowTotal : undefined}
                              style={{
                                padding: "var(--exp-cell-py, 5px) var(--exp-cell-px, 4px)",
                                textAlign: "right",
                                fontWeight: 700,
                                background: "#f8fafc",
                                borderLeft: "1px solid #e2e8f0",
                                fontSize: "var(--exp-num-font-size, 11px)",
                                letterSpacing: "-0.015em",
                                fontVariantNumeric: "tabular-nums",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {hasContent || liveRowTotal !== 0 ? formatMoney(liveRowTotal) : ""}
                            </td>
                            {isAdmin && (
                              <td style={{ padding: "3px 2px", textAlign: "center", borderLeft: "1px solid #f1f5f9" }}>
                                <button
                                  type="button"
                                  onClick={() => openDeleteBudgetRowPrompt("expense", sheetRow, name, rowMeta?.id || null)}
                                  title={`Delete ${name || "expense"}`}
                                  style={{
                                    background: "none",
                                    border: "none",
                                    color: "#94a3b8",
                                    cursor: "pointer",
                                    fontSize: "11px",
                                    lineHeight: 1,
                                    padding: "2px 3px",
                                    borderRadius: "4px",
                                    fontWeight: 700,
                                  }}
                                  onMouseEnter={(e) => {
                                    e.currentTarget.style.color = "#dc2626";
                                    e.currentTarget.style.background = "#fef2f2";
                                  }}
                                  onMouseLeave={(e) => {
                                    e.currentTarget.style.color = "#94a3b8";
                                    e.currentTarget.style.background = "none";
                                  }}
                                >
                                  ✕
                                </button>
                              </td>
                            )}
                          </tr>
                        );
                      })}
                      {!expensesSearch.trim() &&
                        ((expensesFilter === "all" && (computedModel?.commTotalMonths || []).some((v) => Math.abs(v) >= 0.005)) ||
                          (expensesFilter === "delivery" && (computedModel?.commDelMonths || []).some((v) => Math.abs(v) >= 0.005)) ||
                          (expensesFilter === "non-delivery" && (computedModel?.commNonDelMonths || []).some((v) => Math.abs(v) >= 0.005))) &&
                        (() => {
                          const rowMonths =
                            expensesFilter === "delivery"
                              ? computedModel.commDelMonths
                              : expensesFilter === "non-delivery"
                                ? computedModel.commNonDelMonths
                                : computedModel.commTotalMonths;
                          const rowTot = rowMonths.reduce((s, n) => s + n, 0);
                          const cfgDel = budgetData?.commissionsAssumptionsByFy?.[activeFyStartYm]?.deliveryPct ?? 100;
                          return (
                            <tr style={{ background: "#ecfdf5", borderTop: "1px solid #a7f3d0", color: "#065f46" }}>
                              {isAdmin && <td style={{ padding: "5px 2px" }} />}
                              <td style={{ padding: "6px 8px", fontWeight: 600, fontSize: "var(--exp-font-size, 11.5px)" }}>
                                Assumed commissions{" "}
                                <span style={{ fontSize: "10px", fontWeight: 600, background: "#d1fae5", color: "#047857", padding: "1px 5px", borderRadius: "4px" }}>
                                  Modelled
                                </span>
                              </td>
                              <td style={{ padding: "6px 3px", textAlign: "center", fontSize: "var(--exp-num-font-size, 11px)" }}>
                                {computedModel.useGpMethod === false ? "—" : `${cfgDel}%`}
                              </td>
                              {rowMonths.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  style={{
                                    padding: "5px var(--exp-cell-px, 4px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #d1fae5",
                                    fontSize: "var(--exp-num-font-size, 11px)",
                                    fontVariantNumeric: "tabular-nums",
                                    fontWeight: 600,
                                  }}
                                >
                                  {formatMoney(mv)}
                                </td>
                              ))}
                              <td
                                style={{
                                  padding: "5px var(--exp-cell-px, 4px)",
                                  textAlign: "right",
                                  borderLeft: "1px solid #a7f3d0",
                                  background: "#d1fae5",
                                  fontWeight: 700,
                                  fontSize: "var(--exp-num-font-size, 11px)",
                                  fontVariantNumeric: "tabular-nums",
                                }}
                              >
                                {formatMoney(rowTot)}
                              </td>
                              {isAdmin && <td />}
                            </tr>
                          );
                        })()}
                    </tbody>
                    <tfoot>
                      {(() => {
                        const includeCommInFoot = !expensesSearch.trim();
                        const delMonths = fyCols.map((cIdx, mIdx) => {
                          const manualDel = filteredExpenseRows.reduce(
                            (s, { row }) => s + parseNum(row[cIdx]?.v) * parsePct(row[activeMetaCols.delCol]?.v),
                            0
                          );
                          const commDel =
                            includeCommInFoot && expensesFilter !== "non-delivery"
                              ? Number(computedModel?.commDelMonths?.[mIdx]) || 0
                              : 0;
                          return manualDel + commDel;
                        });
                        const nonDelMonths = fyCols.map((cIdx, mIdx) => {
                          const manualNonDel = filteredExpenseRows.reduce(
                            (s, { row }) => s + parseNum(row[cIdx]?.v) * (1 - parsePct(row[activeMetaCols.delCol]?.v)),
                            0
                          );
                          const commNonDel =
                            includeCommInFoot && expensesFilter !== "delivery"
                              ? Number(computedModel?.commNonDelMonths?.[mIdx]) || 0
                              : 0;
                          return manualNonDel + commNonDel;
                        });
                        const totalRows =
                          computedModel?.useGpMethod === false
                            ? [
                                {
                                  testId: "budget-exp-total-all",
                                  label: "Total other expenses",
                                  months: delMonths.map((v, idx) => v + nonDelMonths[idx]),
                                  sumPrefix: "bud_exp_gtot:",
                                  fyPrefix: "bud_exp_gtot_fy:",
                                  background: "#f1f5f9",
                                  borderTop: "2px solid #334155",
                                  color: "#1e293b",
                                },
                              ]
                            : [
                                {
                                  testId: "budget-exp-total-delivery",
                                  label: "Total other expenses - delivery",
                                  months: delMonths,
                                  sumPrefix: "bud_exp_del_gtot:",
                                  fyPrefix: "bud_exp_del_gtot_fy:",
                                  background: "#f1f5f9",
                                  borderTop: "2px solid #334155",
                                  color: "#166534",
                                },
                                {
                                  testId: "budget-exp-total-nondelivery",
                                  label: "Total other expenses - non-delivery",
                                  months: nonDelMonths,
                                  sumPrefix: "bud_exp_nondel_gtot:",
                                  fyPrefix: "bud_exp_nondel_gtot_fy:",
                                  background: "#f8fafc",
                                  borderTop: "1px solid #cbd5e1",
                                  color: "#334155",
                                },
                              ];
                        return totalRows.map((tot) => {
                          const fySum = tot.months.reduce((s, v) => s + v, 0);
                          return (
                            <tr
                              key={tot.testId}
                              data-testid={tot.testId}
                              style={{
                                background: tot.background,
                                borderTop: tot.borderTop,
                                color: tot.color,
                                fontWeight: 700,
                              }}
                            >
                              {isAdmin && <td style={{ padding: "6px 2px" }} />}
                              <td
                                style={{
                                  padding: "6px 8px",
                                  fontSize: "var(--exp-font-size, 11.5px)",
                                  lineHeight: 1.2,
                                  whiteSpace: "normal",
                                }}
                              >
                                {tot.label}
                              </td>
                              <td style={{ padding: "6px 3px" }} />
                              {tot.months.map((mv, mIdx) => (
                                <td
                                  key={fyCols[mIdx]}
                                  data-sum-key={`${tot.sumPrefix}${selectedFyIdx}:${mIdx}`}
                                  data-sum-value={mv}
                                  style={{
                                    padding: "6px var(--exp-cell-px, 4px)",
                                    textAlign: "right",
                                    borderLeft: "1px solid #cbd5e1",
                                    fontSize: "var(--exp-num-font-size, 11px)",
                                    letterSpacing: "-0.015em",
                                    fontVariantNumeric: "tabular-nums",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {formatMoney(mv)}
                                </td>
                              ))}
                              <td
                                data-sum-key={`${tot.fyPrefix}${selectedFyIdx}`}
                                data-sum-value={fySum}
                                style={{
                                  padding: "6px var(--exp-cell-px, 4px)",
                                  textAlign: "right",
                                  background: "#e2e8f0",
                                  borderLeft: "1px solid #94a3b8",
                                  fontSize: "var(--exp-num-font-size, 11px)",
                                  letterSpacing: "-0.015em",
                                  fontVariantNumeric: "tabular-nums",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {formatMoney(fySum)}
                              </td>
                              {isAdmin && <td style={{ background: tot.background }} />}
                            </tr>
                          );
                        });
                      })()}
                    </tfoot>
                  </table>
                </div>

                {/* Inline Add Expense Category Bar */}
                {isAdmin && (
                  <form
                    onSubmit={handleAddExpenseCategory}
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
                    <span style={{ fontSize: "12px", fontWeight: 700, color: "#334155" }}>
                      Add expense category:
                    </span>
                    <input
                      type="text"
                      value={newExpCatName}
                      onChange={(e) => setNewExpCatName(e.target.value)}
                      placeholder="Category name..."
                      maxLength={150}
                      style={{
                        padding: "5px 9px",
                        borderRadius: "5px",
                        border: "1px solid #cbd5e1",
                        fontSize: "12.5px",
                        minWidth: "220px",
                        background: "#ffffff",
                      }}
                    />
                    <label style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#475569" }}>
                      <span>Delivery %:</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        value={newExpDelPct}
                        onChange={(e) => setNewExpDelPct(e.target.value)}
                        style={{
                          width: "64px",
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
                      disabled={addingExpCat || !newExpCatName.trim()}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "5px",
                        border: "none",
                        background: newExpCatName.trim() ? "#334155" : "#94a3b8",
                        color: "#ffffff",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: newExpCatName.trim() && !addingExpCat ? "pointer" : "not-allowed",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {addingExpCat && <Spinner size={12} color="#ffffff" />}
                      <span>Add category</span>
                    </button>
                  </form>
                )}
          </div>

          <BudgetNonOperatingSection
            selectedClient={selectedClient}
            selectedFyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            activeFyLabel={activeFyLabel}
            monthHeaders={monthHeaders}
            fyConfigs={fyConfigs}
            isAdmin={isAdmin}
            nonOperatingConfig={activeFyStartYm ? budgetData?.nonOperatingByFy?.[activeFyStartYm] || null : null}
            allNonOperatingByFy={budgetData?.nonOperatingByFy || null}
            formatMoney={formatMoney}
            onSaved={(data, msg) => handleServerPayloadApplied(data, msg)}
          />

          {/* ═════════════════════════════════════════════════════════════════ */}
          {/* 5. TARGETS SUB-SECTION (EoM Management Reporting & NB to find)    */}
          {/* ═════════════════════════════════════════════════════════════════ */}
          <div
            data-testid="budget-targets-section"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              boxShadow: "0 1px 3px rgba(0,0,0,0.06)",
              border: "1px solid #cbd5e1",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                flexWrap: "wrap",
                gap: "12px",
                padding: "12px 18px",
                background: "#f8fafc",
                borderBottom: "1px solid #e2e8f0",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
                  Targets
                </h3>
                <span
                  style={{
                    fontSize: "12px",
                    background: "#ede9fe",
                    color: "#5b21b6",
                    padding: "2px 8px",
                    borderRadius: "12px",
                    fontWeight: 600,
                  }}
                >
                  {activeFyLabel}
                </span>
                <span style={{ fontSize: "12px", color: "#64748b" }}>
                  Used in management reporting and new business to find
                </span>
              </div>

              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                {isAdmin ? (
                  <label
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "7px",
                      fontSize: "12.5px",
                      fontWeight: 600,
                      color: "#1e293b",
                      cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer",
                      background: useBudgetTargetsForFy ? "#eff6ff" : "#ffffff",
                      border: `1px solid ${useBudgetTargetsForFy ? "#93c5fd" : "#cbd5e1"}`,
                      padding: "5px 10px",
                      borderRadius: "6px",
                      userSelect: "none",
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={useBudgetTargetsForFy}
                      disabled={savingTargets || !activeFyStartYm}
                      onChange={(e) => handleToggleUseBudgetTargets(e.target.checked)}
                      style={{ cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer" }}
                    />
                    <span>Use budget figures</span>
                  </label>
                ) : (
                  <span
                    style={{
                      fontSize: "12px",
                      fontWeight: 600,
                      color: useBudgetTargetsForFy ? "#1d4ed8" : "#475569",
                      background: useBudgetTargetsForFy ? "#eff6ff" : "#f1f5f9",
                      border: "1px solid #cbd5e1",
                      padding: "4px 10px",
                      borderRadius: "6px",
                    }}
                  >
                    {useBudgetTargetsForFy ? "Using budget figures" : "Custom targets"}
                  </span>
                )}

                {isAdmin && !useBudgetTargetsForFy && (
                  <button
                    type="button"
                    disabled={savingTargets || !activeFyStartYm}
                    onClick={() => {
                      const initTotal = activeTargetTotal ? String(Math.round(activeTargetTotal)) : "";
                      spreadInitialRef.current = initTotal;
                      setSpreadModal({
                        isOpen: true,
                        mode: "targets",
                        sheetRow: null,
                        label: isRevMode ? "revenue targets" : "income targets",
                        annualTotal: initTotal,
                        spreadType: "even",
                        firstMonthAmount: "",
                      });
                    }}
                    style={{
                      padding: "5px 11px",
                      borderRadius: "6px",
                      border: "1px solid #bfdbfe",
                      background: "#eff6ff",
                      color: "#1d4ed8",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: savingTargets || !activeFyStartYm ? "not-allowed" : "pointer",
                    }}
                    title="Spread an annual target amount evenly across all 12 months"
                  >
                    Spread
                  </button>
                )}

                {savingTargets && (
                  <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "12px", color: "#1d4ed8", fontWeight: 600 }}>
                    <Spinner size={12} color="#1d4ed8" />
                    <span>Saving targets...</span>
                  </span>
                )}
              </div>
            </div>

            <div style={{ overflowX: "auto" }}>
              <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px" }}>
                <thead>
                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                    <th style={{ padding: "8px 12px", textAlign: "left", color: "#475569", fontWeight: 700, minWidth: "210px" }}>
                      Target
                    </th>
                    {monthHeaders.map((hdr, idx) => (
                      <th
                        key={idx}
                        style={{
                          padding: "8px 6px",
                          textAlign: "right",
                          color: "#475569",
                          fontWeight: 700,
                          minWidth: "68px",
                          borderLeft: "1px solid #f1f5f9",
                        }}
                      >
                        {hdr}
                      </th>
                    ))}
                    <th
                      style={{
                        padding: "8px 10px",
                        textAlign: "right",
                        color: "#0f172a",
                        fontWeight: 700,
                        background: "#f1f5f9",
                        borderLeft: "1px solid #cbd5e1",
                        minWidth: "90px",
                      }}
                    >
                      {activeFyLabel} total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  <tr style={{ borderBottom: "1px solid #e2e8f0", background: "#ffffff" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 600, color: "#1e293b", textAlign: "left" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                        <span>{isRevMode ? "Monthly revenue target" : "Monthly income target"}</span>
                        {useBudgetTargetsForFy ? (
                          <span
                            style={{
                              fontSize: "10.5px",
                              fontWeight: 600,
                              background: "#eff6ff",
                              color: "#1d4ed8",
                              padding: "1px 6px",
                              borderRadius: "4px",
                            }}
                          >
                            Linked to budget
                          </span>
                        ) : (
                          isAdmin && (
                            <span
                              style={{
                                fontSize: "10.5px",
                                fontWeight: 600,
                                background: "#dbeafe",
                                color: "#1e40af",
                                padding: "1px 6px",
                                borderRadius: "4px",
                              }}
                            >
                              Editable
                            </span>
                          )
                        )}
                      </div>
                    </td>
                    {Array.from({ length: 12 }).map((_, mIdx) => {
                      const val = Number(activeTargetValues[mIdx]) || 0;
                      const ym = activeFyMonthYms[mIdx] || "";
                      const displayVal = formatMoney(val);

                      if (useBudgetTargetsForFy || !isAdmin || !ym) {
                        return (
                          <td
                            key={mIdx}
                            data-sum-key={`bud_tgt:${selectedFyIdx}:${mIdx}`}
                            data-sum-value={val}
                            style={{
                              padding: "7px 6px",
                              textAlign: "right",
                              color: useBudgetTargetsForFy ? "#334155" : "#0047AB",
                              fontVariantNumeric: "tabular-nums",
                              borderLeft: "1px solid #f1f5f9",
                              whiteSpace: "nowrap",
                            }}
                          >
                            {displayVal}
                          </td>
                        );
                      }

                      const isEditingTgt = editingTargetCell?.mIdx === mIdx;
                      const isInTgtFill = Boolean(
                        targetFillDragState &&
                        mIdx >= Math.min(targetFillDragState.startMIdx, targetFillDragState.targetMIdx) &&
                        mIdx <= Math.max(targetFillDragState.startMIdx, targetFillDragState.targetMIdx)
                      );
                      const commitTargetEdit = (rawVal, { moveDirection = null, viaKey = false } = {}) => {
                        if (viaKey) {
                          targetCommittedByKeyRef.current = true;
                        } else if (targetCommittedByKeyRef.current) {
                          targetCommittedByKeyRef.current = false;
                          return;
                        }
                        if (targetCancellingRef.current || targetCommittingRef.current) return;
                        targetCommittingRef.current = true;
                        const numVal = parseFiniteTargetNumber(rawVal) ?? 0;
                        const prevNum = Number(activeTargetValues[mIdx]) || 0;
                        setEditingTargetCell(null);
                        if (moveDirection === "left" && mIdx > 0) {
                          setSelectedTargetMIdx(mIdx - 1);
                          setSelectedExpCell(null);
                          scrollGridCellIntoView('[data-budget-active="true"]');
                        } else if (moveDirection === "right" && mIdx < 11) {
                          setSelectedTargetMIdx(mIdx + 1);
                          setSelectedExpCell(null);
                          scrollGridCellIntoView('[data-budget-active="true"]');
                        } else if (moveDirection) {
                          setSelectedTargetMIdx(mIdx);
                          setSelectedExpCell(null);
                        }
                        setTimeout(() => {
                          targetCommittingRef.current = false;
                          targetCommittedByKeyRef.current = false;
                        }, 60);
                        if (Math.abs(numVal - prevNum) > 1e-6 && ym) {
                          applyTargetMonthUpdates({ [ym]: numVal }, `Updated ${monthHeaders[mIdx] || "month"} target`);
                        }
                      };

                      return (
                        <EditableBudgetCell
                          key={mIdx}
                          value={val}
                          displayValue={displayVal}
                          isHighlighted={true}
                          isSelected={selectedTargetMIdx === mIdx}
                          isInFillRange={isInTgtFill}
                          align="right"
                          sumProps={{
                            "data-sum-key": `bud_tgt:${selectedFyIdx}:${mIdx}`,
                            "data-sum-value": val,
                          }}
                          dragCellProps={{
                            "data-budget-drag-section": "targets",
                            "data-budget-row": "targets",
                            "data-budget-col": String(mIdx),
                            "data-budget-midx": String(mIdx),
                          }}
                          fillHandleProps={
                            !isEditingTgt
                              ? {
                                  onMouseDown: (e) => {
                                    e.stopPropagation();
                                    e.preventDefault();
                                    const drag = { startMIdx: mIdx, targetMIdx: mIdx, value: val };
                                    targetFillDragRef.current = drag;
                                    setTargetFillDragState(drag);
                                  },
                                }
                              : null
                          }
                          editableOpts={{
                            isEditable: true,
                            isEditing: isEditingTgt,
                            isSaving: false,
                            quickEntry: Boolean(editingTargetCell?.quickEntry),
                            selectAllOnFocus: editingTargetCell?.selectAllOnOpen !== false,
                            editValue: isEditingTgt ? editingTargetCell.editValue : String(Math.round(val * 100) / 100),
                            onChangeEditValue: (nextV) =>
                              setEditingTargetCell((prev) => (prev ? { ...prev, editValue: nextV } : null)),
                            onInteraction: () =>
                              setEditingTargetCell((prev) => (prev ? { ...prev, quickEntry: false, selectAllOnOpen: false } : null)),
                            onCommitEdit: commitTargetEdit,
                            onStartEdit: () => {
                              targetCancellingRef.current = false;
                              targetCommittedByKeyRef.current = false;
                              setSelectedTargetMIdx(mIdx);
                              setSelectedExpCell(null);
                              setEditingTargetCell({
                                mIdx,
                                ym,
                                editValue: String(Math.round(val * 100) / 100),
                                initialVal: val,
                                quickEntry: false,
                                selectAllOnOpen: true,
                              });
                            },
                            onCancelEdit: () => {
                              targetCancellingRef.current = true;
                              targetCommittedByKeyRef.current = true;
                              setEditingTargetCell(null);
                              setTimeout(() => {
                                targetCancellingRef.current = false;
                                targetCommittedByKeyRef.current = false;
                              }, 120);
                            },
                          }}
                        />
                      );
                    })}
                    <td
                      data-sum-key={`bud_tgt_tot:${selectedFyIdx}`}
                      data-sum-value={activeTargetTotal}
                      style={{
                        padding: "7px 10px",
                        textAlign: "right",
                        fontWeight: 700,
                        color: "#0047AB",
                        background: "#f8fafc",
                        borderLeft: "1px solid #cbd5e1",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(activeTargetTotal)}
                    </td>
                  </tr>

                  {/* Quarterly Target Summary Row */}
                  <tr style={{ background: "#f8fafc", color: "#475569" }}>
                    <td style={{ padding: "7px 12px", fontWeight: 600, fontSize: "11.5px", textAlign: "left" }}>
                      Quarterly targets
                    </td>
                    {activeQuarterlyTargets.map((qSum, qIdx) => (
                      <td
                        key={qIdx}
                        colSpan={3}
                        data-sum-key={`bud_tgt_q:${selectedFyIdx}:${qIdx}`}
                        data-sum-value={qSum}
                        style={{
                          padding: "7px 10px",
                          textAlign: "right",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          borderLeft: "1px solid #e2e8f0",
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        <span style={{ color: "#64748b", marginRight: "6px" }}>Q{qIdx + 1}:</span>
                        <span style={{ color: "#1e293b" }}>{formatMoney(qSum)}</span>
                      </td>
                    ))}
                    <td
                      style={{
                        padding: "7px 10px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "11.5px",
                        background: "#f1f5f9",
                        borderLeft: "1px solid #cbd5e1",
                        fontVariantNumeric: "tabular-nums",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {formatMoney(activeTargetTotal)}
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}

      {/* ───────────────────────────────────────────────────────────────────── */}
      {/* SPREAD MODAL (FOR CONFIRMED REV / PASS-THROUGH / TARGETS)            */}
      {/* ───────────────────────────────────────────────────────────────────── */}
      {spreadModal.isOpen && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: "16px",
          }}
          onClick={() =>
            !savingSpread &&
            setSpreadModal({
              isOpen: false,
              mode: "budget_row",
              sheetRow: null,
              label: "",
              annualTotal: "",
              spreadType: "even",
              firstMonthAmount: "",
            })
          }
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              width: "100%",
              maxWidth: spreadModal.spreadType === "stepped" ? "560px" : "480px",
              maxHeight: "90vh",
              display: "flex",
              flexDirection: "column",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            {/* Modal Header */}
            <div
              style={{
                padding: "16px 20px",
                background: "#0047AB",
                color: "#ffffff",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>
                Spread {spreadModal.label?.toLowerCase()}
              </h3>
              <button
                type="button"
                onClick={() =>
                  setSpreadModal({
                    isOpen: false,
                    mode: "budget_row",
                    sheetRow: null,
                    label: "",
                    annualTotal: "",
                    spreadType: "even",
                    firstMonthAmount: "",
                  })
                }
                disabled={savingSpread}
                style={{
                  background: "none",
                  border: "none",
                  color: "#ffffff",
                  fontSize: "18px",
                  cursor: "pointer",
                }}
              >
                ✕
              </button>
            </div>

            {/* Modal Body */}
            <div style={{ padding: "20px", overflowY: "auto" }}>
              {(spreadModal.sheetRow === 5 || spreadModal.mode === "targets") && (
                <div
                  style={{
                    display: "inline-flex",
                    background: "#e2e8f0",
                    padding: "3px",
                    borderRadius: "6px",
                    gap: "3px",
                    marginBottom: "14px",
                  }}
                >
                  {[
                    { id: "even", label: "Even spread" },
                    { id: "stepped", label: "Stepped increase" },
                  ].map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => {
                        setSpreadModal((prev) => ({
                          ...prev,
                          spreadType: opt.id,
                          firstMonthAmount:
                            opt.id === "stepped" && !prev.firstMonthAmount && prevFySpreadSuggestions[0]
                              ? String(prevFySpreadSuggestions[0].amount)
                              : prev.firstMonthAmount,
                        }));
                      }}
                      style={{
                        padding: "5px 12px",
                        borderRadius: "4px",
                        border: "none",
                        fontSize: "12.5px",
                        fontWeight: spreadModal.spreadType === opt.id ? 700 : 500,
                        background: spreadModal.spreadType === opt.id ? "#ffffff" : "transparent",
                        color: spreadModal.spreadType === opt.id ? "#0047AB" : "#475569",
                        cursor: "pointer",
                      }}
                    >
                      {opt.label}
                    </button>
                  ))}
                </div>
              )}

              <p style={{ margin: "0 0 14px 0", fontSize: "13px", color: "#475569" }}>
                {spreadModal.spreadType === "stepped" ? (
                  <>
                    Enter the full-year target and starting month for <strong>{activeFyLabel}</strong>. Monthly amounts will step steadily from month 1 to reach the annual total.
                  </>
                ) : (
                  <>
                    Enter the full-year target amount for <strong>{activeFyLabel}</strong>. This will be spread evenly across all 12 months.
                  </>
                )}
              </p>

              <label
                style={{
                  display: "block",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#1e293b",
                  marginBottom: "6px",
                }}
              >
                Annual target ({currencySymbol})
              </label>
              <input
                type="text"
                autoFocus
                placeholder="e.g. 240,000"
                value={spreadModal.annualTotal}
                onChange={(e) =>
                  setSpreadModal((prev) => ({ ...prev, annualTotal: e.target.value }))
                }
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  fontSize: "16px",
                  fontWeight: 600,
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  outline: "none",
                  boxSizing: "border-box",
                  marginBottom: "14px",
                }}
              />

              {spreadModal.spreadType === "stepped" ? (
                <>
                  <label
                    style={{
                      display: "block",
                      fontSize: "13px",
                      fontWeight: 600,
                      color: "#1e293b",
                      marginBottom: "6px",
                    }}
                  >
                    First month ({monthHeaders[0] || "Month 1"}) ({currencySymbol})
                  </label>
                  <input
                    type="text"
                    placeholder="e.g. 15,000"
                    value={spreadModal.firstMonthAmount}
                    onChange={(e) =>
                      setSpreadModal((prev) => ({ ...prev, firstMonthAmount: e.target.value }))
                    }
                    style={{
                      width: "100%",
                      padding: "9px 12px",
                      fontSize: "15px",
                      fontWeight: 600,
                      border: "1px solid #cbd5e1",
                      borderRadius: "6px",
                      outline: "none",
                      boxSizing: "border-box",
                      marginBottom: "10px",
                    }}
                  />

                  {/* Previous-FY Suggestions */}
                  {prevFySpreadSuggestions.length > 0 ? (
                    <div style={{ marginBottom: "14px" }}>
                      <div style={{ fontSize: "11.5px", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>
                        Suggestions from previous financial year
                      </div>
                      <div style={{ display: "flex", flexWrap: "wrap", gap: "6px" }}>
                        {prevFySpreadSuggestions.map((s) => {
                          const isChosen = String(spreadModal.firstMonthAmount || "").trim() === String(s.amount);
                          return (
                            <button
                              key={s.id}
                              type="button"
                              onClick={() =>
                                setSpreadModal((prev) => ({ ...prev, firstMonthAmount: String(s.amount) }))
                              }
                              title={s.detail}
                              style={{
                                display: "inline-flex",
                                flexDirection: "column",
                                alignItems: "flex-start",
                                padding: "5px 9px",
                                borderRadius: "6px",
                                border: isChosen ? "1.5px solid #0047AB" : "1px solid #cbd5e1",
                                background: isChosen ? "#eff6ff" : "#f8fafc",
                                color: "#1e293b",
                                fontSize: "11.5px",
                                cursor: "pointer",
                                textAlign: "left",
                              }}
                            >
                              <span style={{ fontWeight: 700, color: isChosen ? "#0047AB" : "#334155" }}>
                                {s.label}: {formatMoney(s.amount)}
                              </span>
                              <span style={{ fontSize: "10.5px", color: "#64748b" }}>{s.detail}</span>
                            </button>
                          );
                        })}
                      </div>
                    </div>
                  ) : (
                    <div style={{ fontSize: "11.5px", color: "#64748b", marginBottom: "12px" }}>
                      No previous financial year figures available for automatic suggestions.
                    </div>
                  )}

                  {steppedSpreadPreview && !steppedSpreadPreview.valid && (
                    <div
                      style={{
                        padding: "9px 12px",
                        borderRadius: "6px",
                        background: "#fef2f2",
                        border: "1px solid #fecaca",
                        color: "#b91c1c",
                        fontSize: "12px",
                        marginBottom: "14px",
                      }}
                    >
                      {steppedSpreadPreview.error}
                    </div>
                  )}

                  {steppedSpreadPreview?.valid && (
                    <div
                      style={{
                        background: "#f8fafc",
                        border: "1px solid #e2e8f0",
                        borderRadius: "6px",
                        padding: "12px",
                        marginBottom: "18px",
                      }}
                    >
                      <div style={{ display: "flex", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", fontSize: "12px", color: "#334155", marginBottom: "8px" }}>
                        <span>
                          <strong>{formatMoney(steppedSpreadPreview.firstMonth)}</strong> →{" "}
                          <strong>{formatMoney(steppedSpreadPreview.lastMonth)}</strong>
                          <span style={{ color: "#64748b", marginLeft: "6px" }}>
                            ({steppedSpreadPreview.step >= 0 ? "+" : ""}
                            {formatMoney(steppedSpreadPreview.step)}/month)
                          </span>
                        </span>
                        <span style={{ fontWeight: 700, color: "#0047AB" }}>
                          Total: {formatMoney(steppedSpreadPreview.total)}
                        </span>
                      </div>
                      <div style={{ display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", gap: "6px" }}>
                        {steppedSpreadPreview.values.map((v, mIdx) => (
                          <div
                            key={mIdx}
                            style={{
                              padding: "5px 7px",
                              background: "#ffffff",
                              border: "1px solid #e2e8f0",
                              borderRadius: "4px",
                              fontSize: "11.5px",
                              display: "flex",
                              justifyContent: "space-between",
                              gap: "4px",
                            }}
                          >
                            <span style={{ color: "#64748b" }}>{monthHeaders[mIdx] || `M${mIdx + 1}`}</span>
                            <span style={{ fontWeight: 700, color: "#0f172a", fontVariantNumeric: "tabular-nums" }}>
                              {formatMoney(v)}
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}
                </>
              ) : (
                /* Monthly Breakdown Preview */
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "12px",
                    marginBottom: "20px",
                  }}
                >
                  <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "4px" }}>
                    Calculated monthly amount:
                  </div>
                  <div style={{ fontSize: "18px", fontWeight: 700, color: "#0047AB" }}>
                    {formatMoney(Math.round(parseNum(spreadModal.annualTotal) / 12))}
                    <span style={{ fontSize: "12px", fontWeight: 500, color: "#64748b", marginLeft: "6px" }}>
                      / month (12 months)
                    </span>
                  </div>
                </div>
              )}

              {/* Action Buttons */}
              {(() => {
                const isSteppedInvalid =
                  spreadModal.spreadType === "stepped" &&
                  (!spreadModal.firstMonthAmount || !steppedSpreadPreview?.valid);
                const applyDisabled = savingSpread || !spreadModal.annualTotal || isSteppedInvalid;
                return (
                  <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                    <button
                      type="button"
                      onClick={() =>
                        setSpreadModal({
                          isOpen: false,
                          mode: "budget_row",
                          sheetRow: null,
                          label: "",
                          annualTotal: "",
                          spreadType: "even",
                          firstMonthAmount: "",
                        })
                      }
                      disabled={savingSpread}
                      style={{
                        padding: "8px 16px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#ffffff",
                        color: "#475569",
                        fontSize: "13px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Cancel
                    </button>
                    <button
                      type="button"
                      disabled={applyDisabled}
                      onClick={() => {
                        const customVals =
                          spreadModal.spreadType === "stepped" && steppedSpreadPreview?.valid
                            ? steppedSpreadPreview.values
                            : null;
                        if (spreadModal.mode === "targets") {
                          handleSpreadTargets(spreadModal.annualTotal, customVals);
                        } else {
                          handleSpreadRow(spreadModal.sheetRow, spreadModal.annualTotal, false, customVals);
                        }
                      }}
                      style={{
                        padding: "8px 18px",
                        borderRadius: "6px",
                        border: "none",
                        background: applyDisabled ? "#94a3b8" : "#0047AB",
                        color: "#ffffff",
                        fontSize: "13px",
                        fontWeight: 700,
                        cursor: savingSpread ? "wait" : applyDisabled ? "not-allowed" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                      }}
                    >
                      {savingSpread && <Spinner size={14} color="#ffffff" />}
                      <span>Apply spread</span>
                    </button>
                  </div>
                );
              })()}
            </div>
          </div>
        </div>
      )}

      {/* Cell Note Modal */}
      <CellNoteModal
        isOpen={Boolean(noteModalData)}
        title={noteModalData?.title || (isSysAdmin ? "Cell note" : "Note")}
        subtitle={noteModalData?.subtitle || ""}
        initialNote={noteModalData?.initialNote || ""}
        readOnly={!isAdmin}
        onSave={handleSaveCellNote}
        onClose={() => setNoteModalData(null)}
      />

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingSpread}
        onCancel={() => {
          const cancelFn = formulaOverridePrompt?.onCancelAction;
          setFormulaOverridePrompt(null);
          if (typeof cancelFn === "function") cancelFn();
        }}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {/* Column Header Action Menu (Other expenses) */}
      {expColMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            left: `${expColMenu.left}px`,
            top: `${expColMenu.top}px`,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(0,0,0,0.16)",
            zIndex: 9998,
            minWidth: "220px",
            padding: "5px 0",
            fontSize: "12.5px",
          }}
        >
          <div style={{ padding: "5px 12px", fontSize: "11px", fontWeight: 700, color: "#64748b", borderBottom: "1px solid #f1f5f9" }}>
            {expColMenu.label} ({activeFyLabel})
          </div>
          <button
            type="button"
            onClick={() => {
              const valuesByRow = {};
              const valuesByName = {};
              const srcMetaCols = getBudgetFyMetaCols(expColMenu.fyIdx, perFyListsEnabled);
              for (let r = 149; r <= 251; r++) {
                const row = matrix[r - 1];
                const nm = row ? String(row[srcMetaCols.nameCol]?.v || "").trim() : "";
                if (nm) {
                  const val = parseNum(row[expColMenu.colIdx]?.v);
                  valuesByRow[r] = val;
                  const norm = normalizeBudgetCategoryName(nm);
                  if (norm) valuesByName[norm] = val;
                }
              }
              setCopiedExpColumn({
                fyIdx: expColMenu.fyIdx,
                monthIdx: expColMenu.monthIdx,
                label: expColMenu.label,
                valuesByRow,
                valuesByName,
              });
              setExpColMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Copy {expColMenu.label} column
          </button>
          <button
            type="button"
            disabled={!copiedExpColumn}
            onClick={() => {
              if (!copiedExpColumn) return;
              const plan = computeBudgetExpenseBulkCopyPlan({
                matrix,
                fyConfigs,
                row0,
                sourceMode: "month",
                sourceFyIdx: copiedExpColumn.fyIdx,
                sourceMonthIdx: copiedExpColumn.monthIdx,
                targetFyIdx: expColMenu.fyIdx,
                targetMonthIndices: [expColMenu.monthIdx],
                categoryScope: expensesFilter,
                overwriteMode: "overwrite",
                overrideValuesByRow: copiedExpColumn.valuesByRow,
                overrideValuesByName: copiedExpColumn.valuesByName || null,
                perFyListsEnabled,
              });
              applyExpenseChangesWithHistory(
                plan.changes,
                `Pasted ${copiedExpColumn.label} into ${expColMenu.label}`
              );
              setExpColMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: copiedExpColumn ? "pointer" : "not-allowed",
              color: copiedExpColumn ? "#0047AB" : "#94a3b8",
              fontWeight: copiedExpColumn ? 600 : 400,
            }}
          >
            {copiedExpColumn ? `Paste ${copiedExpColumn.label} here` : "Paste copied column"}
          </button>
          <button
            type="button"
            disabled={expColMenu.monthIdx >= 11}
            onClick={() => {
              const targetIndices = Array.from({ length: 11 - expColMenu.monthIdx }, (_, i) => expColMenu.monthIdx + 1 + i);
              const plan = computeBudgetExpenseBulkCopyPlan({
                matrix,
                fyConfigs,
                row0,
                sourceMode: "month",
                sourceFyIdx: expColMenu.fyIdx,
                sourceMonthIdx: expColMenu.monthIdx,
                targetFyIdx: expColMenu.fyIdx,
                targetMonthIndices: targetIndices,
                categoryScope: expensesFilter,
                overwriteMode: "overwrite",
                perFyListsEnabled,
              });
              applyExpenseChangesWithHistory(plan.changes, `Filled ${expColMenu.label} right through ${activeFyLabel}`);
              setExpColMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expColMenu.monthIdx < 11 ? "pointer" : "not-allowed",
              color: expColMenu.monthIdx < 11 ? "#1e293b" : "#94a3b8",
            }}
          >
            Fill right to end of {activeFyLabel}
          </button>
          <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
          <button
            type="button"
            onClick={() => {
              const target = {
                monthIdx: expColMenu.monthIdx,
                monthLabel: expColMenu.label,
              };
              setExpColMenu(null);
              setPullCurrentExpensesTarget(target);
              setPullCurrentExpensesOpen(true);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: "pointer",
              color: "#0047AB",
              fontWeight: 600,
            }}
            onMouseEnter={(e) => { e.currentTarget.style.background = "#eff6ff"; }}
            onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
          >
            Copy from expenses ({expColMenu.label})
          </button>
        </div>
      )}

      {/* Right-Click Context Menu on Expense Cells */}
      {expCellCtxMenu && (
        <div
          onClick={(e) => e.stopPropagation()}
          style={{
            position: "fixed",
            left: `${expCellCtxMenu.left}px`,
            top: `${expCellCtxMenu.top}px`,
            background: "#ffffff",
            border: "1px solid #cbd5e1",
            borderRadius: "8px",
            boxShadow: "0 10px 25px rgba(0,0,0,0.16)",
            zIndex: 9998,
            minWidth: "220px",
            padding: "5px 0",
            fontSize: "12.5px",
          }}
        >
          <div style={{ padding: "5px 12px", fontSize: "11px", fontWeight: 700, color: "#64748b", borderBottom: "1px solid #f1f5f9" }}>
            {expCellCtxMenu.name} · {monthHeaders[expCellCtxMenu.mIdx] || `M${expCellCtxMenu.mIdx + 1}`}
          </div>
          <button
            type="button"
            onClick={() => {
              setExpClipboard({ value: expCellCtxMenu.value });
              setExpCellCtxMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Copy amount ({formatMoney(expCellCtxMenu.value)})
          </button>
          <button
            type="button"
            disabled={!expClipboard}
            onClick={() => {
              if (!expClipboard) return;
              applyExpenseChangesWithHistory(
                [{ sheetRow: expCellCtxMenu.sheetRow, colIdx: expCellCtxMenu.colIdx, value: expClipboard.value }],
                "Pasted expense amount"
              );
              setExpCellCtxMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expClipboard ? "pointer" : "not-allowed",
              color: expClipboard ? "#0047AB" : "#94a3b8",
            }}
          >
            Paste amount
          </button>
          <button
            type="button"
            disabled={expCellCtxMenu.mIdx >= 11}
            onClick={() => {
              const changes = fyCols
                .slice(expCellCtxMenu.mIdx + 1)
                .map((cIdx) => ({ sheetRow: expCellCtxMenu.sheetRow, colIdx: cIdx, value: expCellCtxMenu.value }));
              applyExpenseChangesWithHistory(changes, `Filled ${expCellCtxMenu.name} right in ${activeFyLabel}`);
              setExpCellCtxMenu(null);
            }}
            style={{
              width: "100%",
              textAlign: "left",
              padding: "7px 12px",
              background: "none",
              border: "none",
              cursor: expCellCtxMenu.mIdx < 11 ? "pointer" : "not-allowed",
              color: expCellCtxMenu.mIdx < 11 ? "#1e293b" : "#94a3b8",
            }}
          >
            Fill right in {activeFyLabel}
          </button>
          <button
            type="button"
            onClick={() => {
              const changes = fyCols.map((cIdx) => ({
                sheetRow: expCellCtxMenu.sheetRow,
                colIdx: cIdx,
                value: expCellCtxMenu.value,
              }));
              applyExpenseChangesWithHistory(changes, `Applied amount to all 12 months for ${expCellCtxMenu.name}`);
              setExpCellCtxMenu(null);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b" }}
          >
            Apply to all 12 months ({activeFyLabel})
          </button>
          <button
            type="button"
            onClick={() => {
              const { sheetRow, colIdx, name, mIdx } = expCellCtxMenu;
              setExpCellCtxMenu(null);
              handleOpenNoteModal(
                sheetRow,
                colIdx,
                `Cell note: ${name}`,
                `${monthHeaders[mIdx] || `Month ${mIdx + 1}`} (Row ${sheetRow}, Col ${colIndexToLetter(colIdx + 1)})`
              );
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#1e293b", borderTop: "1px solid #f1f5f9" }}
          >
            Add or edit note
          </button>
          <button
            type="button"
            onClick={() => {
              const { sheetRow, name } = expCellCtxMenu;
              setExpCellCtxMenu(null);
              openDeleteBudgetRowPrompt("expense", sheetRow, name);
            }}
            style={{ width: "100%", textAlign: "left", padding: "7px 12px", background: "none", border: "none", cursor: "pointer", color: "#dc2626", fontWeight: 600, borderTop: "1px solid #f1f5f9" }}
          >
            Delete expense row
          </button>
        </div>
      )}

      {/* New Salary & Expense Feature Modals */}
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
      />

      {canViewSalaries && (
        <>
          <PullEmployeesModal
            isOpen={pullEmployeesOpen}
            onClose={() => setPullEmployeesOpen(false)}
            selectedClient={selectedClient}
            selectedFyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            activeFyLabel={activeFyLabel}
            isSalaryParityFy={isSalaryParityFy}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            onApplied={(data) =>
              handleServerPayloadApplied(
                data,
                data?.overwriteAll
                  ? `Replaced budget employees with ${data?.addedCount || 0} actual ${data?.addedCount === 1 ? "employee" : "employees"}`
                  : `Synced employees (${data?.updatedCount || 0} updated, ${data?.addedCount || 0} added)`
              )
            }
          />

          <SalaryIncreasesModal
            isOpen={salaryIncreasesOpen}
            onClose={() => setSalaryIncreasesOpen(false)}
            selectedClient={selectedClient}
            employees={activeSalaryEmployees}
            rules={salaryIncreaseRules}
            payrollTaxTable={payrollTaxTable}
            currencySymbol={currencySymbol}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            mode="budget"
            surface="pma"
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            perFyListsEnabled={perFyListsEnabled}
            isSalaryParityFy={isSalaryParityFy}
            readOnly={!canEditSalaries}
            onSaved={(data) => handleServerPayloadApplied(data, "Saved planned salary increase rules")}
          />

          <TemporaryAdjustmentsModal
            isOpen={Boolean(tempAdjustmentsOpen)}
            onClose={() => setTempAdjustmentsOpen(null)}
            selectedClient={selectedClient}
            employees={activeSalaryEmployees}
            salaryIncreaseRules={salaryIncreaseRules}
            payrollTaxTables={budgetData?.payrollTaxTables || null}
            currencySymbol={currencySymbol}
            isSysAdmin={isSysAdmin}
            mode="budget"
            surface="pma"
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            initialTab={tempAdjustmentsOpen?.initialTab || "list"}
            initialEmployeeId={tempAdjustmentsOpen?.initialEmployeeId || ""}
            onSaved={(data, msg) => {
              const targetKey = getClientId(selectedClient);
              if (targetKey) {
                invalidateCachedClientData(targetKey, ["budget", "views", "nbtofind", "dashboard", "expenses", "cash"]);
              }
              if (data?.adjustments) {
                setBudgetData((prev) =>
                  prev
                    ? {
                        ...prev,
                        temporaryAdjustments: data.adjustments,
                        ...(data.statutoryRecoveryConfig
                          ? { statutoryRecoveryConfig: data.statutoryRecoveryConfig }
                          : {}),
                      }
                    : prev
                );
              }
              if (msg) {
                toast.success(msg, { id: "budget-save-success", duration: 3500 });
              }
              if (selectedClient) fetchBudgetData(selectedClient, true, true);
            }}
          />

          <BudgetPlannedBonusesModal
            isOpen={plannedBonusesOpen}
            onClose={() => setPlannedBonusesOpen(false)}
            selectedClient={selectedClient}
            fyIdx={selectedFyIdx}
            fyStartYm={activeFyStartYm}
            fyLabel={activeFyLabel}
            monthYms={activeFyMonthYms}
            monthHeaders={monthHeaders}
            employees={activeSalaryEmployees}
            bonuses={budgetData?.plannedBonuses || []}
            payrollTaxTables={budgetData?.payrollTaxTables || null}
            formatMoney2={formatMoney2}
            isSysAdmin={isSysAdmin}
            readOnly={!canEditSalaries}
            onSaved={(data, msg) => handleServerPayloadApplied(data, msg)}
          />

          {unlockModalOpen && (
            <div
              onClick={() => !lockActionBusy && setUnlockModalOpen(false)}
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(15, 23, 42, 0.55)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 9999,
                padding: "16px",
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "10px",
                  boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
                  width: "100%",
                  maxWidth: "480px",
                  overflow: "hidden",
                  border: "1px solid #cbd5e1",
                }}
              >
                <div style={{ padding: "14px 20px", background: "#065f46", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h3 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700 }}>
                    Unlock {activeFyLabel} budget
                  </h3>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => setUnlockModalOpen(false)}
                    style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
                  >
                    ✕
                  </button>
                </div>
                <div style={{ padding: "18px 20px", fontSize: "13px", color: "#334155", lineHeight: 1.5, display: "flex", flexDirection: "column", gap: "12px" }}>
                  <p style={{ margin: 0 }}>
                    Choose how you would like to unlock the approved budget for <strong>{activeFyLabel}</strong>:
                  </p>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => handleSetBudgetLockState({ locked: false, absorbLiveSalariesOnUnlock: false })}
                    style={{
                      textAlign: "left",
                      padding: "12px 14px",
                      borderRadius: "8px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      cursor: lockActionBusy ? "wait" : "pointer",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                    }}
                  >
                    <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "13.5px" }}>
                      Unlock and keep current figures
                    </span>
                    <span style={{ fontSize: "12px", color: "#475569" }}>
                      Keeps all current salary, bonus, dividend, and expense values intact so you can make targeted edits.
                    </span>
                  </button>
                  {canViewSalaries && (
                    <button
                      type="button"
                      disabled={lockActionBusy}
                      onClick={() => handleSetBudgetLockState({ locked: false, absorbLiveSalariesOnUnlock: true })}
                      style={{
                        textAlign: "left",
                        padding: "12px 14px",
                        borderRadius: "8px",
                        border: "1px solid #99f6e4",
                        background: "#f0fdfa",
                        cursor: lockActionBusy ? "wait" : "pointer",
                        display: "flex",
                        flexDirection: "column",
                        gap: "4px",
                      }}
                    >
                      <span style={{ fontWeight: 700, color: "#0f766e", fontSize: "13.5px" }}>
                        Unlock and update salaries from live
                      </span>
                      <span style={{ fontSize: "12px", color: "#115e59" }}>
                        Unlocks this financial year and refreshes employees, dividends, salary increases, bonuses, and temporary adjustments from Live Salaries.
                      </span>
                    </button>
                  )}
                  <p style={{ margin: 0, fontSize: "11.5px", color: "#64748b" }}>
                    The last locked snapshot will remain saved so you can revert back if needed.
                  </p>
                </div>
                <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end" }}>
                  <button
                    type="button"
                    disabled={lockActionBusy}
                    onClick={() => setUnlockModalOpen(false)}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                </div>
              </div>
            </div>
          )}

          {deleteEmpPrompt && (
            <div
              onClick={() => !deletingEmp && setDeleteEmpPrompt(null)}
              style={{
                position: "fixed",
                inset: 0,
                background: "rgba(15, 23, 42, 0.55)",
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                zIndex: 9999,
                padding: "16px",
              }}
            >
              <div
                onClick={(e) => e.stopPropagation()}
                style={{
                  background: "#ffffff",
                  borderRadius: "10px",
                  boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
                  width: "100%",
                  maxWidth: "420px",
                  overflow: "hidden",
                  border: "1px solid #cbd5e1",
                }}
              >
                <div style={{ padding: "14px 20px", background: "#991b1b", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                  <h3 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700 }}>
                    Remove employee from budget
                  </h3>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={() => setDeleteEmpPrompt(null)}
                    style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
                  >
                    ✕
                  </button>
                </div>
                <div style={{ padding: "18px 20px", fontSize: "13px", color: "#334155", lineHeight: 1.5 }}>
                  Are you sure you want to remove <strong>{deleteEmpPrompt.name}</strong> from the budget? This will recalculate staff costs, profit, and any linked salary increase rules.
                </div>
                <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={() => setDeleteEmpPrompt(null)}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#ffffff",
                      color: "#334155",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={deletingEmp}
                    onClick={handleConfirmDeleteEmployee}
                    style={{
                      padding: "7px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#dc2626",
                      color: "#ffffff",
                      fontSize: "13px",
                      fontWeight: 600,
                      cursor: deletingEmp ? "wait" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {deletingEmp && <Spinner size={13} color="#ffffff" />}
                    <span>Remove employee</span>
                  </button>
                </div>
              </div>
            </div>
          )}
        </>
      )}

      <PullCurrentExpensesModal
        isOpen={pullCurrentExpensesOpen}
        onClose={() => {
          setPullCurrentExpensesOpen(false);
          setPullCurrentExpensesTarget(null);
        }}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        fyStartYm={activeFyStartYm}
        activeFyLabel={activeFyLabel}
        targetMonthIdx={pullCurrentExpensesTarget?.monthIdx ?? null}
        targetMonthLabel={pullCurrentExpensesTarget?.monthLabel || ""}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onApplied={(data) => {
          const appliedCount = (data?.updatedCount || 0) + (data?.addedCount || 0);
          const zeroedCount = data?.zeroedCount || 0;
          const removedCount = data?.removedCount || 0;
          const targetDesc = pullCurrentExpensesTarget?.monthLabel
            ? `${pullCurrentExpensesTarget.monthLabel} (${activeFyLabel})`
            : activeFyLabel;
          const extras = [];
          if (zeroedCount > 0) extras.push(`zeroed ${zeroedCount} inactive`);
          if (removedCount > 0) extras.push(`removed ${removedCount} unused`);
          const msg =
            extras.length > 0
              ? `Copied ${appliedCount} expense categories and ${extras.join(", ")} in ${targetDesc}`
              : `Copied ${appliedCount} expense categories from expenses into ${targetDesc}`;
          setPullCurrentExpensesTarget(null);
          handleServerPayloadApplied(data, msg);
        }}
      />

      <PullPrevFyActualsModal
        isOpen={pullPrevFyOpen}
        onClose={() => setPullPrevFyOpen(false)}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        fyStartYm={activeFyStartYm}
        activeFyLabel={activeFyLabel}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onApplied={(data) => {
          const appliedCount = (data?.updatedCount || 0) + (data?.addedCount || 0);
          const zeroedCount = data?.zeroedCount || 0;
          const msg =
            zeroedCount > 0
              ? `Applied monthly budget averages to ${appliedCount} categories and zeroed ${zeroedCount} categories without prior-year spend in ${activeFyLabel}`
              : `Applied monthly budget averages to ${appliedCount} expense categories in ${activeFyLabel}`;
          handleServerPayloadApplied(data, msg);
        }}
      />

      <CopyBudgetSectionModal
        isOpen={copySectionModal.isOpen}
        onClose={() => setCopySectionModal((prev) => ({ ...prev, isOpen: false }))}
        selectedClient={selectedClient}
        section={copySectionModal.section}
        targetFyIdx={selectedFyIdx}
        targetFyLabel={activeFyLabel}
        fyConfigs={fyConfigs}
        existingTargetCount={
          copySectionModal.section === "salary"
            ? activeEmployeeCount
            : copySectionModal.section === "contractor"
              ? activeContractorCount
              : activeExpenseCount
        }
        sourceRuleCountByFyIdx={sourceRuleCountByFyIdx}
        currencySymbol={currencySymbol}
        formatMoney={formatMoney}
        formatMoney2={formatMoney2}
        isSysAdmin={isSysAdmin}
        onCopied={(data, msg) => handleServerPayloadApplied(data, msg)}
      />

      {deleteBudgetRowPrompt && (
        <div
          onClick={() => !deletingBudgetRow && setDeleteBudgetRowPrompt(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: "16px",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
              width: "100%",
              maxWidth: "440px",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
          >
            <div style={{ padding: "14px 20px", background: "#991b1b", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0, fontSize: "15.5px", fontWeight: 700 }}>
                {deleteBudgetRowPrompt.kind === "contractor" ? "Delete contractor from budget" : "Delete expense category from budget"}
              </h3>
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => setDeleteBudgetRowPrompt(null)}
                style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <div style={{ padding: "18px 20px", fontSize: "13px", color: "#334155", lineHeight: 1.5 }}>
              Are you sure you want to remove <strong>{deleteBudgetRowPrompt.name}</strong>
              {deleteBudgetRowPrompt.otherFyActive
                ? `? This ${deleteBudgetRowPrompt.kind} also has values in other financial years.`
                : " from the budget? This will clear all monthly values and recalculate totals."}
            </div>
            <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => setDeleteBudgetRowPrompt(null)}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#334155",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              {deleteBudgetRowPrompt.otherFyActive && (
                <button
                  type="button"
                  disabled={deletingBudgetRow}
                  onClick={() => handleConfirmDeleteBudgetRow("fy")}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "1px solid #d97706",
                    background: "#fffbeb",
                    color: "#92400e",
                    fontSize: "12.5px",
                    fontWeight: 600,
                    cursor: deletingBudgetRow ? "wait" : "pointer",
                  }}
                >
                  Clear {activeFyLabel} only
                </button>
              )}
              <button
                type="button"
                disabled={deletingBudgetRow}
                onClick={() => handleConfirmDeleteBudgetRow("all")}
                style={{
                  padding: "7px 16px",
                  borderRadius: "6px",
                  border: "none",
                  background: "#dc2626",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: deletingBudgetRow ? "wait" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {deletingBudgetRow && <Spinner size={13} color="#ffffff" />}
                <span>{deleteBudgetRowPrompt.otherFyActive ? "Delete across all financial years" : "Delete"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <ImportBudgetSpreadsheetModal
        isOpen={importSpreadsheetOpen}
        onClose={() => setImportSpreadsheetOpen(false)}
        selectedClient={selectedClient}
        selectedFyIdx={selectedFyIdx}
        activeFyLabel={activeFyLabel}
        activeFyStartYm={activeFyStartYm}
        fyMonthLabels={monthHeaders}
        existingExpenseCategories={expenseRows.map((e) => e.name).filter(Boolean)}
        existingContractors={contractorRows.map((c) => c.name).filter(Boolean)}
        canViewSalaries={canViewSalaries}
        formatMoney={formatMoney}
        isSysAdmin={isSysAdmin}
        onImported={(data) => {
          const sum = data?.importSummary || {};
          const count = (sum.overviewUpdated || 0) + (sum.dividendsUpdated || 0) + (sum.contractorsUpdated || 0) + (sum.expensesUpdated || 0);
          const removed = Number(sum.removedExisting) || 0;
          const msg = removed > 0
            ? `Replaced ${removed} existing row${removed === 1 ? "" : "s"} and imported ${count} budget row${count === 1 ? "" : "s"} into ${activeFyLabel}`
            : `Imported ${count} budget row${count === 1 ? "" : "s"} into ${activeFyLabel}`;
          handleServerPayloadApplied(data, msg);
        }}
      />

      <style jsx>{`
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
        .budget-expenses-table {
          --exp-font-size: 11.5px;
          --exp-num-font-size: 11px;
          --exp-header-font-size: 11px;
          --exp-cell-py: 5px;
          --exp-cell-px: 4px;
          --exp-grip-w: 22px;
          --exp-del-w: 48px;
          --exp-month-w: 72px;
          --exp-total-w: 84px;
          --exp-actions-w: 28px;
        }
        @media (max-width: 1440px) {
          .budget-expenses-table {
            --exp-font-size: 11px;
            --exp-num-font-size: 10.5px;
            --exp-header-font-size: 10.5px;
            --exp-cell-py: 4.5px;
            --exp-cell-px: 3px;
            --exp-grip-w: 20px;
            --exp-del-w: 44px;
            --exp-month-w: 66px;
            --exp-total-w: 76px;
            --exp-actions-w: 26px;
          }
        }
        @media (max-width: 1320px) {
          .budget-expenses-table {
            --exp-font-size: 10.5px;
            --exp-num-font-size: 10px;
            --exp-header-font-size: 10px;
            --exp-cell-py: 4px;
            --exp-cell-px: 2.5px;
            --exp-grip-w: 20px;
            --exp-del-w: 42px;
            --exp-month-w: 60px;
            --exp-total-w: 70px;
            --exp-actions-w: 24px;
          }
        }
        @media (max-width: 1180px) {
          .budget-expenses-table {
            --exp-font-size: 10px;
            --exp-num-font-size: 9.5px;
            --exp-header-font-size: 9.5px;
            --exp-cell-py: 4px;
            --exp-cell-px: 2px;
            --exp-grip-w: 18px;
            --exp-del-w: 38px;
            --exp-month-w: 55px;
            --exp-total-w: 64px;
            --exp-actions-w: 22px;
          }
        }
      `}</style>
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// TOP TABLE EDITABLE MONTH CELL (ROWS 5 & 13)
// ─────────────────────────────────────────────────────────────────────────────
function EditableBudgetCell({
  value,
  displayValue,
  editableOpts,
  isHighlighted = false,
  isSelected = false,
  isInFillRange = false,
  align = "right",
  note = "",
  onNoteClick,
  onMouseEnterCell,
  dragCellProps = null,
  fillHandleProps = null,
  sumProps = null,
}) {
  const [isCellHovered, setIsCellHovered] = useState(false);

  if (!editableOpts || !editableOpts.isEditable) {
    return (
      <td
        {...(sumProps || {})}
        style={{
          position: "relative",
          padding: "4px 4px",
          textAlign: align,
          fontSize: "11.5px",
          fontVariantNumeric: "tabular-nums",
        }}
      >
        {displayValue}
        <CellNoteIndicator note={note} onClick={onNoteClick} />
      </td>
    );
  }

  const { isEditing, isSaving, editValue, onChangeEditValue, onCommitEdit, onInteraction, onStartEdit, onCancelEdit } = editableOpts;

  if (isSaving) {
    return (
      <td style={{ position: "relative", padding: "4px 4px", textAlign: align, background: "#fef9c3" }}>
        <Spinner size={12} color="#ca8a04" />
      </td>
    );
  }

  if (isEditing) {
    return (
      <td style={{ position: "relative", padding: "2px", textAlign: align, background: "#eff6ff" }}>
        <input
          data-pma-sum-ignore="true"
          type="text"
          value={editValue}
          autoFocus
          onMouseDown={() => onInteraction?.()}
          onFocus={(e) => {
            if (editableOpts?.selectAllOnFocus !== false) {
              e.target.select();
            } else {
              const len = e.target.value.length;
              try {
                e.target.setSelectionRange(len, len);
              } catch { }
            }
          }}
          onChange={(e) => onChangeEditValue(e.target.value)}
          onBlur={(e) => onCommitEdit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onInteraction?.();
              return;
            }
            const navAction = resolveSpreadsheetKeyAction(e, {
              quickEntryMode: Boolean(editableOpts?.quickEntry),
              allowVertical: true,
              allowTab: true,
            });
            if (!navAction) return;
            e.preventDefault();
            e.stopPropagation();
            if (navAction.action === "cancel") {
              onCancelEdit();
              return;
            }
            onCommitEdit(e.currentTarget.value, { moveDirection: navAction.dir, viaKey: true });
          }}
          style={{
            width: "100%",
            fontSize: "11.5px",
            padding: "2px 4px",
            border: "1px solid #3b82f6",
            borderRadius: "3px",
            textAlign: align,
            boxSizing: "border-box",
            outline: "none",
            fontWeight: 600,
          }}
        />
      </td>
    );
  }

  const baseBg = isInFillRange ? "#dbeafe" : isSelected ? "#eff6ff" : isHighlighted ? "#f0f7ff" : "transparent";

  return (
    <td
      {...(sumProps || {})}
      {...(dragCellProps || {})}
      data-budget-active={isSelected ? "true" : undefined}
      onClick={onStartEdit}
      title="Click to edit amount, or drag corner handle across months"
      style={{
        position: "relative",
        padding: "3px 4px",
        textAlign: align,
        fontSize: "11.5px",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontVariantNumeric: "tabular-nums",
        background: baseBg,
        outline: isSelected ? "2px solid #2563eb" : "none",
        outlineOffset: "-2px",
        border: isInFillRange ? "1px dashed #2563eb" : isHighlighted ? "1px dashed #bfdbfe" : "none",
        borderRadius: "3px",
        transition: "all 0.15s ease",
      }}
      onMouseEnter={(e) => {
        setIsCellHovered(true);
        onMouseEnterCell?.();
        if (!isInFillRange && !isSelected) {
          e.currentTarget.style.backgroundColor = "#dbeafe";
          e.currentTarget.style.borderColor = "#60a5fa";
        }
      }}
      onMouseLeave={(e) => {
        setIsCellHovered(false);
        e.currentTarget.style.backgroundColor = baseBg;
        e.currentTarget.style.borderColor = isInFillRange ? "#2563eb" : isHighlighted ? "#bfdbfe" : "transparent";
      }}
    >
      {displayValue}
      <CellNoteIndicator note={note} onClick={onNoteClick} showAddOnHover={Boolean(editableOpts?.isEditable)} />
      {fillHandleProps && isCellHovered && (
        <span
          data-pma-sum-ignore="true"
          {...fillHandleProps}
          onClick={(e) => e.stopPropagation()}
          title="Drag across months to fill this amount"
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: "7px",
            height: "7px",
            background: "#2563eb",
            cursor: "crosshair",
            zIndex: 3,
          }}
        />
      )}
    </td>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SUB-SECTIONS GRID CELL COMPONENT
// ─────────────────────────────────────────────────────────────────────────────
function EditableGridCell({
  value,
  align = "left",
  isCurrency = false,
  isPercent = false,
  compact = false,
  compactVarPrefix = "sal",
  truncate = false,
  truncateFullWidth = false,
  formatDisplay = null,
  isSysAdmin = false,
  editableOpts,
  note = "",
  onNoteClick,
  isSelected = false,
  isInFillRange = false,
  onSelectCell,
  onContextMenu,
  onMouseEnterCell,
  dragCellProps = null,
  fillHandleProps = null,
  sumProps = null,
}) {
  const inputRef = useRef(null);
  const [isCellHovered, setIsCellHovered] = useState(false);
  const isEditingCell = Boolean(editableOpts?.isEditable && editableOpts?.isEditing);
  const selectAllOnFocus = editableOpts?.selectAllOnFocus !== false;

  const isNumeric = isCurrency || isPercent;
  const cellPadding = compact
    ? compactVarPrefix === "exp"
      ? "var(--exp-cell-py, 5px) var(--exp-cell-px, 4px)"
      : "var(--sal-cell-py, 4px) var(--sal-cell-px, 3px)"
    : "5px 8px";
  const cellFontSize = compact
    ? compactVarPrefix === "exp"
      ? isNumeric
        ? "var(--exp-num-font-size, 11px)"
        : "var(--exp-font-size, 11.5px)"
      : isNumeric
        ? "var(--sal-num-font-size, 10px)"
        : "var(--sal-font-size, 10.5px)"
    : "12px";
  const cellLetterSpacing = compact && isCurrency ? "-0.015em" : undefined;

  useEffect(() => {
    if (!isEditingCell || !inputRef.current) return;
    const el = inputRef.current;
    el.focus();
    if (selectAllOnFocus) {
      el.select();
    } else {
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch { }
    }
  }, [isEditingCell, selectAllOnFocus]);

  const displayValue = (() => {
    if (value === null || value === undefined || String(value).trim() === "") return "";
    const str = String(value).trim();
    if (str.startsWith("=")) {
      return isSysAdmin
        ? str
        : isCurrency && typeof formatDisplay === "function"
          ? formatDisplay(parseNum(str))
          : str;
    }
    if (isCurrency && typeof formatDisplay === "function") {
      return formatDisplay(parseNum(str));
    }
    if (isPercent) {
      return formatBudgetPctDisplay(str);
    }
    return value;
  })();

  const renderedContent =
    compact && truncate ? (
      <div
        style={{
          ...(truncateFullWidth ? { width: "100%" } : { maxWidth: "var(--sal-name-max-w, 110px)" }),
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
      >
        {displayValue}
      </div>
    ) : (
      displayValue
    );

  if (!editableOpts || !editableOpts.isEditable) {
    return (
      <td
        {...(sumProps || {})}
        title={compact && truncate && displayValue ? String(displayValue) : undefined}
        style={{
          position: "relative",
          padding: cellPadding,
          textAlign: align,
          fontSize: cellFontSize,
          letterSpacing: cellLetterSpacing,
          maxWidth: compact && truncate && !truncateFullWidth ? "var(--sal-name-max-w, 110px)" : undefined,
          borderRight: "1px solid #f1f5f9",
          whiteSpace: "nowrap",
          fontVariantNumeric: isNumeric ? "tabular-nums" : undefined,
        }}
      >
        {renderedContent}
        <CellNoteIndicator note={note} onClick={onNoteClick} />
      </td>
    );
  }

  const { isEditing, isSaving, editValue, onChangeEditValue, onCommitEdit, onInteraction, onStartEdit, onCancelEdit } = editableOpts;

  if (isSaving) {
    return (
      <td style={{ position: "relative", padding: cellPadding, textAlign: align, background: "#fef9c3", borderRight: "1px solid #fde047" }}>
        <Spinner size={12} color="#ca8a04" />
      </td>
    );
  }

  if (isEditing) {
    return (
      <td style={{ position: "relative", padding: compact ? "1px 2px" : "2px", textAlign: align, background: "#eff6ff" }}>
        <input
          ref={inputRef}
          data-pma-sum-ignore="true"
          type="text"
          size={1}
          value={editValue}
          autoFocus
          onMouseDown={() => onInteraction?.()}
          onChange={(e) => onChangeEditValue(e.target.value)}
          onBlur={(e) => onCommitEdit(e.currentTarget.value)}
          onKeyDown={(e) => {
            if (e.key === "F2") {
              e.preventDefault();
              onInteraction?.();
              return;
            }
            const navAction = resolveSpreadsheetKeyAction(e, {
              quickEntryMode: Boolean(editableOpts?.quickEntry),
              allowVertical: true,
              allowTab: true,
            });
            if (!navAction) return;
            e.preventDefault();
            e.stopPropagation();
            if (navAction.action === "cancel") {
              onCancelEdit();
              return;
            }
            onCommitEdit(e.currentTarget.value, { moveDirection: navAction.dir, viaKey: true });
          }}
          style={{
            width: "100%",
            minWidth: 0,
            fontSize: cellFontSize,
            padding: compact ? "2px 3px" : "3px 5px",
            border: "1px solid #3b82f6",
            borderRadius: "3px",
            textAlign: align,
            boxSizing: "border-box",
            outline: "none",
          }}
        />
      </td>
    );
  }

  const defaultBg = isInFillRange
    ? "#dbeafe"
    : isSelected
      ? "#eff6ff"
      : displayValue !== ""
        ? "transparent"
        : "#fafafa";

  const baseHoverTitle = onSelectCell ? "Click to select, double-click or press Enter to edit" : "Click to edit";

  return (
    <td
      {...(sumProps || {})}
      {...(dragCellProps || {})}
      data-budget-active={isSelected ? "true" : undefined}
      onClick={() => {
        if (onSelectCell) {
          if (isSelected) onStartEdit();
          else onSelectCell();
        } else {
          onStartEdit();
        }
      }}
      onDoubleClick={onSelectCell ? onStartEdit : undefined}
      onContextMenu={onContextMenu}
      onMouseEnter={(e) => {
        setIsCellHovered(true);
        onMouseEnterCell?.();
        if (!isInFillRange && !isSelected) {
          e.currentTarget.style.backgroundColor = "#eff6ff";
        }
      }}
      onMouseLeave={(e) => {
        setIsCellHovered(false);
        e.currentTarget.style.backgroundColor = defaultBg;
      }}
      title={compact && truncate && displayValue ? `${displayValue} — ${baseHoverTitle}` : baseHoverTitle}
      style={{
        position: "relative",
        padding: cellPadding,
        textAlign: align,
        fontSize: cellFontSize,
        letterSpacing: cellLetterSpacing,
        maxWidth: compact && truncate && !truncateFullWidth ? "var(--sal-name-max-w, 110px)" : undefined,
        borderRight: "1px solid #f1f5f9",
        outline: isSelected ? "2px solid #2563eb" : isInFillRange ? "1px dashed #2563eb" : "none",
        outlineOffset: "-2px",
        cursor: "pointer",
        whiteSpace: "nowrap",
        fontVariantNumeric: isNumeric ? "tabular-nums" : undefined,
        background: defaultBg,
        transition: "background 0.1s ease",
      }}
    >
      {renderedContent}
      <CellNoteIndicator note={note} onClick={onNoteClick} showAddOnHover={Boolean(editableOpts?.isEditable)} />
      {fillHandleProps && (isSelected || isCellHovered) && (
        <span
          data-pma-sum-ignore="true"
          {...fillHandleProps}
          onClick={(e) => e.stopPropagation()}
          title="Drag across months or rows to fill"
          style={{
            position: "absolute",
            right: 0,
            bottom: 0,
            width: "7px",
            height: "7px",
            background: "#2563eb",
            cursor: "crosshair",
            zIndex: 2,
          }}
        />
      )}
    </td>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SALARY DATE CELL (DISPLAYS CLEAN "No end date" / "Set date" BADGE WHEN BLANK)
// ─────────────────────────────────────────────────────────────────────────────
function BudgetDateCell({ value = "", emptyLabel = "No end date", onCommit, isAdmin = false, compact = false }) {
  const [picking, setPicking] = useState(false);
  const pickerWrapperRef = useRef(null);

  const openPicker = () => {
    setPicking(true);
    setTimeout(() => {
      const inp = pickerWrapperRef.current?.querySelector('input[type="date"]');
      if (inp) {
        inp.focus();
        try {
          if (typeof inp.showPicker === "function") inp.showPicker();
        } catch { }
      }
    }, 20);
  };

  if (!isAdmin) {
    return (
      <span
        style={{
          color: value ? "#1e293b" : "#94a3b8",
          fontSize: compact ? "var(--sal-date-font-size, 10px)" : "12px",
          whiteSpace: "nowrap",
        }}
      >
        {value || emptyLabel}
      </span>
    );
  }

  if (compact) {
    return (
      <div
        ref={pickerWrapperRef}
        style={{
          position: "relative",
          display: "inline-flex",
          alignItems: "center",
          justifyContent: "center",
          gap: "1px",
          maxWidth: "100%",
        }}
      >
        {value ? (
          <>
            <button
              type="button"
              onClick={openPicker}
              title="Click to edit date"
              style={{
                padding: "2px 4px",
                fontSize: "var(--sal-date-font-size, 10px)",
                lineHeight: 1.2,
                border: "1px solid #e2e8f0",
                borderRadius: "4px",
                background: "#ffffff",
                color: "#1e293b",
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontVariantNumeric: "tabular-nums",
              }}
            >
              {value}
            </button>
            <button
              type="button"
              title={`Clear (${emptyLabel.toLowerCase()})`}
              onClick={(e) => {
                e.stopPropagation();
                setPicking(false);
                onCommit?.("");
              }}
              style={{
                background: "none",
                border: "none",
                color: "#94a3b8",
                cursor: "pointer",
                padding: "0 1px",
                fontSize: "11px",
                lineHeight: 1,
              }}
            >
              ×
            </button>
          </>
        ) : (
          <button
            type="button"
            onClick={openPicker}
            title="Click to select a date"
            style={{
              display: "inline-flex",
              alignItems: "center",
              justifyContent: "center",
              padding: "2px 4px",
              borderRadius: "4px",
              border: "1px dashed #cbd5e1",
              background: "#f8fafc",
              color: "#94a3b8",
              fontSize: "var(--sal-date-font-size, 10px)",
              lineHeight: 1.2,
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {emptyLabel}
          </button>
        )}

        {picking && (
          <div
            style={{
              position: "absolute",
              top: "calc(100% / 2)",
              left: "calc(100% / 2)",
              transform: "translate(-50%, -50%)",
              zIndex: 30,
              display: "inline-flex",
              alignItems: "center",
              gap: "3px",
              padding: "3px 4px",
              background: "#ffffff",
              border: "1px solid #3b82f6",
              borderRadius: "5px",
              boxShadow: "0 6px 16px rgba(15, 23, 42, 0.16)",
            }}
          >
            <DateInput
              value={value}
              outputFormat="sheet"
              autoFocus
              onChange={(e, formatted) => {
                const nextVal = formatted || e?.target?.value || "";
                onCommit?.(nextVal);
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter" || e.key === "Escape") {
                  e.preventDefault();
                  e.stopPropagation();
                  setPicking(false);
                }
              }}
              onBlur={() => {
                setTimeout(() => {
                  if (!pickerWrapperRef.current?.contains(document.activeElement)) {
                    setPicking(false);
                  }
                }, 150);
              }}
              style={{
                width: "112px",
                padding: "2px 4px",
                fontSize: "11px",
                border: "1px solid #cbd5e1",
                borderRadius: "4px",
                background: "#ffffff",
                textAlign: "center",
                boxSizing: "border-box",
              }}
            />
            <button
              type="button"
              title="Done"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => setPicking(false)}
              style={{
                background: "#eff6ff",
                border: "1px solid #bfdbfe",
                color: "#1d4ed8",
                borderRadius: "3px",
                padding: "2px 5px",
                fontSize: "10.5px",
                fontWeight: 700,
                lineHeight: 1.1,
                cursor: "pointer",
              }}
            >
              ✓
            </button>
          </div>
        )}
      </div>
    );
  }

  if (value || picking) {
    return (
      <div
        ref={pickerWrapperRef}
        style={{ display: "inline-flex", alignItems: "center", gap: "3px" }}
      >
        <DateInput
          value={value}
          outputFormat="sheet"
          autoFocus={picking && !value}
          onChange={(e, formatted) => {
            const nextVal = formatted || e?.target?.value || "";
            setPicking(false);
            onCommit?.(nextVal);
          }}
          onBlur={() => {
            setTimeout(() => setPicking(false), 120);
          }}
          style={{
            width: "104px",
            padding: "3px 5px",
            fontSize: "11.5px",
            border: "1px solid #cbd5e1",
            borderRadius: "4px",
            background: "#ffffff",
            textAlign: "center",
            boxSizing: "border-box",
          }}
        />
        {value && (
          <button
            type="button"
            title={`Clear (${emptyLabel.toLowerCase()})`}
            onClick={() => {
              setPicking(false);
              onCommit?.("");
            }}
            style={{
              background: "none",
              border: "none",
              color: "#94a3b8",
              cursor: "pointer",
              padding: "0 2px",
              fontSize: "12px",
              lineHeight: 1,
            }}
          >
            ×
          </button>
        )}
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={openPicker}
      title="Click to select a date"
      style={{
        display: "inline-flex",
        alignItems: "center",
        justifyContent: "center",
        padding: "3px 8px",
        borderRadius: "4px",
        border: "1px dashed #cbd5e1",
        background: "#f8fafc",
        color: "#94a3b8",
        fontSize: "11.5px",
        cursor: "pointer",
        minWidth: "92px",
      }}
    >
      {emptyLabel}
    </button>
  );
}
