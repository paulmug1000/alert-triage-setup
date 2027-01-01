import React, { useState, useMemo, useEffect, useRef, useCallback } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import Spinner from "../Spinner";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import PortalErrorCard from "./PortalErrorCard";
import { PortalTableSkeleton } from "../Skeleton";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { computeSalariesAndDividendsKpis, hasAnyDividendsData } from "../../utils/portalKeyDataKpis";
import PortalOutgoingsView from "./PortalOutgoingsView";
import PulseNoteTrigger from "./PulseNoteTrigger";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildEmployeeNoteKey, monthLabelToYearMonth } from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  parseBoolParam,
  matchCaseInsensitiveOption,
  formatFyParam,
  findYearNumberByParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { useClientCommissions } from "../../hooks/useClientCommissions";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { useMobileVisualViewport, scrollFieldIntoViewOnMobile, getSafeAreaOverlayPadding } from "../../hooks/useMobileVisualViewport";

const EMPTY_EMPLOYEE_TERMS = Object.freeze([]);
import { SalaryIncreasesModal } from "../budget/BudgetSalaryModals";
import TemporaryAdjustmentsModal from "../salaries/TemporaryAdjustmentsModal";
import EmployeeCareerTermsModal from "../salaries/EmployeeCareerTermsModal";
import DirectorDividendsPanel from "../salaries/DirectorDividendsPanel";
import OneOffBonusesModal from "../salaries/OneOffBonusesModal";
import SalariesMonthlyMatrix from "../salaries/SalariesMonthlyMatrix";
import SalariesPayrollBreakdownTable from "../salaries/SalariesPayrollBreakdownTable";
import SalaryCellBreakdownPopover from "../salaries/SalaryCellBreakdownPopover";
import SalariesPayrollModals, { resetSalaryForecastOverrideRequest } from "../salaries/SalariesPayrollModals";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { parseBudgetDateToSerial } from "../../utils/budgetCalcHelper";
import {
  resolveSpreadsheetKeyAction,
  findNextGridCoordinate,
  handleAlwaysRenderedGridKeyDown,
  isPrintableQuickEntryKey,
  scrollGridCellIntoView,
} from "../../utils/spreadsheetNav";
import { toast, dismissToast } from "../../utils/toastManager";
import {
  parseClipboardTsvGrid,
  computeDragFillRange,
  isCellInDragFillRange,
  buildDragFillTargets,
  buildTsvPasteTargets,
  normalizeSalaryGridValue,
  resolveSalaryDragConstraints,
} from "../../utils/portalGridHelpers";
import PmaQuickSumBar from "../PmaQuickSumBar";

/**
 * Robust date parser to determine if an employee's end date is earlier than today
 */
function isFormerEmployee(endDateVal) {
  if (!endDateVal && endDateVal !== 0) return false;
  const str = String(endDateVal).trim();
  if (!str || str === "-" || str.toLowerCase() === "n/a") return false;

  const today = new Date();
  today.setHours(0, 0, 0, 0);

  // Check if numeric serial number (e.g. 45869)
  const num = Number(str);
  if (!isNaN(num) && num > 30000 && num < 100000 && !str.includes("-") && !str.includes("/")) {
    const d = new Date((num - 25569) * 86400 * 1000);
    return d < today;
  }

  // Check UK format DD/MM/YYYY or DD-MM-YYYY
  const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (ukMatch) {
    let year = parseInt(ukMatch[3], 10);
    if (year < 100) year += (year <= 69 ? 2000 : 1900);
    const month = parseInt(ukMatch[2], 10) - 1;
    const day = parseInt(ukMatch[1], 10);
    const d = new Date(year, month, day);
    return d < today;
  }

  // Check DD-Mon-YYYY or DD Mon YYYY or d-Mmm-yy (e.g. 31-Jul-2025, 31 Jul 2025, 31-Jul-25)
  const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
  if (shortUk) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const m = months[shortUk[2].toLowerCase()];
    let yr = parseInt(shortUk[3], 10);
    if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
    if (m !== undefined) {
      const d = new Date(yr, m, parseInt(shortUk[1], 10));
      return d < today;
    }
  }

  // Check Mon YYYY or Mon-YY (e.g. Jul 2025, Jul-25) -> compare to end of that month
  const monYr = str.match(/^([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
  if (monYr) {
    const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
    const m = months[monYr[1].toLowerCase()];
    let yr = parseInt(monYr[2], 10);
    if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
    if (m !== undefined) {
      const d = new Date(yr, m + 1, 0, 23, 59, 59);
      return d < today;
    }
  }

  // Fallback
  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    return parsed < today;
  }

  return false;
}

/**
 * Convert any date string / serial to YYYY-MM-DD for <input type="date">
 */
function toInputDateYMD(dateVal) {
  if (!dateVal && dateVal !== 0) return "";
  const str = String(dateVal).trim();
  if (!str || str === "-" || str.toLowerCase() === "n/a") return "";

  // Numeric serial number
  const num = Number(str);
  if (!isNaN(num) && num > 30000 && num < 100000 && !str.includes("-") && !str.includes("/")) {
    const d = new Date((num - 25569) * 86400 * 1000);
    const y = d.getUTCFullYear();
    const m = String(d.getUTCMonth() + 1).padStart(2, "0");
    const day = String(d.getUTCDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  // Format DD/MM/YYYY or DD-MM-YYYY
  const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{2,4})$/);
  if (ukMatch) {
    let y = parseInt(ukMatch[3], 10);
    if (y < 100) y += (y <= 69 ? 2000 : 1900);
    const m = String(ukMatch[2]).padStart(2, "0");
    const day = String(ukMatch[1]).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }

  // Format d-Mmm-yy or d-Mmm-yyyy (e.g. 1-Jan-21 or 31-Jul-2025)
  const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
  if (shortUk) {
    const months = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };
    const mi = months[shortUk[2].toLowerCase()];
    let y = parseInt(shortUk[3], 10);
    if (y < 100) y += (y <= 69 ? 2000 : 1900);
    if (mi !== undefined) {
      const day = String(shortUk[1]).padStart(2, "0");
      return `${y}-${mi}-${day}`;
    }
  }

  // ISO YYYY-MM-DD
  const isoMatch = str.match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (isoMatch) return `${isoMatch[1]}-${isoMatch[2]}-${isoMatch[3]}`;

  const parsed = new Date(str);
  if (!isNaN(parsed.getTime())) {
    const y = parsed.getFullYear();
    const m = String(parsed.getMonth() + 1).padStart(2, "0");
    const day = String(parsed.getDate()).padStart(2, "0");
    return `${y}-${m}-${day}`;
  }
  return "";
}

/**
 * Format date to standard d-Mmm-yy (e.g. 1-Jan-21 or 31-Jul-25)
 */
function formatToDMmmYy(dateVal) {
  if (!dateVal && dateVal !== 0) return "";
  const ymd = toInputDateYMD(dateVal);
  if (!ymd) return String(dateVal).trim();
  const parts = ymd.split("-");
  if (parts.length !== 3) return String(dateVal).trim();
  const y = parseInt(parts[0], 10);
  const m = parseInt(parts[1], 10) - 1;
  const d = parseInt(parts[2], 10);
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  const monthStr = months[m] || "Jan";
  const yy = String(y % 100).padStart(2, "0");
  return `${d}-${monthStr}-${yy}`;
}

const ALLOWED_SALARY_FILTERS = Object.freeze(["all", "delivery", "nonDelivery", "commission"]);

/**
 * Helper to validate Del % (must be between 0 and 100)
 */
function isDelPctValid(val) {
  if (val === undefined || val === null || String(val).trim() === "") return true;
  const clean = String(val).replace(/%/g, "").trim();
  const num = Number(clean);
  return !isNaN(num) && num >= 0 && num <= 100;
}

export default function PortalSalariesView({
  clientName,
  clientId,
  data: rawDataProp,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isReadOnly = false,
  user = null,
  isAdmin = false,
  isSeniorRestricted = false,
  initialExpandDividends = false,
  initialExpandDividendsNonce = 0,
  showKpis = true,
  showQuickSumBar = true,
  surface = "portal",
  hasBudget = true,
  matrixData: propMatrixData = null,
  matrixLoading: propMatrixLoading = false,
  onRefreshMatrix = null,
  pmaHeaderActionsEl = null,
}) {
  const data =
    rawDataProp &&
    typeof rawDataProp === "object" &&
    rawDataProp.data &&
    typeof rawDataProp.data === "object" &&
    !rawDataProp.salaries &&
    !rawDataProp.outgoings
      ? rawDataProp.data
      : rawDataProp;
  const userRole = String(user?.role || "").trim();
  const isSysAdmin = Boolean(!isReadOnly && userRole !== "ClientManager" && (user?.isAdmin || userRole === "Admin" || isAdmin));
  const canEnterFormula = Boolean(isAdmin && surface !== "portal");
  const effectiveCanEnterFormula = Boolean(canEnterFormula && isSysAdmin);
  const isClientManager = Boolean(!isReadOnly && userRole === "ClientManager");
  const canManagePayroll = Boolean(!isReadOnly && !isSeniorRestricted);
  const salariesData = data?.salaries;
  const outgoingsData = data?.outgoings;

  const [fetchedMatrixData, setFetchedMatrixData] = useState(null);
  const effectiveMatrixData = propMatrixData || fetchedMatrixData;

  const fyLabels = useMemo(() => {
    const out = {};
    if (outgoingsData?.fyLabels && Object.keys(outgoingsData.fyLabels).length > 0) {
      Object.assign(out, outgoingsData.fyLabels);
    } else {
      const hdrKeys = Object.keys(outgoingsData?.headers || {})
        .map(Number)
        .filter((n) => Number.isInteger(n) && n >= 1)
        .sort((a, b) => a - b);
      hdrKeys.forEach((yr) => {
        const hdrs = outgoingsData?.headers?.[yr] || [];
        const last = hdrs[hdrs.length - 1] || hdrs[0];
        const m = String(last || "").match(/(\d{2,4})/);
        out[yr] = m ? `FY${m[1].slice(-2)}` : `FY${24 + yr}`;
      });
    }
    const matrixMonths = Array.isArray(effectiveMatrixData?.months) ? effectiveMatrixData.months : [];
    const totalMatrixFys = Math.ceil(matrixMonths.length / 12);
    for (let f = 0; f < totalMatrixFys; f += 1) {
      const yrNum = f + 1;
      if (out[yrNum]) continue;
      const slice = matrixMonths.slice(f * 12, f * 12 + 12);
      const explicitLbl = slice.find((m) => m?.fyLabel)?.fyLabel;
      if (explicitLbl) {
        out[yrNum] = explicitLbl;
      } else {
        const last = slice[slice.length - 1]?.label || "";
        const m = String(last).match(/(\d{2,4})/);
        out[yrNum] = m ? `FY${m[1].slice(-2)}` : `FY${24 + yrNum}`;
      }
    }
    return out;
  }, [outgoingsData, effectiveMatrixData?.months]);

  const defaultYear = outgoingsData?.currentYear || 1;
  const [userSelectedYear, setUserSelectedYear] = useState(null);
  const selectedYear = userSelectedYear !== null ? userSelectedYear : defaultYear;
  const setSelectedYear = useCallback((next) => {
    setUserSelectedYear((prev) => {
      const base = prev !== null ? prev : defaultYear;
      return typeof next === "function" ? next(base) : next;
    });
  }, [defaultYear]);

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

  // Toggle state to display former employees + search/filter bar state
  const [showFormer, setShowFormer] = useState(false);
  const [searchTerm, setSearchTerm] = useState("");
  const [deliveryFilter, setDeliveryFilter] = useState("all");
  const [dividendsUserToggle, setDividendsUserToggle] = useState(null);
  const [dividendsDeepLinkActive, setDividendsDeepLinkActive] = useState(Boolean(initialExpandDividends));
  const [focusedGrid, setFocusedGrid] = useState("salaries"); // "salaries" | "dividends"
  const [dividendsClearFocusTick, setDividendsClearFocusTick] = useState(0);
  const dividendsSectionRef = useRef(null);
  const pendingDividendsScrollRef = useRef(Boolean(initialExpandDividends));
  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const [fyUrlHydratedKey, setFyUrlHydratedKey] = useState("");
  const fyReady = Object.keys(fyLabels || {}).length > 0;

  const [salariesViewMode, setSalariesViewMode] = useState("monthly");
  const [breakdownMonthKey, setBreakdownMonthKey] = useState("");
  const breakdownExportRef = useRef(null);
  const [monthlyMetric, setMonthlyMetric] = useState("total");
  const [fetchingMatrix, setFetchingMatrix] = useState(false);
  const [matrixFetchError, setMatrixFetchError] = useState("");
  const [cellBreakdown, setCellBreakdown] = useState(null);
  const [actualsConfig, setActualsConfig] = useState(null);
  const [forecastConfig, setForecastConfig] = useState(null);
  const [copyMonthOpen, setCopyMonthOpen] = useState(false);
  const [monthSummaryConfig, setMonthSummaryConfig] = useState(null);
  const [oneOffBonusesOpen, setOneOffBonusesOpen] = useState(false);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);
  const [mobileManageOpen, setMobileManageOpen] = useState(false);

  const effectiveMatrixLoading = propMatrixData ? Boolean(propMatrixLoading) : fetchingMatrix;

  const matrixReqSeqRef = useRef(0);
  const matrixAbortRef = useRef(null);

  useEffect(() => () => {
    if (matrixAbortRef.current) matrixAbortRef.current.abort();
  }, []);

  const fetchMonthlyMatrix = useCallback(async () => {
    if (!clientId || isSeniorRestricted) return;
    const seq = ++matrixReqSeqRef.current;
    if (matrixAbortRef.current) matrixAbortRef.current.abort();
    const controller = new AbortController();
    matrixAbortRef.current = controller;
    setFetchingMatrix(true);
    setMatrixFetchError("");
    try {
      const qs = new URLSearchParams({
        clientId: String(clientId),
        ...(clientName ? { clientName: String(clientName) } : {}),
      });
      const res = await fetch(`/api/portal/salaries?${qs.toString()}`, { signal: controller.signal });
      const json = await res.json().catch(() => ({}));
      if (matrixReqSeqRef.current !== seq) return;
      if (!res.ok || json?.success === false) throw new Error(json?.error || "Failed to load monthly payroll data.");
      setFetchedMatrixData(json?.data || json);
    } catch (err) {
      if (err?.name === "AbortError" || matrixReqSeqRef.current !== seq) return;
      const msg = err?.message || "Failed to load monthly payroll data.";
      setMatrixFetchError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      if (matrixReqSeqRef.current === seq) setFetchingMatrix(false);
    }
  }, [clientId, clientName, isSeniorRestricted, isSysAdmin]);

  const refreshAllSalaryData = useCallback(() => {
    onRefresh?.();
    if (onRefreshMatrix) {
      onRefreshMatrix();
    } else if (clientId && !isSeniorRestricted) {
      fetchMonthlyMatrix();
    }
  }, [onRefresh, onRefreshMatrix, clientId, isSeniorRestricted, fetchMonthlyMatrix]);

  const handleResetForecastOverrideFromPopover = useCallback(
    async (ea, month) => {
      if (!canManagePayroll || !ea || !month?.isoMonth || !clientId) return;
      try {
        await resetSalaryForecastOverrideRequest({
          clientId,
          clientName,
          employeeAmount: ea,
          month,
          surface,
        });
        toast(`Reverted ${ea.name} (${month.label}) to automatic salary calculation.`, "success");
        setCellBreakdown(null);
        refreshAllSalaryData();
      } catch (err) {
        const msg = err?.message || "Failed to reset forecast override.";
        toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
      }
    },
    [canManagePayroll, clientId, clientName, isSysAdmin, refreshAllSalaryData, surface]
  );

  useEffect(() => {
    matrixReqSeqRef.current += 1;
    if (matrixAbortRef.current) {
      matrixAbortRef.current.abort();
      matrixAbortRef.current = null;
    }
    setFetchingMatrix(false);
    setFetchedMatrixData(null);
    setMatrixFetchError("");
    setCellBreakdown(null);
    setActualsConfig(null);
    setForecastConfig(null);
    setCopyMonthOpen(false);
    setMonthSummaryConfig(null);
    setBreakdownMonthKey("");
  }, [clientId]);

  useEffect(() => {
    if (
      !onRefreshMatrix &&
      (salariesViewMode === "monthly" || salariesViewMode === "breakdown") &&
      !propMatrixData &&
      !propMatrixLoading &&
      !fetchedMatrixData &&
      !fetchingMatrix &&
      !matrixFetchError &&
      clientId &&
      !isSeniorRestricted
    ) {
      fetchMonthlyMatrix();
    }
  }, [
    onRefreshMatrix,
    salariesViewMode,
    propMatrixData,
    propMatrixLoading,
    fetchedMatrixData,
    fetchingMatrix,
    matrixFetchError,
    clientId,
    isSeniorRestricted,
    fetchMonthlyMatrix,
  ]);

  const buildSalaryCellNoteKey = useCallback(
    (name, monthLabel) => `${buildEmployeeNoteKey(name)}:${monthLabelToYearMonth(monthLabel)}`,
    []
  );

  useEffect(() => {
    if (urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    setShowFormer(parseBoolParam(sp.get("showFormer")));
    setSearchTerm(sp.get("q") || "");
    setDeliveryFilter(matchCaseInsensitiveOption(sp.get("filter"), ALLOWED_SALARY_FILTERS) || "all");
    const rawTab = String(sp.get("tab") || "").trim().toLowerCase();
    if (rawTab === "roster" || rawTab === "monthly" || rawTab === "breakdown") {
      setSalariesViewMode(rawTab);
    }
    const rawMonth = String(sp.get("month") || "").trim();
    if (rawMonth) {
      setBreakdownMonthKey(rawMonth);
    }
    const rawMetric = String(sp.get("metric") || "").trim().toLowerCase();
    if (rawMetric === "total" || rawMetric === "gross") {
      setMonthlyMetric(rawMetric);
    }
    const rawSection = String(sp.get("section") || "").trim().toLowerCase();
    if (rawSection === "dividends") {
      setDividendsUserToggle(true);
      setDividendsDeepLinkActive(true);
      pendingDividendsScrollRef.current = true;
    } else if (popstateTick > 0) {
      setDividendsDeepLinkActive(false);
    }
    setUrlHydratedKey(hydrateKey);
  }, [urlHydratedKey, hydrateKey, popstateTick]);

  useEffect(() => {
    if (!fyReady || fyUrlHydratedKey === hydrateKey) return;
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
    setFyUrlHydratedKey(hydrateKey);
  }, [fyReady, fyUrlHydratedKey, hydrateKey, popstateTick, fyLabels]);

  useEffect(() => {
    if (urlHydratedKey !== hydrateKey) return;
    const updates = {
      showFormer: showFormer ? "1" : null,
      q: searchTerm.trim() ? searchTerm.trim() : null,
      filter: deliveryFilter !== "all" ? deliveryFilter : null,
      tab: salariesViewMode === "roster" ? "roster" : salariesViewMode === "breakdown" ? "breakdown" : null,
      month: salariesViewMode === "breakdown" && breakdownMonthKey ? breakdownMonthKey : null,
      metric: salariesViewMode === "monthly" && monthlyMetric === "gross" ? "gross" : null,
      section: dividendsDeepLinkActive ? "dividends" : null,
    };
    if (fyReady && fyUrlHydratedKey === hydrateKey) {
      updates.fy = formatFyParam(fyLabels?.[selectedYear] || "");
    }
    syncPortalViewParams("salaries", updates);
  }, [
    urlHydratedKey,
    fyUrlHydratedKey,
    hydrateKey,
    showFormer,
    searchTerm,
    deliveryFilter,
    salariesViewMode,
    breakdownMonthKey,
    monthlyMetric,
    dividendsDeepLinkActive,
    fyReady,
    fyLabels,
    selectedYear,
  ]);

  // Sorting (default Name ascending)
  const [sortConfig, setSortConfig] = useState({ colIdx: 0, dir: "asc" });

  // Add / Delete employee & Planned salary increases modals
  const [addEmployeeOpen, setAddEmployeeOpen] = useState(false);
  const [newEmpDraft, setNewEmpDraft] = useState({
    name: "",
    role: "",
    fteSalary: "",
    fte: "1.00",
    startDate: "",
    endDate: "",
    deliveryPct: "0%",
    studentLoan: "No",
    pension: "Yes",
  });
  const [addingEmployee, setAddingEmployee] = useState(false);
  const [addEmployeeError, setAddEmployeeError] = useState("");
  const [deleteEmployeeTarget, setDeleteEmployeeTarget] = useState(null); // { empKey, employeeUuid, name }
  const [deletingEmployee, setDeletingEmployee] = useState(false);
  const [deleteEmployeeError, setDeleteEmployeeError] = useState("");
  const [salaryIncreasesOpen, setSalaryIncreasesOpen] = useState(false);
  const [tempAdjustmentsOpen, setTempAdjustmentsOpen] = useState(null); // null | { initialTab, initialEmployeeId }
  const [termsModalEmp, setTermsModalEmp] = useState(null);
  const [activeDividendScheduleCount, setActiveDividendScheduleCount] = useState(() => {
    const list = Array.isArray(data?.directorDividends?.schedules) ? data.directorDividends.schedules : [];
    return list.filter((s) => s?.is_active !== false).length;
  });
  const handleDividendSchedulesChange = useCallback((list) => {
    setActiveDividendScheduleCount((Array.isArray(list) ? list : []).filter((s) => s?.is_active !== false).length);
  }, []);

  // Edit mode & grid states
  const [isEditing, setIsEditing] = useState(false);
  const [editValues, setEditValues] = useState({}); // { [empKey]: string[] (9 cols) }
  const [optimisticRows, setOptimisticRows] = useState({}); // { [empKey]: string[] }
  const [isSaving, setIsSaving] = useState(false);
  const setSaveError = useCallback((msg) => {
    if (msg) {
      toast.error(msg, { id: "portal-salaries-save-error" });
    } else {
      dismissToast("portal-salaries-save-error");
    }
  }, []);
  const [activeCell, setActiveCell] = useState(null); // { empKey, colIdx }
  const [inlineEdit, setInlineEdit] = useState(null); // { empKey, colIdx, emp, quickEntry, selectAllOnOpen, caretAtEnd }
  const [inlineEditValue, setInlineEditValue] = useState("");
  const [copiedCell, setCopiedCell] = useState(null); // { empKey, colIdx, value }
  const [dragRange, setDragRange] = useState(null); // { startRow, startCol, endRow, endCol, axis }
  const [savingRowKeys, setSavingRowKeys] = useState(() => new Set());
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);
  const [focusedEditCell, setFocusedEditCell] = useState(null); // { rowIdx, colIdx, empKey }
  const [editUndoStack, setEditUndoStack] = useState([]);
  const [editRedoStack, setEditRedoStack] = useState([]);
  const quickSumScopeRef = useRef(null);
  const tableScrollRef = useRef(null);
  const inlineEditRef = useRef(null);
  const inlineEditValueRef = useRef("");
  const inlineEditCancelledRef = useRef(false);
  const committedByKeyRef = useRef(false);
  const internalClipboardRef = useRef(null);
  const isDraggingFillRef = useRef(false);
  const latestDragRangeRef = useRef(null);
  const pendingDirectSavesRef = useRef(0);
  const addEmpBodyRef = useRef(null);
  const addEmpMobileViewport = useMobileVisualViewport(Boolean(addEmployeeOpen));
  const [pendingDirectSavesCount, setPendingDirectSavesCount] = useState(0);
  const refreshDebounceTimerRef = useRef(null);
  const applyDirectSalaryChangesRef = useRef(null);
  const commitInlineSalaryEditRef = useRef(null);
  const { openNotes, openAllNotes, getEntitySummary } = usePulseNotes();
  const { data: commissionsData } = useClientCommissions({
    clientId,
    clientName,
    surface: surface === "pma" ? "pma" : "portal",
    enabled: Boolean(clientId && !isSeniorRestricted),
  });

  const employeeCommissionInfoMap = useMemo(() => {
    const map = new Map();
    const agreements = Array.isArray(commissionsData?.agreements) ? commissionsData.agreements : [];
    for (const agr of agreements) {
      if (agr?.payeeType !== "employee") continue;
      const key = String(agr.payeeDisplayName || "").trim().toLowerCase();
      if (!key) continue;
      const cur = map.get(key) || { count: 0, total: 0 };
      cur.count += 1;
      cur.total += Number(agr.calculatedTotal) || 0;
      map.set(key, cur);
    }
    return map;
  }, [commissionsData]);

  useEffect(() => {
    return () => {
      if (refreshDebounceTimerRef.current) clearTimeout(refreshDebounceTimerRef.current);
    };
  }, []);

  // Clear optimistic changes on fresh server data unless direct saves are in flight
  useEffect(() => {
    if (pendingDirectSavesRef.current === 0) {
      setOptimisticRows({});
    }
  }, [salariesData]);

  useEffect(() => {
    setActiveCell(null);
    inlineEditRef.current = null;
    setInlineEdit(null);
    setCopiedCell(null);
    setDragRange(null);
    setFocusedEditCell(null);
    setUndoStack([]);
    setRedoStack([]);
    setEditUndoStack([]);
    setEditRedoStack([]);
    dismissToast("portal-salaries-grid-notice");
    setSortConfig({ colIdx: 0, dir: "asc" });
    setAddEmployeeOpen(false);
    setDeleteEmployeeTarget(null);
    setSalaryIncreasesOpen(false);
    setTempAdjustmentsOpen(null);
    setUserSelectedYear(null);
    setDividendsUserToggle(null);
    if (!initialExpandDividends) {
      setDividendsDeepLinkActive(false);
    }
    setFocusedGrid("salaries");
  }, [clientId, initialExpandDividends]);

  useEffect(() => {
    if (initialExpandDividendsNonce > 0) {
      setDividendsUserToggle(true);
      setDividendsDeepLinkActive(true);
      pendingDividendsScrollRef.current = true;
    }
  }, [initialExpandDividendsNonce]);

  useEffect(() => {
    if (activeCell || inlineEdit) {
      setFocusedGrid("salaries");
      setDividendsClearFocusTick((t) => t + 1);
    }
  }, [activeCell, inlineEdit]);

  useModalEscape(Boolean(addEmployeeOpen), () => setAddEmployeeOpen(false), {
    isSaving: Boolean(addingEmployee),
    hasUnsavedChanges: Boolean(
      addEmployeeOpen &&
        (String(newEmpDraft.name || "").trim() !== "" ||
          String(newEmpDraft.role || "").trim() !== "" ||
          String(newEmpDraft.fteSalary || "").trim() !== "" ||
          String(newEmpDraft.startDate || "").trim() !== "" ||
          String(newEmpDraft.endDate || "").trim() !== "")
    ),
  });

  useModalEscape(Boolean(deleteEmployeeTarget), () => setDeleteEmployeeTarget(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(deletingEmployee),
  });

  // Headers: 9 columns from salaries payload or standard defaults
  const headers = useMemo(() => {
    if (salariesData?.headers && salariesData.headers.length >= 8) {
      return salariesData.headers.slice(0, 9);
    }
    return [
      "Name",
      "Role",
      "FTE salary",
      "FTE",
      "Start date",
      "End date",
      "Del %",
      "St loan?",
      "Pens?",
    ];
  }, [salariesData]);

  // Parse all employees from semantic staff records keyed by employeeUuid / id / name
  const allEmployees = useMemo(() => {
    if (Array.isArray(salariesData?.staff) && salariesData.staff.length > 0) {
      return salariesData.staff
        .filter((s) => {
          const nm = String(s?.name || "").trim();
          return nm && nm.toLowerCase() !== "hide";
        })
        .map((s, idx) => {
          const empKey = String(s.employeeUuid || s.id || s.name || `emp-${idx}`);
          const opt = optimisticRows[empKey];
          const salaryNum = typeof s.fteSalary === "number" ? s.fteSalary : parseMoney(s.fteSalary, thousandsSeparator);
          const normalizedSalary = formatMoney(salaryNum, 0, currencySymbol, thousandsSeparator);

          const cells = [
            opt ? opt[0] : s.name || "",
            opt ? opt[1] : s.role || "",
            opt ? opt[2] : normalizedSalary,
            opt ? opt[3] : (s.fte !== undefined && s.fte !== null && String(s.fte).trim() !== "" ? String(s.fte).trim() : "1.00"),
            opt ? opt[4] : formatToDMmmYy(s.startDate),
            opt ? opt[5] : formatToDMmmYy(s.endDate),
            opt ? opt[6] : String(s.deliveryPct || "0%").trim(),
            opt ? opt[7] : String(s.studentLoan || "No").trim(),
            opt ? opt[8] : String(s.pension || s.pensionPct || "No").trim(),
          ];
          return {
            empKey,
            employeeUuid: s.employeeUuid || null,
            isSystemCommissionRow: Boolean(s.isSystemCommissionRow),
            cells,
            isFormer: isFormerEmployee(cells[5]),
          };
        });
    }

    return [];
  }, [salariesData, optimisticRows, currencySymbol, thousandsSeparator]);

  // Counts
  const formerCount = useMemo(() => {
    return allEmployees.filter((e) => e.isFormer).length;
  }, [allEmployees]);
  const currentCount = allEmployees.length - formerCount;

  const matchesSearchAndFilter = useCallback(
    (emp) => {
      if (!emp) return false;
      const parsedSearch = compileSearchQuery(searchTerm);
      if (!parsedSearch.isEmpty) {
        if (!matchesCompiledSearchQuery([emp.cells?.[0], emp.cells?.[1]], parsedSearch)) {
          return false;
        }
      }
      if (deliveryFilter === "delivery") {
        const delPct = parseFloat(String(emp.cells?.[6] || "0").replace(/%/g, "").trim()) || 0;
        if (delPct <= 0) return false;
      } else if (deliveryFilter === "nonDelivery") {
        const delPct = parseFloat(String(emp.cells?.[6] || "0").replace(/%/g, "").trim()) || 0;
        if (delPct > 0) return false;
      } else if (deliveryFilter === "commission") {
        const empKeyLower = String(emp.cells?.[0] || "").trim().toLowerCase();
        if (!employeeCommissionInfoMap.has(empKeyLower)) return false;
      }
      return true;
    },
    [searchTerm, deliveryFilter, employeeCommissionInfoMap]
  );

  const compareEmployeeRows = useCallback(
    (a, b) => {
      const colIdx = sortConfig?.colIdx ?? 0;
      const dirMult = sortConfig?.dir === "desc" ? -1 : 1;
      const rawA = a?.cells?.[colIdx] ?? "";
      const rawB = b?.cells?.[colIdx] ?? "";

      if (colIdx === 2) {
        const na = parseMoney(rawA, thousandsSeparator) || 0;
        const nb = parseMoney(rawB, thousandsSeparator) || 0;
        if (na !== nb) return (na - nb) * dirMult;
      } else if (colIdx === 3 || colIdx === 6) {
        const na = parseFloat(String(rawA).replace(/%/g, "").trim()) || 0;
        const nb = parseFloat(String(rawB).replace(/%/g, "").trim()) || 0;
        if (na !== nb) return (na - nb) * dirMult;
      } else if (colIdx === 4 || colIdx === 5) {
        const sa = parseBudgetDateToSerial(rawA);
        const sb = parseBudgetDateToSerial(rawB);
        if (sa === null && sb === null) {
          // tie-break below
        } else if (sa === null) {
          return 1; // keep blanks at bottom
        } else if (sb === null) {
          return -1;
        } else if (sa !== sb) {
          return (sa - sb) * dirMult;
        }
      } else if (colIdx === 7 || colIdx === 8) {
        const ba = String(rawA).toLowerCase().startsWith("y") ? 1 : 0;
        const bb = String(rawB).toLowerCase().startsWith("y") ? 1 : 0;
        if (ba !== bb) return (ba - bb) * dirMult;
      } else {
        const cmp = String(rawA || "").localeCompare(String(rawB || ""), undefined, {
          sensitivity: "base",
          numeric: true,
        });
        if (cmp !== 0) return cmp * dirMult;
      }

      return String(a?.cells?.[0] || "").localeCompare(String(b?.cells?.[0] || ""), undefined, {
        sensitivity: "base",
        numeric: true,
      });
    },
    [sortConfig, thousandsSeparator]
  );

  // Filtered & sorted employees: when showFormer is true, list former employees at the bottom of the table
  const displayedEmployees = useMemo(() => {
    const current = allEmployees
      .filter((e) => !e.isFormer && matchesSearchAndFilter(e))
      .sort(compareEmployeeRows);
    if (!showFormer) return current;
    const former = allEmployees
      .filter((e) => e.isFormer && matchesSearchAndFilter(e))
      .sort(compareEmployeeRows);
    return [...current, ...former];
  }, [allEmployees, showFormer, matchesSearchAndFilter, compareEmployeeRows]);

  const hasActiveFilter = Boolean(searchTerm.trim() || deliveryFilter !== "all");
  const totalScopeCount = showFormer ? allEmployees.length : currentCount;
  const hiddenFormerMatchCount = useMemo(
    () => (!showFormer && hasActiveFilter ? allEmployees.filter((e) => e.isFormer && matchesSearchAndFilter(e)).length : 0),
    [allEmployees, showFormer, hasActiveFilter, matchesSearchAndFilter]
  );
  const showCommissionFilterOption = employeeCommissionInfoMap.size > 0 || deliveryFilter === "commission";

  const handleToggleSort = useCallback((colIdx) => {
    setSortConfig((prev) =>
      prev.colIdx === colIdx
        ? { colIdx, dir: prev.dir === "asc" ? "desc" : "asc" }
        : { colIdx, dir: "asc" }
    );
  }, []);

  const salaryIncreaseEmployees = useMemo(() => {
    return allEmployees
      .filter((e) => !e.isSystemCommissionRow && e.employeeUuid && !e.isFormer)
      .map((e) => ({
        employeeId: e.employeeUuid,
        name: String(e.cells?.[0] || "").trim(),
        fteSalary: parseMoney(e.cells?.[2], thousandsSeparator) || 0,
        fte: (() => {
          const parsedFte = parseFloat(String(e.cells?.[3] ?? ""));
          return Number.isFinite(parsedFte) ? parsedFte : 1;
        })(),
      }))
      .filter((e) => e.name !== "")
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }, [allEmployees, thousandsSeparator]);

  const activeSalaryIncreaseRuleCount = Array.isArray(salariesData?.salaryIncreaseRules)
    ? salariesData.salaryIncreaseRules.length
    : Array.isArray(effectiveMatrixData?.salaryIncreaseRules)
      ? effectiveMatrixData.salaryIncreaseRules.length
      : 0;

  const tempAdjustmentEmployees = useMemo(() => {
    return allEmployees
      .filter((e) => !e.isSystemCommissionRow && e.employeeUuid && String(e.cells?.[0] || "").trim() !== "")
      .map((e) => ({
        employeeUuid: e.employeeUuid,
        name: String(e.cells?.[0] || "").trim(),
        role: String(e.cells?.[1] || "").trim(),
        fteSalary: parseMoney(e.cells?.[2], thousandsSeparator) || 0,
        fte: (() => {
          const parsedFte = parseFloat(String(e.cells?.[3] ?? ""));
          return Number.isFinite(parsedFte) ? parsedFte : 1;
        })(),
        startDate: e.cells?.[4] || "",
        endDate: e.cells?.[5] || "",
        deliveryPct: e.cells?.[6] || "0%",
        pension: String(e.cells?.[8] || "").toLowerCase().startsWith("y") ? "Yes" : "No",
      }))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: "base" }));
  }, [allEmployees, thousandsSeparator]);

  const activeTempAdjEmpIds = useMemo(() => {
    const set = new Set();
    const list = Array.isArray(salariesData?.temporaryAdjustments) ? salariesData.temporaryAdjustments : [];
    for (const adj of list) {
      if (adj && adj.enabled !== false && adj.employee_id) {
        set.add(String(adj.employee_id));
      }
    }
    return set;
  }, [salariesData?.temporaryAdjustments]);

  const activeTempAdjustmentCount = Number(
    salariesData?.temporaryAdjustmentsActiveCount ??
      effectiveMatrixData?.temporaryAdjustmentsActiveCount ??
      (Array.isArray(salariesData?.temporaryAdjustments)
        ? salariesData.temporaryAdjustments.filter((a) => a && a.enabled !== false).length
        : Array.isArray(effectiveMatrixData?.temporaryAdjustments)
          ? effectiveMatrixData.temporaryAdjustments.filter((a) => a && a.enabled !== false).length
          : 0)
  );

  const activeOneOffBonusCount = Number(
    effectiveMatrixData?.oneOffBonusesActiveCount ?? salariesData?.oneOffBonusesActiveCount ?? 0
  );

  const formatMoney0 = useCallback(
    (val) => formatMoney(val, 0, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );

  const hasDividends = useMemo(
    () => !isSeniorRestricted && hasAnyDividendsData(outgoingsData?.dividends, thousandsSeparator),
    [isSeniorRestricted, outgoingsData?.dividends, thousandsSeparator]
  );

  const dividendsExpanded =
    dividendsUserToggle !== null
      ? dividendsUserToggle
      : Boolean(initialExpandDividends || dividendsDeepLinkActive || hasDividends);

  useEffect(() => {
    if (!pendingDividendsScrollRef.current || !salariesData || !dividendsExpanded || isSeniorRestricted) return;
    pendingDividendsScrollRef.current = false;
    const timer = window.setTimeout(() => {
      dividendsSectionRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    }, 80);
    return () => window.clearTimeout(timer);
  }, [salariesData, dividendsExpanded, isSeniorRestricted]);

  const salariesKpis = useMemo(() => {
    if (isSeniorRestricted || !salariesData) return null;
    return computeSalariesAndDividendsKpis({
      employees: allEmployees,
      outgoingsMeta: data?.outgoingsMeta || null,
      dividends: outgoingsData?.dividends || [],
      monthYms: outgoingsData?.monthYms || {},
      headers: outgoingsData?.headers || {},
      selectedYear: defaultYear,
      fyLabel: fyLabels?.[defaultYear] || `FY${defaultYear}`,
      salaryIncreaseRuleCount: activeSalaryIncreaseRuleCount,
      tempAdjustmentCount: activeTempAdjustmentCount,
      thousandsSeparator,
      isSeniorRestricted,
    });
  }, [
    isSeniorRestricted,
    salariesData,
    allEmployees,
    data?.outgoingsMeta,
    outgoingsData?.dividends,
    outgoingsData?.monthYms,
    outgoingsData?.headers,
    defaultYear,
    fyLabels,
    activeSalaryIncreaseRuleCount,
    activeTempAdjustmentCount,
    thousandsSeparator,
  ]);

  const formatMoney2 = useCallback(
    (val) => formatMoney(val, 2, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );

  const empOrderMap = useMemo(() => {
    const map = new Map();
    displayedEmployees.forEach((emp, idx) => {
      map.set(emp.empKey, idx);
    });
    return map;
  }, [displayedEmployees]);

  const showGridNotice = useCallback((msg) => {
    toast.warning(msg, { id: "portal-salaries-grid-notice", duration: 3200 });
  }, []);

  const scheduleDebouncedRefresh = useCallback(() => {
    if (refreshDebounceTimerRef.current) {
      clearTimeout(refreshDebounceTimerRef.current);
    }
    refreshDebounceTimerRef.current = window.setTimeout(() => {
      refreshDebounceTimerRef.current = null;
      if (pendingDirectSavesRef.current === 0 && !inlineEditRef.current) {
        onRefresh?.();
      }
    }, 450);
  }, [onRefresh]);

  const serializeSalaryForSave = useCallback((val) => {
    if (val === undefined || val === null) return "";
    const s = String(val).trim();
    if (!s || s === "—" || s === "-") return "";
    if (effectiveCanEnterFormula && s.startsWith("=")) return s;
    const num = Math.round((parseMoney(s, thousandsSeparator) || 0) * 100) / 100;
    return Number.isFinite(num) ? String(num) : "";
  }, [effectiveCanEnterFormula, thousandsSeparator]);

  const formatSalaryCellDisplay = useCallback((emp, colIdx) => {
    if (!emp) return "";
    const raw = isEditing ? (editValues[emp.empKey]?.[colIdx] ?? emp.cells[colIdx]) : emp.cells[colIdx];
    const str = raw !== undefined && raw !== null ? String(raw) : "";
    if (colIdx === 2) {
      if (effectiveCanEnterFormula && str.trim().startsWith("=")) return str.trim();
      const n = parseMoney(str, thousandsSeparator);
      return formatMoney(n, 0, currencySymbol, thousandsSeparator);
    }
    if (colIdx === 4 || colIdx === 5) {
      return formatToDMmmYy(str);
    }
    if (colIdx === 7 || colIdx === 8) {
      return str.toLowerCase().startsWith("y") ? "Yes" : "No";
    }
    return str;
  }, [isEditing, editValues, effectiveCanEnterFormula, thousandsSeparator, currencySymbol]);

  const applyDirectSalaryChanges = useCallback(async (
    rawChanges,
    { recordUndo = true, confirmFormulaOverride = false, prebuiltSnapshots = null } = {}
  ) => {
    if (isReadOnly || !Array.isArray(rawChanges) || rawChanges.length === 0) return false;

    const rowSnapshots = prebuiltSnapshots || [];
    if (!prebuiltSnapshots) {
      const groupedByEmp = new Map();
      for (const ch of rawChanges) {
        const emp = ch?.emp || allEmployees.find((e) => e.empKey === ch?.empKey);
        const colIdx = Number(ch?.colIdx);
        if (!emp || emp?.isSystemCommissionRow || !Number.isInteger(colIdx) || colIdx < 0 || colIdx >= headers.length) continue;
        let bucket = groupedByEmp.get(emp.empKey);
        if (!bucket) {
          bucket = { emp, prevCells: [...emp.cells], nextCells: [...emp.cells] };
          groupedByEmp.set(emp.empKey, bucket);
        }
        bucket.nextCells[colIdx] = String(ch.nextValue ?? "");
      }

      for (const bucket of groupedByEmp.values()) {
        const { emp, prevCells, nextCells } = bucket;
        if (!String(nextCells[0] || "").trim()) {
          showGridNotice("Employee name cannot be blank.");
          continue;
        }
        if (!isDelPctValid(nextCells[6])) {
          setSaveError(`Delivery % must be between 0 and 100 for ${nextCells[0] || prevCells[0] || "Employee"}.`);
          return false;
        }
        const cleanDel = String(nextCells[6] || "").replace(/%/g, "").trim();
        const delNum = cleanDel === "" ? 0 : Number(cleanDel);
        nextCells[6] = `${delNum}%`;
        nextCells[4] = nextCells[4] ? formatToDMmmYy(nextCells[4]) : "";
        nextCells[5] = nextCells[5] ? formatToDMmmYy(nextCells[5]) : "";
        nextCells[7] = String(nextCells[7] || "").toLowerCase().startsWith("y") ? "Yes" : "No";
        nextCells[8] = String(nextCells[8] || "").toLowerCase().startsWith("y") ? "Yes" : "No";
        if (!(effectiveCanEnterFormula && String(nextCells[2] || "").trim().startsWith("="))) {
          const salNum = parseMoney(nextCells[2], thousandsSeparator);
          nextCells[2] = formatMoney(salNum, 0, currencySymbol, thousandsSeparator);
        }

        const preparedEdits = [
          nextCells[0] || "",
          nextCells[1] || "",
          serializeSalaryForSave(nextCells[2]),
          nextCells[3] !== undefined && nextCells[3] !== null && String(nextCells[3]).trim() !== "" ? String(nextCells[3]).trim() : "1.00",
          nextCells[4],
          nextCells[5],
          nextCells[6],
          nextCells[7],
          nextCells[8],
        ];
        const origPreparedSalary = serializeSalaryForSave(prevCells[2]);
        const hasChanged = preparedEdits.some((v, idx) => {
          const origV = idx === 2 ? origPreparedSalary : prevCells[idx];
          return String(v || "").trim() !== String(origV || "").trim();
        });
        if (!hasChanged) continue;

        rowSnapshots.push({
          empKey: emp.empKey,
          employeeUuid: emp.employeeUuid || null,
          prevCells,
          nextCells,
          employeeData: {
            name: preparedEdits[0],
            role: preparedEdits[1],
            fteSalary: preparedEdits[2],
            fte: preparedEdits[3],
            startDate: preparedEdits[4],
            endDate: preparedEdits[5],
            deliveryPct: preparedEdits[6],
            studentLoan: preparedEdits[7],
            pension: preparedEdits[8],
          },
        });
      }
    }

    if (rowSnapshots.length === 0) return false;

    const applyOptimisticSnapshots = (snaps, usePrev = false) => {
      setOptimisticRows((prev) => {
        const next = { ...prev };
        for (const s of snaps) {
          next[s.empKey] = usePrev ? s.prevCells : s.nextCells;
        }
        return next;
      });
    };

    if (!prebuiltSnapshots) {
      applyOptimisticSnapshots(rowSnapshots, false);
    }

    const keysToMark = rowSnapshots.map((s) => s.empKey);
    setSavingRowKeys((prev) => {
      const next = new Set(prev);
      for (const k of keysToMark) next.add(k);
      return next;
    });
    pendingDirectSavesRef.current += 1;
    setPendingDirectSavesCount(pendingDirectSavesRef.current);
    setSaveError(null);

    let anySuccess = false;
    try {
      const entityWrites = rowSnapshots.map((s) => ({
        employeeUuid: s.employeeUuid,
        employeeData: s.employeeData,
      }));
      const res = await fetch("/api/portal/save-table-data", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          clientId,
          clientName,
          section: "salaries",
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
        if (typeof window !== "undefined" && window.confirm(promptMsg)) {
          return await applyDirectSalaryChanges(rawChanges, {
            recordUndo,
            confirmFormulaOverride: true,
            prebuiltSnapshots: rowSnapshots,
          });
        }
        applyOptimisticSnapshots(rowSnapshots, true);
        return false;
      }
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to save salaries data");
      }

      anySuccess = true;
      if (recordUndo) {
        setUndoStack((prev) => [...prev.slice(-29), rowSnapshots]);
        setRedoStack([]);
      }
      return true;
    } catch (err) {
      console.error("Direct save salaries error:", err);
      applyOptimisticSnapshots(rowSnapshots, true);
      setSaveError(isSysAdmin ? (err?.message || "Failed to save salaries.") : sanitizeSpreadsheetTerms(err?.message || "Failed to save salaries."));
      return false;
    } finally {
      setSavingRowKeys((prev) => {
        const next = new Set(prev);
        for (const k of keysToMark) next.delete(k);
        return next;
      });
      pendingDirectSavesRef.current = Math.max(0, pendingDirectSavesRef.current - 1);
      setPendingDirectSavesCount(pendingDirectSavesRef.current);
      if (anySuccess) {
        scheduleDebouncedRefresh();
      }
    }
  }, [
    isReadOnly,
    allEmployees,
    headers.length,
    showGridNotice,
    effectiveCanEnterFormula,
    isSysAdmin,
    thousandsSeparator,
    currencySymbol,
    serializeSalaryForSave,
    clientId,
    clientName,
    scheduleDebouncedRefresh,
    setSaveError,
  ]);

  useEffect(() => {
    applyDirectSalaryChangesRef.current = applyDirectSalaryChanges;
  }, [applyDirectSalaryChanges]);

  const handleDirectUndo = useCallback(async () => {
    if (isReadOnly || undoStack.length === 0) return;
    const lastBatch = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));
    const changes = [];
    for (const snap of lastBatch) {
      const freshEmp = allEmployees.find((e) => e.empKey === snap.empKey);
      if (!freshEmp) continue;
      snap.prevCells.forEach((val, colIdx) => {
        changes.push({ emp: freshEmp, empKey: snap.empKey, colIdx, nextValue: val });
      });
    }
    if (changes.length === 0) return;
    const ok = await applyDirectSalaryChanges(changes, { recordUndo: false });
    if (ok) {
      setRedoStack((prev) => [...prev.slice(-29), lastBatch]);
    }
  }, [isReadOnly, undoStack, allEmployees, applyDirectSalaryChanges]);

  const handleDirectRedo = useCallback(async () => {
    if (isReadOnly || redoStack.length === 0) return;
    const nextBatch = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));
    const changes = [];
    for (const snap of nextBatch) {
      const freshEmp = allEmployees.find((e) => e.empKey === snap.empKey);
      if (!freshEmp) continue;
      snap.nextCells.forEach((val, colIdx) => {
        changes.push({ emp: freshEmp, empKey: snap.empKey, colIdx, nextValue: val });
      });
    }
    if (changes.length === 0) return;
    const ok = await applyDirectSalaryChanges(changes, { recordUndo: false });
    if (ok) {
      setUndoStack((prev) => [...prev.slice(-29), nextBatch]);
    }
  }, [isReadOnly, redoStack, allEmployees, applyDirectSalaryChanges]);

  const startInlineSalaryEdit = useCallback((emp, colIdx, {
    initialText = null,
    quickEntry = false,
    selectAllOnOpen = true,
    caretAtEnd = false,
  } = {}) => {
    if (isReadOnly || isEditing || !emp || emp?.isSystemCommissionRow || colIdx < 0 || colIdx >= headers.length) return;
    const curDisplay = formatSalaryCellDisplay(emp, colIdx);
    let seedVal = curDisplay;
    if (initialText !== null) {
      seedVal = String(initialText);
    } else if (colIdx === 2) {
      if (effectiveCanEnterFormula && String(curDisplay).trim().startsWith("=")) {
        seedVal = String(curDisplay).trim();
      } else {
        const curNum = Math.round(parseMoney(curDisplay, thousandsSeparator) * 100) / 100;
        seedVal = curNum > 0 ? String(curNum) : "";
      }
    }

    const nextEdit = {
      empKey: emp.empKey,
      colIdx,
      emp,
      quickEntry,
      selectAllOnOpen,
      caretAtEnd,
    };
    inlineEditCancelledRef.current = false;
    committedByKeyRef.current = false;
    inlineEditRef.current = nextEdit;
    inlineEditValueRef.current = seedVal;
    setInlineEdit(nextEdit);
    setInlineEditValue(seedVal);
    setSaveError(null);
  }, [isReadOnly, isEditing, headers.length, formatSalaryCellDisplay, effectiveCanEnterFormula, thousandsSeparator, setSaveError]);

  const commitInlineSalaryEdit = useCallback((navDir = null, { wrapHorizontal = false } = {}) => {
    const active = inlineEditRef.current;
    if (!active) return;
    inlineEditRef.current = null;
    setInlineEdit(null);

    if (inlineEditCancelledRef.current) {
      inlineEditCancelledRef.current = false;
      return;
    }

    const { empKey, colIdx, emp } = active;
    const rawVal = String(inlineEditValueRef.current ?? "");
    const norm = normalizeSalaryGridValue(colIdx, rawVal, {
      currencySymbol,
      thousandsSeparator,
      formatMoneyFn: formatMoney,
      parseMoneyFn: parseMoney,
      toInputDateYmdFn: toInputDateYMD,
      formatToDMmmYyFn: formatToDMmmYy,
      allowFormula: Boolean(effectiveCanEnterFormula),
    });

    if (!norm.valid) {
      if (colIdx === 0 && norm.reason === "empty_name") {
        showGridNotice("Employee name cannot be blank.");
      } else if (colIdx === 6) {
        setSaveError("Delivery % must be between 0 and 100.");
      } else {
        showGridNotice("Enter a valid value for this column.");
      }
    } else {
      applyDirectSalaryChangesRef.current?.([{ emp, empKey, colIdx, nextValue: norm.value }]);
    }

    if (navDir) {
      const curRowIdx = empOrderMap.get(empKey);
      if (curRowIdx !== undefined && headers.length > 0) {
        const nextCoord = findNextGridCoordinate({
          row: curRowIdx,
          col: colIdx,
          rowCount: displayedEmployees.length,
          colCount: headers.length,
          dir: navDir,
          wrapHorizontal,
          isEditable: () => true,
        });
        if (nextCoord) {
          const nextEmp = displayedEmployees[nextCoord.row];
          if (nextEmp) {
            setActiveCell({ empKey: nextEmp.empKey, colIdx: nextCoord.col });
            scrollGridCellIntoView('[data-portal-salaries-active="true"]');
          }
        }
      }
    }
  }, [
    currencySymbol,
    thousandsSeparator,
    effectiveCanEnterFormula,
    showGridNotice,
    empOrderMap,
    headers.length,
    displayedEmployees,
    setSaveError,
  ]);

  useEffect(() => {
    commitInlineSalaryEditRef.current = commitInlineSalaryEdit;
  }, [commitInlineSalaryEdit]);

  const handleCopyActiveCell = useCallback((target = activeCell, writeSystemClipboard = true) => {
    if (!target) return false;
    const rIdx = empOrderMap.get(target.empKey);
    const emp = rIdx !== undefined ? displayedEmployees[rIdx] : null;
    if (!emp || target.colIdx < 0 || target.colIdx >= headers.length) return false;
    const copyStr = formatSalaryCellDisplay(emp, target.colIdx);
    const clipEntry = { value: copyStr, colIdx: target.colIdx, syncedToSystem: false };
    internalClipboardRef.current = clipEntry;
    setCopiedCell({ empKey: target.empKey, colIdx: target.colIdx, value: copyStr });
    if (writeSystemClipboard && typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(copyStr).then(() => {
        if (internalClipboardRef.current === clipEntry) {
          clipEntry.syncedToSystem = true;
        }
      }).catch(() => { });
    }
    return true;
  }, [activeCell, empOrderMap, displayedEmployees, headers.length, formatSalaryCellDisplay]);

  const applyPasteToActiveCell = useCallback((clipText = "") => {
    if (isReadOnly || !activeCell) return;
    const startRow = empOrderMap.get(activeCell.empKey);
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

    const { targets } = buildTsvPasteTargets(grid, {
      startRow,
      startCol,
      rowCount: displayedEmployees.length,
      colCount: headers.length,
      isEditable: (r) => !displayedEmployees[r]?.isSystemCommissionRow,
    });

    const changes = [];
    let skippedInvalid = 0;
    for (const t of targets) {
      const emp = displayedEmployees[t.row];
      if (!emp || emp?.isSystemCommissionRow) continue;
      const norm = normalizeSalaryGridValue(t.col, t.rawValue, {
        currencySymbol,
        thousandsSeparator,
        formatMoneyFn: formatMoney,
        parseMoneyFn: parseMoney,
        toInputDateYmdFn: toInputDateYMD,
        formatToDMmmYyFn: formatToDMmmYy,
        allowFormula: Boolean(effectiveCanEnterFormula),
      });
      if (!norm.valid) {
        skippedInvalid += 1;
        continue;
      }
      changes.push({ emp, empKey: emp.empKey, colIdx: t.col, nextValue: norm.value });
    }

    if (changes.length > 0) {
      applyDirectSalaryChangesRef.current?.(changes);
    }
    const notes = [];
    if (skippedInvalid > 0) notes.push(`Skipped ${skippedInvalid} invalid ${skippedInvalid === 1 ? "value" : "values"}`);
    if (truncated) notes.push("Paste capped at 500 entries");
    if (notes.length > 0) showGridNotice(notes.join(" · "));
  }, [
    isReadOnly,
    activeCell,
    empOrderMap,
    displayedEmployees,
    headers.length,
    currencySymbol,
    thousandsSeparator,
    effectiveCanEnterFormula,
    showGridNotice,
  ]);

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditValues({});
    setEditUndoStack([]);
    setEditRedoStack([]);
    setFocusedEditCell(null);
    setDragRange(null);
    setSaveError(null);
  };

  const handleCellChange = (empKey, colIdx, val) => {
    if (isReadOnly) return;
    setEditValues((prev) => {
      const current = prev[empKey] ? [...prev[empKey]] : new Array(9).fill("");
      current[colIdx] = val;
      return {
        ...prev,
        [empKey]: current,
      };
    });
  };

  const pushEditSnapshot = useCallback((snapshot) => {
    setEditUndoStack((prev) => [
      ...prev.slice(-29),
      structuredClone ? structuredClone(snapshot) : JSON.parse(JSON.stringify(snapshot)),
    ]);
    setEditRedoStack([]);
  }, []);

  const handleBatchEditUndo = useCallback(() => {
    if (!isEditing || editUndoStack.length === 0) return;
    const prevSnap = editUndoStack[editUndoStack.length - 1];
    setEditUndoStack((prev) => prev.slice(0, -1));
    setEditRedoStack((prev) => [
      ...prev.slice(-29),
      structuredClone ? structuredClone(editValues) : JSON.parse(JSON.stringify(editValues)),
    ]);
    setEditValues(prevSnap || {});
  }, [isEditing, editUndoStack, editValues]);

  const handleBatchEditRedo = useCallback(() => {
    if (!isEditing || editRedoStack.length === 0) return;
    const nextSnap = editRedoStack[editRedoStack.length - 1];
    setEditRedoStack((prev) => prev.slice(0, -1));
    setEditUndoStack((prev) => [
      ...prev.slice(-29),
      structuredClone ? structuredClone(editValues) : JSON.parse(JSON.stringify(editValues)),
    ]);
    setEditValues(nextSnap || {});
  }, [isEditing, editRedoStack, editValues]);

  const applyBatchEditUpdates = useCallback((updates) => {
    if (!isEditing || isReadOnly || updates.length === 0) return;
    pushEditSnapshot(editValues);
    const next = { ...editValues };
    for (const u of updates) {
      const curRow = next[u.empKey] ? [...next[u.empKey]] : [...(u.emp?.cells || new Array(9).fill(""))];
      curRow[u.colIdx] = u.value;
      next[u.empKey] = curRow;
    }
    setEditValues(next);
  }, [isEditing, isReadOnly, pushEditSnapshot, editValues]);

  const handleBatchEditPaste = useCallback((e, startRow, startCol) => {
    const clipText = e.clipboardData?.getData("text/plain") ?? "";
    if (!clipText.includes("\t") && !clipText.includes("\n") && !clipText.includes("\r")) {
      return;
    }
    e.preventDefault();
    const { grid, truncated } = parseClipboardTsvGrid(clipText);
    if (grid.length === 0) return;

    const { targets } = buildTsvPasteTargets(grid, {
      startRow,
      startCol,
      rowCount: displayedEmployees.length,
      colCount: headers.length,
      isEditable: (r) => !displayedEmployees[r]?.isSystemCommissionRow,
    });

    const updates = [];
    let skippedInvalid = 0;
    for (const t of targets) {
      const emp = displayedEmployees[t.row];
      if (!emp || emp?.isSystemCommissionRow) continue;
      const norm = normalizeSalaryGridValue(t.col, t.rawValue, {
        currencySymbol,
        thousandsSeparator,
        formatMoneyFn: formatMoney,
        parseMoneyFn: parseMoney,
        toInputDateYmdFn: toInputDateYMD,
        formatToDMmmYyFn: formatToDMmmYy,
        allowFormula: Boolean(effectiveCanEnterFormula),
      });
      if (!norm.valid) {
        skippedInvalid += 1;
        continue;
      }
      updates.push({ emp, empKey: emp.empKey, colIdx: t.col, value: norm.value });
    }
    if (updates.length > 0) {
      applyBatchEditUpdates(updates);
    }
    const notes = [];
    if (skippedInvalid > 0) notes.push(`Skipped ${skippedInvalid} invalid ${skippedInvalid === 1 ? "value" : "values"}`);
    if (truncated) notes.push("Paste capped at 500 entries");
    if (notes.length > 0) showGridNotice(notes.join(" · "));
  }, [
    displayedEmployees,
    headers.length,
    currencySymbol,
    thousandsSeparator,
    effectiveCanEnterFormula,
    applyBatchEditUpdates,
    showGridNotice,
  ]);

  const handleDragFillMouseDown = useCallback((e, emp, rowIdx, colIdx) => {
    if (isReadOnly || emp?.isSystemCommissionRow || rowIdx === undefined || rowIdx < 0) return;
    const constraints = resolveSalaryDragConstraints(colIdx);
    if (!constraints.allowed) return;
    e.stopPropagation();
    e.preventDefault();

    const scroller = tableScrollRef.current;
    isDraggingFillRef.current = true;
    const initialRange = {
      startRow: rowIdx,
      startCol: colIdx,
      endRow: rowIdx,
      endCol: colIdx,
      axis: "col",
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
      const cellElem = targetElem?.closest("[data-portal-sal-row][data-portal-sal-col]");
      if (cellElem) {
        const hoverRow = parseInt(cellElem.getAttribute("data-portal-sal-row"), 10);
        const hoverCol = parseInt(cellElem.getAttribute("data-portal-sal-col"), 10);
        if (!Number.isNaN(hoverRow) && !Number.isNaN(hoverCol)) {
          const nextRange = computeDragFillRange(rowIdx, colIdx, hoverRow, hoverCol, constraints);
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

      const srcDisplay = formatSalaryCellDisplay(emp, colIdx);
      const { targets } = buildDragFillTargets(finalRange, {
        rowCount: displayedEmployees.length,
        colCount: headers.length,
        isEditable: (r, c) => c > 0 && !displayedEmployees[r]?.isSystemCommissionRow,
      });
      if (targets.length === 0) return;

      if (isEditing) {
        const updates = targets.map((t) => {
          const tgtEmp = displayedEmployees[t.row];
          return { emp: tgtEmp, empKey: tgtEmp.empKey, colIdx: t.col, value: srcDisplay };
        });
        applyBatchEditUpdates(updates);
      } else {
        const changes = targets.map((t) => {
          const tgtEmp = displayedEmployees[t.row];
          return { emp: tgtEmp, empKey: tgtEmp.empKey, colIdx: t.col, nextValue: srcDisplay };
        });
        applyDirectSalaryChangesRef.current?.(changes);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
  }, [isReadOnly, formatSalaryCellDisplay, displayedEmployees, headers.length, isEditing, applyBatchEditUpdates]);

  // Keyboard navigation, copy/paste, direct typing & undo/redo for Salaries (default view)
  useEffect(() => {
    if (isEditing) return undefined;

    const hasOpenDialog = () =>
      Boolean(
        inlineEdit ||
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
        if (isReadOnly || (focusedGrid === "dividends" && !activeCell)) return;
        e.preventDefault();
        handleDirectUndo();
        return;
      }

      if (
        ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") ||
        ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")
      ) {
        if (isReadOnly || (focusedGrid === "dividends" && !activeCell)) return;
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

      const curRowIdx = empOrderMap.get(activeCell.empKey);
      if (curRowIdx !== undefined && headers.length > 0) {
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
            rowCount: displayedEmployees.length,
            colCount: headers.length,
            dir: navDir,
            wrapHorizontal: e.key === "Tab",
            isEditable: () => true,
          });
          if (nextCoord) {
            e.preventDefault();
            const nextEmp = displayedEmployees[nextCoord.row];
            if (nextEmp) {
              setActiveCell({ empKey: nextEmp.empKey, colIdx: nextCoord.col });
              scrollGridCellIntoView('[data-portal-salaries-active="true"]');
            }
          }
          return;
        }
      }

      if (isReadOnly || curRowIdx === undefined) return;
      const emp = displayedEmployees[curRowIdx];
      if (!emp || emp?.isSystemCommissionRow) return;
      const cIdx = activeCell.colIdx;

      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        startInlineSalaryEdit(emp, cIdx, {
          quickEntry: e.key === "Enter",
          selectAllOnOpen: e.key === "Enter",
          caretAtEnd: e.key === "F2",
        });
        return;
      }

      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        if (cIdx === 0) {
          showGridNotice("Employee name cannot be cleared with Delete.");
          return;
        }
        const clearVal = cIdx === 2
          ? formatMoney(0, 0, currencySymbol, thousandsSeparator)
          : cIdx === 3
            ? "1.00"
            : cIdx === 6
              ? "0%"
              : (cIdx === 7 || cIdx === 8)
                ? "No"
                : "";
        applyDirectSalaryChangesRef.current?.([{ emp, empKey: emp.empKey, colIdx: cIdx, nextValue: clearVal }]);
        return;
      }

      if (!e.ctrlKey && !e.metaKey && !e.altKey) {
        if (cIdx === 7 || cIdx === 8) {
          const kLower = e.key.toLowerCase();
          if (kLower === "y" || kLower === "n") {
            e.preventDefault();
            applyDirectSalaryChangesRef.current?.([{
              emp,
              empKey: emp.empKey,
              colIdx: cIdx,
              nextValue: kLower === "y" ? "Yes" : "No",
            }]);
          }
          return;
        }
        if (cIdx === 0 || cIdx === 1) {
          if (isPrintableQuickEntryKey(e)) {
            e.preventDefault();
            startInlineSalaryEdit(emp, cIdx, {
              initialText: e.key,
              quickEntry: true,
              selectAllOnOpen: false,
              caretAtEnd: true,
            });
          }
          return;
        }
        if (cIdx === 2) {
          if (/^[0-9.]$/.test(e.key) || e.key === currencySymbol || (effectiveCanEnterFormula && e.key === "=")) {
            e.preventDefault();
            startInlineSalaryEdit(emp, cIdx, {
              initialText: e.key === currencySymbol ? "" : e.key,
              quickEntry: true,
              selectAllOnOpen: false,
              caretAtEnd: true,
            });
          }
          return;
        }
        if (cIdx === 3 || cIdx === 6) {
          if (/^[0-9.%]$/.test(e.key)) {
            e.preventDefault();
            startInlineSalaryEdit(emp, cIdx, {
              initialText: e.key,
              quickEntry: true,
              selectAllOnOpen: false,
              caretAtEnd: true,
            });
          }
        }
      }
    };

    const handleCopyEvent = (e) => {
      if (hasOpenDialog() || isTypingInFormControl() || !activeCell) return;
      const selection = typeof window !== "undefined" ? window.getSelection()?.toString() : "";
      if (selection) return;
      const rIdx = empOrderMap.get(activeCell.empKey);
      const emp = rIdx !== undefined ? displayedEmployees[rIdx] : null;
      if (!emp) return;
      const copyStr = formatSalaryCellDisplay(emp, activeCell.colIdx);
      if (e.clipboardData) {
        e.preventDefault();
        e.clipboardData.setData("text/plain", copyStr);
      }
      internalClipboardRef.current = { value: copyStr, colIdx: activeCell.colIdx, syncedToSystem: true };
      setCopiedCell({ empKey: activeCell.empKey, colIdx: activeCell.colIdx, value: copyStr });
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
    inlineEdit,
    copiedCell,
    activeCell,
    isReadOnly,
    focusedGrid,
    handleDirectUndo,
    handleDirectRedo,
    handleCopyActiveCell,
    empOrderMap,
    headers.length,
    displayedEmployees,
    startInlineSalaryEdit,
    showGridNotice,
    currencySymbol,
    thousandsSeparator,
    effectiveCanEnterFormula,
    formatSalaryCellDisplay,
    applyPasteToActiveCell,
  ]);

  const handleSaveData = async (confirmFormulaOverride = false) => {
    if (isReadOnly) return;
    setIsSaving(true);
    setSaveError(null);

    try {
      // Validate all changed rows: Del % must be between 0 and 100
      for (const emp of allEmployees) {
        const edits = editValues[emp.empKey];
        if (edits) {
          const delVal = edits[6];
          if (!isDelPctValid(delVal)) {
            const empName = edits[0] || emp.cells[0] || "Employee";
            setIsSaving(false);
            setSaveError(`Delivery % must be between 0 and 100 for ${empName}.`);
            return;
          }
        }
      }

      const entityWrites = [];

      allEmployees.forEach((emp) => {
        if (emp?.isSystemCommissionRow) return;
        const edits = editValues[emp.empKey];
        if (!edits) return;

        // Normalize Del % to have % suffix
        const cleanDel = String(edits[6] || "").replace(/%/g, "").trim();
        const delNum = cleanDel === "" ? 0 : Number(cleanDel);
        const finalDel = `${delNum}%`;

        // Normalize dates to d-Mmm-yy
        const finalStart = edits[4] ? formatToDMmmYy(edits[4]) : "";
        const finalEnd = edits[5] ? formatToDMmmYy(edits[5]) : "";

        const preparedEdits = [
          edits[0] || "",
          edits[1] || "",
          serializeSalaryForSave(edits[2]),
          edits[3] !== undefined && edits[3] !== null && String(edits[3]).trim() !== "" ? String(edits[3]).trim() : "1.00",
          finalStart,
          finalEnd,
          finalDel,
          edits[7] === "Yes" ? "Yes" : "No",
          edits[8] === "Yes" ? "Yes" : "No",
        ];

        const origPreparedSalary = serializeSalaryForSave(emp.cells[2]);
        const hasChanged = preparedEdits.some((v, idx) => {
          const origV = idx === 2 ? origPreparedSalary : emp.cells[idx];
          return String(v || "").trim() !== String(origV || "").trim();
        });

        if (hasChanged) {
          entityWrites.push({
            employeeUuid: emp.employeeUuid || null,
            employeeData: {
              name: preparedEdits[0],
              role: preparedEdits[1],
              fteSalary: preparedEdits[2],
              fte: preparedEdits[3],
              startDate: preparedEdits[4],
              endDate: preparedEdits[5],
              deliveryPct: preparedEdits[6],
              studentLoan: preparedEdits[7],
              pension: preparedEdits[8],
            },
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
            section: "salaries",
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
          if (typeof window !== "undefined" && window.confirm(promptMsg)) {
            return await handleSaveData(true);
          }
          setIsSaving(false);
          return;
        }
        if (!res.ok || !resData.success) {
          throw new Error(resData.error || "Failed to save salaries data");
        }

        // Optimistically update local state
        setOptimisticRows((prev) => ({
          ...prev,
          ...editValues,
        }));
      }

      setIsEditing(false);
      if (onRefresh) onRefresh();
    } catch (err) {
      console.error("Save salaries error:", err);
      setSaveError(isSysAdmin ? (err?.message || "An error occurred while saving salaries.") : sanitizeSpreadsheetTerms(err?.message || "An error occurred while saving salaries."));
    } finally {
      setIsSaving(false);
    }
  };

  const handleAddEmployeeSubmit = async (e) => {
    e?.preventDefault?.();
    if (isReadOnly || addingEmployee) return;
    const cleanName = String(newEmpDraft.name || "").trim();
    if (!cleanName) {
      setAddEmployeeError("Employee name is required.");
      return;
    }
    if (!isDelPctValid(newEmpDraft.deliveryPct)) {
      setAddEmployeeError("Delivery % must be between 0 and 100.");
      return;
    }
    const cleanDel = String(newEmpDraft.deliveryPct || "").replace(/%/g, "").trim();
    const delNum = cleanDel === "" ? 0 : Number(cleanDel);
    const salNum = parseMoney(newEmpDraft.fteSalary, thousandsSeparator);

    setAddingEmployee(true);
    setAddEmployeeError("");
    try {
      const res = await fetch("/api/portal/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "add_employee",
          clientId,
          clientName,
          employeeData: {
            name: cleanName,
            role: String(newEmpDraft.role || "").trim(),
            fteSalary: Number.isFinite(salNum) ? String(Math.round(salNum * 100) / 100) : "0",
            fte: String(newEmpDraft.fte || "1.00").trim() || "1.00",
            startDate: newEmpDraft.startDate ? formatToDMmmYy(newEmpDraft.startDate) : "",
            endDate: newEmpDraft.endDate ? formatToDMmmYy(newEmpDraft.endDate) : "",
            deliveryPct: `${delNum}%`,
            studentLoan: newEmpDraft.studentLoan === "Yes" ? "Yes" : "No",
            pension: newEmpDraft.pension === "Yes" ? "Yes" : "No",
          },
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to add employee.");
      }
      setAddEmployeeOpen(false);
      setNewEmpDraft({
        name: "",
        role: "",
        fteSalary: "",
        fte: "1.00",
        startDate: "",
        endDate: "",
        deliveryPct: "0%",
        studentLoan: "No",
        pension: "Yes",
      });
      showGridNotice(`Added ${cleanName}.`);
      onRefresh?.();
    } catch (err) {
      setAddEmployeeError(
        isSysAdmin ? err?.message || "Failed to add employee." : sanitizeSpreadsheetTerms(err?.message || "Failed to add employee.")
      );
    } finally {
      setAddingEmployee(false);
    }
  };

  const handleConfirmDeleteEmployee = async () => {
    if (isReadOnly || deletingEmployee || !deleteEmployeeTarget?.employeeUuid) return;
    setDeletingEmployee(true);
    setDeleteEmployeeError("");
    try {
      const res = await fetch("/api/portal/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "delete_employee",
          clientId,
          clientName,
          employeeUuid: deleteEmployeeTarget.employeeUuid,
        }),
      });
      const resData = await res.json().catch(() => ({}));
      if (!res.ok || !resData?.success) {
        throw new Error(resData?.error || "Failed to remove employee.");
      }
      const deletedName = deleteEmployeeTarget.name || "Employee";
      setDeleteEmployeeTarget(null);
      showGridNotice(`Removed ${deletedName}.`);
      onRefresh?.();
    } catch (err) {
      setDeleteEmployeeError(
        isSysAdmin ? err?.message || "Failed to remove employee." : sanitizeSpreadsheetTerms(err?.message || "Failed to remove employee.")
      );
    } finally {
      setDeletingEmployee(false);
    }
  };

  const handleDownloadCSV = () => {
    if (salariesViewMode === "breakdown" && breakdownExportRef.current?.getCsvData) {
      const { filename, rows } = breakdownExportRef.current.getCsvData();
      if (rows && rows.length > 0) {
        downloadCsv(filename, rows);
        return;
      }
    }
    if (!displayedEmployees || displayedEmployees.length === 0) return;
    const dateStr = new Date().toISOString().split("T")[0];

    const header = headers || [];
    const rowsData = displayedEmployees.map((emp) => {
      const currentCells = isEditing ? editValues[emp.empKey] || emp.cells : emp.cells;
      return currentCells.map((c, cIdx) => {
        if (cIdx === 2) {
          const num = parseMoney(c, thousandsSeparator);
          return formatMoney(num, 0, currencySymbol, thousandsSeparator);
        }
        if (cIdx === 4 || cIdx === 5) {
          return formatToDMmmYy(c);
        }
        return String(c || "");
      });
    });

    downloadCsv(`Pulse_Salaries_${dateStr}.csv`, [header, ...rowsData]);
  };

  if (isSeniorRestricted) {
    return null;
  }

  if (error && !salariesData) {
    return (
      <PortalErrorCard
        title="Unable to load salaries data"
        error={isSysAdmin ? error : sanitizeSpreadsheetTerms(error)}
        onRetry={onRefresh}
      />
    );
  }

  if (!salariesData) {
    return <PortalTableSkeleton title="Salaries" columns={7} embedded={surface === "pma"} />;
  }

  // Column width configuration for the 9 columns
  const colWidths = ["18%", "18%", "11%", "7%", "11%", "11%", "8%", "8%", "8%"];

  const toolbarActionsJsx = (
    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      {!isReadOnly && salariesViewMode === "roster" && pendingDirectSavesCount > 0 && (
        <span
          style={{
            fontSize: "var(--pma-text-xs, 11.5px)",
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

      {!isReadOnly && salariesViewMode === "roster" && (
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
              fontSize: "var(--pma-text-sm, 12px)",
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
              fontSize: "var(--pma-text-sm, 12px)",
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
      {salariesViewMode === "roster" && isEditing && (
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
              fontSize: "var(--pma-text-sm, 12.5px)",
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
              fontSize: "var(--pma-text-sm, 12.5px)",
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

      <PulseNoteTrigger
        variant="toolbar"
        title="Employee notes"
        onClick={() => openAllNotes({ entityType: "employee" })}
      />

      <button
        type="button"
        className="refresh-btn no-click-spinner"
        onClick={refreshAllSalaryData}
        disabled={isLoading || isSaving || effectiveMatrixLoading}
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
      <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCSV} />
    </div>
  );

  const activeMobileFilterCount = (deliveryFilter !== "all" ? 1 : 0) + (showFormer ? 1 : 0);

  return (
    <div
      ref={quickSumScopeRef}
      className="is-portal-salaries"
      style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}
    >
      {pmaHeaderActionsEl ? createPortal(toolbarActionsJsx, pmaHeaderActionsEl) : null}
      {/* Action Bar */}
      {!pmaHeaderActionsEl && (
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
          {surface === "pma" ? (
            <div />
          ) : (
            <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
              Salaries
            </h2>
          )}

          {/* Actions */}
          {toolbarActionsJsx}
        </div>
      </div>
      )}

      {/* 4 Summary KPI Cards */}
      {showKpis && salariesKpis && (
        <div
          className="portal-kpi-grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "12px",
          }}
        >
          {/* Card 1: Active team (clickable to reset delivery filter) */}
          <button
            type="button"
            className="portal-kpi-card"
            onClick={() => setDeliveryFilter("all")}
            style={{
              textAlign: "left",
              background: deliveryFilter !== "all" ? "#f8fafc" : "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "10px 14px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
              minWidth: 0,
              cursor: "pointer",
              fontFamily: "inherit",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Active team
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                Current
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {salariesKpis.activeTeam.activeCount}{" "}
              {salariesKpis.activeTeam.activeCount === 1 ? "employee" : "employees"}
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                {salariesKpis.activeTeam.totalFte} FTE
              </span>
            </div>
            <div
              title={
                salariesKpis.activeTeam.formerCount > 0
                  ? `${salariesKpis.activeTeam.formerCount} former ${salariesKpis.activeTeam.formerCount === 1 ? "employee" : "employees"}`
                  : undefined
              }
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {salariesKpis.activeTeam.deliveryCount} delivery ·{" "}
              {salariesKpis.activeTeam.nonDeliveryCount} non-delivery
              {salariesKpis.activeTeam.upcomingStarterCount > 0
                ? ` · ${salariesKpis.activeTeam.upcomingStarterCount} starter${salariesKpis.activeTeam.upcomingStarterCount === 1 ? "" : "s"}`
                : salariesKpis.activeTeam.upcomingLeaverCount > 0
                  ? ` · ${salariesKpis.activeTeam.upcomingLeaverCount} leaver${salariesKpis.activeTeam.upcomingLeaverCount === 1 ? "" : "s"}`
                  : ""}
            </div>
          </button>

          {/* Card 2: This month's people cost */}
          <div
            className="portal-kpi-card"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "10px 14px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                This month&apos;s people cost
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                {salariesKpis.thisMonth.label || "Current month"}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatMoney0(salariesKpis.thisMonth.total)}
            </div>
            <div
              title={
                salariesKpis.thisMonth.inWindow && salariesKpis.thisMonth.nextMonthInWindow
                  ? `Next month: ${formatMoney0(salariesKpis.thisMonth.nextMonthTotal)}`
                  : undefined
              }
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {!salariesKpis.thisMonth.inWindow
                ? "Outside schedule window"
                : Math.abs(salariesKpis.thisMonth.dividendsTotal) >= 0.005
                  ? `${formatMoney0(salariesKpis.thisMonth.salariesTotal)} salaries · ${formatMoney0(salariesKpis.thisMonth.dividendsTotal)} dividends`
                  : salariesKpis.thisMonth.nextMonthInWindow
                    ? `Incl. NI & pension · Next: ${formatMoney0(salariesKpis.thisMonth.nextMonthTotal)}`
                    : "Incl. employer NI & pension"}
            </div>
          </div>

          {/* Card 3: Current FY people cost */}
          <div
            className="portal-kpi-card"
            style={{
              background: "#ffffff",
              border: "1px solid #e2e8f0",
              borderRadius: "10px",
              padding: "10px 14px",
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Current FY people cost
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
                {salariesKpis.selectedFy.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatMoney0(salariesKpis.selectedFy.total)}
            </div>
            <div
              title={`Base annual roll: ${formatMoney0(salariesKpis.selectedFy.annualBasePayroll)}`}
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {Math.abs(salariesKpis.selectedFy.dividendsTotal) >= 0.005
                ? `${formatMoney0(salariesKpis.selectedFy.salariesTotal)} salaries · ${formatMoney0(salariesKpis.selectedFy.dividendsTotal)} dividends`
                : `Avg ${formatMoney0(salariesKpis.selectedFy.avgMonthly)} / month · Incl. NI & pension`}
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
              boxSizing: "border-box",
              boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              display: "flex",
              flexDirection: "column",
              gap: "2px",
              minWidth: 0,
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", lineHeight: "16px" }}>
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Delivery vs non-delivery
              </span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                {salariesKpis.deliverySplit.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatMoney0(salariesKpis.deliverySplit.deliveryTotal)}
              <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                delivery ({salariesKpis.deliverySplit.deliverySharePct}%)
              </span>
            </div>
            <div
              title={`${salariesKpis.deliverySplit.deliveryFte} delivery FTE · ${salariesKpis.deliverySplit.nonDeliveryFte} non-delivery FTE`}
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {formatMoney0(salariesKpis.deliverySplit.nonDeliveryTotal)} non-delivery ({salariesKpis.deliverySplit.nonDeliverySharePct}%)
            </div>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "10px", width: "100%" }}>
        {/* Search, Filter & Action Buttons Bar (directly above employee list table) */}
        <div
          className="portal-subbar-row portal-salaries-toolbar"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "10px",
            background: "#ffffff",
            borderRadius: "8px",
            border: "1px solid #e2e8f0",
            boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
            padding: "10px 14px",
            width: "100%",
            boxSizing: "border-box",
          }}
        >
          <div
            className="portal-salaries-filters"
            style={{
              display: "flex",
              alignItems: "center",
              flexWrap: "wrap",
              gap: "8px",
              flex: "1 1 320px",
              minWidth: 0,
            }}
          >
            <div
              role="group"
              aria-label="Salaries view mode"
              className="portal-salaries-mode-switcher"
              style={{
                display: "inline-flex",
                background: "#f1f5f9",
                borderRadius: "8px",
                padding: "3px",
                border: "1px solid #e2e8f0",
              }}
            >
              {[
                { key: "monthly", label: "Monthly costs" },
                { key: "breakdown", label: "Payroll breakdown" },
                { key: "roster", label: "Team roster" },
              ].map((opt) => {
                const active = salariesViewMode === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => setSalariesViewMode(opt.key)}
                    style={{
                      border: "none",
                      borderRadius: "6px",
                      padding: "5px 12px",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: active ? 700 : 600,
                      background: active ? "#ffffff" : "transparent",
                      color: active ? "#0047AB" : "#475569",
                      boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      cursor: "pointer",
                      fontFamily: "inherit",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>

            <DeferredSearchInput
              type="text"
              value={searchTerm}
              onChange={(e) => setSearchTerm(e.target.value)}
              placeholder="Search name or role..."
              aria-label="Search employees by name or role"
              showClearButton
              spinnerColor="#0047AB"
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                flex: "1 1 200px",
                minWidth: "160px",
                maxWidth: "280px",
                boxSizing: "border-box",
                fontFamily: "inherit",
              }}
            />

            <select
              className="portal-salaries-desktop-filter"
              value={deliveryFilter}
              onChange={(e) => setDeliveryFilter(e.target.value)}
              aria-label="Filter employees by delivery allocation"
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                background: "#ffffff",
                color: "#334155",
                cursor: "pointer",
                fontFamily: "inherit",
                maxWidth: "100%",
              }}
            >
              <option value="all">All staff</option>
              <option value="delivery">Delivery (&gt;0%)</option>
              <option value="nonDelivery">Non-delivery (0%)</option>
              {showCommissionFilterOption && <option value="commission">With commission</option>}
            </select>

            <label
              className="portal-salaries-desktop-filter portal-salaries-former-label"
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "7px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 500,
                color: showFormer ? "#0047AB" : "#64748b",
                cursor: "pointer",
                userSelect: "none",
                padding: "5px 10px",
                borderRadius: "6px",
                background: showFormer ? "rgba(0, 71, 171, 0.06)" : "#f8fafc",
                border: `1px solid ${showFormer ? "rgba(0, 71, 171, 0.25)" : "#e2e8f0"}`,
                transition: "all 0.15s ease",
                whiteSpace: "nowrap",
                width: "fit-content",
                flexShrink: 0,
              }}
            >
              <input
                type="checkbox"
                checked={showFormer}
                onChange={(e) => setShowFormer(e.target.checked)}
                style={{ cursor: "pointer", accentColor: "#0047AB", width: "14px", height: "14px", margin: 0, flexShrink: 0 }}
              />
              <span>Show former employees</span>
              {formerCount > 0 && (
                <span
                  style={{
                    fontSize: "var(--pma-text-2xs, 10px)",
                    fontWeight: 700,
                    background: showFormer ? "#0047AB" : "#94a3b8",
                    color: "#ffffff",
                    borderRadius: "10px",
                    padding: "1px 5px",
                  }}
                >
                  {formerCount}
                </span>
              )}
            </label>

            <div className="portal-salaries-mobile-btns">
                <button
                  type="button"
                  onClick={() => setMobileFiltersOpen(true)}
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    padding: "6px 10px",
                    borderRadius: "6px",
                    border: `1px solid ${activeMobileFilterCount > 0 ? "#0047AB" : "#cbd5e1"}`,
                    background: activeMobileFilterCount > 0 ? "#eff6ff" : "#ffffff",
                    color: activeMobileFilterCount > 0 ? "#0047AB" : "#334155",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                    fontFamily: "inherit",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.1" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="4" y1="6" x2="20" y2="6" />
                    <line x1="7" y1="12" x2="17" y2="12" />
                    <line x1="10" y1="18" x2="14" y2="18" />
                  </svg>
                  <span>Filters</span>
                  {activeMobileFilterCount > 0 && (
                    <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, background: "#0047AB", color: "#ffffff", borderRadius: "999px", padding: "0 5px", lineHeight: "16px" }}>
                      {activeMobileFilterCount}
                    </span>
                  )}
                </button>
                {!isReadOnly && !isEditing && (
                  <button
                    type="button"
                    onClick={() => setMobileManageOpen(true)}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      padding: "6px 10px",
                      borderRadius: "6px",
                      border: "1px solid #0047AB",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                      fontFamily: "inherit",
                    }}
                  >
                    <span>Manage</span>
                    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                      <polyline points="6 9 12 15 18 9" />
                    </svg>
                  </button>
                )}
              </div>

            {hasActiveFilter && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                <span style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", whiteSpace: "nowrap" }}>
                  Showing {displayedEmployees.length} of {totalScopeCount}
                </span>
                <button
                  type="button"
                  onClick={() => {
                    setSearchTerm("");
                    setDeliveryFilter("all");
                  }}
                  style={{
                    background: "transparent",
                    border: "none",
                    color: "#0047AB",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    padding: "2px 4px",
                  }}
                >
                  Clear filters
                </button>
              </div>
            )}
          </div>

          {!isReadOnly && !isEditing && (
            <div
              className="portal-salaries-actions"
              style={{
                display: "flex",
                alignItems: "center",
                gap: "8px",
                flexWrap: "wrap",
                marginLeft: "auto",
              }}
            >
              <button
                type="button"
                onClick={() => {
                  setAddEmployeeError("");
                  setAddEmployeeOpen(true);
                }}
                style={{
                  background: "#0047AB",
                  border: "1px solid #0047AB",
                  color: "#ffffff",
                  padding: "6px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  whiteSpace: "nowrap",
                  fontFamily: "inherit",
                }}
              >
                <span>+ Add employee</span>
              </button>
              <button
                type="button"
                onClick={() => setSalaryIncreasesOpen(true)}
                style={{
                  background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                  border: "1px solid #4338ca",
                  color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                  padding: "6px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  whiteSpace: "nowrap",
                  fontFamily: "inherit",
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
                      fontSize: "var(--pma-text-2xs, 10.5px)",
                      fontWeight: 700,
                    }}
                  >
                    {activeSalaryIncreaseRuleCount}
                  </span>
                )}
              </button>
              <button
                type="button"
                onClick={() => setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" })}
                style={{
                  background: activeTempAdjustmentCount > 0 ? "#92400e" : "#ffffff",
                  border: "1px solid #d97706",
                  color: activeTempAdjustmentCount > 0 ? "#ffffff" : "#92400e",
                  padding: "6px 12px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  whiteSpace: "nowrap",
                  fontFamily: "inherit",
                }}
              >
                <span>Temporary adjustments</span>
                {activeTempAdjustmentCount > 0 && (
                  <span
                    style={{
                      background: "#fde68a",
                      color: "#78350f",
                      borderRadius: "10px",
                      padding: "0 6px",
                      fontSize: "var(--pma-text-2xs, 10.5px)",
                      fontWeight: 700,
                    }}
                  >
                    {activeTempAdjustmentCount}
                  </span>
                )}
              </button>
              {canManagePayroll && (
                <button
                  type="button"
                  onClick={() => setOneOffBonusesOpen(true)}
                  style={{
                    background: activeOneOffBonusCount > 0 ? "#0f766e" : "#ffffff",
                    border: "1px solid #0d9488",
                    color: activeOneOffBonusCount > 0 ? "#ffffff" : "#0f766e",
                    padding: "6px 12px",
                    borderRadius: "6px",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    whiteSpace: "nowrap",
                    fontFamily: "inherit",
                  }}
                >
                  <span>Bonuses</span>
                  {activeOneOffBonusCount > 0 && (
                    <span
                      style={{
                        background: "#99f6e4",
                        color: "#115e59",
                        borderRadius: "10px",
                        padding: "0 6px",
                        fontSize: "var(--pma-text-2xs, 10.5px)",
                        fontWeight: 700,
                      }}
                    >
                      {activeOneOffBonusCount}
                    </span>
                  )}
                </button>
              )}
            </div>
          )}
        </div>

        {salariesViewMode === "monthly" ? (
          matrixFetchError && !effectiveMatrixData ? (
            <PortalErrorCard
              title="Unable to load monthly payroll breakdown"
              error={isSysAdmin ? matrixFetchError : sanitizeSpreadsheetTerms(matrixFetchError)}
              onRetry={fetchMonthlyMatrix}
            />
          ) : effectiveMatrixLoading && !effectiveMatrixData ? (
            <PortalTableSkeleton title="Monthly payroll costs" columns={8} embedded={surface === "pma"} />
          ) : (
            <SalariesMonthlyMatrix
              salariesData={effectiveMatrixData}
              outgoingsData={outgoingsData}
              employees={allEmployees}
              currencySymbol={currencySymbol}
              searchTerm={searchTerm}
              deliveryFilter={deliveryFilter}
              showFormer={showFormer}
              canManagePayroll={canManagePayroll}
              isReadOnly={isReadOnly}
              hideMobileManageActions={true}
              metric={monthlyMetric}
              onChangeMetric={setMonthlyMetric}
              controlledSelectedFyIdx={Math.max(0, selectedYear - 1)}
              onChangeSelectedFyIdx={(idx) => setSelectedYear(idx + 1)}
              onClickEmployee={(meta) => {
                setSalariesViewMode("roster");
                if (meta?.cells?.[0]) setSearchTerm(meta.cells[0]);
              }}
              onClickCell={(payload) => setCellBreakdown(payload)}
              onClickMonthHeader={(month) => setMonthSummaryConfig({ month })}
              onOpenActuals={(month, focusEmployee) => {
                if (canManagePayroll) setActualsConfig({ month, focusEmployee });
              }}
              onOpenCopyMonth={() => {
                if (canManagePayroll) setCopyMonthOpen(true);
              }}
              buildRowNoteKey={buildEmployeeNoteKey}
              buildCellNoteKey={buildSalaryCellNoteKey}
              getEntitySummary={getEntitySummary}
              openNotes={openNotes}
            />
          )
        ) : salariesViewMode === "breakdown" ? (
          matrixFetchError && !effectiveMatrixData ? (
            <PortalErrorCard
              title="Unable to load payroll breakdown"
              error={isSysAdmin ? matrixFetchError : sanitizeSpreadsheetTerms(matrixFetchError)}
              onRetry={fetchMonthlyMatrix}
            />
          ) : effectiveMatrixLoading && !effectiveMatrixData ? (
            <PortalTableSkeleton title="Payroll breakdown" columns={10} embedded={surface === "pma"} />
          ) : (
            <SalariesPayrollBreakdownTable
              salariesData={effectiveMatrixData}
              outgoingsData={outgoingsData}
              employees={allEmployees}
              currencySymbol={currencySymbol}
              searchTerm={searchTerm}
              deliveryFilter={deliveryFilter}
              showFormer={showFormer}
              canManagePayroll={canManagePayroll}
              isReadOnly={isReadOnly}
              selectedMonthKey={breakdownMonthKey}
              onChangeMonthKey={setBreakdownMonthKey}
              onClickEmployeeCell={(payload) => setCellBreakdown(payload)}
              onOpenActuals={(month, focusEmployee) => {
                if (canManagePayroll) setActualsConfig({ month, focusEmployee });
              }}
              onExportRef={breakdownExportRef}
            />
          )
        ) : (
          <>
        {/* Mobile horizontal scroll hint */}
        <div className="portal-table-scroll-hint">Scroll sideways to view all columns →</div>

        {/* Main Sheet Table */}
        <div
          style={{
            background: "#ffffff",
            borderRadius: "8px",
            boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
            border: "1px solid #e2e8f0",
            overflow: "hidden",
            width: "100%",
          }}
        >
        <div ref={tableScrollRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
          <table
            style={{
              width: "100%",
              minWidth: "780px",
              borderCollapse: "separate",
              borderSpacing: 0,
              fontSize: "var(--pma-text-xs, 12px)",
              tableLayout: "fixed",
            }}
          >
            <thead>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                {headers.map((h, idx) => {
                  const isFirstCol = idx === 0;
                  const isRight = idx === 2 || idx === 3 || idx === 6 || idx === 7 || idx === 8;
                  const isCenter = idx === 4 || idx === 5 || idx === 7 || idx === 8;
                  const isSorted = sortConfig.colIdx === idx;
                  const sortArrow = isSorted ? (sortConfig.dir === "asc" ? "▲" : "▼") : null;
                  return (
                    <th
                      key={idx}
                      onClick={() => handleToggleSort(idx)}
                      aria-sort={isSorted ? (sortConfig.dir === "asc" ? "ascending" : "descending") : "none"}
                      title={`Sort by ${h}`}
                      style={{
                        padding: "7px 8px",
                        textAlign: isCenter ? "center" : isRight ? "right" : "left",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11.5px)",
                        width: colWidths[idx] || "10%",
                        position: isFirstCol ? "sticky" : "static",
                        left: isFirstCol ? 0 : "auto",
                        background: "#0047AB",
                        zIndex: isFirstCol ? 6 : 1,
                        whiteSpace: "nowrap",
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                        <span>{h}</span>
                        {sortArrow && <span style={{ fontSize: "var(--pma-text-2xs, 9px)", opacity: 0.9 }}>{sortArrow}</span>}
                      </span>
                    </th>
                  );
                })}
                {!isSeniorRestricted && (
                  <th
                    style={{
                      padding: "7px 4px",
                      width: "36px",
                      background: "#0047AB",
                      textAlign: "center",
                    }}
                    aria-label="Actions"
                  />
                )}
              </tr>
            </thead>

            <tbody>
              {displayedEmployees.length === 0 ? (
                <tr>
                  <td colSpan={headers.length + (!isSeniorRestricted ? 1 : 0)} style={{ padding: "3rem", textAlign: "center", color: "#64748b" }}>
                    {allEmployees.length > 0 && hasActiveFilter ? (
                      <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "8px" }}>
                        <span>No employees match your current search or filter.</span>
                        {hiddenFormerMatchCount > 0 && (
                          <span style={{ fontSize: "var(--pma-text-sm, 12px)" }}>
                            {hiddenFormerMatchCount} former {hiddenFormerMatchCount === 1 ? "employee matches" : "employees match"}.{" "}
                            <button
                              type="button"
                              onClick={() => setShowFormer(true)}
                              style={{
                                background: "transparent",
                                border: "none",
                                color: "#0047AB",
                                fontWeight: 600,
                                cursor: "pointer",
                                padding: 0,
                                fontSize: "var(--pma-text-sm, 12px)",
                                textDecoration: "underline",
                              }}
                            >
                              Show former employees
                            </button>
                          </span>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setSearchTerm("");
                            setDeliveryFilter("all");
                          }}
                          style={{
                            background: "#f8fafc",
                            border: "1px solid #cbd5e1",
                            color: "#0047AB",
                            borderRadius: "6px",
                            padding: "5px 12px",
                            fontSize: "var(--pma-text-sm, 12px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Clear filters
                        </button>
                      </div>
                    ) : (
                      "No staff records found."
                    )}
                  </td>
                </tr>
              ) : (
                displayedEmployees.map((emp, rIdx) => {
                  const currentCells = isEditing ? editValues[emp.empKey] || emp.cells : emp.cells;
                  const isFormer = emp.isFormer;

                  return (
                    <tr
                      key={emp.empKey}
                      className="pulse-note-row"
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        background: isFormer
                          ? "#f8fafc"
                          : rIdx % 2 === 0
                          ? "#ffffff"
                          : "#fbfcfe",
                        opacity: isFormer && !isEditing ? 0.75 : 1,
                      }}
                    >
                      {headers.map((_, cIdx) => {
                        const cellVal = currentCells[cIdx] !== undefined ? currentCells[cIdx] : "";
                        const isFirstCol = cIdx === 0;
                        const isRight = cIdx === 2 || cIdx === 3 || cIdx === 6;
                        const isCenter = cIdx === 4 || cIdx === 5 || cIdx === 7 || cIdx === 8;

                        // Display formatting in view mode
                        let displayContent = cellVal;
                        if (!isEditing) {
                          if (cIdx === 2) {
                            const n = parseMoney(cellVal, thousandsSeparator);
                            displayContent = formatMoney(n, 0, currencySymbol, thousandsSeparator);
                          } else if (cIdx === 4 || cIdx === 5) {
                            displayContent = formatToDMmmYy(cellVal);
                          }
                        }

                        // Validation flag for Del % in edit mode
                        const isDelCol = cIdx === 6;
                        const delInvalid = isEditing && isDelCol && !isDelPctValid(cellVal);

                        const isActiveBox = !isEditing && activeCell?.empKey === emp.empKey && activeCell?.colIdx === cIdx;
                        const isInlineEditingBox = !isEditing && inlineEdit?.empKey === emp.empKey && inlineEdit?.colIdx === cIdx;
                        const isCopiedBox = !isEditing && copiedCell?.empKey === emp.empKey && copiedCell?.colIdx === cIdx;
                        const isSavingRow = savingRowKeys.has(emp.empKey);
                        const dragState = isCellInDragFillRange(dragRange, rIdx, cIdx);
                        const isDragTarget = dragState.isTarget;
                        const isFocusedEdit = isEditing && focusedEditCell?.empKey === emp.empKey && focusedEditCell?.colIdx === cIdx;
                        const canDragFromCol = resolveSalaryDragConstraints(cIdx).allowed;
                        const showFillHandle = !isReadOnly && canDragFromCol && !isInlineEditingBox && (isActiveBox || isFocusedEdit);
                        const dragPreviewVal = isDragTarget && dragRange
                          ? formatSalaryCellDisplay(displayedEmployees[dragRange.startRow], dragRange.startCol)
                          : null;

                        const sumProps = cIdx === 2
                          ? {
                              "data-sum-key": `sal_amt:${emp.empKey}`,
                              "data-sum-value": parseMoney(cellVal, thousandsSeparator),
                              "data-sum-currency": currencySymbol,
                              "data-sum-thousands": thousandsSeparator,
                              "data-sum-decimals": "0",
                            }
                          : cIdx === 6
                            ? {
                                "data-sum-key": `sal_del:${emp.empKey}`,
                                "data-sum-value": parseFloat(String(cellVal || "0").replace(/%/g, "")) || 0,
                                "data-sum-unit": "percent",
                                "data-sum-decimals": "0",
                              }
                            : {};

                        return (
                          <td
                            key={cIdx}
                            data-portal-sal-row={rIdx}
                            data-portal-sal-col={cIdx}
                            data-portal-salaries-active={isActiveBox ? "true" : undefined}
                            {...sumProps}
                            onClick={() => {
                              if (isEditing || isInlineEditingBox || emp?.isSystemCommissionRow) return;
                              const wasActive = isActiveBox;
                              setActiveCell({ empKey: emp.empKey, colIdx: cIdx });
                              if (wasActive && !isReadOnly) {
                                startInlineSalaryEdit(emp, cIdx);
                              }
                            }}
                            onDoubleClick={() => {
                              if (isEditing || isReadOnly || emp?.isSystemCommissionRow) return;
                              setActiveCell({ empKey: emp.empKey, colIdx: cIdx });
                              startInlineSalaryEdit(emp, cIdx);
                            }}
                            style={{
                              position: isFirstCol ? "sticky" : "relative",
                              left: isFirstCol ? 0 : "auto",
                              padding: (isEditing || isInlineEditingBox) ? "3px 4px" : "6px 8px",
                              textAlign: isCenter ? "center" : isRight ? "right" : "left",
                              color: isDragTarget ? "#1d4ed8" : isFirstCol ? "#0f172a" : "#334155",
                              fontWeight: isDragTarget ? 700 : isFirstCol ? 600 : 400,
                              fontSize: "var(--pma-text-sm, 12px)",
                              background: isDragTarget
                                ? "#dbeafe"
                                : isActiveBox
                                  ? "#eff6ff"
                                  : isFirstCol
                                    ? isFormer
                                      ? "#f8fafc"
                                      : rIdx % 2 === 0
                                        ? "#ffffff"
                                        : "#fbfcfe"
                                    : "transparent",
                              boxShadow: isDragTarget
                                ? "inset 0 0 0 1.5px #2563eb"
                                : isActiveBox
                                  ? "inset 0 0 0 1.5px #0047AB"
                                  : "none",
                              outline: isCopiedBox && !isActiveBox ? "1.5px dashed #0047AB" : "none",
                              outlineOffset: "-2px",
                              zIndex: isFirstCol ? 5 : 0,
                              borderRight: isFirstCol ? "1px solid #e2e8f0" : "none",
                              whiteSpace: "nowrap",
                              cursor: isEditing || isReadOnly ? undefined : "pointer",
                              userSelect: "none",
                            }}
                            title={
                              isEditing || isReadOnly
                                ? undefined
                                : "Click to select, double-click or type to edit, Ctrl+C/V to copy & paste"
                            }
                          >
                            {isEditing ? (
                              cIdx === 4 || cIdx === 5 ? (
                                // Start date & End date calendar selector (ensures valid dates chosen, formatted as d-Mmm-yy)
                                <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "2px", width: "100%" }}>
                                  <DateInput
                                    data-grid-id="portal-salaries"
                                    data-grid-row={rIdx}
                                    data-grid-col={cIdx}
                                    outputFormat="sheet"
                                    value={(isDragTarget && dragPreviewVal !== null ? dragPreviewVal : cellVal) || ""}
                                    onFocus={() => setFocusedEditCell({ rowIdx: rIdx, colIdx: cIdx, empKey: emp.empKey })}
                                    onChange={(e) => handleCellChange(emp.empKey, cIdx, e.target.value)}
                                    onKeyDown={(e) => {
                                      handleAlwaysRenderedGridKeyDown(e, {
                                        row: rIdx,
                                        col: cIdx,
                                        rowCount: displayedEmployees.length,
                                        colCount: headers.length,
                                        gridId: "portal-salaries",
                                        allowVertical: true,
                                        wrapHorizontal: e.key === "Tab",
                                      });
                                    }}
                                    title={cellVal ? formatToDMmmYy(cellVal) : "Select date"}
                                    style={{
                                      ...inlineInputStyle,
                                      padding: "2px 3px",
                                      fontSize: "var(--pma-text-xs, 11px)",
                                      cursor: "pointer",
                                      textAlign: "center",
                                    }}
                                  />
                                </div>
                              ) : cIdx === 7 || cIdx === 8 ? (
                                // St loan? & Pens? simple Yes/No drop-down boxes
                                <select
                                  data-grid-id="portal-salaries"
                                  data-grid-row={rIdx}
                                  data-grid-col={cIdx}
                                  value={String((isDragTarget && dragPreviewVal !== null ? dragPreviewVal : cellVal) || "").toLowerCase().startsWith("y") ? "Yes" : "No"}
                                  onFocus={() => setFocusedEditCell({ rowIdx: rIdx, colIdx: cIdx, empKey: emp.empKey })}
                                  onChange={(e) => handleCellChange(emp.empKey, cIdx, e.target.value)}
                                  onKeyDown={(e) => {
                                    handleAlwaysRenderedGridKeyDown(e, {
                                      row: rIdx,
                                      col: cIdx,
                                      rowCount: displayedEmployees.length,
                                      colCount: headers.length,
                                      gridId: "portal-salaries",
                                      allowVertical: true,
                                      wrapHorizontal: e.key === "Tab",
                                    });
                                  }}
                                  style={{
                                    ...inlineInputStyle,
                                    padding: "3px 4px",
                                    cursor: "pointer",
                                    textAlign: "center",
                                    background: "#ffffff",
                                  }}
                                >
                                  <option value="No">No</option>
                                  <option value="Yes">Yes</option>
                                </select>
                              ) : (
                                // Text/Currency/Number inputs
                                <input
                                  type="text"
                                  data-grid-id="portal-salaries"
                                  data-grid-row={rIdx}
                                  data-grid-col={cIdx}
                                  value={
                                    isDragTarget && dragPreviewVal !== null
                                      ? dragPreviewVal
                                      : cIdx === 2 && typeof cellVal === "string" && cellVal.includes("£") && currencySymbol !== "£"
                                        ? formatMoney(parseMoney(cellVal, thousandsSeparator), 0, currencySymbol, thousandsSeparator)
                                        : cellVal
                                  }
                                  onFocus={(e) => {
                                    setFocusedEditCell({ rowIdx: rIdx, colIdx: cIdx, empKey: emp.empKey });
                                    e.target.select();
                                  }}
                                  onChange={(e) => handleCellChange(emp.empKey, cIdx, e.target.value)}
                                  onKeyDown={(e) => {
                                    handleAlwaysRenderedGridKeyDown(e, {
                                      row: rIdx,
                                      col: cIdx,
                                      rowCount: displayedEmployees.length,
                                      colCount: headers.length,
                                      gridId: "portal-salaries",
                                      allowVertical: true,
                                      wrapHorizontal: e.key === "Tab",
                                    });
                                  }}
                                  onPaste={(e) => handleBatchEditPaste(e, rIdx, cIdx)}
                                  placeholder={isDelCol ? "e.g. 100%" : ""}
                                  style={{
                                    ...inlineInputStyle,
                                    textAlign: isCenter ? "center" : isRight ? "right" : "left",
                                    border: delInvalid ? "1.5px solid #ef4444" : "1px solid #94a3b8",
                                    background: delInvalid ? "#fef2f2" : "#ffffff",
                                  }}
                                  title={delInvalid ? "Delivery % must be between 0 and 100" : undefined}
                                />
                              )
                            ) : isInlineEditingBox ? (
                              cIdx === 4 || cIdx === 5 ? (
                                <DateInput
                                  key={`sal-inline-date-${emp.empKey}-${cIdx}`}
                                  outputFormat="sheet"
                                  autoFocus
                                  value={inlineEditValue || ""}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onChange={(e, formatted) => {
                                    const nextVal = formatted !== undefined ? formatted : e.target.value;
                                    inlineEditValueRef.current = nextVal;
                                    setInlineEditValue(nextVal);
                                  }}
                                  onKeyDown={(e) => {
                                    const navAction = resolveSpreadsheetKeyAction(e, {
                                      quickEntryMode: false,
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
                                      inlineEditRef.current = null;
                                      setInlineEdit(null);
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                  }}
                                  onBlur={() => {
                                    if (committedByKeyRef.current) {
                                      committedByKeyRef.current = false;
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(null);
                                  }}
                                  style={{
                                    ...inlineInputStyle,
                                    padding: "2px 3px",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    cursor: "pointer",
                                    textAlign: "center",
                                    border: "1.5px solid #0047AB",
                                  }}
                                />
                              ) : cIdx === 7 || cIdx === 8 ? (
                                <select
                                  autoFocus
                                  value={String(inlineEditValue || "").toLowerCase().startsWith("y") ? "Yes" : "No"}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onChange={(e) => {
                                    inlineEditValueRef.current = e.target.value;
                                    setInlineEditValue(e.target.value);
                                  }}
                                  onKeyDown={(e) => {
                                    const navAction = resolveSpreadsheetKeyAction(e, {
                                      quickEntryMode: false,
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
                                      inlineEditRef.current = null;
                                      setInlineEdit(null);
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                  }}
                                  onBlur={() => {
                                    if (committedByKeyRef.current) {
                                      committedByKeyRef.current = false;
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(null);
                                  }}
                                  style={{
                                    ...inlineInputStyle,
                                    padding: "3px 4px",
                                    cursor: "pointer",
                                    textAlign: "center",
                                    border: "1.5px solid #0047AB",
                                    fontWeight: 600,
                                  }}
                                >
                                  <option value="No">No</option>
                                  <option value="Yes">Yes</option>
                                </select>
                              ) : (
                                <input
                                  type="text"
                                  autoFocus
                                  value={inlineEditValue}
                                  onMouseDown={() => {
                                    setInlineEdit((prev) =>
                                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                                    );
                                  }}
                                  onFocus={(e) => {
                                    if (inlineEdit?.selectAllOnOpen) {
                                      e.target.select();
                                    } else if (inlineEdit?.caretAtEnd) {
                                      const len = e.target.value.length;
                                      try {
                                        e.target.setSelectionRange(len, len);
                                      } catch { }
                                    }
                                  }}
                                  onChange={(e) => {
                                    inlineEditValueRef.current = e.target.value;
                                    setInlineEditValue(e.target.value);
                                  }}
                                  onClick={(e) => e.stopPropagation()}
                                  onDoubleClick={(e) => e.stopPropagation()}
                                  onKeyDown={(e) => {
                                    if (e.key === "F2") {
                                      e.preventDefault();
                                      setInlineEdit((prev) =>
                                        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                                      );
                                      return;
                                    }
                                    const navAction = resolveSpreadsheetKeyAction(e, {
                                      quickEntryMode: Boolean(inlineEdit?.quickEntry),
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
                                      inlineEditRef.current = null;
                                      setInlineEdit(null);
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(navAction.dir, { wrapHorizontal: e.key === "Tab" });
                                  }}
                                  onBlur={() => {
                                    if (committedByKeyRef.current) {
                                      committedByKeyRef.current = false;
                                      return;
                                    }
                                    commitInlineSalaryEditRef.current?.(null);
                                  }}
                                  placeholder={isDelCol ? "0%" : ""}
                                  style={{
                                    ...inlineInputStyle,
                                    textAlign: isCenter ? "center" : isRight ? "right" : "left",
                                    border: "1.5px solid #0047AB",
                                    fontWeight: 600,
                                  }}
                                />
                              )
                            ) : (
                              <div
                                style={{
                                  display: "flex",
                                  alignItems: "center",
                                  gap: "6px",
                                  minWidth: 0,
                                  overflow: "hidden",
                                  justifyContent: isCenter ? "center" : isRight ? "flex-end" : "flex-start",
                                }}
                              >
                                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>
                                  {isSavingRow && isFirstCol ? (
                                    displayContent
                                  ) : isDragTarget && dragPreviewVal !== null ? (
                                    dragPreviewVal
                                  ) : (
                                    displayContent
                                  )}
                                </span>
                                {isFirstCol && isFormer && (
                                  <span
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      padding: "1px 5px",
                                      borderRadius: "4px",
                                      background: "#e2e8f0",
                                      color: "#64748b",
                                    }}
                                  >
                                    Former
                                  </span>
                                )}
                                {isFirstCol && emp.employeeUuid && activeTempAdjEmpIds.has(String(emp.employeeUuid)) && (
                                  <span
                                    onClick={(e) => {
                                      if (isReadOnly) return;
                                      e.stopPropagation();
                                      setTempAdjustmentsOpen({
                                        initialTab: "list",
                                        initialEmployeeId: emp.employeeUuid,
                                      });
                                    }}
                                    title="Active temporary salary or leave adjustment — click to view"
                                    style={{
                                      fontSize: "var(--pma-text-2xs, 10px)",
                                      fontWeight: 600,
                                      padding: "1px 5px",
                                      borderRadius: "4px",
                                      background: "#fef3c7",
                                      color: "#92400e",
                                      border: "1px solid #fcd34d",
                                      cursor: isReadOnly ? "default" : "pointer",
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    Leave / temp adj.
                                  </span>
                                )}
                                {isFirstCol && (() => {
                                  const empKeyLower = String(emp.cells?.[0] || "").trim().toLowerCase();
                                  const commInfo = employeeCommissionInfoMap.get(empKeyLower);
                                  if (!commInfo) return null;
                                  return (
                                    <span
                                      title={`${commInfo.count} active job commission agreement${commInfo.count === 1 ? "" : "s"}`}
                                      style={{
                                        fontSize: "var(--pma-text-2xs, 10px)",
                                        fontWeight: 600,
                                        padding: "1px 5px",
                                        borderRadius: "4px",
                                        background: "#eef2ff",
                                        color: "#3730a3",
                                        border: "1px solid #c7d2fe",
                                      }}
                                    >
                                      Commission
                                    </span>
                                  );
                                })()}
                                {isFirstCol && (() => {
                                  const empName = String(emp.cells?.[0] || "").trim();
                                  const empKey = buildEmployeeNoteKey(empName);
                                  const empSum = getEntitySummary(empKey);
                                  return (
                                    <PulseNoteTrigger
                                      variant="row"
                                      count={empSum?.count || 0}
                                      openNotifyCount={empSum?.openNotifyCount || 0}
                                      unreadReplyCount={empSum?.unreadReplyCount || 0}
                                      latestSnippet={empSum?.latestSnippet || ""}
                                      onClick={() =>
                                        openNotes({
                                          scopeType: "entity",
                                          entityType: "employee",
                                          entityKey: empKey,
                                          entityLabel: emp.cells?.[1] ? `${empName} (${emp.cells[1]})` : empName,
                                          drawerTitle: "Employee notes",
                                          contextMeta: { employeeName: empName, role: emp.cells?.[1] || "" },
                                        })
                                      }
                                    />
                                  );
                                })()}
                              </div>
                            )}

                            {showFillHandle && (
                              <div
                                data-pma-sum-ignore="true"
                                onClick={(e) => e.stopPropagation()}
                                onMouseDown={(e) => handleDragFillMouseDown(e, emp, rIdx, cIdx)}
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
                                title="Drag to copy value"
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
                      {!isSeniorRestricted && (
                        <td
                          style={{
                            padding: "4px",
                            textAlign: "center",
                            verticalAlign: "middle",
                          }}
                        >
                          {!emp.isSystemCommissionRow && emp.employeeUuid && !isEditing && (
                            <div style={{ display: "inline-flex", alignItems: "center", gap: "2px" }}>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setTermsModalEmp(emp);
                                }}
                                title={`Career, pay terms, and National Insurance for ${emp.cells?.[0] || "employee"}`}
                                aria-label={`Career and pay terms for ${emp.cells?.[0] || "employee"}`}
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#0047AB",
                                  cursor: "pointer",
                                  padding: "3px 5px",
                                  borderRadius: "4px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 600,
                                  lineHeight: 1,
                                }}
                              >
                                {isReadOnly ? "View terms" : "Terms"}
                              </button>
                              {!isReadOnly && (
                                <>
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                  e.stopPropagation();
                                  setTempAdjustmentsOpen({
                                    initialTab: activeTempAdjEmpIds.has(String(emp.employeeUuid)) ? "list" : "form",
                                    initialEmployeeId: emp.employeeUuid,
                                  });
                                }}
                                title={`Manage temporary adjustments or leave for ${emp.cells?.[0] || "employee"}`}
                                aria-label={`Manage temporary adjustments for ${emp.cells?.[0] || "employee"}`}
                                style={{
                                  background: activeTempAdjEmpIds.has(String(emp.employeeUuid)) ? "#fef3c7" : "none",
                                  border: "none",
                                  color: activeTempAdjEmpIds.has(String(emp.employeeUuid)) ? "#92400e" : "#64748b",
                                  cursor: "pointer",
                                  padding: "3px 5px",
                                  borderRadius: "4px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 600,
                                  lineHeight: 1,
                                }}
                              >
                                Adj.
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  setDeleteEmployeeError("");
                                  setDeleteEmployeeTarget({
                                    empKey: emp.empKey,
                                    employeeUuid: emp.employeeUuid,
                                    name: String(emp.cells?.[0] || "Employee").trim(),
                                  });
                                }}
                                title={`Remove ${emp.cells?.[0] || "employee"}`}
                                aria-label={`Remove ${emp.cells?.[0] || "employee"}`}
                                style={{
                                  background: "none",
                                  border: "none",
                                  color: "#94a3b8",
                                  cursor: "pointer",
                                  padding: "3px 5px",
                                  borderRadius: "4px",
                                  fontSize: "var(--pma-text-sm, 12px)",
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
                                </>
                              )}
                            </div>
                          )}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
        </div>
          </>
        )}
      </div>

      {/* Dividends Section (below employee list; collapsed by default if client has no dividends) */}
      {!isSeniorRestricted && outgoingsData && outgoingsData.dividends !== null && (
        <div
          id="portal-salaries-dividends-section"
          ref={dividendsSectionRef}
          style={{ marginTop: "0.75rem", width: "100%" }}
        >
          {!dividendsExpanded ? (
            <div
              style={{
                background: "#ffffff",
                border: "1px solid #e2e8f0",
                borderRadius: "8px",
                padding: "12px 16px",
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                flexWrap: "wrap",
                gap: "10px",
                boxShadow: "0 1px 2px rgba(0, 0, 0, 0.04)",
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                <h3 style={{ margin: 0, fontSize: "1.05rem", fontWeight: 700, color: "#0047AB" }}>
                  Dividends
                </h3>
                <span
                  style={{
                    fontSize: "var(--pma-text-xs, 11.5px)",
                    fontWeight: 600,
                    color: "#64748b",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "999px",
                    padding: "2px 9px",
                  }}
                >
                  {hasDividends && salariesKpis
                    ? `${formatMoney0(salariesKpis.selectedFy.dividendsTotal)} in ${fyLabels[defaultYear] || `FY${defaultYear}`}`
                    : "No dividends recorded"}
                </span>
              </div>
              <button
                type="button"
                onClick={() => setDividendsUserToggle(true)}
                style={{
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  color: "#0047AB",
                  borderRadius: "6px",
                  padding: "5px 12px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontFamily: "inherit",
                }}
              >
                <span>Show dividends</span>
                <span aria-hidden="true" style={{ fontSize: "var(--pma-text-2xs, 10px)" }}>▾</span>
              </button>
            </div>
          ) : (
            <DirectorDividendsPanel
              clientId={clientId}
              clientName={clientName}
              surface={surface}
              dividendsMeta={effectiveMatrixData?.directorDividends || null}
              employees={tempAdjustmentEmployees}
              fyLabels={fyLabels}
              selectedYear={selectedYear}
              onSelectYear={setSelectedYear}
              currencySymbol={currencySymbol}
              isReadOnly={isReadOnly}
              onRefresh={refreshAllSalaryData}
              onSchedulesChange={handleDividendSchedulesChange}
            >
            {activeDividendScheduleCount >= 2 && (
              <div
                style={{
                  marginBottom: "8px",
                  padding: "6px 10px",
                  borderRadius: "6px",
                  background: "#f8fafc",
                  border: "1px solid #cbd5e1",
                  fontSize: "var(--pma-text-sm, 12px)",
                  color: "#475569",
                }}
              >
                Compiled from active director schedules above. Edit individual director schedules above to update monthly totals.
              </div>
            )}
            <PortalOutgoingsView
              key={`${clientId || "client"}_embedded_dividends`}
              category="dividends"
              embedded={true}
              sectionTitle="Dividends"
              controlledSelectedYear={selectedYear}
              onControlledSelectYear={setSelectedYear}
              externalClearFocusTick={dividendsClearFocusTick}
              onGridActivated={() => {
                setFocusedGrid("dividends");
                setActiveCell(null);
                setCopiedCell(null);
              }}
              isGridFocused={focusedGrid === "dividends"}
              onToggleCollapse={() => {
                setDividendsUserToggle(false);
                setDividendsDeepLinkActive(false);
              }}
              clientName={clientName}
              clientId={clientId}
              data={data}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              isLoading={isLoading}
              error={error}
              onRefresh={onRefresh}
              isReadOnly={Boolean(isReadOnly || activeDividendScheduleCount >= 2)}
              user={user}
              isAdmin={isSysAdmin}
              showKpis={showKpis}
              showQuickSumBar={false}
            />
            </DirectorDividendsPanel>
          )}
        </div>
      )}

      {showQuickSumBar && (
        <PmaQuickSumBar
          scopeRef={quickSumScopeRef}
          resetKey={`${clientId || ""}_salaries_${selectedYear}_${salariesViewMode}_${monthlyMetric}_${dividendsExpanded}_${showFormer}_${deliveryFilter}_${searchTerm}_${isEditing}`}
        />
      )}

      {/* Add Employee Modal */}
      {addEmployeeOpen && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => !addingEmployee && setAddEmployeeOpen(false)}
          style={{
            position: "fixed",
            top: addEmpMobileViewport ? `${addEmpMobileViewport.offsetTop}px` : 0,
            left: 0,
            right: 0,
            bottom: addEmpMobileViewport ? "auto" : 0,
            height: addEmpMobileViewport ? `${addEmpMobileViewport.height}px` : undefined,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: addEmpMobileViewport ? "stretch" : "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: getSafeAreaOverlayPadding(addEmpMobileViewport, 8, 16),
            boxSizing: "border-box",
            overscrollBehavior: "contain",
          }}
        >
          <div
            ref={addEmpBodyRef}
            onFocusCapture={(e) => scrollFieldIntoViewOnMobile(e.target, addEmpBodyRef.current)}
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
              width: "100%",
              maxWidth: addEmpMobileViewport ? "100%" : "520px",
              height: addEmpMobileViewport ? "100%" : undefined,
              maxHeight: addEmpMobileViewport ? "100%" : "min(90vh, 100%)",
              overflowY: "auto",
              WebkitOverflowScrolling: "touch",
              overscrollBehavior: "contain",
              border: "1px solid #cbd5e1",
            }}
          >
            <div
              style={{
                padding: "14px 20px",
                background: "#0047AB",
                color: "#ffffff",
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
              }}
            >
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
                Add employee
              </h3>
              <button
                type="button"
                disabled={addingEmployee}
                onClick={() => setAddEmployeeOpen(false)}
                style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 18px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <form onSubmit={handleAddEmployeeSubmit} style={{ padding: "18px 20px" }}>
              {addEmployeeError && (
                <div style={{ marginBottom: "12px", padding: "9px 12px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  {addEmployeeError}
                </div>
              )}
              <div className="psal-add-emp-grid">
                <div className="psal-add-emp-span2">
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Name *
                  </label>
                  <input
                    type="text"
                    required
                    autoFocus
                    maxLength={150}
                    value={newEmpDraft.name}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, name: e.target.value }))}
                    placeholder="e.g. Alex Taylor"
                    style={inlineInputStyle}
                  />
                </div>
                <div className="psal-add-emp-span2">
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Role
                  </label>
                  <input
                    type="text"
                    value={newEmpDraft.role}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, role: e.target.value }))}
                    placeholder="e.g. Account Director"
                    style={inlineInputStyle}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    FTE salary ({currencySymbol})
                  </label>
                  <input
                    type="text"
                    value={newEmpDraft.fteSalary}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, fteSalary: e.target.value }))}
                    placeholder="e.g. 50000"
                    style={inlineInputStyle}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    FTE
                  </label>
                  <input
                    type="text"
                    value={newEmpDraft.fte}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, fte: e.target.value }))}
                    placeholder="e.g. 1.00"
                    style={inlineInputStyle}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Start date
                  </label>
                  <DateInput
                    outputFormat="sheet"
                    value={newEmpDraft.startDate}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, startDate: e.target.value }))}
                    style={inlineInputStyle}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    End date
                  </label>
                  <DateInput
                    outputFormat="sheet"
                    value={newEmpDraft.endDate}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, endDate: e.target.value }))}
                    style={inlineInputStyle}
                  />
                </div>
                <div>
                  <label style={{ display: "block", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                    Delivery %
                  </label>
                  <input
                    type="text"
                    value={newEmpDraft.deliveryPct}
                    onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, deliveryPct: e.target.value }))}
                    placeholder="e.g. 100%"
                    style={inlineInputStyle}
                  />
                </div>
                <div style={{ display: "flex", gap: "14px", alignItems: "center", paddingTop: "18px" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={newEmpDraft.studentLoan === "Yes"}
                      onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, studentLoan: e.target.checked ? "Yes" : "No" }))}
                    />
                    <span>Student loan</span>
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "var(--pma-text-sm, 12px)", fontWeight: 600, color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={newEmpDraft.pension === "Yes"}
                      onChange={(e) => setNewEmpDraft((prev) => ({ ...prev, pension: e.target.checked ? "Yes" : "No" }))}
                    />
                    <span>Pension</span>
                  </label>
                </div>
              </div>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "18px" }}>
                <button
                  type="button"
                  disabled={addingEmployee}
                  onClick={() => setAddEmployeeOpen(false)}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={addingEmployee}
                  style={{
                    padding: "7px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: addingEmployee ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {addingEmployee && <Spinner size={13} color="#ffffff" />}
                  <span>Add employee</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Delete Employee Confirmation Modal */}
      {deleteEmployeeTarget && (
        <div
          role="dialog"
          aria-modal="true"
          onClick={() => !deletingEmployee && setDeleteEmployeeTarget(null)}
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.55)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 9999,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 35px rgba(0, 0, 0, 0.22)",
              width: "100%",
              maxWidth: "430px",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
          >
            <div style={{ padding: "14px 18px", background: "#b91c1c", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
              <h3 style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700 }}>Remove employee</h3>
              <button
                type="button"
                disabled={deletingEmployee}
                onClick={() => setDeleteEmployeeTarget(null)}
                style={{ background: "none", border: "none", color: "#ffffff", fontSize: "var(--pma-text-xl, 17px)", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>
            <div style={{ padding: "16px 18px" }}>
              {deleteEmployeeError && (
                <div style={{ marginBottom: "10px", padding: "8px 10px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", borderRadius: "6px", fontSize: "var(--pma-text-sm, 12.5px)" }}>
                  {deleteEmployeeError}
                </div>
              )}
              <p style={{ margin: "0 0 8px", fontSize: "var(--pma-text-base, 13px)", color: "#1e293b" }}>
                Are you sure you want to remove <strong>{deleteEmployeeTarget.name}</strong> from the salaries list?
              </p>
              <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12px)", color: "#64748b" }}>
                If this person has left the company and has historical payroll figures, consider setting an end date instead so historical records remain intact.
              </p>
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "16px" }}>
                <button
                  type="button"
                  disabled={deletingEmployee}
                  onClick={() => setDeleteEmployeeTarget(null)}
                  style={{
                    padding: "7px 14px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#334155",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={deletingEmployee}
                  onClick={handleConfirmDeleteEmployee}
                  style={{
                    padding: "7px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#dc2626",
                    color: "#ffffff",
                    fontSize: "var(--pma-text-base, 13px)",
                    fontWeight: 600,
                    cursor: deletingEmployee ? "wait" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {deletingEmployee && <Spinner size={13} color="#ffffff" />}
                  <span>Remove employee</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Planned Salary Increases Modal (Live Salaries) */}
      {!isReadOnly && (
        <SalaryIncreasesModal
          isOpen={salaryIncreasesOpen}
          onClose={() => setSalaryIncreasesOpen(false)}
          selectedClient={{ clientId, clientName }}
          employees={salaryIncreaseEmployees}
          rules={salariesData?.salaryIncreaseRules || effectiveMatrixData?.salaryIncreaseRules || []}
          payrollTaxTable={salariesData?.payrollTaxTable || effectiveMatrixData?.payrollTaxTable}
          currencySymbol={currencySymbol}
          formatMoney2={formatMoney2}
          onSaved={refreshAllSalaryData}
          isSysAdmin={isSysAdmin}
          mode="live"
          surface={surface}
          hasBudget={hasBudget}
          budgetSyncMeta={effectiveMatrixData?.budgetSyncMeta || null}
        />
      )}

      {/* Career & Pay Terms / Director NI Modal */}
      {Boolean(termsModalEmp) && !isSeniorRestricted && (
        <EmployeeCareerTermsModal
          isOpen={Boolean(termsModalEmp)}
          onClose={() => setTermsModalEmp(null)}
          clientId={clientId}
          clientName={clientName}
          surface={surface}
          employee={termsModalEmp}
          initialTerms={
            effectiveMatrixData?.employeeTermsByEmployeeId?.[termsModalEmp?.employeeUuid] || EMPTY_EMPLOYEE_TERMS
          }
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasBudget={hasBudget}
          isReadOnly={isReadOnly}
          onSaved={refreshAllSalaryData}
        />
      )}

      {/* Temporary Adjustments & Statutory Leave Modal (Live Salaries) */}
      {!isReadOnly && (
        <TemporaryAdjustmentsModal
          isOpen={Boolean(tempAdjustmentsOpen)}
          onClose={() => setTempAdjustmentsOpen(null)}
          selectedClient={{ clientId, clientName }}
          employees={tempAdjustmentEmployees}
          salaryIncreaseRules={salariesData?.salaryIncreaseRules || effectiveMatrixData?.salaryIncreaseRules || []}
          payrollTaxTables={salariesData?.payrollTaxTables || effectiveMatrixData?.payrollTaxTables || null}
          currencySymbol={currencySymbol}
          isSysAdmin={isSysAdmin}
          mode="live"
          surface={surface}
          initialTab={tempAdjustmentsOpen?.initialTab || "list"}
          initialEmployeeId={tempAdjustmentsOpen?.initialEmployeeId || ""}
          onSaved={refreshAllSalaryData}
        />
      )}

      {/* One-Off Payroll Bonuses Modal (All non-Senior, non-read-only users) */}
      {canManagePayroll && (
        <OneOffBonusesModal
          isOpen={oneOffBonusesOpen}
          onClose={() => setOneOffBonusesOpen(false)}
          selectedClient={{ clientId, clientName }}
          clientId={clientId}
          months={effectiveMatrixData?.months || []}
          currencySymbol={currencySymbol}
          isSysAdmin={isSysAdmin}
          surface={surface}
          hasBudget={hasBudget}
          onSaved={refreshAllSalaryData}
        />
      )}

      {/* Click-to-inspect Payroll Cell Breakdown Popover (All non-Senior users) */}
      <SalaryCellBreakdownPopover
        isOpen={Boolean(cellBreakdown)}
        employeeAmount={cellBreakdown?.employeeAmount || null}
        employeeMeta={cellBreakdown?.employeeMeta || null}
        month={cellBreakdown?.month || null}
        currencySymbol={currencySymbol}
        canManagePayroll={canManagePayroll}
        onClose={() => setCellBreakdown(null)}
        onEditActuals={(ea) => {
          const m = cellBreakdown?.month;
          setCellBreakdown(null);
          if (m && canManagePayroll) setActualsConfig({ month: m, focusEmployee: ea });
        }}
        onEditForecast={(ea) => {
          const m = cellBreakdown?.month;
          setCellBreakdown(null);
          if (m && canManagePayroll) setForecastConfig({ month: m, employee: ea });
        }}
        onResetForecastOverride={(ea) => handleResetForecastOverrideFromPopover(ea, cellBreakdown?.month)}
      />

      {/* Month Summary Popover + Payroll Actuals / Forecast Override / Copy Month Modals */}
      <SalariesPayrollModals
        clientId={clientId}
        clientName={clientName}
        salariesData={effectiveMatrixData}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        isSysAdmin={isSysAdmin}
        surface={surface}
        canManagePayroll={canManagePayroll}
        actualsConfig={canManagePayroll ? actualsConfig : null}
        forecastConfig={canManagePayroll ? forecastConfig : null}
        copyMonthOpen={Boolean(canManagePayroll && copyMonthOpen)}
        monthSummaryConfig={monthSummaryConfig}
        onCloseActuals={() => setActualsConfig(null)}
        onCloseForecast={() => setForecastConfig(null)}
        onCloseCopyMonth={() => setCopyMonthOpen(false)}
        onCloseMonthSummary={() => setMonthSummaryConfig(null)}
        onOpenActualsFromSummary={(m) => {
          if (!canManagePayroll) return;
          setMonthSummaryConfig(null);
          setActualsConfig({ month: m, focusEmployee: null });
        }}
        onOpenCopyMonthFromSummary={() => {
          if (!canManagePayroll) return;
          setMonthSummaryConfig(null);
          setCopyMonthOpen(true);
        }}
        onOpenTempAdjustments={(opts) => {
          if (!canManagePayroll) return;
          setMonthSummaryConfig(null);
          setTempAdjustmentsOpen({
            initialTab: opts?.initialTab || "list",
            initialEmployeeId: opts?.initialEmployeeId || "",
          });
        }}
        onOpenOneOffBonuses={() => {
          if (!canManagePayroll) return;
          setMonthSummaryConfig(null);
          setOneOffBonusesOpen(true);
        }}
        onSaved={refreshAllSalaryData}
      />

      {/* Mobile Filters Bottom Drawer */}
      <PortalMobileDrawer
        isOpen={mobileFiltersOpen}
          onClose={() => setMobileFiltersOpen(false)}
          title="Filter employees"
          footer={
            <>
              <button
                type="button"
                onClick={() => {
                  setDeliveryFilter("all");
                  setShowFormer(false);
                }}
                style={{
                  background: "transparent",
                  border: "1px solid #cbd5e1",
                  color: "#475569",
                  borderRadius: "7px",
                  padding: "7px 14px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Reset filters
              </button>
              <button
                type="button"
                onClick={() => setMobileFiltersOpen(false)}
                style={{
                  background: "#0047AB",
                  border: "none",
                  color: "#ffffff",
                  borderRadius: "7px",
                  padding: "7px 18px",
                  fontSize: "var(--pma-text-base, 13px)",
                  fontWeight: 700,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Done
              </button>
            </>
          }
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <label htmlFor="portal-salaries-mobile-delivery" style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
              Staff allocation
            </label>
            <select
              id="portal-salaries-mobile-delivery"
              value={deliveryFilter}
              onChange={(e) => setDeliveryFilter(e.target.value)}
              style={{
                padding: "9px 12px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                background: "#f8fafc",
                color: "#0f172a",
                fontFamily: "inherit",
                width: "100%",
              }}
            >
              <option value="all">All staff</option>
              <option value="delivery">Delivery (&gt;0%)</option>
              <option value="nonDelivery">Non-delivery (0%)</option>
              {showCommissionFilterOption && <option value="commission">With commission</option>}
            </select>
          </div>

          <label
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "8px",
              fontSize: "var(--pma-text-base, 13.5px)",
              fontWeight: 600,
              color: showFormer ? "#0047AB" : "#334155",
              cursor: "pointer",
              userSelect: "none",
              padding: "10px 12px",
              borderRadius: "8px",
              background: showFormer ? "rgba(0, 71, 171, 0.06)" : "#f8fafc",
              border: `1px solid ${showFormer ? "rgba(0, 71, 171, 0.25)" : "#e2e8f0"}`,
              whiteSpace: "nowrap",
              width: "fit-content",
            }}
          >
            <input
              type="checkbox"
              checked={showFormer}
              onChange={(e) => setShowFormer(e.target.checked)}
              style={{ cursor: "pointer", accentColor: "#0047AB", width: "15px", height: "15px", margin: 0, flexShrink: 0 }}
            />
            <span>Show former employees</span>
            {formerCount > 0 && (
              <span
                style={{
                  fontSize: "var(--pma-text-xs, 11px)",
                  fontWeight: 700,
                  background: showFormer ? "#0047AB" : "#94a3b8",
                  color: "#ffffff",
                  borderRadius: "10px",
                  padding: "1px 6px",
                }}
              >
                {formerCount}
              </span>
            )}
          </label>
        </PortalMobileDrawer>

      {/* Mobile Manage Payroll Bottom Drawer */}
      {!isReadOnly && (
        <PortalMobileDrawer
          isOpen={mobileManageOpen}
          onClose={() => setMobileManageOpen(false)}
          title="Manage payroll"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                setAddEmployeeError("");
                setAddEmployeeOpen(true);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #0047AB",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 700,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Add employee</span>
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                setSalaryIncreasesOpen(true);
              }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Salary increases</span>
              {activeSalaryIncreaseRuleCount > 0 && (
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, background: "#eef2ff", color: "#3730a3", borderRadius: "999px", padding: "1px 7px" }}>
                  {activeSalaryIncreaseRuleCount}
                </span>
              )}
            </button>

            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: "" });
              }}
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Temporary adjustments</span>
              {activeTempAdjustmentCount > 0 && (
                <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, background: "#fef3c7", color: "#92400e", borderRadius: "999px", padding: "1px 7px" }}>
                  {activeTempAdjustmentCount}
                </span>
              )}
            </button>

            {canManagePayroll && (
              <button
                type="button"
                onClick={() => {
                  setMobileManageOpen(false);
                  setOneOffBonusesOpen(true);
                }}
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  padding: "11px 14px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#0f172a",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                <span>Bonuses</span>
                {activeOneOffBonusCount > 0 && (
                  <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 700, background: "#ccfbf1", color: "#115e59", borderRadius: "999px", padding: "1px 7px" }}>
                    {activeOneOffBonusCount}
                  </span>
                )}
              </button>
            )}

            {salariesViewMode === "monthly" && canManagePayroll && Array.isArray(effectiveMatrixData?.months) && effectiveMatrixData.months.length > 0 && (
              <>
                <div style={{ height: "1px", background: "#e2e8f0", margin: "4px 0" }} />
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    const allM = effectiveMatrixData.months;
                    const fyIdx = Math.max(0, selectedYear - 1);
                    const fySlice = allM.slice(fyIdx * 12, fyIdx * 12 + 12);
                    const preferred = [...fySlice].reverse().find((m) => m.isActualMonth) || fySlice[0] || allM[0];
                    if (preferred) setActualsConfig({ month: preferred, focusEmployee: null });
                  }}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "11px 14px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  <span>Edit actuals</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setMobileManageOpen(false);
                    setCopyMonthOpen(true);
                  }}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    padding: "11px 14px",
                    borderRadius: "8px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#0f172a",
                    fontSize: "var(--pma-text-base, 13.5px)",
                    fontWeight: 600,
                    cursor: "pointer",
                    fontFamily: "inherit",
                  }}
                >
                  <span>Copy month</span>
                </button>
              </>
            )}
          </div>
        </PortalMobileDrawer>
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
        .psal-add-emp-grid {
          display: grid;
          grid-template-columns: repeat(2, minmax(0, 1fr));
          gap: 12px;
        }
        .psal-add-emp-span2 {
          grid-column: span 2;
        }
        .portal-table-scroll-hint {
          display: none;
        }
        .portal-salaries-mobile-btns {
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
          .is-portal-salaries .portal-salaries-desktop-filter,
          .is-portal-salaries .portal-salaries-actions {
            display: none !important;
          }
          .is-portal-salaries .portal-salaries-mobile-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }
          .is-portal-salaries .portal-salaries-toolbar {
            padding: 0 !important;
            border: none !important;
            box-shadow: none !important;
            background: transparent !important;
          }
          .is-portal-salaries .portal-salaries-filters {
            width: 100%;
            flex: 1 1 100% !important;
            gap: 8px !important;
          }
          .is-portal-salaries .portal-salaries-mode-switcher {
            width: 100%;
            display: flex !important;
          }
          .is-portal-salaries .portal-salaries-mode-switcher button {
            flex: 1 1 0%;
            padding: 6px 6px !important;
            font-size: 11.5px !important;
            text-align: center;
          }
          .is-portal-salaries .portal-salaries-filters > :global(div:has(> input)) {
            flex: 1 1 0% !important;
            min-width: 0 !important;
            max-width: none !important;
          }
        }
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
        }
        @media (max-width: 640px) {
          .psal-add-emp-grid {
            grid-template-columns: minmax(0, 1fr);
          }
          .psal-add-emp-span2 {
            grid-column: span 1;
          }
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .portal-salaries-toolbar :global(input:not([type="checkbox"])) {
            max-width: 100% !important;
            width: 100% !important;
          }
          .portal-salaries-actions {
            margin-left: 0 !important;
          }
        }
      `}</style>
    </div>
  );
}

const inlineInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "4px 6px",
  borderRadius: "4px",
  border: "1px solid #94a3b8",
  fontSize: "var(--pma-text-xs, 11.5px)",
  background: "#ffffff",
  color: "#0f172a",
  fontFamily: "inherit",
};
