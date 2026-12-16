import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import DateInput from "./DateInput";
import DeferredSearchInput from "./DeferredSearchInput";
import Skeleton, { PmaSalariesSkeleton } from "./Skeleton";
import CellNoteIndicator from "./CellNoteIndicator";
import EditClientSelector from "./EditClientSelector";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import PmaClientNoteBadge from "./PmaClientNoteBadge";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { SalaryIncreasesModal } from "./budget/BudgetSalaryModals";
import OneOffBonusesModal from "./salaries/OneOffBonusesModal";
import TemporaryAdjustmentsModal from "./salaries/TemporaryAdjustmentsModal";
import {
  aggregateSelectedMonths,
  computeDividendsSelectedTotals,
  formatPeriodLabel,
  groupMonthsByFy,
  normalizeSelectedMonthIndices,
} from "../utils/salariesPeriodUtils";
import {
  handleAlwaysRenderedGridKeyDown,
  resolveSpreadsheetKeyAction,
  resolveReadyCellKeyAction,
  findNextGridCoordinate,
  scrollGridCellIntoView,
} from "../utils/spreadsheetNav";

export const parseSheetDate = (dStr) => {
  if (!dStr) return null;
  if (dStr instanceof Date) return isNaN(dStr.getTime()) ? null : dStr;
  const s = String(dStr).trim();
  const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };

  // 0. Serial number (Google Sheets date integer)
  if (/^\d{5}$/.test(s)) {
    const serial = parseInt(s, 10);
    return new Date((serial - 25569) * 86400 * 1000);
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
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      return new Date(yr, mIdx, parseInt(m[1], 10));
    }
  }

  // 3. Mon-YY or Mon YYYY
  const myMatch = s.match(/^([A-Za-z]+)[-/\s](\d{2,4})$/);
  if (myMatch) {
    const mIdx = months[myMatch[1].toLowerCase().slice(0, 3)];
    if (mIdx !== undefined) {
      let yr = parseInt(myMatch[2], 10);
      if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
      return new Date(yr, mIdx, 1);
    }
  }

  // 4. DD/MM/YYYY
  const slashMatch = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{2,4})$/);
  if (slashMatch) {
    let yr = parseInt(slashMatch[3], 10);
    if (yr < 100) yr += (yr <= 69 ? 2000 : 1900);
    return new Date(yr, parseInt(slashMatch[2], 10) - 1, parseInt(slashMatch[1], 10));
  }

  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
};

const sheetDateToIso = (dStr) => {
  const d = parseSheetDate(dStr);
  if (!d) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
};

const isoToSheetDate = (isoStr) => {
  if (!isoStr) return "";
  const d = parseSheetDate(isoStr);
  if (!d) return isoStr;
  const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  return `${d.getDate()}-${months[d.getMonth()]}-${d.getFullYear()}`;
};

const formatCurrency = (val) => {
  if (val === null || val === undefined || val === "") return "£0.00";
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-") return "£0.00";
  if (s.startsWith("£") || s.startsWith("$") || s.startsWith("€")) return s;
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return "£" + num.toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
};

const parseNum = (val) => {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return isNaN(val) ? 0 : val;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-") return 0;
  const isNeg = (s.startsWith("(") && s.endsWith(")")) || s.startsWith("-");
  const cleaned = s.replace(/[£$€,\s()]/g, "");
  const num = parseFloat(cleaned);
  if (isNaN(num)) return 0;
  return isNeg ? -Math.abs(num) : num;
};

const formatSignedCurrency = (num, sym = "£") => {
  const n = Number(num);
  if (!Number.isFinite(n)) return `${sym}0.00`;
  const rounded = Math.sign(n) * (Math.round(Math.abs(n) * 100 + 1e-7) / 100);
  if (rounded === 0) return `${sym}0.00`;
  const sign = rounded < 0 ? "-" : "";
  return `${sign}${sym}${Math.abs(rounded).toLocaleString("en-GB", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
};

const detectMonthCurrencySymbol = (month) => {
  const candidates = [month?.summary?.totalLeavingBankPayroll, ...(month?.colTotals?.all || [])];
  for (const v of candidates) {
    const s = String(v || "").trim();
    if (!s) continue;
    if (s.includes("$")) return "$";
    if (s.includes("€")) return "€";
    if (s.includes("£")) return "£";
  }
  return "£";
};

const detectDividendCurrencySymbol = (dividends) => {
  for (const fy of dividends?.fyConfigs || []) {
    const candidates = [
      fy?.row118?.total,
      ...(fy?.row118?.months || []).map((m) => m?.value),
      fy?.row119?.total,
    ];
    for (const v of candidates) {
      const s = String(v || "").trim();
      if (s.includes("$")) return "$";
      if (s.includes("€")) return "€";
      if (s.includes("£")) return "£";
    }
  }
  return "£";
};

const formatDividendWholeCurrency = (val, sym = "£") => {
  if (typeof val === "string" && val.trim().startsWith("=")) {
    return val.trim();
  }
  const num = parseNum(val);
  const rounded = Math.round(num);
  if (rounded < 0) {
    return `-${sym}${Math.abs(rounded).toLocaleString("en-GB")}`;
  }
  return `${sym}${rounded.toLocaleString("en-GB")}`;
};

const parseDeliveryFraction = (val) => {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") {
    if (isNaN(val)) return 0;
    return Math.max(0, Math.min(1, val > 1 ? val / 100 : val));
  }
  const s = String(val).trim();
  if (!s) return 0;
  const num = parseNum(s.replace(/%/g, ""));
  if (s.includes("%") || num > 1) {
    return Math.max(0, Math.min(1, num / 100));
  }
  return Math.max(0, Math.min(1, num));
};

const getEmpKey = (emp, idx = 0) =>
  emp?.employeeUuid || (emp?.sheetRow ? `row_${emp.sheetRow}` : `idx_${emp?.employeeIndex ?? emp?.index ?? idx}`);

const getDivMonthKey = (m, idx = 0) =>
  m?.isoMonth || m?.colLetter || String(idx);

const applyOptimisticDividendUpdate = (prevData, { sheetRow = 118, monthlyAmounts = null, deliveryPct = undefined } = {}) => {
  if (!prevData?.dividends?.fyConfigs) return prevData;
  const sym = detectDividendCurrencySymbol(prevData.dividends);
  const nextFyConfigs = prevData.dividends.fyConfigs.map((fy) => {
    const prev118 = fy.row118 || { months: [], deliveryPct: "0%", total: `${sym}0` };
    const prev119 = fy.row119 || { months: [], deliveryPct: "", total: "", hasData: false };
    const matchMonthVal = (m, idx) => {
      if (!monthlyAmounts) return undefined;
      const mk = getDivMonthKey(m, idx);
      if (Object.prototype.hasOwnProperty.call(monthlyAmounts, mk)) return monthlyAmounts[mk];
      if (m?.colLetter && Object.prototype.hasOwnProperty.call(monthlyAmounts, m.colLetter)) return monthlyAmounts[m.colLetter];
      return undefined;
    };
    const next118Months = (prev118.months || []).map((m, idx) => {
      const nextVal = sheetRow === 118 ? matchMonthVal(m, idx) : undefined;
      return nextVal !== undefined
        ? { ...m, value: formatDividendWholeCurrency(nextVal, sym) }
        : m;
    });
    const next119Months = (prev119.months || []).map((m, idx) => {
      const nextVal = sheetRow === 119 ? matchMonthVal(m, idx) : undefined;
      return nextVal !== undefined
        ? { ...m, value: formatDividendWholeCurrency(nextVal, sym) }
        : m;
    });
    const next118Pct = deliveryPct !== undefined && deliveryPct !== null ? String(deliveryPct) : prev118.deliveryPct;
    const sum118 = next118Months.reduce((acc, m) => acc + parseNum(m?.value), 0);
    const sum119 = next119Months.reduce((acc, m) => acc + parseNum(m?.value), 0);
    const next119HasData = Boolean(
      prev119.hasData || (sheetRow === 119 && monthlyAmounts && Object.keys(monthlyAmounts).length > 0)
    );
    const frac118 = parseDeliveryFraction(next118Pct);
    const frac119 = parseDeliveryFraction(prev119.deliveryPct || next118Pct);

    const monthCount = Math.max(next118Months.length, fy.totalsDelivery?.months?.length || 0);
    const nextDelMonths = [];
    const nextNonDelMonths = [];
    let delTotal = 0;
    let nonDelTotal = 0;
    for (let i = 0; i < monthCount; i += 1) {
      const v118 = parseNum(next118Months[i]?.value);
      const v119 = next119HasData ? parseNum(next119Months[i]?.value) : 0;
      const dVal = v118 * frac118 + v119 * frac119;
      const ndVal = v118 * (1 - frac118) + v119 * (1 - frac119);
      delTotal += dVal;
      nonDelTotal += ndVal;
      const baseDel = fy.totalsDelivery?.months?.[i] || { colLetter: next118Months[i]?.colLetter, label: next118Months[i]?.label, isoMonth: next118Months[i]?.isoMonth || null };
      const baseNonDel = fy.totalsNonDelivery?.months?.[i] || { colLetter: next118Months[i]?.colLetter, label: next118Months[i]?.label, isoMonth: next118Months[i]?.isoMonth || null };
      nextDelMonths.push({ ...baseDel, value: formatDividendWholeCurrency(dVal, sym) });
      nextNonDelMonths.push({ ...baseNonDel, value: formatDividendWholeCurrency(ndVal, sym) });
    }

    return {
      ...fy,
      row118: {
        ...prev118,
        deliveryPct: next118Pct,
        months: next118Months,
        total: formatDividendWholeCurrency(sum118, sym),
      },
      row119: {
        ...prev119,
        months: next119Months,
        hasData: next119HasData,
        total: next119HasData ? formatDividendWholeCurrency(sum119, sym) : prev119.total,
      },
      totalsDelivery: {
        ...(fy.totalsDelivery || {}),
        months: nextDelMonths,
        total: formatDividendWholeCurrency(delTotal, sym),
      },
      totalsNonDelivery: {
        ...(fy.totalsNonDelivery || {}),
        months: nextNonDelMonths,
        total: formatDividendWholeCurrency(nonDelTotal, sym),
      },
    };
  });
  return {
    ...prevData,
    dividends: {
      ...prevData.dividends,
      fyConfigs: nextFyConfigs,
    },
  };
};

const hasMonthAmounts = (ea) => {
  if (!ea.name || !ea.name.trim()) return false;
  if (ea.isForecastOverride) return true;
  return (
    parseNum(ea.salary) !== 0 ||
    parseNum(ea.eeNic) !== 0 ||
    parseNum(ea.erNic) !== 0 ||
    parseNum(ea.studentLoan) !== 0 ||
    parseNum(ea.eePension) !== 0 ||
    parseNum(ea.erPension) !== 0 ||
    parseNum(ea.paye) !== 0
  );
};

const ACTUAL_FIELD_LABELS = ["Salary", "Ee NICs", "Er NICs", "Stud. loan", "Ee pens.", "Er pens.", "PAYE"];

const formatEditableAmount = (rawVal) => {
  const n = parseNum(rawVal);
  const rounded = Math.round(n * 100) / 100;
  return rounded === 0 ? "0" : rounded.toFixed(2);
};

const parseActualInput = (rawStr) => {
  if (rawStr === null || rawStr === undefined) return { ok: true, value: 0 };
  const s = String(rawStr).trim();
  if (!s) return { ok: true, value: 0 };
  if (/^\s*=/.test(s)) return { ok: false, error: "Formulas are not allowed" };
  const isParenNeg = s.startsWith("(") && s.endsWith(")");
  let cleaned = s.replace(/[£$€,\s()]/g, "").trim();
  if (isParenNeg && cleaned && !cleaned.startsWith("-")) {
    cleaned = `-${cleaned}`;
  }
  if (!/^-?\d+(?:\.\d+)?$/.test(cleaned)) {
    return { ok: false, error: "Enter a valid number" };
  }
  const n = Number(cleaned);
  if (!Number.isFinite(n) || Math.abs(n) > 10_000_000) {
    return { ok: false, error: "Enter a valid number" };
  }
  const rounded = Math.round(n * 100) / 100;
  return { ok: true, value: rounded === 0 ? 0 : rounded };
};

const getCurrentCalendarYm = () => {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;
};

export default function SalariesView({
  allOutgoingsClients = [],
  styles = {},
  managedClient,
  onClearManagedClient,
  initialClient,
  onSelectClient,
}) {
  const { user } = useAuth();
  const isAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin" || user?.role === "ClientManager"));
  const isSysAdmin = Boolean(!user?.isReadOnly && (user?.isAdmin || user?.role === "Admin"));
  const canEditDividends = Boolean(!user?.isReadOnly && isAdmin);
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  // Client Selection State (synchronous initial selection from managedClient or initialClient to eliminate flash)
  const [selectedClient, setSelectedClient] = useState(() => {
    if (managedClient) {
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
    }
    if (initialClient) {
      return (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === (typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase())
      ) || (typeof initialClient === "object" ? initialClient : null);
    }
    return null;
  });
  const [clientSearch, setClientSearch] = useState("");

  // Salaries & Dividends Data (instant initialization from memory cache if preloaded)
  const [salariesData, setSalariesData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const targetKey = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (targetKey) {
      const cached = getCachedClientData(targetKey, "salaries");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState("");

  // Month & FY View Controls
  const [selectedMonthIndices, setSelectedMonthIndices] = useState(() => [salariesData?.defaultMonthIndex ?? 0]);
  const [selectedFyIdx, setSelectedFyIdx] = useState(() => salariesData?.dividends?.defaultFyIndex ?? 0);
  const [periodPickerOpen, setPeriodPickerOpen] = useState(false);
  const [periodPickerMode, setPeriodPickerMode] = useState("single"); // "single" | "multi"
  const [pickerDraftEmpty, setPickerDraftEmpty] = useState(false);
  const [lastClickedMonthIdx, setLastClickedMonthIdx] = useState(null);
  const [expandedEmpKeys, setExpandedEmpKeys] = useState(() => new Set());
  const periodPickerRef = useRef(null);
  const [employeeSearch, setEmployeeSearch] = useState("");
  const [employeeTab, setEmployeeTab] = useState("all"); // "all" | "current" | "former"
  const [employeeSort, setEmployeeSort] = useState({ key: "name", dir: "asc" });
  const [hoveredRowIndex, setHoveredRowIndex] = useState(null);
  const [salaryIncreasesOpen, setSalaryIncreasesOpen] = useState(false);
  const [oneOffBonusesOpen, setOneOffBonusesOpen] = useState(null); // null | { initialTab, initialMonthKey }
  const [tempAdjustmentsOpen, setTempAdjustmentsOpen] = useState(null); // null | { initialTab, initialEmployeeId }

  // Modals / Edit States
  const [editingEmployee, setEditingEmployee] = useState(null); // { sheetRow, employeeData }
  const [editingForecastSalary, setEditingForecastSalary] = useState(null); // { employee, monthIndex, monthLabel, isoMonth, salaryInput, applyScope, endMonthIndex }
  const [savingForecast, setSavingForecast] = useState(false);
  const [editingActuals, setEditingActuals] = useState(null);
  const [savingActuals, setSavingActuals] = useState(false);
  const [actualsError, setActualsError] = useState("");
  const [copyMonthModal, setCopyMonthModal] = useState(null); // { sourceMonthKey, targetMonthKey, clearTargetOnlyEmployees, jumpToTarget }
  const [copyingMonth, setCopyingMonth] = useState(false);
  const [copyMonthError, setCopyMonthError] = useState("");
  const editingEmployeeBaselineRef = useRef("");
  const forecastBaselineRef = useRef("");
  const copyMonthBaselineRef = useRef("");
  const serializeEmployeeModalDraft = (e) =>
    JSON.stringify({
      name: e?.name || "",
      role: e?.role || "",
      fteSalary: e?.fteSalary || "",
      fte: e?.fte || "",
      startDate: e?.startDate || "",
      endDate: e?.endDate || "",
      deliveryPct: e?.deliveryPct || "",
      studentLoan: e?.studentLoan || "No",
      pension: e?.pension || "Yes",
      note: e?.notes?.name || "",
    });
  const [hoveredActualCell, setHoveredActualCell] = useState(null); // { rowKey, fieldIdx }
  const [resettingRow, setResettingRow] = useState(null);
  const [hoveredSalaryCell, setHoveredSalaryCell] = useState(null);
  const actualsInputRefs = useRef({});
  const actualsRowRefs = useRef({});
  const [editingDividendMonth, setEditingDividendMonth] = useState(null); // { sheetRow, colLetter, label, value }
  const [activeDivCell, setActiveDivCell] = useState(null); // { sheetRow, colIdx }
  const [inlineDivEdit, setInlineDivEdit] = useState(null); // { rowIdx, colIdx, sheetRow, monthKey, colLetter, label, editValue, origValue, quickEntry, selectAllOnOpen, caretAtEnd }
  const divCommittedByKeyRef = useRef(false);
  const [editingDividendPct, setEditingDividendPct] = useState(false);
  const [savingDividendPct, setSavingDividendPct] = useState(false);
  const [dividendPctInput, setDividendPctInput] = useState(() => salariesData?.dividends?.fyConfigs?.[salariesData?.dividends?.defaultFyIndex ?? 0]?.row118?.deliveryPct || "0%");
  const [hoveredDividendCell, setHoveredDividendCell] = useState(null); // { sheetRow, colIdx }
  const [zeroingRow, setZeroingRow] = useState(null);
  const [psReleaseInput, setPsReleaseInput] = useState("");
  const [savingPsRelease, setSavingPsRelease] = useState(false);
  const [psReleaseError, setPsReleaseError] = useState("");
  const [psReleaseSuccess, setPsReleaseSuccess] = useState("");
  const [psReleaseEditorOpenYm, setPsReleaseEditorOpenYm] = useState("");
  const [eaEditorOpenYm, setEaEditorOpenYm] = useState("");
  const [eaInputVal, setEaInputVal] = useState("");
  const [savingEaActual, setSavingEaActual] = useState(false);
  const [eaError, setEaError] = useState("");
  const [eaSuccess, setEaSuccess] = useState("");
  const [statRecovEditorOpenYm, setStatRecovEditorOpenYm] = useState("");
  const [statRecovInputVal, setStatRecovInputVal] = useState("");
  const [savingStatRecovActual, setSavingStatRecovActual] = useState(false);
  const [statRecovError, setStatRecovError] = useState("");
  const [statRecovSuccess, setStatRecovSuccess] = useState("");
  const [dividendDragState, setDividendDragState] = useState(null); // { sheetRow, startIdx, currentIdx, sourceValue, colLetters }
  const [dividendSaveStatus, setDividendSaveStatus] = useState("idle"); // "idle" | "saving" | "saved" | "error"
  const [dividendSaveError, setDividendSaveError] = useState("");
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [pendingDividendCells, setPendingDividendCells] = useState(() => new Set());
  const [recentlySavedDividendCells, setRecentlySavedDividendCells] = useState(() => new Set());
  const dividendDragRef = useRef(null);
  const suppressDividendClickRef = useRef(false);
  const saveDividendsBatchRef = useRef(null);
  const dividendRowRefs = useRef({});
  const salariesDataRef = useRef(salariesData);
  const selectedClientKeyRef = useRef(getClientId(selectedClient));
  const fetchSalariesSeqRef = useRef(0);
  const dividendSaveSeqRef = useRef(0);
  const activeDividendSavesRef = useRef(0);
  const dividendSaveChainRef = useRef(Promise.resolve());
  const pendingDividendCountByKeyRef = useRef(new Map());
  const lastFailedDividendActionRef = useRef(null);
  const dividendSavedTimerRef = useRef(null);
  const recentlySavedTimerRef = useRef(null);

  useEffect(() => {
    salariesDataRef.current = salariesData;
  }, [salariesData]);

  const selectedClientKey = getClientId(selectedClient);
  useEffect(() => {
    selectedClientKeyRef.current = selectedClientKey;
    activeDividendSavesRef.current = 0;
    pendingDividendCountByKeyRef.current.clear();
    lastFailedDividendActionRef.current = null;
    if (dividendSavedTimerRef.current) {
      clearTimeout(dividendSavedTimerRef.current);
      dividendSavedTimerRef.current = null;
    }
    if (recentlySavedTimerRef.current) {
      clearTimeout(recentlySavedTimerRef.current);
      recentlySavedTimerRef.current = null;
    }
    setDividendSaveStatus("idle");
    setDividendSaveError("");
    setPendingDividendCells(new Set());
    setRecentlySavedDividendCells(new Set());
    setEditingActuals(null);
    setSavingActuals(false);
    setActualsError("");
    setPeriodPickerOpen(false);
    setPeriodPickerMode("single");
    setPickerDraftEmpty(false);
    setLastClickedMonthIdx(null);
    setExpandedEmpKeys(new Set());
    setEaEditorOpenYm("");
    setEaInputVal("");
    setEaError("");
    setEaSuccess("");
    setTempAdjustmentsOpen(null);
    setStatRecovEditorOpenYm("");
    setStatRecovInputVal("");
    setStatRecovError("");
    setStatRecovSuccess("");
    setActiveDivCell(null);
    setInlineDivEdit(null);
  }, [selectedClientKey]);

  useEffect(() => {
    setActiveDivCell(null);
    setInlineDivEdit(null);
  }, [selectedFyIdx]);

  const isActualsModalOpen = Boolean(editingActuals);
  const actualsFocusTarget = editingActuals?.focusTarget || null;
  const hasFormulaOverridePrompt = Boolean(formulaOverridePrompt);

  useEffect(() => {
    if (!actualsFocusTarget) return;
    const { rowKey, fieldIdx } = actualsFocusTarget;
    const t = setTimeout(() => {
      const rowEl = actualsRowRefs.current?.[rowKey];
      if (rowEl && typeof rowEl.scrollIntoView === "function") {
        rowEl.scrollIntoView({ block: "nearest" });
      }
      const inputEl = actualsInputRefs.current?.[`${rowKey}:${fieldIdx ?? 0}`];
      if (inputEl && typeof inputEl.focus === "function") {
        inputEl.focus();
        if (typeof inputEl.select === "function") inputEl.select();
      }
    }, 30);
    return () => clearTimeout(t);
  }, [actualsFocusTarget]);

  useModalEscape(
    Boolean(periodPickerOpen),
    () => {
      setPeriodPickerOpen(false);
      setPickerDraftEmpty(false);
    },
    { priority: MODAL_ESCAPE_PRIORITY.POPOVER }
  );
  useModalEscape(Boolean(editingEmployee), () => setEditingEmployee(null), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: Boolean(
      editingEmployee &&
        editingEmployeeBaselineRef.current &&
        serializeEmployeeModalDraft(editingEmployee) !== editingEmployeeBaselineRef.current
    ),
  });
  useModalEscape(Boolean(editingForecastSalary), () => setEditingForecastSalary(null), {
    isSaving: Boolean(savingForecast),
    hasUnsavedChanges: Boolean(
      editingForecastSalary &&
        forecastBaselineRef.current &&
        JSON.stringify({
          salaryInput: editingForecastSalary.salaryInput,
          applyScope: editingForecastSalary.applyScope,
          endMonthIndex: editingForecastSalary.endMonthIndex,
        }) !== forecastBaselineRef.current
    ),
  });
  useModalEscape(isActualsModalOpen, () => setEditingActuals(null), {
    isSaving: Boolean(savingActuals),
    hasUnsavedChanges: Boolean(
      editingActuals?.rows?.some((r) => r.isDirty || r.wasAdded || r.isCleared)
    ),
  });
  useModalEscape(Boolean(editingDividendMonth), () => setEditingDividendMonth(null), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: () => {
      const el = typeof document !== "undefined" ? document.getElementById("editDividendInput") : null;
      return Boolean(el && String(el.value ?? "") !== String(editingDividendMonth?.value ?? ""));
    },
  });
  useModalEscape(Boolean(copyMonthModal), () => setCopyMonthModal(null), {
    isSaving: Boolean(copyingMonth),
    hasUnsavedChanges: Boolean(
      copyMonthModal &&
        copyMonthBaselineRef.current &&
        JSON.stringify({
          sourceMonthKey: copyMonthModal.sourceMonthKey,
          targetMonthKey: copyMonthModal.targetMonthKey,
          clearTargetOnlyEmployees: Boolean(copyMonthModal.clearTargetOnlyEmployees),
          jumpToTarget: Boolean(copyMonthModal.jumpToTarget),
        }) !== copyMonthBaselineRef.current
    ),
  });

  useEffect(() => {
    if (!periodPickerOpen) return undefined;
    const handlePointerDown = (e) => {
      if (periodPickerRef.current && !periodPickerRef.current.contains(e.target)) {
        setPeriodPickerOpen(false);
        setPickerDraftEmpty(false);
      }
    };
    window.addEventListener("mousedown", handlePointerDown);
    return () => {
      window.removeEventListener("mousedown", handlePointerDown);
    };
  }, [periodPickerOpen]);

  useEffect(() => {
    return () => {
      if (dividendSavedTimerRef.current) clearTimeout(dividendSavedTimerRef.current);
      if (recentlySavedTimerRef.current) clearTimeout(recentlySavedTimerRef.current);
    };
  }, []);

  // Resolve active client from managedClient or initialClient
  useEffect(() => {
    if (managedClient) {
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setSalariesData(null);
          setLoading(true);
        }
        return match;
      });
      return;
    }
    if (initialClient) {
      const clientNameStr = typeof initialClient === "string" ? initialClient : initialClient?.clientName;
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === clientNameStr?.toLowerCase()
      ) || (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient((prev) => {
          if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
            setSalariesData(null);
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
      setSalariesData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_salaries_client");
      }
    }
  };

  // Fetch Salaries Data with in-memory caching
  const fetchSalaries = useCallback(async (client, bypassCache = false, silent = false) => {
    const cleanId = getClientId(client);
    if (!client || !cleanId) return;
    const reqSeq = ++fetchSalariesSeqRef.current;

    const cached = !bypassCache ? getCachedClientData(cleanId, "salaries") : null;
    if (cached?.data) {
      salariesDataRef.current = cached.data;
      setSalariesData(cached.data);
      setSelectedMonthIndices([cached.data.defaultMonthIndex ?? 0]);
      setSelectedFyIdx(cached.data.dividends?.defaultFyIndex ?? 0);
      setPeriodPickerOpen(false);
      setExpandedEmpKeys(new Set());
      setDividendPctInput(cached.data.dividends?.fyConfigs?.[cached.data.dividends?.defaultFyIndex ?? 0]?.row118?.deliveryPct || "0%");
      setLoading(false);
      if (!cached.isStale) return;
    } else if (!silent) {
      setLoading(true);
    }

    if (!bypassCache && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`salaries_${cleanId}`);
      if (inFlight) {
        try {
          await inFlight;
          if (reqSeq !== fetchSalariesSeqRef.current) return;
          const fresh = getCachedClientData(cleanId, "salaries");
          if (fresh?.data) {
            salariesDataRef.current = fresh.data;
            setSalariesData(fresh.data);
            setSelectedMonthIndices([fresh.data.defaultMonthIndex ?? 0]);
            setSelectedFyIdx(fresh.data.dividends?.defaultFyIndex ?? 0);
            setPeriodPickerOpen(false);
            setExpandedEmpKeys(new Set());
            setDividendPctInput(fresh.data.dividends?.fyConfigs?.[fresh.data.dividends?.defaultFyIndex ?? 0]?.row118?.deliveryPct || "0%");
            setLoading(false);
            return;
          }
        } catch { }
      }
    }

    if (!silent) setError(null);
    try {
      const res = await fetch(
        `/api/pma/salaries?clientName=${encodeURIComponent(client.clientName)}&clientId=${encodeURIComponent(
          cleanId
        )}${bypassCache ? "&bypassCache=true" : ""}`
      );
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load salaries data");
      }
      if (reqSeq !== fetchSalariesSeqRef.current) return;
      salariesDataRef.current = data;
      setSalariesData(data);
      if (!silent) {
        setSelectedMonthIndices([data.defaultMonthIndex ?? 0]);
        setSelectedFyIdx(data.dividends?.defaultFyIndex ?? 0);
        setPeriodPickerOpen(false);
        setExpandedEmpKeys(new Set());
        setDividendPctInput(data.dividends?.fyConfigs?.[data.dividends?.defaultFyIndex ?? 0]?.row118?.deliveryPct || "0%");
      }
      setCachedClientData(cleanId, "salaries", data);
    } catch (err) {
      console.error("Failed to fetch salaries:", err);
      if (!silent && reqSeq === fetchSalariesSeqRef.current) {
        setError(err.message || "Failed to load salaries data");
      }
    } finally {
      if (!silent && reqSeq === fetchSalariesSeqRef.current) setLoading(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    setEmployeeSort({ key: "name", dir: "asc" });
    setSalaryIncreasesOpen(false);
    setEmployeeSearch("");
    setEmployeeTab("all");
  }, [selectedClient?.clientId, selectedClient?.clientName]);

  useEffect(() => {
    if (selectedClient) {
      if (typeof window !== "undefined") {
        sessionStorage.setItem("pma_salaries_client", selectedClient.clientName);
      }
      fetchSalaries(selectedClient);
    }
  }, [selectedClient, fetchSalaries]);

  useFocusRevalidate({
    enabled: Boolean(getClientId(selectedClient)),
    resetKey: getClientId(selectedClient),
    canRevalidate: () =>
      !loading &&
      !saving &&
      !savingForecast &&
      !savingActuals &&
      resettingRow === null &&
      !savingDividendPct &&
      dividendSaveStatus !== "saving" &&
      !editingEmployee &&
      !editingForecastSalary &&
      !editingActuals &&
      !copyMonthModal &&
      !salaryIncreasesOpen &&
      !oneOffBonusesOpen &&
      !editingDividendMonth &&
      !inlineDivEdit &&
      !editingDividendPct &&
      !dividendDragState &&
      !periodPickerOpen,
    onRevalidate: () => {
      if (getClientId(selectedClient)) {
        fetchSalaries(selectedClient, true, true);
      }
    },
  });

  // Flash success message helper
  const showSuccess = (msg) => {
    setSaveSuccessMsg(msg);
    setTimeout(() => setSaveSuccessMsg(""), 4000);
  };

  // ── SAVE EMPLOYEE HANDLER ──────────────────────────────────────────────────
  const handleSaveEmployee = async (updatedEmp) => {
    if (!selectedClient || !updatedEmp || (!updatedEmp.sheetRow && !updatedEmp.employeeUuid && !updatedEmp.isNew)) return;
    setSaving(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_employee",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: updatedEmp.sheetRow ?? null,
          employeeUuid: updatedEmp.employeeUuid || null,
          employeeData: {
            name: updatedEmp.name,
            role: updatedEmp.role,
            fteSalary: updatedEmp.fteSalary,
            fte: updatedEmp.fte,
            startDate: updatedEmp.startDate,
            endDate: updatedEmp.endDate,
            deliveryPct: updatedEmp.deliveryPct,
            studentLoan: updatedEmp.studentLoan,
            pension: updatedEmp.pension,
            notes: updatedEmp.notes,
          },
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save employee");
      }
      // Optimistically update employee in salariesData so the list updates immediately without flashing
      setSalariesData((prev) => {
        if (!prev?.employees) return prev;
        const nextEmployees = prev.employees.map((emp) => {
          const matchesUuid = Boolean(updatedEmp.employeeUuid && emp.employeeUuid === updatedEmp.employeeUuid);
          const matchesRow = Boolean(updatedEmp.sheetRow && emp.sheetRow === updatedEmp.sheetRow);
          return matchesUuid || matchesRow
            ? {
                ...emp,
                name: String(updatedEmp.name || "").trim(),
                role: String(updatedEmp.role || "").trim(),
                fteSalary: String(updatedEmp.fteSalary || "").trim(),
                fte: String(updatedEmp.fte || "").trim(),
                startDate: String(updatedEmp.startDate || "").trim(),
                endDate: String(updatedEmp.endDate || "").trim(),
                deliveryPct: String(updatedEmp.deliveryPct || "").trim(),
                studentLoan: String(updatedEmp.studentLoan || "").trim(),
                pension: String(updatedEmp.pension || "").trim(),
                notes: { ...(emp.notes || {}), name: String(updatedEmp.notes?.name || "") },
                isPopulated: !!String(updatedEmp.name || "").trim(),
              }
            : emp;
        });
        return { ...prev, employees: nextEmployees };
      });
      setEditingEmployee(null);
      showSuccess(`Saved employee "${updatedEmp.name || (isSysAdmin && updatedEmp.sheetRow ? "Row " + updatedEmp.sheetRow : "employee")}" successfully.`);
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      console.error("Save employee error:", err);
      setError(err.message || "Error saving employee");
    } finally {
      setSaving(false);
    }
  };

  // ── SAVE DIVIDEND PERCENTAGE HANDLER ───────────────────────────────────────
  const handleSaveDividendPct = async (pctOverride = undefined, confirmFormulaOverride = false) => {
    const clientSnapshot = selectedClient;
    if (!clientSnapshot) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const nextPct = typeof pctOverride === "string" || typeof pctOverride === "number" ? pctOverride : dividendPctInput;
    const clientKeyAtStart = getClientId(clientSnapshot);
    const curData = salariesDataRef.current;
    const prevDividends = curData?.dividends || null;
    const row118Uuid =
      curData?.dividends?.fyConfigs?.[selectedFyIdx]?.row118?.outgoingItemUuid ||
      curData?.dividends?.fyConfigs?.[0]?.row118?.outgoingItemUuid ||
      null;

    const mySeq = ++dividendSaveSeqRef.current;
    fetchSalariesSeqRef.current += 1;
    if (dividendSavedTimerRef.current) {
      clearTimeout(dividendSavedTimerRef.current);
      dividendSavedTimerRef.current = null;
    }

    const optimisticData = applyOptimisticDividendUpdate(curData, { sheetRow: 118, deliveryPct: nextPct });
    if (optimisticData && optimisticData !== curData) {
      salariesDataRef.current = optimisticData;
      setSalariesData(optimisticData);
      setCachedClientData(clientKeyAtStart, "salaries", optimisticData);
    }

    setEditingDividendPct(false);
    setSavingDividendPct(true);
    setDividendSaveError("");
    setError(null);
    lastFailedDividendActionRef.current = null;
    setDividendSaveStatus("saving");
    activeDividendSavesRef.current += 1;

    const runSave = async () => {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_dividends",
          clientName: clientSnapshot.clientName,
          clientId: clientKeyAtStart,
          sheetRow: 118,
          ...(row118Uuid ? { outgoingItemUuid: row118Uuid } : {}),
          deliveryPct: nextPct,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        const overrideErr = new Error(data.error || "Formula override required");
        overrideErr.requiresFormulaOverride = true;
        overrideErr.formulaConflicts = data.formulaConflicts || [];
        throw overrideErr;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save delivery %");
      }
      return data;
    };

    const queued = dividendSaveChainRef.current.then(runSave, runSave);
    dividendSaveChainRef.current = queued.catch(() => { });

    try {
      const data = await queued;
      if (selectedClientKeyRef.current !== clientKeyAtStart) return;

      if (mySeq === dividendSaveSeqRef.current) {
        if (data.dividends) {
          const base = salariesDataRef.current;
          if (base) {
            const nextData = { ...base, dividends: data.dividends };
            salariesDataRef.current = nextData;
            setSalariesData(nextData);
            setCachedClientData(clientKeyAtStart, "salaries", nextData);
          }
        } else {
          fetchSalaries(clientSnapshot, true, true);
        }
      }

      activeDividendSavesRef.current = Math.max(0, activeDividendSavesRef.current - 1);
      if (activeDividendSavesRef.current === 0) {
        setDividendSaveStatus("saved");
        dividendSavedTimerRef.current = setTimeout(() => {
          setDividendSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
        }, 2500);
      }
      showSuccess("Updated dividends delivery % successfully.");
    } catch (err) {
      console.error("Save dividend pct error:", err);
      if (selectedClientKeyRef.current !== clientKeyAtStart) return;
      activeDividendSavesRef.current = Math.max(0, activeDividendSavesRef.current - 1);
      if (mySeq === dividendSaveSeqRef.current && prevDividends) {
        const base = salariesDataRef.current;
        if (base) {
          const rolledBack = { ...base, dividends: prevDividends };
          salariesDataRef.current = rolledBack;
          setSalariesData(rolledBack);
          setCachedClientData(clientKeyAtStart, "salaries", rolledBack);
        }
      }
      if (err?.requiresFormulaOverride) {
        setDividendSaveStatus("idle");
        setFormulaOverridePrompt({
          conflicts: err.formulaConflicts || [],
          message: err.message || "",
          onConfirmAction: () => handleSaveDividendPct(nextPct, true),
        });
        return;
      }
      lastFailedDividendActionRef.current = { type: "pct", deliveryPct: nextPct };
      const errMsg = err.message || "Error saving delivery %";
      setDividendSaveError(errMsg);
      setDividendSaveStatus("error");
      setError(errMsg);
    } finally {
      if (selectedClientKeyRef.current === clientKeyAtStart) {
        setSavingDividendPct(false);
      }
    }
  };

  // ── SAVE DIVIDEND MONTHLY AMOUNTS (SINGLE OR DRAG BATCH) ───────────────────
  const saveDividendsBatch = async (targetRow, monthlyAmounts, successMsg, confirmFormulaOverride = false) => {
    const clientSnapshot = selectedClient;
    if (!clientSnapshot || !monthlyAmounts || Object.keys(monthlyAmounts).length === 0) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const clientKeyAtStart = getClientId(clientSnapshot);
    const curData = salariesDataRef.current;
    const prevDividends = curData?.dividends || null;
    const rowProp = targetRow === 119 ? "row119" : "row118";
    const outgoingItemUuid =
      curData?.dividends?.fyConfigs?.[selectedFyIdx]?.[rowProp]?.outgoingItemUuid ||
      curData?.dividends?.fyConfigs?.[0]?.[rowProp]?.outgoingItemUuid ||
      null;

    const colToIso = new Map();
    (curData?.dividends?.fyConfigs || []).forEach((fy) => {
      (fy.monthCols || []).forEach((mc) => {
        if (mc.colLetter && mc.isoMonth) colToIso.set(mc.colLetter, mc.isoMonth);
      });
    });
    const semanticMonthlyAmounts = {};
    for (const [monthKey, val] of Object.entries(monthlyAmounts)) {
      const key = /^\d{4}-\d{2}$/.test(String(monthKey || ""))
        ? monthKey
        : (colToIso.get(monthKey) || monthKey);
      semanticMonthlyAmounts[key] = val;
    }

    const mySeq = ++dividendSaveSeqRef.current;
    fetchSalariesSeqRef.current += 1;
    if (dividendSavedTimerRef.current) {
      clearTimeout(dividendSavedTimerRef.current);
      dividendSavedTimerRef.current = null;
    }

    const cellKeys = Object.keys(semanticMonthlyAmounts).map((mk) => `${targetRow}:${mk}`);
    cellKeys.forEach((ck) => {
      pendingDividendCountByKeyRef.current.set(ck, (pendingDividendCountByKeyRef.current.get(ck) || 0) + 1);
    });
    setPendingDividendCells(new Set(pendingDividendCountByKeyRef.current.keys()));

    const optimisticData = applyOptimisticDividendUpdate(curData, { sheetRow: targetRow, monthlyAmounts: semanticMonthlyAmounts });
    if (optimisticData && optimisticData !== curData) {
      salariesDataRef.current = optimisticData;
      setSalariesData(optimisticData);
      setCachedClientData(clientKeyAtStart, "salaries", optimisticData);
    }

    setEditingDividendMonth(null);
    setDividendSaveError("");
    setError(null);
    lastFailedDividendActionRef.current = null;
    setDividendSaveStatus("saving");
    activeDividendSavesRef.current += 1;

    const runSave = async () => {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_dividends",
          clientName: clientSnapshot.clientName,
          clientId: clientKeyAtStart,
          sheetRow: targetRow,
          ...(outgoingItemUuid ? { outgoingItemUuid } : {}),
          monthlyAmounts: semanticMonthlyAmounts,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        const overrideErr = new Error(data.error || "Formula override required");
        overrideErr.requiresFormulaOverride = true;
        overrideErr.formulaConflicts = data.formulaConflicts || [];
        throw overrideErr;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save dividend amount");
      }
      return data;
    };

    const queued = dividendSaveChainRef.current.then(runSave, runSave);
    dividendSaveChainRef.current = queued.catch(() => { });

    const releasePendingKeys = () => {
      cellKeys.forEach((ck) => {
        const nextCount = (pendingDividendCountByKeyRef.current.get(ck) || 1) - 1;
        if (nextCount > 0) pendingDividendCountByKeyRef.current.set(ck, nextCount);
        else pendingDividendCountByKeyRef.current.delete(ck);
      });
      setPendingDividendCells(new Set(pendingDividendCountByKeyRef.current.keys()));
    };

    try {
      const data = await queued;
      if (selectedClientKeyRef.current !== clientKeyAtStart) return;

      releasePendingKeys();
      if (mySeq === dividendSaveSeqRef.current) {
        if (data.dividends) {
          const base = salariesDataRef.current;
          if (base) {
            const nextData = { ...base, dividends: data.dividends };
            salariesDataRef.current = nextData;
            setSalariesData(nextData);
            setCachedClientData(clientKeyAtStart, "salaries", nextData);
          }
        } else {
          fetchSalaries(clientSnapshot, true, true);
        }
      }

      if (recentlySavedTimerRef.current) clearTimeout(recentlySavedTimerRef.current);
      setRecentlySavedDividendCells((prev) => {
        const next = new Set(prev);
        cellKeys.forEach((ck) => next.add(ck));
        return next;
      });
      recentlySavedTimerRef.current = setTimeout(() => {
        setRecentlySavedDividendCells(new Set());
      }, 1200);

      activeDividendSavesRef.current = Math.max(0, activeDividendSavesRef.current - 1);
      if (activeDividendSavesRef.current === 0) {
        setDividendSaveStatus("saved");
        dividendSavedTimerRef.current = setTimeout(() => {
          setDividendSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
        }, 2500);
      }
      showSuccess(successMsg);
    } catch (err) {
      console.error("Save dividend amount error:", err);
      if (selectedClientKeyRef.current !== clientKeyAtStart) return;
      releasePendingKeys();
      activeDividendSavesRef.current = Math.max(0, activeDividendSavesRef.current - 1);
      if (mySeq === dividendSaveSeqRef.current && prevDividends) {
        const base = salariesDataRef.current;
        if (base) {
          const rolledBack = { ...base, dividends: prevDividends };
          salariesDataRef.current = rolledBack;
          setSalariesData(rolledBack);
          setCachedClientData(clientKeyAtStart, "salaries", rolledBack);
        }
      }
      if (err?.requiresFormulaOverride) {
        setDividendSaveStatus("idle");
        setFormulaOverridePrompt({
          conflicts: err.formulaConflicts || [],
          message: err.message || "",
          onConfirmAction: () => saveDividendsBatch(targetRow, monthlyAmounts, successMsg, true),
        });
        return;
      }
      lastFailedDividendActionRef.current = {
        type: "batch",
        targetRow,
        monthlyAmounts,
        successMsg,
      };
      const errMsg = err.message || "Error saving dividend amount";
      setDividendSaveError(errMsg);
      setDividendSaveStatus("error");
      setError(errMsg);
    }
  };
  saveDividendsBatchRef.current = saveDividendsBatch;

  const handleRetryDividendSave = () => {
    const failed = lastFailedDividendActionRef.current;
    if (!failed) return;
    if (failed.type === "pct") {
      handleSaveDividendPct(failed.deliveryPct);
    } else if (failed.type === "batch") {
      saveDividendsBatch(failed.targetRow, failed.monthlyAmounts, failed.successMsg);
    }
  };

  const handleSaveDividendAmount = async (monthKey, newVal) => {
    if (!selectedClient || !monthKey) return;
    const targetRow = editingDividendMonth?.sheetRow || 118;
    await saveDividendsBatch(targetRow, { [monthKey]: newVal }, "Updated dividend amount successfully.");
  };

  // Drag-fill mousemove (vertical-drift tolerant) & mouseup commit across dividend months
  const isDraggingDividend = Boolean(dividendDragState);
  useEffect(() => {
    if (!isDraggingDividend) return undefined;

    const handleWindowMouseMove = (e) => {
      const drag = dividendDragRef.current;
      if (!drag) return;
      const rowEl = dividendRowRefs.current?.[drag.sheetRow];
      if (!rowEl || !rowEl.children) return;
      const colCount = drag.monthKeys?.length || 0;
      let matchedIdx = null;
      for (let i = 0; i < colCount; i += 1) {
        const cellEl = rowEl.children[i + 1]; // index 0 is description cell
        if (!cellEl) continue;
        const rect = cellEl.getBoundingClientRect();
        if (e.clientX >= rect.left && e.clientX <= rect.right) {
          matchedIdx = i;
          break;
        }
      }
      if (matchedIdx !== null && matchedIdx !== drag.currentIdx) {
        const updated = { ...drag, currentIdx: matchedIdx };
        dividendDragRef.current = updated;
        setDividendDragState(updated);
      }
    };

    const handleWindowMouseUp = () => {
      const drag = dividendDragRef.current;
      if (!drag) return;
      dividendDragRef.current = null;
      setDividendDragState(null);
      setHoveredDividendCell(null);
      if (drag.currentIdx !== drag.startIdx) {
        suppressDividendClickRef.current = true;
        setTimeout(() => {
          suppressDividendClickRef.current = false;
        }, 120);
        const minIdx = Math.min(drag.startIdx, drag.currentIdx);
        const maxIdx = Math.max(drag.startIdx, drag.currentIdx);
        const monthlyAmounts = {};
        for (let idx = minIdx; idx <= maxIdx; idx += 1) {
          if (idx === drag.startIdx) continue;
          const mk = drag.monthKeys?.[idx];
          if (mk) {
            monthlyAmounts[mk] = drag.sourceValue;
          }
        }
        const count = Object.keys(monthlyAmounts).length;
        if (count > 0) {
          saveDividendsBatchRef.current?.(
            drag.sheetRow,
            monthlyAmounts,
            `Updated dividends across ${count + 1} months.`
          );
        }
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
    return () => {
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);
    };
  }, [isDraggingDividend]);

  // Quick Action: Add Employee to next available row
  const handleAddEmployee = () => {
    if (!salariesData?.employees) return;
    const firstEmpty = salariesData.employees.find((e) => !e.isPopulated) || null;
    const initEmp = {
      sheetRow: firstEmpty?.sheetRow ?? null,
      employeeUuid: null,
      name: "",
      role: "",
      fteSalary: "£0.00",
      fte: "1.00",
      startDate: "",
      endDate: "",
      deliveryPct: "100%",
      studentLoan: "No",
      pension: "Yes",
      isNew: true,
    };
    editingEmployeeBaselineRef.current = serializeEmployeeModalDraft(initEmp);
    setEditingEmployee(initEmp);
  };

  // Filtered client list
  const filteredClients = useMemo(() => {
    if (!clientSearch.trim()) return allOutgoingsClients;
    const q = clientSearch.toLowerCase().trim();
    return allOutgoingsClients.filter((c) => c.clientName?.toLowerCase().includes(q));
  }, [allOutgoingsClients, clientSearch]);

  // Derived current month / period and FY
  const allMonths = useMemo(() => salariesData?.months || [], [salariesData?.months]);
  const normalizedSelectedIndices = useMemo(
    () =>
      normalizeSelectedMonthIndices(
        selectedMonthIndices,
        allMonths.length,
        salariesData?.defaultMonthIndex ?? 0
      ),
    [selectedMonthIndices, allMonths.length, salariesData?.defaultMonthIndex]
  );
  const selectedMonthIdx = normalizedSelectedIndices[0] ?? 0;
  const isMultiMonth = normalizedSelectedIndices.length > 1;
  const currentMonth = allMonths[selectedMonthIdx] || null;
  const currentFy = salariesData?.dividends?.fyConfigs?.[selectedFyIdx] || null;
  const monthCurrencySym = detectMonthCurrencySymbol(currentMonth || allMonths[0]);

  const divRowsList = useMemo(() => {
    if (!currentFy?.row118) return [];
    return [
      { sheetRow: 118, row: currentFy.row118, rowLabel: currentFy.row118.description },
      ...(currentFy.row119?.hasData
        ? [{ sheetRow: 119, row: currentFy.row119, rowLabel: currentFy.row119.description || (isSysAdmin ? "Dividends slot 2" : "Dividends 2") }]
        : []),
    ];
  }, [currentFy, isSysAdmin]);

  const openInlineDivEdit = useCallback((targetRowIdx, targetColIdx, { initialValue = null, quickEntry = false, selectAllOnOpen = true, caretAtEnd = false } = {}) => {
    const rowEntry = divRowsList[targetRowIdx];
    const targetM = rowEntry?.row?.months?.[targetColIdx];
    if (!rowEntry || !targetM || !canEditDividends) return;
    const mk = getDivMonthKey(targetM, targetColIdx);
    const origVal = String(targetM.value ?? "").replace(/[£$€,\s]/g, "").trim();
    divCommittedByKeyRef.current = false;
    setActiveDivCell({ sheetRow: rowEntry.sheetRow, colIdx: targetColIdx });
    setInlineDivEdit({
      rowIdx: targetRowIdx,
      colIdx: targetColIdx,
      sheetRow: rowEntry.sheetRow,
      monthKey: mk,
      colLetter: targetM.colLetter || "",
      label: targetM.label,
      editValue: initialValue !== null ? initialValue : origVal,
      origValue: origVal,
      quickEntry,
      selectAllOnOpen,
      caretAtEnd,
    });
  }, [divRowsList, canEditDividends]);

  useEffect(() => {
    if (
      !activeDivCell ||
      inlineDivEdit ||
      editingDividendMonth ||
      isActualsModalOpen ||
      hasFormulaOverridePrompt ||
      editingDividendPct ||
      dividendDragState ||
      !currentFy ||
      divRowsList.length === 0
    ) {
      return undefined;
    }

    const handleDivReadyKeyDown = (e) => {
      const ae = typeof document !== "undefined" ? document.activeElement : null;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT" || ae.isContentEditable)) {
        return;
      }

      const rowPos = divRowsList.findIndex((r) => r.sheetRow === activeDivCell.sheetRow);
      if (rowPos < 0) return;
      const colCount = divRowsList[rowPos]?.row?.months?.length || 12;
      const divSym = detectDividendCurrencySymbol(salariesDataRef.current?.dividends);

      const action = resolveReadyCellKeyAction(e, {
        mode: "numeric",
        allowNegative: true,
        allowFormula: isSysAdmin,
        currencySymbol: divSym,
        allowVertical: true,
        allowTab: true,
      });
      if (!action) return;

      if (action.action === "clearSelection") {
        setActiveDivCell(null);
        return;
      }

      if (action.action === "move") {
        const nextCoord = findNextGridCoordinate({
          row: rowPos,
          col: activeDivCell.colIdx,
          rowCount: divRowsList.length,
          colCount,
          dir: action.dir,
          wrapHorizontal: action.wrapHorizontal,
          isEditable: (r, c) => Boolean(divRowsList[r]?.row?.months?.[c]),
        });
        if (nextCoord) {
          e.preventDefault();
          setActiveDivCell({ sheetRow: divRowsList[nextCoord.row].sheetRow, colIdx: nextCoord.col });
          scrollGridCellIntoView('[data-div-active="true"]');
        }
        return;
      }

      if (!canEditDividends) return;

      if (action.action === "edit") {
        e.preventDefault();
        openInlineDivEdit(rowPos, activeDivCell.colIdx, {
          quickEntry: action.quickEntry,
          selectAllOnOpen: action.selectAllOnOpen,
          caretAtEnd: action.caretAtEnd,
        });
        return;
      }

      if (action.action === "clearValue") {
        e.preventDefault();
        const targetM = divRowsList[rowPos]?.row?.months?.[activeDivCell.colIdx];
        if (!targetM) return;
        const mk = getDivMonthKey(targetM, activeDivCell.colIdx);
        saveDividendsBatchRef.current?.(activeDivCell.sheetRow, { [mk]: "0" }, `Cleared ${targetM.label} dividend.`);
        return;
      }

      if (action.action === "type") {
        e.preventDefault();
        openInlineDivEdit(rowPos, activeDivCell.colIdx, {
          initialValue: action.initialValue,
          quickEntry: true,
          selectAllOnOpen: false,
          caretAtEnd: true,
        });
      }
    };

    window.addEventListener("keydown", handleDivReadyKeyDown);
    return () => window.removeEventListener("keydown", handleDivReadyKeyDown);
  }, [
    activeDivCell,
    inlineDivEdit,
    editingDividendMonth,
    isActualsModalOpen,
    hasFormulaOverridePrompt,
    editingDividendPct,
    dividendDragState,
    currentFy,
    divRowsList,
    isSysAdmin,
    canEditDividends,
    openInlineDivEdit,
  ]);

  const fyGroups = useMemo(
    () => groupMonthsByFy(allMonths, salariesData?.dividends?.fyConfigs || []),
    [allMonths, salariesData?.dividends?.fyConfigs]
  );

  const periodInfo = useMemo(
    () => formatPeriodLabel(allMonths, normalizedSelectedIndices, fyGroups),
    [allMonths, normalizedSelectedIndices, fyGroups]
  );

  const displayedPeriod = useMemo(
    () => aggregateSelectedMonths(allMonths, normalizedSelectedIndices, { currencySym: monthCurrencySym }),
    [allMonths, normalizedSelectedIndices, monthCurrencySym]
  );

  const dividendsSelected = useMemo(() => {
    if (!isMultiMonth) return null;
    const divSym = detectDividendCurrencySymbol(salariesData?.dividends);
    return computeDividendsSelectedTotals(
      salariesData?.dividends,
      displayedPeriod?.selectedMonths || [],
      currentFy,
      divSym
    );
  }, [isMultiMonth, salariesData?.dividends, displayedPeriod?.selectedMonths, currentFy]);

  const selectSingleMonth = useCallback((idx) => {
    setSelectedMonthIndices([idx]);
    setPickerDraftEmpty(false);
    setLastClickedMonthIdx(idx);
    setExpandedEmpKeys(new Set());
  }, []);

  const applyMultiMonthIndices = useCallback(
    (nextIndices, { syncFyIndex = null, closePopover = false } = {}) => {
      const normalized = normalizeSelectedMonthIndices(
        nextIndices,
        allMonths.length,
        salariesData?.defaultMonthIndex ?? 0
      );
      if (normalized.length === 0) return;
      setSelectedMonthIndices(normalized);
      setPickerDraftEmpty(false);
      setExpandedEmpKeys(new Set());
      if (normalized.length > 0) {
        setLastClickedMonthIdx(normalized[0]);
      }
      if (syncFyIndex !== null && salariesData?.dividends?.fyConfigs?.[syncFyIndex]) {
        setSelectedFyIdx(syncFyIndex);
        setDividendPctInput(salariesData.dividends.fyConfigs[syncFyIndex]?.row118?.deliveryPct || "0%");
      }
      if (closePopover) {
        setPeriodPickerOpen(false);
      }
    },
    [allMonths.length, salariesData?.defaultMonthIndex, salariesData?.dividends?.fyConfigs]
  );

  const toggleExpandedEmp = useCallback((rowKey) => {
    setExpandedEmpKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  }, []);

  const getTotalNetPayment = (tierKey) => {
    const precomputed = displayedPeriod?.netPaymentTotals?.[tierKey];
    if (precomputed !== undefined && precomputed !== null && precomputed !== "") {
      return precomputed;
    }
    const arr = displayedPeriod?.colTotals?.[tierKey];
    if (!Array.isArray(arr) || arr.length < 7) return `${monthCurrencySym}0.00`;
    return formatSignedCurrency(
      parseNum(arr[0]) - parseNum(arr[1]) - parseNum(arr[3]) - parseNum(arr[4]) - parseNum(arr[6]),
      monthCurrencySym
    );
  };

  // Determine whether an employee is a former employee (end date before today)
  const isFormerEmployee = useCallback((emp) => {
    if (!emp.endDate || !emp.endDate.trim()) return false;
    const parsed = parseSheetDate(emp.endDate);
    if (!parsed) return false;
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    return parsed < today;
  }, []);

  const handleToggleEmployeeSort = useCallback((key) => {
    setEmployeeSort((prev) => {
      if (prev.key === key) {
        return { key, dir: prev.dir === "asc" ? "desc" : "asc" };
      }
      const defaultAsc = key === "name" || key === "role" || key === "startDate" || key === "endDate";
      return { key, dir: defaultAsc ? "asc" : "desc" };
    });
  }, []);

  // Filtered and sorted employees for left table (only populated rows!)
  const { currentEmployees, formerEmployees, allPopulatedEmployees } = useMemo(() => {
    const list = (salariesData?.employees || []).filter(
      (e) => e.isPopulated && e.name && e.name.trim() !== ""
    );
    const current = [];
    const former = [];
    const q = employeeSearch.toLowerCase().trim();

    list.forEach((e) => {
      const matchesSearch =
        !q ||
        e.name.toLowerCase().includes(q) ||
        e.role.toLowerCase().includes(q) ||
        (isSysAdmin && String(e.sheetRow || "").includes(q));

      if (matchesSearch) {
        if (isFormerEmployee(e)) {
          former.push(e);
        } else {
          current.push(e);
        }
      }
    });

    const dirMult = employeeSort.dir === "desc" ? -1 : 1;
    const isDateCol = employeeSort.key === "startDate" || employeeSort.key === "endDate";
    const isTextCol = employeeSort.key === "name" || employeeSort.key === "role";

    const getEmpSortVal = (e) => {
      switch (employeeSort.key) {
        case "name":
          return String(e.name || "").trim();
        case "role":
          return String(e.role || "").trim();
        case "fteSalary":
          return parseNum(e.fteSalary);
        case "fte":
          return parseNum(e.fte);
        case "startDate": {
          const dt = parseSheetDate(e.startDate);
          return dt ? dt.getTime() : null;
        }
        case "endDate": {
          const dt = parseSheetDate(e.endDate);
          return dt ? dt.getTime() : null;
        }
        case "deliveryPct":
          return parseDeliveryFraction(e.deliveryPct);
        case "studentLoan":
          return e.studentLoan === "Yes" ? 1 : 0;
        case "pension":
          return e.pension === "Yes" ? 1 : 0;
        default:
          return String(e.name || "").trim();
      }
    };

    const compareEmps = (a, b) => {
      const va = getEmpSortVal(a);
      const vb = getEmpSortVal(b);
      if (isDateCol) {
        const aBlank = va === null || va === undefined;
        const bBlank = vb === null || vb === undefined;
        if (aBlank && !bBlank) return 1;
        if (!aBlank && bBlank) return -1;
        if (!aBlank && !bBlank && va !== vb) return (va - vb) * dirMult;
      } else if (isTextCol) {
        const aStr = String(va);
        const bStr = String(vb);
        if (employeeSort.key === "role") {
          if (!aStr && bStr) return 1;
          if (aStr && !bStr) return -1;
        }
        const cmp = aStr.localeCompare(bStr, undefined, { sensitivity: "base" });
        if (cmp !== 0) return cmp * dirMult;
      } else if (va !== vb) {
        return ((Number(va) || 0) - (Number(vb) || 0)) * dirMult;
      }
      const nameCmp = String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" });
      if (nameCmp !== 0) return nameCmp;
      return (a.index ?? 0) - (b.index ?? 0);
    };

    current.sort(compareEmps);
    former.sort(compareEmps);

    return {
      currentEmployees: current,
      formerEmployees: former,
      allPopulatedEmployees: [...current, ...former],
    };
  }, [salariesData?.employees, employeeSearch, isFormerEmployee, isSysAdmin, employeeSort]);

  const activeSalaryIncreaseRuleCount = useMemo(() => {
    const rules = Array.isArray(salariesData?.salaryIncreaseRules) ? salariesData.salaryIncreaseRules : [];
    return rules.filter((r) => r && r.enabled !== false).length;
  }, [salariesData?.salaryIncreaseRules]);

  const liveSalaryIncreaseEmployees = useMemo(() => {
    return (salariesData?.employees || [])
      .filter((e) => e.isPopulated && String(e.name || "").trim() !== "" && !e.isSystemCommissionRow)
      .map((e) => ({
        employeeId: e.employeeUuid || null,
        sheetRow: e.sheetRow ?? null,
        name: e.name,
        fteSalary: parseNum(e.fteSalary),
        fte: parseFloat(e.fte) || 1,
      }))
      .sort((a, b) => String(a.name || "").localeCompare(String(b.name || ""), undefined, { sensitivity: "base" }));
  }, [salariesData?.employees]);

  // Filtered month / period amounts for right table (only populated rows WITH non-zero amounts!)
  const activeMonthAmounts = useMemo(() => {
    const sourceAmounts = displayedPeriod?.employeeAmounts || [];
    const q = employeeSearch.toLowerCase().trim();
    return sourceAmounts.filter((ea) => {
      // 1. Only show rows that actually have data in them (populated employee)
      if (!ea.name || !ea.name.trim()) return false;
      // 2. Only show employees in the right-hand table that have actual amounts against them (either actual or forecast)
      if (isMultiMonth ? !ea.hasAnyAmounts : !hasMonthAmounts(ea)) return false;
      // 3. Search filter
      if (q && !ea.name.toLowerCase().includes(q) && !(isSysAdmin && String(ea.sheetRow || "").includes(q))) {
        return false;
      }
      return true;
    });
  }, [displayedPeriod?.employeeAmounts, isMultiMonth, employeeSearch, isSysAdmin]);

  const forecastInActualRows = useMemo(() => {
    if (isMultiMonth || !currentMonth?.isActualMonth) return [];
    return activeMonthAmounts.filter((ea) => !ea.isActual);
  }, [isMultiMonth, currentMonth?.isActualMonth, activeMonthAmounts]);

  const handleZeroOutMonthEmployee = async (ea, confirmFormulaOverride = false) => {
    if (!selectedClient || (!currentMonth?.colStartLetter && !currentMonth?.isoMonth) || (!ea?.sheetRow && !ea?.employeeUuid)) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const empKey = getEmpKey(ea, ea.employeeIndex);
    setZeroingRow(empKey);
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_amount_override",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          ...(ea.sheetRow ? { sheetRow: ea.sheetRow } : {}),
          ...(ea.employeeUuid ? { employeeUuid: ea.employeeUuid } : {}),
          ...(currentMonth.colStartLetter ? { colLetterStart: currentMonth.colStartLetter } : {}),
          ...(currentMonth.isoMonth ? { monthKey: currentMonth.isoMonth } : {}),
          amounts: [0, 0, 0, 0, 0, 0, 0],
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleZeroOutMonthEmployee(ea, true),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to zero out employee amounts");
      }
      setSaveSuccessMsg(`Zeroed out ${ea.name} for ${currentMonth.label}.`);
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      setError(err.message || "Failed to zero out employee amounts");
    } finally {
      setZeroingRow(null);
    }
  };

  const resolveSelectedForecastMonthKeys = (draft) => {
    const allMonths = salariesData?.months || [];
    if (!draft) return [];
    const startIdx = Math.max(0, Number(draft.monthIndex ?? selectedMonthIdx));
    if (draft.applyScope === "range") {
      const endIdx = Math.max(startIdx, Math.min(allMonths.length - 1, Number(draft.endMonthIndex ?? startIdx)));
      return allMonths.slice(startIdx, endIdx + 1).map((m) => m.isoMonth).filter(Boolean);
    }
    if (draft.applyScope === "onwards") {
      return allMonths.slice(startIdx).map((m) => m.isoMonth).filter(Boolean);
    }
    const singleKey = draft.isoMonth || allMonths[startIdx]?.isoMonth;
    return singleKey ? [singleKey] : [];
  };

  const handleSaveForecastOverride = async ({ clear = false } = {}) => {
    if (!selectedClient || !editingForecastSalary?.employee) return;
    const emp = editingForecastSalary.employee;
    const monthKeys = resolveSelectedForecastMonthKeys(editingForecastSalary);
    if (monthKeys.length === 0) {
      setError("Could not determine the selected month(s).");
      return;
    }

    setSavingForecast(true);
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_forecast_override",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: emp.sheetRow ?? 4 + Number(emp.employeeIndex ?? 0),
          ...(emp.employeeUuid ? { employeeUuid: emp.employeeUuid } : {}),
          employeeName: emp.name || "",
          monthKeys,
          ...(clear ? { clear: true } : { salaryAmount: editingForecastSalary.salaryInput }),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to update salary forecast");
      }
      const updatedCount = Array.isArray(data.updatedMonths) ? data.updatedMonths.length : monthKeys.length;
      const skippedNotes = [];
      if (Array.isArray(data.skippedActualMonths) && data.skippedActualMonths.length > 0) {
        skippedNotes.push(`${data.skippedActualMonths.length} with actuals skipped`);
      }
      if (Array.isArray(data.skippedInactiveMonths) && data.skippedInactiveMonths.length > 0) {
        skippedNotes.push(`${data.skippedInactiveMonths.length} inactive skipped`);
      }
      const suffix = skippedNotes.length > 0 ? ` (${skippedNotes.join(", ")})` : "";
      setEditingForecastSalary(null);
      if (updatedCount === 0 && clear) {
        showSuccess(`No edited forecast months to reset for ${emp.name}.`);
      } else {
        showSuccess(
          clear
            ? `Reset salary forecast for ${emp.name} across ${updatedCount} month${updatedCount === 1 ? "" : "s"}${suffix}.`
            : `Updated salary forecast for ${emp.name} across ${updatedCount} month${updatedCount === 1 ? "" : "s"}${suffix}.`
        );
      }
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      setError(err.message || "Failed to update salary forecast");
    } finally {
      setSavingForecast(false);
    }
  };

  const handleResetSingleForecastOverride = async (ea) => {
    if (!selectedClient || !currentMonth?.isoMonth || !ea) return;
    const rowKey = getEmpKey(ea, ea.employeeIndex);
    setResettingRow(rowKey);
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_forecast_override",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: ea.sheetRow ?? 4 + Number(ea.employeeIndex ?? 0),
          ...(ea.employeeUuid ? { employeeUuid: ea.employeeUuid } : {}),
          employeeName: ea.name || "",
          monthKeys: [currentMonth.isoMonth],
          clear: true,
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to reset salary forecast");
      }
      showSuccess(`Reset ${ea.name} for ${currentMonth.label} to default forecast.`);
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      setError(err.message || "Failed to reset salary forecast");
    } finally {
      setResettingRow(null);
    }
  };

  // ── EDIT ACTUALS MODAL HANDLERS ────────────────────────────────────────────
  const openEditActualsModal = (focusRowKey = null, focusFieldIdx = 0) => {
    if (!isAdmin || user?.isReadOnly || !currentMonth || (!currentMonth.isoMonth && !currentMonth.colStartLetter)) {
      return;
    }
    const populatedAmounts = (currentMonth.employeeAmounts || []).filter(
      (ea) => ea?.name && ea.name.trim() !== ""
    );
    const initialRows = [];
    for (const ea of populatedAmounts) {
      const rowKey = getEmpKey(ea, ea.employeeIndex);
      if (!hasMonthAmounts(ea) && !ea.isActual && rowKey !== focusRowKey) {
        continue;
      }
      const initialValues = [
        ea.salary,
        ea.eeNic,
        ea.erNic,
        ea.studentLoan,
        ea.eePension,
        ea.erPension,
        ea.paye,
      ].map(formatEditableAmount);
      initialRows.push({
        rowKey,
        employeeUuid: ea.employeeUuid || null,
        sheetRow: ea.sheetRow ?? null,
        employeeIndex: ea.employeeIndex,
        name: ea.name,
        wasActual: Boolean(ea.isActual),
        wasForecastOverride: Boolean(ea.isForecastOverride),
        wasAdded: false,
        initialValues,
        values: [...initialValues],
        isDirty: false,
        isCleared: false,
      });
    }

    const isoMonth = currentMonth.isoMonth || "";
    const isFutureMonth = Boolean(isoMonth && isoMonth > getCurrentCalendarYm() && !currentMonth.isActualMonth);
    setActualsError("");
    setEditingActuals({
      monthIndex: selectedMonthIdx,
      monthLabel: currentMonth.label,
      isoMonth,
      colStartLetter: currentMonth.colStartLetter || "",
      isFutureMonth,
      focusRowKey,
      focusTarget: focusRowKey ? { rowKey: focusRowKey, fieldIdx: focusFieldIdx } : null,
      addEmployeeKey: "",
      rows: initialRows,
    });
  };

  const updateActualRowInDraft = (rowKey, updater) => {
    setActualsError("");
    setEditingActuals((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        rows: prev.rows.map((r) => (r.rowKey === rowKey ? updater(r) : r)),
      };
    });
  };

  const handleSaveActualsBatch = async (confirmFormulaOverride = false) => {
    if (!selectedClient || !editingActuals) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const dirtyRows = (editingActuals.rows || []).filter((r) => r.isCleared || r.isDirty || r.wasAdded);
    if (dirtyRows.length === 0) return;

    const entries = [];
    for (const row of dirtyRows) {
      if (row.isCleared) {
        entries.push({
          ...(row.employeeUuid ? { employeeUuid: row.employeeUuid } : {}),
          ...(row.sheetRow ? { sheetRow: row.sheetRow } : {}),
          employeeName: row.name,
          clear: true,
        });
        continue;
      }
      const parsedAmounts = [];
      for (let i = 0; i < 7; i += 1) {
        const res = parseActualInput(row.values[i]);
        if (!res.ok) {
          setActualsError(`${row.name} — ${ACTUAL_FIELD_LABELS[i]}: ${res.error}.`);
          return;
        }
        parsedAmounts.push(res.value);
      }
      entries.push({
        ...(row.employeeUuid ? { employeeUuid: row.employeeUuid } : {}),
        ...(row.sheetRow ? { sheetRow: row.sheetRow } : {}),
        employeeName: row.name,
        amounts: parsedAmounts,
      });
    }

    setSavingActuals(true);
    setActualsError("");
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_actuals_batch",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          ...(editingActuals.isoMonth ? { monthKey: editingActuals.isoMonth } : {}),
          ...(editingActuals.colStartLetter ? { colLetterStart: editingActuals.colStartLetter } : {}),
          monthLabel: editingActuals.monthLabel,
          entries,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleSaveActualsBatch(true),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save salary actuals");
      }

      const savedLabel = editingActuals.monthLabel;
      const updatedCount = Number(data.updatedCount || 0);
      const clearedCount = Number(data.clearedCount || 0);
      setEditingActuals(null);
      if (clearedCount > 0 && updatedCount === 0) {
        showSuccess(`Cleared actuals for ${clearedCount} employee${clearedCount === 1 ? "" : "s"} in ${savedLabel}.`);
      } else if (clearedCount > 0) {
        showSuccess(`Updated ${updatedCount} and cleared ${clearedCount} employee actuals for ${savedLabel}.`);
      } else {
        showSuccess(`Updated salary actuals for ${updatedCount} employee${updatedCount === 1 ? "" : "s"} in ${savedLabel}.`);
      }
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      console.error("Save salary actuals error:", err);
      setActualsError(err.message || "Failed to save salary actuals");
    } finally {
      setSavingActuals(false);
    }
  };

  const openCopyMonthModal = () => {
    if (!isAdmin || user?.isReadOnly || allMonths.length < 2) return;
    const monthsWithIso = allMonths.filter((m) => Boolean(m?.isoMonth));
    if (monthsWithIso.length < 2) return;

    const currentIso = currentMonth?.isoMonth || "";
    const curHasActuals = Boolean((currentMonth?.employeeAmounts || []).some((ea) => ea.isActual));
    const latestActualMonth = [...monthsWithIso]
      .reverse()
      .find((m) => (m.employeeAmounts || []).some((ea) => ea.isActual));

    const defaultSource =
      (curHasActuals && currentIso) ||
      latestActualMonth?.isoMonth ||
      currentIso ||
      monthsWithIso[0].isoMonth;

    const srcIdx = monthsWithIso.findIndex((m) => m.isoMonth === defaultSource);
    const defaultTarget =
      monthsWithIso[srcIdx + 1]?.isoMonth ||
      (currentIso && currentIso !== defaultSource ? currentIso : monthsWithIso.find((m) => m.isoMonth !== defaultSource)?.isoMonth) ||
      "";

    setCopyMonthError("");
    const initCopy = {
      sourceMonthKey: defaultSource,
      targetMonthKey: defaultTarget,
      clearTargetOnlyEmployees: false,
      jumpToTarget: true,
    };
    copyMonthBaselineRef.current = JSON.stringify(initCopy);
    setCopyMonthModal(initCopy);
  };

  const handleCopySalaryMonthSubmit = async (confirmFormulaOverride = false) => {
    if (!selectedClient || !copyMonthModal || copyingMonth) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const { sourceMonthKey, targetMonthKey, clearTargetOnlyEmployees, jumpToTarget } = copyMonthModal;
    if (!sourceMonthKey || !targetMonthKey || sourceMonthKey === targetMonthKey) {
      setCopyMonthError("Please choose two different months.");
      return;
    }

    const srcObj = allMonths.find((m) => m?.isoMonth === sourceMonthKey);
    const tgtIdx = allMonths.findIndex((m) => m?.isoMonth === targetMonthKey);
    const tgtObj = tgtIdx >= 0 ? allMonths[tgtIdx] : null;

    setCopyingMonth(true);
    setCopyMonthError("");
    setError(null);
    try {
      const res = await fetch("/api/pma/salaries", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "copy_salary_month",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sourceMonthKey,
          targetMonthKey,
          sourceLabel: srcObj?.label || sourceMonthKey,
          targetLabel: tgtObj?.label || targetMonthKey,
          clearTargetOnlyEmployees: Boolean(clearTargetOnlyEmployees),
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleCopySalaryMonthSubmit(true),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to copy salary month");
      }

      setCopyMonthModal(null);
      if (jumpToTarget && tgtIdx >= 0) {
        selectSingleMonth(tgtIdx);
      }
      showSuccess(
        data.message ||
          `Copied salary figures from ${srcObj?.label || sourceMonthKey} to ${tgtObj?.label || targetMonthKey}.`
      );
      fetchSalaries(selectedClient, true, true);
    } catch (err) {
      console.error("Copy salary month error:", err);
      const msg = err.message || "Failed to copy salary month";
      setCopyMonthError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
    } finally {
      setCopyingMonth(false);
    }
  };

  // Helper to render an employee row
  const renderEmployeeRow = (emp, isFormer = false, rowIdx = 0) => {
    const isHovered = hoveredRowIndex === emp.index;
    return (
      <tr
        key={getEmpKey(emp, emp.index)}
        onMouseEnter={() => setHoveredRowIndex(emp.index)}
        onMouseLeave={() => setHoveredRowIndex(null)}
        style={{
          background: isHovered
            ? "#f0f7ff"
            : rowIdx % 2 === 0
              ? "#ffffff"
              : "#fafafa",
          borderBottom: "1px solid #f1f5f9",
          transition: "background 0.1s",
        }}
      >
        <td style={{ position: "relative", padding: "5px 5px", fontWeight: 600, color: isFormer ? "#475569" : "#1e293b", whiteSpace: "normal", wordBreak: "break-word", lineHeight: 1.25, maxWidth: "98px", minWidth: "68px" }}>
          <CellNoteIndicator note={emp.notes?.name} />
          <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
            <span>{emp.name}</span>
            {emp.isSystemCommissionRow && (
              <span
                title="Managed automatically by job commissions"
                style={{
                  fontSize: "9px",
                  fontWeight: 700,
                  background: "#eef2ff",
                  color: "#4338ca",
                  padding: "1px 4px",
                  borderRadius: "4px",
                  border: "1px solid #c7d2fe",
                }}
              >
                Auto
              </span>
            )}
            {isFormer && (
              <span
                style={{
                  fontSize: "9px",
                  fontWeight: 700,
                  background: "#f1f5f9",
                  color: "#64748b",
                  padding: "1px 4px",
                  borderRadius: "4px",
                  border: "1px solid #e2e8f0",
                }}
              >
                Former
              </span>
            )}
          </div>
        </td>
        <td style={{ position: "relative", padding: "5px 5px", color: "#475569", whiteSpace: "normal", wordBreak: "break-word", lineHeight: 1.25, maxWidth: "88px", minWidth: "58px" }}>
          {emp.role || "-"}
        </td>
        <td
          data-sum-key={emp.fteSalary ? `sal_emp_fte:${getEmpKey(emp, emp.index)}` : undefined}
          data-sum-value={emp.fteSalary ? parseNum(emp.fteSalary) : undefined}
          style={{ position: "relative", padding: "5px 4px", textAlign: "right", color: "#0f172a", fontWeight: 600, whiteSpace: "nowrap" }}
        >
          {emp.fteSalary ? formatCurrency(emp.fteSalary) : "-"}
        </td>
        <td style={{ position: "relative", padding: "5px 3px", textAlign: "center", color: "#475569", whiteSpace: "nowrap" }}>
          {emp.fte || "-"}
        </td>
        <td style={{ position: "relative", padding: "5px 4px", color: "#64748b", whiteSpace: "nowrap", fontSize: "11px" }}>
          {emp.startDate || "-"}
        </td>
        <td style={{ position: "relative", padding: "5px 4px", color: isFormer ? "#b91c1c" : "#64748b", fontWeight: isFormer ? 600 : 400, whiteSpace: "nowrap", fontSize: "11px" }}>
          {emp.endDate || "-"}
        </td>
        <td style={{ position: "relative", padding: "5px 3px", textAlign: "center", whiteSpace: "nowrap" }}>
          <span
            style={{
              display: "inline-block",
              padding: "1px 4px",
              borderRadius: "4px",
              fontSize: "10.5px",
              fontWeight: 600,
              background: emp.deliveryPct === "100%" ? "#dcfce7" : emp.deliveryPct === "0%" ? "#f1f5f9" : "#e0f2fe",
              color: emp.deliveryPct === "100%" ? "#166534" : emp.deliveryPct === "0%" ? "#475569" : "#0369a1",
            }}
          >
            {emp.deliveryPct || "0%"}
          </span>
        </td>
        <td style={{ position: "relative", padding: "5px 3px", textAlign: "center", color: "#64748b" }}>
          {emp.studentLoan === "Yes" ? <span style={{ color: "#d97706", fontWeight: 700 }}>Y</span> : "N"}
        </td>
        <td style={{ position: "relative", padding: "5px 3px", textAlign: "center", color: "#64748b" }}>
          {emp.pension === "Yes" ? <span style={{ color: "#166534", fontWeight: 700 }}>Y</span> : "N"}
        </td>
        {isAdmin && (
          <td style={{ padding: "5px 3px", textAlign: "center" }}>
            {!emp.isSystemCommissionRow && (
              <button
                type="button"
                onClick={() => {
                  const initEmp = { ...emp };
                  editingEmployeeBaselineRef.current = serializeEmployeeModalDraft(initEmp);
                  setEditingEmployee(initEmp);
                }}
                style={{
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  padding: "2px 5px",
                  fontSize: "11px",
                  cursor: "pointer",
                  color: "#0047AB",
                  fontWeight: 600,
                }}
                title="Edit employee metadata"
              >
                ✎
              </button>
            )}
          </td>
        )}
      </tr>
    );
  };

  return (
    <div className="pma-page-container pma-salaries-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 24px 60px", boxSizing: "border-box" }}>
      {/* ── TOP HEADER / TOOLBAR ── */}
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
        <div style={{ display: "flex", alignItems: "center", gap: "12px" }}>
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
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#1e293b", display: "flex", alignItems: "center", gap: "8px" }}>
              <span>Salaries</span>
              {selectedClient && salariesData && (
                <span style={{ fontSize: "12px", background: "#f1f5f9", color: "#475569", padding: "2px 8px", borderRadius: "12px", fontWeight: 600 }}>
                  {currentEmployees.length} current · {formerEmployees.length} former
                </span>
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
          <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
            <PmaClientNoteBadge
              clientName={selectedClient.clientName}
              entityType="employee"
              label="Client notes"
              user={user}
            />
            <button
              type="button"
              onClick={() => selectedClient && fetchSalaries(selectedClient, true)}
              disabled={loading || saving || savingActuals || dividendSaveStatus === "saving"}
              style={{
                padding: "7px 14px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                color: "#334155",
                cursor: loading || savingActuals || dividendSaveStatus === "saving" ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {loading ? <Spinner size={14} color="#0066cc" /> : "↻"} Refresh
            </button>

            {isAdmin && (
              <>
                <button
                  type="button"
                  onClick={() => setSalaryIncreasesOpen(true)}
                  disabled={loading || saving || !salariesData}
                  style={{
                    padding: "7px 14px",
                    background: activeSalaryIncreaseRuleCount > 0 ? "#312e81" : "#ffffff",
                    border: "1px solid #4338ca",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: activeSalaryIncreaseRuleCount > 0 ? "#ffffff" : "#312e81",
                    cursor: loading || saving || !salariesData ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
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
                  onClick={() =>
                    setOneOffBonusesOpen({
                      initialTab: "add",
                      initialMonthKey: currentMonth?.isoMonth || "",
                    })
                  }
                  disabled={loading || saving || !salariesData}
                  style={{
                    padding: "7px 14px",
                    background: (salariesData?.oneOffBonusesActiveCount || 0) > 0 ? "#065f46" : "#ffffff",
                    border: "1px solid #059669",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: (salariesData?.oneOffBonusesActiveCount || 0) > 0 ? "#ffffff" : "#065f46",
                    cursor: loading || saving || !salariesData ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
                  }}
                >
                  <span>One-off bonuses</span>
                  {(salariesData?.oneOffBonusesActiveCount || 0) > 0 && (
                    <span
                      style={{
                        background: "#a7f3d0",
                        color: "#064e3b",
                        borderRadius: "10px",
                        padding: "0 6px",
                        fontSize: "11px",
                        fontWeight: 700,
                      }}
                    >
                      {salariesData.oneOffBonusesActiveCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setTempAdjustmentsOpen({
                      initialTab: "list",
                      initialEmployeeId: "",
                    })
                  }
                  disabled={loading || saving || !salariesData}
                  style={{
                    padding: "7px 14px",
                    background: (salariesData?.temporaryAdjustmentsActiveCount || 0) > 0 ? "#92400e" : "#ffffff",
                    border: "1px solid #d97706",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: (salariesData?.temporaryAdjustmentsActiveCount || 0) > 0 ? "#ffffff" : "#92400e",
                    cursor: loading || saving || !salariesData ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.06)",
                  }}
                >
                  <span>Temporary adjustments</span>
                  {(salariesData?.temporaryAdjustmentsActiveCount || 0) > 0 && (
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
                      {salariesData.temporaryAdjustmentsActiveCount}
                    </span>
                  )}
                </button>
                <button
                  type="button"
                  onClick={handleAddEmployee}
                  disabled={loading || saving || !salariesData}
                  style={{
                    padding: "7px 14px",
                    background: "#0047AB",
                    border: "1px solid #0047AB",
                    borderRadius: "6px",
                    fontSize: "13px",
                    fontWeight: 600,
                    color: "#ffffff",
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                    boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                  }}
                >
                  <span>+ Add employee</span>
                </button>
              </>
            )}
          </div>
        )}
      </div>

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED) ── */}
      {!selectedClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setSalariesData(null);
            setError(null);
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and manage salaries:"
        />
      )}

      {/* Notifications / Alerts */}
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

      {selectedClient && saveSuccessMsg && (
        <div
          style={{
            background: "#f0fdf4",
            border: "1px solid #bbf7d0",
            color: "#15803d",
            padding: "10px 14px",
            borderRadius: "6px",
            fontSize: "13px",
            marginBottom: "16px",
          }}
        >
          ✓ {saveSuccessMsg}
        </div>
      )}

      {(selectedClient || managedClient) && (loading || !salariesData) && !salariesData && !error && (
        <PmaSalariesSkeleton />
      )}

      {selectedClient && salariesData && (
        <>
          {/* =========================================================================
              MAIN SECTION: SIDE-BY-SIDE SPLIT LAYOUT (Max 50% screen width on left)
             ========================================================================= */}
          <div
            className="pma-salaries-split"
            style={{
              display: "flex",
              gap: "16px",
              alignItems: "stretch",
              marginBottom: "28px",
            }}
          >
            {/* ── LEFT PANEL: EMPLOYEE INFORMATION ── */}
            <div
              className="pma-salaries-left-pane"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
            >
              {/* Panel Header */}
              <div
                style={{
                  padding: "10px 12px",
                  borderBottom: "1px solid #e2e8f0",
                  background: "#f8fafc",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b" }}>
                    Employee information
                  </span>
                  {/* Category Filter Tabs */}
                  <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", gap: "2px" }}>
                    <button
                      type="button"
                      onClick={() => setEmployeeTab("all")}
                      style={{
                        padding: "3px 8px",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: employeeTab === "all" ? 700 : 500,
                        border: "none",
                        cursor: "pointer",
                        background: employeeTab === "all" ? "#ffffff" : "transparent",
                        color: employeeTab === "all" ? "#0047AB" : "#475569",
                        boxShadow: employeeTab === "all" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      All ({allPopulatedEmployees.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmployeeTab("current")}
                      style={{
                        padding: "3px 8px",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: employeeTab === "current" ? 700 : 500,
                        border: "none",
                        cursor: "pointer",
                        background: employeeTab === "current" ? "#ffffff" : "transparent",
                        color: employeeTab === "current" ? "#166534" : "#475569",
                        boxShadow: employeeTab === "current" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      Current ({currentEmployees.length})
                    </button>
                    <button
                      type="button"
                      onClick={() => setEmployeeTab("former")}
                      style={{
                        padding: "3px 8px",
                        borderRadius: "4px",
                        fontSize: "11px",
                        fontWeight: employeeTab === "former" ? 700 : 500,
                        border: "none",
                        cursor: "pointer",
                        background: employeeTab === "former" ? "#ffffff" : "transparent",
                        color: employeeTab === "former" ? "#b91c1c" : "#475569",
                        boxShadow: employeeTab === "former" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      Former ({formerEmployees.length})
                    </button>
                  </div>
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <DeferredSearchInput
                    resetKey={selectedClient?.clientId || selectedClient?.clientName || ""}
                    type="text"
                    placeholder="Search employee..."
                    value={employeeSearch}
                    onChange={(e) => setEmployeeSearch(e.target.value)}
                    spinnerSize={11}
                    spinnerRight="6px"
                    style={{
                      padding: "4px 8px",
                      fontSize: "12px",
                      borderRadius: "4px",
                      border: "1px solid #cbd5e1",
                      outline: "none",
                      width: "125px",
                    }}
                  />
                  {employeeSearch && (
                    <button
                      onClick={() => setEmployeeSearch("")}
                      style={{ background: "none", border: "none", color: "#64748b", cursor: "pointer", fontSize: "11px" }}
                    >
                      Clear
                    </button>
                  )}
                </div>
              </div>

              {/* Employees Table Container */}
              <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "680px", flex: 1 }}>
                <table
                  data-sum-currency={monthCurrencySym}
                  data-sum-thousands={monthCurrencySym === "€" ? "." : ","}
                  style={{ width: "100%", borderCollapse: "collapse", fontSize: "11px", textAlign: "left" }}
                >
                  <thead>
                    {(() => {
                      const renderEmpSort = (key) =>
                        employeeSort.key === key ? (
                          <span style={{ fontSize: "9px", marginLeft: "3px", color: "#0047AB" }}>
                            {employeeSort.dir === "asc" ? "▲" : "▼"}
                          </span>
                        ) : null;
                      const getEmpAriaSort = (key) =>
                        employeeSort.key === key
                          ? employeeSort.dir === "asc"
                            ? "ascending"
                            : "descending"
                          : "none";
                      return (
                        <tr style={{ background: "#f1f5f9", position: "sticky", top: 0, zIndex: 10, borderBottom: "1px solid #cbd5e1" }}>
                          <th
                            onClick={() => handleToggleEmployeeSort("name")}
                            aria-sort={getEmpAriaSort("name")}
                            title="Sort by name"
                            style={{ padding: "6px 5px", fontWeight: 700, color: "#475569", maxWidth: "98px", minWidth: "68px", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>Name</span>
                            {renderEmpSort("name")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("role")}
                            aria-sort={getEmpAriaSort("role")}
                            title="Sort by role"
                            style={{ padding: "6px 5px", fontWeight: 700, color: "#475569", maxWidth: "88px", minWidth: "58px", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>Role</span>
                            {renderEmpSort("role")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("fteSalary")}
                            aria-sort={getEmpAriaSort("fteSalary")}
                            title="Sort by FTE salary"
                            style={{ padding: "6px 4px", fontWeight: 700, color: "#475569", textAlign: "right", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none" }}
                          >
                            <span>FTE salary</span>
                            {renderEmpSort("fteSalary")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("fte")}
                            aria-sort={getEmpAriaSort("fte")}
                            title="Sort by FTE"
                            style={{ padding: "6px 3px", fontWeight: 700, color: "#475569", textAlign: "center", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>FTE</span>
                            {renderEmpSort("fte")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("startDate")}
                            aria-sort={getEmpAriaSort("startDate")}
                            title="Sort by start date"
                            style={{ padding: "6px 4px", fontWeight: 700, color: "#475569", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>Start</span>
                            {renderEmpSort("startDate")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("endDate")}
                            aria-sort={getEmpAriaSort("endDate")}
                            title="Sort by end date"
                            style={{ padding: "6px 4px", fontWeight: 700, color: "#475569", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>End</span>
                            {renderEmpSort("endDate")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("deliveryPct")}
                            aria-sort={getEmpAriaSort("deliveryPct")}
                            title="Sort by delivery %"
                            style={{ padding: "6px 3px", fontWeight: 700, color: "#475569", textAlign: "center", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none" }}
                          >
                            <span>Del %</span>
                            {renderEmpSort("deliveryPct")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("studentLoan")}
                            aria-sort={getEmpAriaSort("studentLoan")}
                            title="Sort by student loan"
                            style={{ padding: "6px 3px", fontWeight: 700, color: "#475569", textAlign: "center", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>Loan</span>
                            {renderEmpSort("studentLoan")}
                          </th>
                          <th
                            onClick={() => handleToggleEmployeeSort("pension")}
                            aria-sort={getEmpAriaSort("pension")}
                            title="Sort by pension"
                            style={{ padding: "6px 3px", fontWeight: 700, color: "#475569", textAlign: "center", cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" }}
                          >
                            <span>Pens</span>
                            {renderEmpSort("pension")}
                          </th>
                          {isAdmin && (
                            <th style={{ padding: "6px 3px", fontWeight: 700, color: "#475569", textAlign: "center", width: "32px" }}>
                              Edit
                            </th>
                          )}
                        </tr>
                      );
                    })()}
                  </thead>
                  <tbody>
                    {/* Mode 1: Tab === 'all' -> Render Current, then Former */}
                    {employeeTab === "all" && (
                      <>
                        {/* Current Employees Header */}
                        <tr style={{ background: "#f0fdf4", borderBottom: "2px solid #bbf7d0" }}>
                          <td
                            colSpan={isAdmin ? 10 : 9}
                            style={{
                              padding: "8px 12px",
                              fontSize: "12px",
                              fontWeight: 700,
                              color: "#166534",
                              letterSpacing: "0.3px",
                              background: "#f0fdf4",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#16a34a" }} />
                              <span>Current employees ({currentEmployees.length})</span>
                            </div>
                          </td>
                        </tr>
                        {currentEmployees.length === 0 ? (
                          <tr>
                            <td colSpan={isAdmin ? 10 : 9} style={{ padding: "16px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                              No current employees found
                            </td>
                          </tr>
                        ) : (
                          currentEmployees.map((emp, idx) => renderEmployeeRow(emp, false, idx))
                        )}

                        {/* Spacer / divider between current and former employees */}
                        <tr style={{ height: "16px", background: "#ffffff" }}>
                          <td colSpan={isAdmin ? 10 : 9} style={{ height: "16px", border: "none", background: "#ffffff", padding: 0 }} />
                        </tr>

                        {/* Former Employees Header */}
                        <tr style={{ background: "#f1f5f9", borderTop: "1px solid #cbd5e1", borderBottom: "2px solid #cbd5e1" }}>
                          <td
                            colSpan={isAdmin ? 10 : 9}
                            style={{
                              padding: "8px 12px",
                              fontSize: "12px",
                              fontWeight: 700,
                              color: "#475569",
                              letterSpacing: "0.3px",
                              background: "#f1f5f9",
                            }}
                          >
                            <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                              <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#94a3b8" }} />
                              <span>Former employees ({formerEmployees.length})</span>
                            </div>
                          </td>
                        </tr>
                        {formerEmployees.length === 0 ? (
                          <tr>
                            <td colSpan={isAdmin ? 10 : 9} style={{ padding: "16px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                              No former employees
                            </td>
                          </tr>
                        ) : (
                          formerEmployees.map((emp, idx) => renderEmployeeRow(emp, true, idx))
                        )}
                      </>
                    )}

                    {/* Mode 2: Tab === 'current' */}
                    {employeeTab === "current" && (
                      <>
                        {currentEmployees.length === 0 ? (
                          <tr>
                            <td colSpan={isAdmin ? 10 : 9} style={{ padding: "20px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                              No current employees found
                            </td>
                          </tr>
                        ) : (
                          currentEmployees.map((emp, idx) => renderEmployeeRow(emp, false, idx))
                        )}
                      </>
                    )}

                    {/* Mode 3: Tab === 'former' */}
                    {employeeTab === "former" && (
                      <>
                        {formerEmployees.length === 0 ? (
                          <tr>
                            <td colSpan={isAdmin ? 10 : 9} style={{ padding: "20px", textAlign: "center", color: "#94a3b8", fontStyle: "italic" }}>
                              No former employees found
                            </td>
                          </tr>
                        ) : (
                          formerEmployees.map((emp, idx) => renderEmployeeRow(emp, true, idx))
                        )}
                      </>
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* ── RIGHT PANEL: MONTHLY AMOUNTS (7 COLUMNS + NET PAYMENT) + TOTALS & SUMMARY ── */}
            <div
              className="pma-salaries-right-pane"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                display: "flex",
                flexDirection: "column",
                overflow: "visible",
              }}
            >
              {/* Panel Header with Month / Period Navigation */}
              <div
                style={{
                  padding: "10px 14px",
                  borderBottom: "1px solid #e2e8f0",
                  background: "#f8fafc",
                  borderRadius: "8px 8px 0 0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "8px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <span style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b" }}>
                    {isMultiMonth ? "Period totals" : "Monthly actuals"}
                  </span>
                  {!isMultiMonth && currentMonth && (
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "11px",
                        fontWeight: 700,
                        background: currentMonth.isActualMonth ? "#dcfce7" : "#eff6ff",
                        color: currentMonth.isActualMonth ? "#166534" : "#1d4ed8",
                        border: currentMonth.isActualMonth ? "1px solid #bbf7d0" : "1px solid #bfdbfe",
                      }}
                    >
                      {currentMonth.isActualMonth ? "Actuals" : "Forecast"}
                    </span>
                  )}
                  {!isMultiMonth && currentMonth && !currentMonth.isActualMonth && currentMonth.hasForecastOverrides && (
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "11px",
                        fontWeight: 700,
                        background: "#e0e7ff",
                        color: "#3730a3",
                        border: "1px solid #c7d2fe",
                      }}
                    >
                      Edited forecasts
                    </span>
                  )}
                  {!isMultiMonth && forecastInActualRows.length > 0 && (
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "11px",
                        fontWeight: 700,
                        background: "#fffbeb",
                        color: "#92400e",
                        border: "1px solid #fde68a",
                      }}
                    >
                      Partial actuals · {forecastInActualRows.length} on forecast
                    </span>
                  )}
                  {isMultiMonth && displayedPeriod && (
                    <span
                      style={{
                        padding: "2px 8px",
                        borderRadius: "12px",
                        fontSize: "11px",
                        fontWeight: 700,
                        background:
                          displayedPeriod.periodStatus === "actual"
                            ? "#dcfce7"
                            : displayedPeriod.periodStatus === "forecast"
                              ? "#eff6ff"
                              : "#e0e7ff",
                        color:
                          displayedPeriod.periodStatus === "actual"
                            ? "#166534"
                            : displayedPeriod.periodStatus === "forecast"
                              ? "#1d4ed8"
                              : "#3730a3",
                        border:
                          displayedPeriod.periodStatus === "actual"
                            ? "1px solid #bbf7d0"
                            : displayedPeriod.periodStatus === "forecast"
                              ? "1px solid #bfdbfe"
                              : "1px solid #c7d2fe",
                      }}
                    >
                      {displayedPeriod.periodStatus === "actual"
                        ? "Actuals"
                        : displayedPeriod.periodStatus === "forecast"
                          ? "Forecast"
                          : `Mixed · ${displayedPeriod.actualMonthCount} actual, ${displayedPeriod.forecastMonthCount} forecast`}
                    </span>
                  )}
                  <span style={{ fontSize: "12px", color: "#64748b" }}>
                    ({activeMonthAmounts.length} with amounts)
                  </span>
                  {isMultiMonth && activeMonthAmounts.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const allKeys = activeMonthAmounts.map((ea) => getEmpKey(ea, ea.employeeIndex));
                        const allExpanded = allKeys.every((k) => expandedEmpKeys.has(k));
                        setExpandedEmpKeys(allExpanded ? new Set() : new Set(allKeys));
                      }}
                      style={{
                        background: "none",
                        border: "none",
                        padding: "2px 4px",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        color: "#0047AB",
                        cursor: "pointer",
                        textDecoration: "underline",
                      }}
                    >
                      {activeMonthAmounts.every((ea) => expandedEmpKeys.has(getEmpKey(ea, ea.employeeIndex)))
                        ? "Collapse all"
                        : "Expand all"}
                    </button>
                  )}
                </div>

                {/* Period Selector, Arrow Buttons & Edit Actuals Trigger */}
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                  <div ref={periodPickerRef} style={{ position: "relative", display: "flex", alignItems: "center", gap: "6px" }}>
                    {!isMultiMonth && (
                      <button
                        type="button"
                        onClick={() => selectSingleMonth(Math.max(0, selectedMonthIdx - 1))}
                        disabled={selectedMonthIdx <= 0}
                        style={{
                          background: "#fff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "4px",
                          padding: "4px 8px",
                          cursor: selectedMonthIdx <= 0 ? "not-allowed" : "pointer",
                          fontSize: "12px",
                          color: selectedMonthIdx <= 0 ? "#cbd5e1" : "#1e293b",
                          fontWeight: 700,
                        }}
                        title="Previous month"
                      >
                        ◀
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => {
                        setPeriodPickerOpen((prev) => {
                          const next = !prev;
                          if (next) {
                            setPeriodPickerMode(isMultiMonth ? "multi" : "single");
                            setPickerDraftEmpty(false);
                          } else {
                            setPickerDraftEmpty(false);
                          }
                          return next;
                        });
                      }}
                      title={isMultiMonth ? periodInfo.fullTooltip : "Select month or multi-month period"}
                      aria-expanded={periodPickerOpen}
                      aria-haspopup="dialog"
                      style={{
                        padding: "5px 11px",
                        borderRadius: "6px",
                        border: isMultiMonth || periodPickerOpen ? "1px solid #3b82f6" : "1px solid #cbd5e1",
                        background: isMultiMonth ? "#eff6ff" : "#ffffff",
                        fontSize: "13px",
                        fontWeight: 700,
                        color: "#0047AB",
                        cursor: "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        boxShadow: periodPickerOpen ? "0 0 0 2px rgba(59, 130, 246, 0.2)" : "none",
                      }}
                    >
                      <span>
                        {isMultiMonth
                          ? periodInfo.shortLabel
                          : `${currentMonth?.label || "Select month"} (${currentMonth?.isActualMonth ? "Actuals" : currentMonth?.hasForecastOverrides ? "Forecast · edited" : "Forecast"})`}
                      </span>
                      <span style={{ fontSize: "10px", color: "#64748b" }}>{periodPickerOpen ? "▴" : "▾"}</span>
                    </button>

                    {!isMultiMonth && (
                      <button
                        type="button"
                        onClick={() => selectSingleMonth(Math.min(allMonths.length - 1, selectedMonthIdx + 1))}
                        disabled={selectedMonthIdx >= allMonths.length - 1}
                        style={{
                          background: "#fff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "4px",
                          padding: "4px 8px",
                          cursor: selectedMonthIdx >= allMonths.length - 1 ? "not-allowed" : "pointer",
                          fontSize: "12px",
                          color: selectedMonthIdx >= allMonths.length - 1 ? "#cbd5e1" : "#1e293b",
                          fontWeight: 700,
                        }}
                        title="Next month"
                      >
                        ▶
                      </button>
                    )}

                    {isMultiMonth && (
                      <button
                        type="button"
                        onClick={() => {
                          selectSingleMonth(selectedMonthIdx);
                          setPeriodPickerMode("single");
                          setPeriodPickerOpen(false);
                        }}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "#475569",
                          cursor: "pointer",
                        }}
                        title={`Return to single month view (${currentMonth?.label || ""})`}
                      >
                        Single month
                      </button>
                    )}

                    {/* Period Picker Popover */}
                    {periodPickerOpen && (
                      <div
                        role="dialog"
                        aria-label="Select period"
                        style={{
                          position: "absolute",
                          top: "calc(100% + 6px)",
                          right: 0,
                          zIndex: 60,
                          width: "min(92vw, 450px)",
                          background: "#ffffff",
                          border: "1px solid #cbd5e1",
                          borderRadius: "10px",
                          boxShadow: "0 16px 32px rgba(15, 23, 42, 0.16)",
                          overflow: "hidden",
                        }}
                      >
                        {/* Popover Header */}
                        <div
                          style={{
                            padding: "10px 14px",
                            background: "#f8fafc",
                            borderBottom: "1px solid #e2e8f0",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "8px" }}>
                            <div style={{ display: "inline-flex", background: "#e2e8f0", padding: "2px", borderRadius: "6px", gap: "2px" }}>
                              <button
                                type="button"
                                onClick={() => {
                                  setPeriodPickerMode("single");
                                  setPickerDraftEmpty(false);
                                }}
                                style={{
                                  padding: "3px 9px",
                                  borderRadius: "4px",
                                  border: "none",
                                  fontSize: "11.5px",
                                  fontWeight: periodPickerMode === "single" ? 700 : 500,
                                  cursor: "pointer",
                                  background: periodPickerMode === "single" ? "#ffffff" : "transparent",
                                  color: periodPickerMode === "single" ? "#0047AB" : "#475569",
                                  boxShadow: periodPickerMode === "single" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                                }}
                              >
                                Single month
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  setPeriodPickerMode("multi");
                                  setPickerDraftEmpty(false);
                                }}
                                style={{
                                  padding: "3px 9px",
                                  borderRadius: "4px",
                                  border: "none",
                                  fontSize: "11.5px",
                                  fontWeight: periodPickerMode === "multi" ? 700 : 500,
                                  cursor: "pointer",
                                  background: periodPickerMode === "multi" ? "#ffffff" : "transparent",
                                  color: periodPickerMode === "multi" ? "#0047AB" : "#475569",
                                  boxShadow: periodPickerMode === "multi" ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                                }}
                              >
                                Multiple months
                              </button>
                            </div>

                            {periodPickerMode === "multi" && (
                              <button
                                type="button"
                                onClick={() => setPickerDraftEmpty(true)}
                                style={{
                                  background: "none",
                                  border: "none",
                                  fontSize: "11.5px",
                                  fontWeight: 600,
                                  color: "#64748b",
                                  cursor: "pointer",
                                  textDecoration: "underline",
                                }}
                              >
                                Clear
                              </button>
                            )}
                          </div>
                          <div style={{ marginTop: "6px", fontSize: "11px", color: "#64748b" }}>
                            {periodPickerMode === "single"
                              ? "Click a month to view it, or choose a preset or Shift-click for multiple months."
                              : "Click months to toggle, or Shift-click to select a range."}
                          </div>
                        </div>

                        {/* FY Groups & Month Grid */}
                        <div style={{ maxHeight: "380px", overflowY: "auto", padding: "12px 14px", display: "flex", flexDirection: "column", gap: "12px" }}>
                          {fyGroups.map((fy) => {
                            const selectedSet = new Set(pickerDraftEmpty ? [] : normalizedSelectedIndices);
                            const isFullFyActive =
                              !pickerDraftEmpty &&
                              fy.monthIndices.length > 0 &&
                              fy.monthIndices.every((idx) => selectedSet.has(idx)) &&
                              selectedSet.size === fy.monthIndices.length;

                            return (
                              <div
                                key={fy.fyIndex}
                                style={{
                                  border: "1px solid #e2e8f0",
                                  borderRadius: "8px",
                                  padding: "9px 10px",
                                  background: "#ffffff",
                                }}
                              >
                                {/* FY Header + Presets */}
                                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "6px", marginBottom: "8px" }}>
                                  <span style={{ fontSize: "12px", fontWeight: 700, color: "#1e293b" }}>{fy.label}</span>
                                  <div style={{ display: "flex", alignItems: "center", gap: "4px", flexWrap: "wrap" }}>
                                    <button
                                      type="button"
                                      onClick={() => {
                                        setPeriodPickerMode("multi");
                                        applyMultiMonthIndices(fy.monthIndices, { syncFyIndex: fy.fyIndex });
                                      }}
                                      style={{
                                        padding: "2px 7px",
                                        borderRadius: "4px",
                                        fontSize: "10.5px",
                                        fontWeight: 700,
                                        cursor: "pointer",
                                        border: isFullFyActive ? "1px solid #0047AB" : "1px solid #bfdbfe",
                                        background: isFullFyActive ? "#0047AB" : "#eff6ff",
                                        color: isFullFyActive ? "#ffffff" : "#0047AB",
                                      }}
                                    >
                                      Full FY
                                    </button>
                                    {fy.quarters.map((q) => {
                                      const isQActive =
                                        !pickerDraftEmpty &&
                                        q.monthIndices.length > 0 &&
                                        q.monthIndices.every((idx) => selectedSet.has(idx)) &&
                                        selectedSet.size === q.monthIndices.length;
                                      return (
                                        <button
                                          key={q.label}
                                          type="button"
                                          onClick={() => {
                                            setPeriodPickerMode("multi");
                                            applyMultiMonthIndices(q.monthIndices, { syncFyIndex: fy.fyIndex });
                                          }}
                                          style={{
                                            padding: "2px 6px",
                                            borderRadius: "4px",
                                            fontSize: "10.5px",
                                            fontWeight: 600,
                                            cursor: "pointer",
                                            border: isQActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                                            background: isQActive ? "#0047AB" : "#f8fafc",
                                            color: isQActive ? "#ffffff" : "#475569",
                                          }}
                                        >
                                          {q.label}
                                        </button>
                                      );
                                    })}
                                    {fy.actualMonthIndices.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setPeriodPickerMode("multi");
                                          applyMultiMonthIndices(fy.actualMonthIndices, { syncFyIndex: fy.fyIndex });
                                        }}
                                        style={{
                                          padding: "2px 6px",
                                          borderRadius: "4px",
                                          fontSize: "10.5px",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                          border: "1px solid #bbf7d0",
                                          background: "#f0fdf4",
                                          color: "#166534",
                                        }}
                                      >
                                        Actuals
                                      </button>
                                    )}
                                    {fy.forecastMonthIndices.length > 0 && fy.actualMonthIndices.length > 0 && (
                                      <button
                                        type="button"
                                        onClick={() => {
                                          setPeriodPickerMode("multi");
                                          applyMultiMonthIndices(fy.forecastMonthIndices, { syncFyIndex: fy.fyIndex });
                                        }}
                                        style={{
                                          padding: "2px 6px",
                                          borderRadius: "4px",
                                          fontSize: "10.5px",
                                          fontWeight: 600,
                                          cursor: "pointer",
                                          border: "1px solid #bfdbfe",
                                          background: "#eff6ff",
                                          color: "#1d4ed8",
                                        }}
                                      >
                                        Forecast
                                      </button>
                                    )}
                                  </div>
                                </div>

                                {/* 6-column Month Grid */}
                                <div style={{ display: "grid", gridTemplateColumns: "repeat(6, minmax(0, 1fr))", gap: "5px" }}>
                                  {fy.months.map((m) => {
                                    const isSelected = !pickerDraftEmpty && selectedSet.has(m.globalIdx);
                                    const dotColor = m.isActualMonth
                                      ? isSelected ? "#86efac" : "#16a34a"
                                      : m.hasForecastOverrides
                                        ? isSelected ? "#c7d2fe" : "#4f46e5"
                                        : isSelected ? "#93c5fd" : "#3b82f6";
                                    return (
                                      <button
                                        key={m.label + m.globalIdx}
                                        type="button"
                                        onClick={(e) => {
                                          const idx = m.globalIdx;
                                          if (e.shiftKey && lastClickedMonthIdx !== null) {
                                            const start = Math.min(lastClickedMonthIdx, idx);
                                            const end = Math.max(lastClickedMonthIdx, idx);
                                            const range = Array.from({ length: end - start + 1 }, (_, k) => start + k);
                                            setPeriodPickerMode("multi");
                                            applyMultiMonthIndices(range);
                                            return;
                                          }
                                          if (periodPickerMode === "single") {
                                            selectSingleMonth(idx);
                                            setPeriodPickerOpen(false);
                                            return;
                                          }
                                          if (pickerDraftEmpty) {
                                            setSelectedMonthIndices([idx]);
                                            setPickerDraftEmpty(false);
                                            setExpandedEmpKeys(new Set());
                                            setLastClickedMonthIdx(idx);
                                            return;
                                          }
                                          const nextSet = new Set(normalizedSelectedIndices);
                                          if (nextSet.has(idx)) {
                                            if (nextSet.size <= 1) {
                                              setPickerDraftEmpty(true);
                                              setLastClickedMonthIdx(idx);
                                              return;
                                            }
                                            nextSet.delete(idx);
                                          } else {
                                            nextSet.add(idx);
                                          }
                                          applyMultiMonthIndices(Array.from(nextSet));
                                          setLastClickedMonthIdx(idx);
                                        }}
                                        style={{
                                          padding: "5px 4px",
                                          borderRadius: "5px",
                                          border: isSelected ? "1px solid #0047AB" : "1px solid #e2e8f0",
                                          background: isSelected ? "#0047AB" : "#f8fafc",
                                          color: isSelected ? "#ffffff" : "#1e293b",
                                          fontSize: "11px",
                                          fontWeight: isSelected ? 700 : 600,
                                          cursor: "pointer",
                                          display: "inline-flex",
                                          alignItems: "center",
                                          justifyContent: "center",
                                          gap: "4px",
                                          whiteSpace: "nowrap",
                                        }}
                                        title={`${m.label} (${m.isActualMonth ? "Actuals" : m.hasForecastOverrides ? "Edited forecast" : "Forecast"})`}
                                      >
                                        <span
                                          style={{
                                            width: "6px",
                                            height: "6px",
                                            borderRadius: "50%",
                                            background: dotColor,
                                            flexShrink: 0,
                                          }}
                                        />
                                        <span>{m.label}</span>
                                      </button>
                                    );
                                  })}
                                </div>
                              </div>
                            );
                          })}
                        </div>

                        {/* Popover Footer */}
                        <div
                          style={{
                            padding: "8px 14px",
                            background: "#f8fafc",
                            borderTop: "1px solid #e2e8f0",
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: "8px",
                            flexWrap: "wrap",
                          }}
                        >
                          <div style={{ display: "flex", alignItems: "center", gap: "10px", fontSize: "10.5px", color: "#64748b" }}>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                              <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#16a34a" }} />
                              Actual
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                              <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#3b82f6" }} />
                              Forecast
                            </span>
                            <span style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                              <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: "#4f46e5" }} />
                              Edited forecast
                            </span>
                          </div>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                            <span style={{ fontSize: "11px", fontWeight: 600, color: "#475569" }}>
                              {pickerDraftEmpty ? "0 selected" : `${normalizedSelectedIndices.length} selected`}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setPeriodPickerOpen(false);
                                setPickerDraftEmpty(false);
                              }}
                              style={{
                                padding: "4px 10px",
                                borderRadius: "5px",
                                border: "none",
                                background: "#0047AB",
                                color: "#ffffff",
                                fontSize: "11.5px",
                                fontWeight: 600,
                                cursor: "pointer",
                              }}
                            >
                              Done
                            </button>
                          </div>
                        </div>
                      </div>
                    )}
                  </div>

                  {isAdmin && !user?.isReadOnly && allMonths.filter((m) => m?.isoMonth).length > 1 && (
                    <button
                      type="button"
                      onClick={openCopyMonthModal}
                      disabled={loading || saving || savingActuals || copyingMonth}
                      style={{
                        padding: "5px 9px",
                        background: "#f8fafc",
                        border: "1px solid #cbd5e1",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "#334155",
                        cursor: loading || saving || savingActuals || copyingMonth ? "not-allowed" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                      title="Copy all employee salary actuals from one month onto another month"
                    >
                      <span>Copy month</span>
                    </button>
                  )}

                  {!isMultiMonth && isAdmin && !user?.isReadOnly && currentMonth?.isoMonth && (
                    <button
                      type="button"
                      onClick={() =>
                        setOneOffBonusesOpen({
                          initialTab: "add",
                          initialMonthKey: currentMonth.isoMonth,
                        })
                      }
                      disabled={loading || saving || savingActuals}
                      style={{
                        padding: "5px 9px",
                        background: "#ecfdf5",
                        border: "1px solid #6ee7b7",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "#065f46",
                        cursor: loading || saving || savingActuals ? "not-allowed" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                      }}
                      title={`Add or manage one-off bonuses for ${currentMonth.label}`}
                    >
                      <span>+ One-off bonuses</span>
                    </button>
                  )}

                  {!isMultiMonth && isAdmin && currentMonth && (currentMonth.isoMonth || currentMonth.colStartLetter) && (
                    <button
                      type="button"
                      onClick={() => openEditActualsModal(null, 0)}
                      disabled={loading || saving || savingActuals}
                      style={{
                        padding: "5px 9px",
                        background: "#eff6ff",
                        border: "1px solid #93c5fd",
                        borderRadius: "6px",
                        fontSize: "12px",
                        fontWeight: 700,
                        color: "#0047AB",
                        cursor: loading || saving || savingActuals ? "not-allowed" : "pointer",
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "5px",
                        transition: "background 0.15s, border-color 0.15s",
                      }}
                      onMouseEnter={(e) => {
                        if (!(loading || saving || savingActuals)) {
                          e.currentTarget.style.background = "#dbeafe";
                          e.currentTarget.style.borderColor = "#60a5fa";
                        }
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.background = "#eff6ff";
                        e.currentTarget.style.borderColor = "#93c5fd";
                      }}
                      title={`Edit actual payroll figures for ${currentMonth.label}`}
                    >
                      <span>✎</span>
                      <span>Edit actuals</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Partial actuals warning banner */}
              {!isMultiMonth && forecastInActualRows.length > 0 && (
                <div
                  style={{
                    padding: "8px 14px",
                    background: "#fffbeb",
                    borderBottom: "1px solid #fde68a",
                    fontSize: "12px",
                    color: "#92400e",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "8px",
                    flexWrap: "wrap",
                  }}
                >
                  <span>
                    <strong>Partial actuals:</strong> {forecastInActualRows.map((r) => r.name).join(", ")}{" "}
                    {forecastInActualRows.length === 1 ? "has" : "have"} no actuals entered for {currentMonth?.label} and {forecastInActualRows.length === 1 ? "is" : "are"} still pulling forecast figures.
                  </span>
                </div>
              )}
              {isMultiMonth && displayedPeriod?.partialActualMonthLabels?.length > 0 && (
                <div
                  style={{
                    padding: "8px 14px",
                    background: "#fffbeb",
                    borderBottom: "1px solid #fde68a",
                    fontSize: "12px",
                    color: "#92400e",
                  }}
                >
                  Note: includes partial actuals in {displayedPeriod.partialActualMonthLabels.join(", ")} (some employees are still using forecast figures).
                </div>
              )}

              {!isMultiMonth && currentMonth?.oneOffBonusSummary?.itemCount > 0 && (
                <div
                  style={{
                    padding: "8px 14px",
                    background: "#ecfdf5",
                    borderBottom: "1px solid #a7f3d0",
                    fontSize: "12px",
                    color: "#065f46",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: "10px",
                    flexWrap: "wrap",
                  }}
                >
                  <span>
                    <strong>One-off bonuses ({currentMonth.label}):</strong>{" "}
                    {currentMonth.oneOffBonusSummary.formattedTotal} across{" "}
                    {currentMonth.oneOffBonusSummary.employeeCount}{" "}
                    {currentMonth.oneOffBonusSummary.employeeCount === 1 ? "employee" : "employees"}
                  </span>
                  {isAdmin && !user?.isReadOnly && (
                    <button
                      type="button"
                      onClick={() =>
                        setOneOffBonusesOpen({
                          initialTab: "existing",
                          initialMonthKey: currentMonth.isoMonth || "",
                        })
                      }
                      style={{
                        padding: "3px 10px",
                        borderRadius: "5px",
                        border: "1px solid #6ee7b7",
                        background: "#ffffff",
                        color: "#065f46",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Manage bonuses
                    </button>
                  )}
                </div>
              )}

              {/* Amounts Table Container */}
              <div style={{ overflowX: "auto", overflowY: "auto", maxHeight: "420px" }}>
                <table
                  className="pma-salaries-amounts-table"
                  data-sum-currency={monthCurrencySym}
                  data-sum-thousands={monthCurrencySym === "€" ? "." : ","}
                  data-sum-decimals="2"
                  style={{ width: "100%", borderCollapse: "collapse", fontSize: "11.5px", textAlign: "right", fontVariantNumeric: "tabular-nums" }}
                >
                  <thead>
                    <tr style={{ background: "#f1f5f9", position: "sticky", top: 0, zIndex: 10, borderBottom: "1px solid #cbd5e1", fontSize: "11px", lineHeight: 1.2 }}>
                      <th style={{ padding: "7px 6px", textAlign: "left", fontWeight: 700, color: "#475569" }}>Employee</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Gross salary</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Ee NICs</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Er NICs</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Stud. Loan</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Ee Pens.</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>Er Pens.</th>
                      <th style={{ padding: "7px 4px", fontWeight: 700, color: "#475569" }}>PAYE</th>
                      <th style={{ padding: "7px 5px", fontWeight: 700, color: "#475569", borderLeft: "1px solid #e2e8f0" }}>Net payment</th>
                      <th style={{ padding: "7px 5px", textAlign: "center", fontWeight: 700, color: "#475569" }}>Type</th>
                    </tr>
                  </thead>
                  <tbody>
                    {activeMonthAmounts.length === 0 ? (
                      <tr>
                        <td colSpan={10} style={{ textAlign: "center", padding: "28px", color: "#64748b", fontStyle: "italic" }}>
                          No employees with recorded amounts for {isMultiMonth ? periodInfo.shortLabel : (currentMonth?.label || "this month")}
                        </td>
                      </tr>
                    ) : isMultiMonth ? (
                      activeMonthAmounts.map((ea) => {
                        const isHovered = hoveredRowIndex === ea.employeeIndex;
                        const rowKey = getEmpKey(ea, ea.employeeIndex);
                        const isExpanded = expandedEmpKeys.has(rowKey);
                        const breakdownItems = Array.isArray(ea.monthlyBreakdown) ? ea.monthlyBreakdown : [];
                        const filterZeroRows = normalizedSelectedIndices.length > 12;
                        const visibleBreakdown = filterZeroRows
                          ? breakdownItems.filter((item) => item.hasAmounts)
                          : breakdownItems;
                        const skippedBreakdownCount = breakdownItems.length - visibleBreakdown.length;
                        const pillStyle =
                          ea.type === "actual"
                            ? { bg: "#dcfce7", color: "#166534", label: "Actual" }
                            : ea.type === "forecast_override"
                              ? { bg: "#e0e7ff", color: "#3730a3", label: "Edited forecast" }
                              : ea.type === "mixed"
                                ? { bg: "#fef3c7", color: "#92400e", label: "Mixed" }
                                : { bg: "#eff6ff", color: "#2563eb", label: "Forecast" };

                        return (
                          <React.Fragment key={rowKey}>
                            <tr
                              onClick={() => toggleExpandedEmp(rowKey)}
                              onMouseEnter={() => setHoveredRowIndex(ea.employeeIndex)}
                              onMouseLeave={() => setHoveredRowIndex(null)}
                              title="Click to expand monthly breakdown"
                              style={{
                                background: isExpanded
                                  ? "#eff6ff"
                                  : isHovered
                                    ? "#f0f7ff"
                                    : ea.employeeIndex % 2 === 0
                                      ? "#ffffff"
                                      : "#fafafa",
                                borderBottom: "1px solid #f1f5f9",
                                cursor: "pointer",
                                transition: "background 0.1s",
                              }}
                            >
                              <td style={{ padding: "5px 6px", textAlign: "left", fontWeight: 600, color: "#1e293b", whiteSpace: "normal", wordBreak: "break-word", lineHeight: 1.25, maxWidth: "130px" }}>
                                <span
                                  style={{
                                    display: "inline-block",
                                    width: "14px",
                                    color: "#64748b",
                                    fontSize: "11px",
                                  }}
                                >
                                  {isExpanded ? "▾" : "▸"}
                                </span>
                                <span>{ea.name}</span>
                                {ea.activeMonthCount < normalizedSelectedIndices.length && (
                                  <span style={{ marginLeft: "6px", fontSize: "10.5px", fontWeight: 500, color: "#64748b" }}>
                                    {ea.activeMonthCount}/{normalizedSelectedIndices.length} mos
                                  </span>
                                )}
                              </td>
                              <td data-sum-key={`sal_mm:${rowKey}:salary`} data-sum-value={parseNum(ea.salary)} style={{ padding: "5px 4px", color: "#0f172a", fontWeight: 600, whiteSpace: "nowrap" }}>
                                {ea.salary}
                              </td>
                              <td data-sum-key={`sal_mm:${rowKey}:eeNic`} data-sum-value={parseNum(ea.eeNic)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.eeNic}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:erNic`} data-sum-value={parseNum(ea.erNic)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.erNic}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:studentLoan`} data-sum-value={parseNum(ea.studentLoan)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.studentLoan}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:eePension`} data-sum-value={parseNum(ea.eePension)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.eePension}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:erPension`} data-sum-value={parseNum(ea.erPension)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.erPension}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:paye`} data-sum-value={parseNum(ea.paye)} style={{ padding: "5px 4px", color: "#475569", whiteSpace: "nowrap" }}>{ea.paye}</td>
                              <td data-sum-key={`sal_mm:${rowKey}:netPayment`} data-sum-value={parseNum(ea.netPayment)} style={{ padding: "5px 5px", color: "#0f172a", fontWeight: 600, whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}>
                                {ea.netPayment}
                              </td>
                              <td style={{ padding: "5px 4px", textAlign: "center" }}>
                                <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: "3px" }}>
                                  <span
                                    title={ea.typeSummary || undefined}
                                    style={{
                                      display: "inline-block",
                                      padding: "1px 6px",
                                      borderRadius: "10px",
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      background: pillStyle.bg,
                                      color: pillStyle.color,
                                      whiteSpace: "nowrap",
                                    }}
                                  >
                                    {pillStyle.label}
                                  </span>
                                  {ea.typeSummary && (
                                    <span style={{ fontSize: "10px", color: "#64748b", whiteSpace: "nowrap" }}>
                                      {ea.typeSummary}
                                    </span>
                                  )}
                                </div>
                              </td>
                            </tr>

                            {isExpanded && (
                              <>
                                {visibleBreakdown.map((item) => {
                                  const subPill =
                                    item.isActual
                                      ? { bg: "#dcfce7", color: "#166534", label: "Actual" }
                                      : item.isForecastOverride
                                        ? { bg: "#e0e7ff", color: "#3730a3", label: "Edited forecast" }
                                        : { bg: "#eff6ff", color: "#2563eb", label: "Forecast" };
                                  return (
                                    <tr
                                      key={`${rowKey}_sub_${item.monthIndex}`}
                                      style={{
                                        background: "#f8fafc",
                                        borderBottom: "1px solid #eef2f6",
                                        fontSize: "11px",
                                      }}
                                    >
                                      <td
                                        style={{
                                          padding: "4px 6px 4px 20px",
                                          textAlign: "left",
                                          fontWeight: 600,
                                          color: item.hasAmounts ? "#334155" : "#94a3b8",
                                          borderLeft: "3px solid #93c5fd",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        {item.label}
                                      </td>
                                      {item.hasAmounts ? (
                                        <>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:salary`} data-sum-value={parseNum(item.salary)} style={{ padding: "4px 4px", color: "#1e293b", fontWeight: 600, whiteSpace: "nowrap" }}>{item.salary}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:eeNic`} data-sum-value={parseNum(item.eeNic)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.eeNic}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:erNic`} data-sum-value={parseNum(item.erNic)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.erNic}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:studentLoan`} data-sum-value={parseNum(item.studentLoan)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.studentLoan}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:eePension`} data-sum-value={parseNum(item.eePension)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.eePension}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:erPension`} data-sum-value={parseNum(item.erPension)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.erPension}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:paye`} data-sum-value={parseNum(item.paye)} style={{ padding: "4px 4px", color: "#64748b", whiteSpace: "nowrap" }}>{item.paye}</td>
                                          <td data-sum-key={`sal_sub:${rowKey}:${item.monthIndex}:netPayment`} data-sum-value={parseNum(item.netPayment)} style={{ padding: "4px 5px", color: "#1e293b", fontWeight: 600, whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}>
                                            {item.netPayment}
                                          </td>
                                          <td style={{ padding: "4px 4px", textAlign: "center", whiteSpace: "nowrap" }}>
                                            <span
                                              style={{
                                                display: "inline-block",
                                                padding: "1px 5px",
                                                borderRadius: "8px",
                                                fontSize: "9.5px",
                                                fontWeight: 700,
                                                background: subPill.bg,
                                                color: subPill.color,
                                              }}
                                            >
                                              {subPill.label}
                                            </span>
                                          </td>
                                        </>
                                      ) : (
                                        <>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 4px", color: "#cbd5e1" }}>—</td>
                                          <td style={{ padding: "4px 5px", color: "#cbd5e1", borderLeft: "1px solid #e2e8f0" }}>—</td>
                                          <td style={{ padding: "4px 4px", textAlign: "center", color: "#cbd5e1" }}>—</td>
                                        </>
                                      )}
                                    </tr>
                                  );
                                })}
                                {skippedBreakdownCount > 0 && (
                                  <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                                    <td
                                      colSpan={10}
                                      style={{
                                        padding: "4px 10px 4px 26px",
                                        textAlign: "left",
                                        fontSize: "10.5px",
                                        fontStyle: "italic",
                                        color: "#64748b",
                                        borderLeft: "3px solid #cbd5e1",
                                      }}
                                    >
                                      No recorded amounts in {skippedBreakdownCount} other selected {skippedBreakdownCount === 1 ? "month" : "months"}.
                                    </td>
                                  </tr>
                                )}
                              </>
                            )}
                          </React.Fragment>
                        );
                      })
                    ) : (
                      activeMonthAmounts.map((ea) => {
                        const isHovered = hoveredRowIndex === ea.employeeIndex;
                        const rowKey = getEmpKey(ea, ea.employeeIndex);
                        const canEditForecast = Boolean(isAdmin && !user?.isReadOnly && !ea.isActual && currentMonth?.isoMonth);
                        const canEditActualRow = Boolean(
                          isAdmin && !user?.isReadOnly && ea.isActual && (currentMonth?.isoMonth || currentMonth?.colStartLetter)
                        );
                        const isSalaryHovered = canEditForecast && hoveredSalaryCell === rowKey;
                        const actualRowFields = [
                          { idx: 1, val: ea.eeNic },
                          { idx: 2, val: ea.erNic },
                          { idx: 3, val: ea.studentLoan },
                          { idx: 4, val: ea.eePension },
                          { idx: 5, val: ea.erPension },
                          { idx: 6, val: ea.paye },
                        ];
                        const empNetPayment =
                          ea.netPayment !== undefined && ea.netPayment !== null && ea.netPayment !== ""
                            ? ea.netPayment
                            : formatSignedCurrency(
                                parseNum(ea.salary) -
                                  parseNum(ea.eeNic) -
                                  parseNum(ea.studentLoan) -
                                  parseNum(ea.eePension) -
                                  parseNum(ea.paye),
                                monthCurrencySym
                              );
                        const hasManualOverride =
                          ea.isManualForecastOverride !== undefined
                            ? Boolean(ea.isManualForecastOverride)
                            : Boolean(ea.isForecastOverride && !ea.hasCommissionForecast);
                        const commTooltip = ea.hasCommissionForecast
                          ? [
                              ea.commissionBaseSalary ? `Base salary: ${ea.commissionBaseSalary}` : null,
                              ea.commissionFormatted ? `Commission forecast: ${ea.commissionFormatted}` : null,
                              ...(Array.isArray(ea.commissionItems)
                                ? ea.commissionItems.slice(0, 4).map((ci) =>
                                    ci?.jobName ? `• ${ci.jobName}${ci.customerName ? ` (${ci.customerName})` : ""}: £${Number(ci.amount || 0).toLocaleString("en-GB", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null
                                  )
                                : []),
                            ]
                              .filter(Boolean)
                              .join("\n")
                          : "";
                        const bonusTooltip = ea.hasOneOffBonus
                          ? [
                              ea.bonusBaseSalaryFormatted ? `Base forecast: ${ea.bonusBaseSalaryFormatted}` : null,
                              ea.bonusFormatted ? `One-off bonuses: +${ea.bonusFormatted}` : null,
                              ...(Array.isArray(ea.bonusItems)
                                ? ea.bonusItems.slice(0, 5).map((bi) => {
                                    const tag = bi?.label || bi?.note || "Bonus";
                                    const amt = Number(bi?.amount || 0).toLocaleString("en-GB", {
                                      minimumFractionDigits: 2,
                                      maximumFractionDigits: 2,
                                    });
                                    return `• ${tag}: ${monthCurrencySym}${amt}`;
                                  })
                                : []),
                            ]
                              .filter(Boolean)
                              .join("\n")
                          : "";
                        return (
                          <tr
                            key={rowKey}
                            onMouseEnter={() => setHoveredRowIndex(ea.employeeIndex)}
                            onMouseLeave={() => setHoveredRowIndex(null)}
                            style={{
                              background: isHovered
                                ? "#f0f7ff"
                                : ea.employeeIndex % 2 === 0
                                  ? "#ffffff"
                                  : "#fafafa",
                              borderBottom: "1px solid #f1f5f9",
                              transition: "background 0.1s",
                            }}
                          >
                            <td style={{ padding: "5px 6px", textAlign: "left", fontWeight: 600, color: "#1e293b", whiteSpace: "normal", wordBreak: "break-word", lineHeight: 1.25, maxWidth: "125px" }}>
                              {ea.name}
                            </td>
                            <td
                              data-sum-key={`sal_1m:${rowKey}:salary`}
                              data-sum-value={parseNum(ea.salary)}
                              onClick={() => {
                                if (canEditActualRow && !savingActuals) {
                                  openEditActualsModal(rowKey, 0);
                                  return;
                                }
                                if (!canEditForecast || savingForecast) return;
                                const numSal = ea.hasOneOffBonus
                                  ? Number(ea.bonusBaseSalary ?? 0)
                                  : parseNum(ea.salary);
                                const initForecast = {
                                  employee: ea,
                                  monthIndex: selectedMonthIdx,
                                  monthLabel: currentMonth?.label || "",
                                  isoMonth: currentMonth?.isoMonth || "",
                                  salaryInput: Number.isFinite(numSal) ? String(numSal) : "",
                                  applyScope: "single",
                                  endMonthIndex: selectedMonthIdx,
                                };
                                forecastBaselineRef.current = JSON.stringify({
                                  salaryInput: initForecast.salaryInput,
                                  applyScope: initForecast.applyScope,
                                  endMonthIndex: initForecast.endMonthIndex,
                                });
                                setEditingForecastSalary(initForecast);
                              }}
                              onMouseEnter={() => {
                                if (canEditActualRow) setHoveredActualCell({ rowKey, fieldIdx: 0 });
                                else if (canEditForecast) setHoveredSalaryCell(rowKey);
                              }}
                              onMouseLeave={() => {
                                if (canEditActualRow) {
                                  setHoveredActualCell((prev) =>
                                    prev?.rowKey === rowKey && prev?.fieldIdx === 0 ? null : prev
                                  );
                                }
                                setHoveredSalaryCell((prev) => (prev === rowKey ? null : prev));
                              }}
                              title={
                                canEditActualRow
                                  ? `Click to edit actuals for ${ea.name}`
                                  : canEditForecast
                                    ? `Click to edit forecast salary for ${ea.name}`
                                    : undefined
                              }
                              style={{
                                padding: "5px 4px",
                                color: ea.isForecastOverride ? "#3730a3" : "#0f172a",
                                fontWeight: 600,
                                cursor: canEditActualRow || canEditForecast ? "pointer" : "default",
                                background:
                                  (canEditActualRow && hoveredActualCell?.rowKey === rowKey && hoveredActualCell?.fieldIdx === 0) ||
                                  isSalaryHovered
                                    ? "#dbeafe"
                                    : ea.isForecastOverride
                                      ? "#eef2ff"
                                      : "transparent",
                                borderRadius: canEditActualRow || canEditForecast ? "4px" : undefined,
                                transition: "background 0.15s",
                              }}
                            >
                              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: "3px", whiteSpace: "nowrap" }}>
                                  <span>{ea.salary || "-"}</span>
                                  {canEditForecast && (
                                    <span
                                      style={{
                                        fontSize: "10px",
                                        color: isSalaryHovered ? "#1d4ed8" : "#94a3b8",
                                        opacity: isSalaryHovered || ea.isForecastOverride ? 1 : 0.65,
                                      }}
                                    >
                                      ✎
                                    </span>
                                  )}
                                </div>
                                {!ea.isActual && ((ea.hasOneOffBonus && ea.bonusFormatted) || (ea.hasCommissionForecast && ea.commissionFormatted) || ea.hasTemporaryAdjustment) && (
                                  <div style={{ display: "flex", flexWrap: "wrap", justifyContent: "flex-end", gap: "2px" }}>
                                    {ea.hasTemporaryAdjustment && (
                                      <span
                                        title={
                                          (ea.temporaryAdjustmentSummary || "Temporary salary adjustment active") +
                                          (Number(ea.statutoryRecoveryAmount || 0) > 0.005
                                            ? ` · HMRC recovery: -${formatSignedCurrency(ea.statutoryRecoveryAmount, monthCurrencySym)}`
                                            : "")
                                        }
                                        style={{
                                          display: "inline-block",
                                          padding: "1px 5px",
                                          borderRadius: "999px",
                                          fontSize: "9.5px",
                                          lineHeight: 1.25,
                                          fontWeight: 700,
                                          background: "#fef3c7",
                                          color: "#92400e",
                                          border: "1px solid #fcd34d",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        Leave / temp adj.
                                      </span>
                                    )}
                                    {ea.hasOneOffBonus && ea.bonusFormatted && (
                                      <span
                                        title={bonusTooltip}
                                        style={{
                                          display: "inline-block",
                                          padding: "1px 5px",
                                          borderRadius: "999px",
                                          fontSize: "9.5px",
                                          lineHeight: 1.25,
                                          fontWeight: 700,
                                          background: "#ecfdf5",
                                          color: "#065f46",
                                          border: "1px solid #a7f3d0",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        +{ea.bonusFormatted} bonus
                                      </span>
                                    )}
                                    {ea.hasCommissionForecast && ea.commissionFormatted && (
                                      <span
                                        title={commTooltip}
                                        style={{
                                          display: "inline-block",
                                          padding: "1px 5px",
                                          borderRadius: "999px",
                                          fontSize: "9.5px",
                                          lineHeight: 1.25,
                                          fontWeight: 700,
                                          background: "#eef2ff",
                                          color: "#3730a3",
                                          border: "1px solid #c7d2fe",
                                          whiteSpace: "nowrap",
                                        }}
                                      >
                                        +{ea.commissionFormatted} comm.
                                      </span>
                                    )}
                                  </div>
                                )}
                              </div>
                            </td>
                            {actualRowFields.map(({ idx: fIdx, val: fVal }) => {
                              const isActualCellHovered =
                                canEditActualRow &&
                                hoveredActualCell?.rowKey === rowKey &&
                                hoveredActualCell?.fieldIdx === fIdx;
                              return (
                                <td
                                  key={fIdx}
                                  data-sum-key={`sal_1m:${rowKey}:f_${fIdx}`}
                                  data-sum-value={parseNum(fVal)}
                                  onClick={() => {
                                    if (canEditActualRow && !savingActuals) {
                                      openEditActualsModal(rowKey, fIdx);
                                    }
                                  }}
                                  onMouseEnter={() => {
                                    if (canEditActualRow) setHoveredActualCell({ rowKey, fieldIdx: fIdx });
                                  }}
                                  onMouseLeave={() => {
                                    if (canEditActualRow) {
                                      setHoveredActualCell((prev) =>
                                        prev?.rowKey === rowKey && prev?.fieldIdx === fIdx ? null : prev
                                      );
                                    }
                                  }}
                                  title={canEditActualRow ? `Click to edit actuals for ${ea.name}` : undefined}
                                  style={{
                                    padding: "5px 4px",
                                    color: "#475569",
                                    cursor: canEditActualRow ? "pointer" : "default",
                                    background: isActualCellHovered ? "#dbeafe" : "transparent",
                                    borderRadius: canEditActualRow ? "4px" : undefined,
                                    transition: "background 0.15s",
                                    whiteSpace: "nowrap",
                                  }}
                                >
                                  {fVal || "-"}
                                </td>
                              );
                            })}
                            <td
                              data-sum-key={`sal_1m:${rowKey}:netPayment`}
                              data-sum-value={parseNum(empNetPayment)}
                              style={{ padding: "5px 5px", color: "#0f172a", fontWeight: 600, whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}
                            >
                              {empNetPayment}
                            </td>
                            <td style={{ padding: "5px 4px", textAlign: "center", whiteSpace: "normal" }}>
                              <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", justifyContent: "center", gap: "3px" }}>
                                <span
                                  title={
                                    ea.hasTemporaryAdjustment
                                      ? (ea.temporaryAdjustmentSummary || "Temporary salary adjustment active") +
                                        (Number(ea.statutoryRecoveryAmount || 0) > 0.005
                                          ? ` · HMRC recovery: -${formatSignedCurrency(ea.statutoryRecoveryAmount, monthCurrencySym)}`
                                          : "")
                                      : ea.hasOneOffBonus
                                        ? bonusTooltip
                                        : ea.hasCommissionForecast
                                          ? commTooltip
                                          : ea.isPlannedIncrease
                                            ? ea.plannedIncreaseFteSalary != null
                                              ? `Planned salary increase (FTE salary: ${formatSignedCurrency(ea.plannedIncreaseFteSalary, monthCurrencySym)})`
                                              : "Planned salary increase"
                                            : undefined
                                  }
                                  style={{
                                    display: "inline-block",
                                    padding: "1px 6px",
                                    borderRadius: "10px",
                                    fontSize: "10px",
                                    fontWeight: 700,
                                    whiteSpace: "nowrap",
                                    background: ea.isActual
                                      ? "#dcfce7"
                                      : ea.hasTemporaryAdjustment && !hasManualOverride
                                        ? "#fef3c7"
                                        : ea.hasOneOffBonus && !hasManualOverride
                                          ? "#ecfdf5"
                                          : hasManualOverride || ea.hasCommissionForecast || ea.isPlannedIncrease
                                            ? "#e0e7ff"
                                            : "#eff6ff",
                                    color: ea.isActual
                                      ? "#166534"
                                      : ea.hasTemporaryAdjustment && !hasManualOverride
                                        ? "#92400e"
                                        : ea.hasOneOffBonus && !hasManualOverride
                                          ? "#065f46"
                                          : hasManualOverride || ea.hasCommissionForecast || ea.isPlannedIncrease
                                            ? "#3730a3"
                                            : "#2563eb",
                                  }}
                                >
                                  {ea.isActual
                                    ? "Actual"
                                    : ea.hasTemporaryAdjustment && !hasManualOverride
                                      ? "Leave / temp adj."
                                      : hasManualOverride && ea.hasOneOffBonus
                                        ? "Edited + bonus"
                                        : hasManualOverride
                                          ? "Edited forecast"
                                          : ea.hasOneOffBonus
                                            ? "Forecast + bonus"
                                            : ea.hasCommissionForecast
                                              ? "Forecast + comm."
                                              : ea.isPlannedIncrease
                                                ? "Planned increase"
                                                : "Forecast"}
                                </span>
                                {canEditActualRow && (
                                  <button
                                    type="button"
                                    disabled={savingActuals}
                                    onClick={() => openEditActualsModal(rowKey, 0)}
                                    style={{
                                      background: "#f1f5f9",
                                      border: "1px solid #cbd5e1",
                                      borderRadius: "4px",
                                      padding: "1px 5px",
                                      fontSize: "10.5px",
                                      cursor: savingActuals ? "default" : "pointer",
                                      color: "#0047AB",
                                      fontWeight: 600,
                                    }}
                                    title={`Edit actuals for ${ea.name}`}
                                  >
                                    ✎
                                  </button>
                                )}
                                {hasManualOverride && !user?.isReadOnly && isAdmin && (
                                  <button
                                    type="button"
                                    disabled={resettingRow === rowKey}
                                    onClick={() => handleResetSingleForecastOverride(ea)}
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      borderRadius: "4px",
                                      border: "1px solid #c7d2fe",
                                      background: "#eef2ff",
                                      color: "#3730a3",
                                      cursor: resettingRow === rowKey ? "default" : "pointer",
                                    }}
                                    title={`Reset ${ea.name} for ${currentMonth.label} to default forecast`}
                                  >
                                    {resettingRow === rowKey ? "Resetting..." : "Reset"}
                                  </button>
                                )}
                                {currentMonth?.isActualMonth && !ea.isActual && !hasManualOverride && !user?.isReadOnly && isAdmin && (
                                  <button
                                    type="button"
                                    disabled={zeroingRow === rowKey}
                                    onClick={() => handleZeroOutMonthEmployee(ea)}
                                    style={{
                                      padding: "1px 6px",
                                      fontSize: "10px",
                                      fontWeight: 700,
                                      borderRadius: "4px",
                                      border: "1px solid #fca5a5",
                                      background: "#fef2f2",
                                      color: "#b91c1c",
                                      cursor: zeroingRow === rowKey ? "default" : "pointer",
                                    }}
                                    title={`Zero out ${ea.name} for ${currentMonth.label}`}
                                  >
                                    {zeroingRow === rowKey ? "Saving..." : "Zero out"}
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  {/* Totals Rows (Row 55, Row 57, Row 58) */}
                  <tfoot style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1" }}>
                    {/* Row 55: Totals */}
                    <tr style={{ fontWeight: 700, color: "#0f172a" }}>
                      <td style={{ padding: "8px 6px", textAlign: "left", whiteSpace: "normal", lineHeight: 1.25 }}>Total (all)</td>
                      {displayedPeriod?.colTotals?.all.map((val, idx) => (
                        <td key={"tot_all_" + idx} data-sum-key={`sal_tot:all:${idx}`} data-sum-value={parseNum(val)} style={{ padding: "8px 4px", whiteSpace: "nowrap" }}>
                          {val}
                        </td>
                      ))}
                      <td data-sum-key="sal_tot:all:net" data-sum-value={parseNum(getTotalNetPayment("all"))} style={{ padding: "8px 5px", color: "#a21caf", background: "#fdf4ff", whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}>
                        {getTotalNetPayment("all")}
                      </td>
                      <td></td>
                    </tr>
                    {/* Row 57: Totals (delivery) */}
                    <tr style={{ color: "#166534", fontWeight: 600 }}>
                      <td style={{ padding: "6px 6px", textAlign: "left", whiteSpace: "normal", lineHeight: 1.25 }}>Total (delivery)</td>
                      {displayedPeriod?.colTotals?.delivery.map((val, idx) => (
                        <td key={"tot_del_" + idx} data-sum-key={`sal_tot:del:${idx}`} data-sum-value={parseNum(val)} style={{ padding: "6px 4px", whiteSpace: "nowrap" }}>
                          {val}
                        </td>
                      ))}
                      <td data-sum-key="sal_tot:del:net" data-sum-value={parseNum(getTotalNetPayment("delivery"))} style={{ padding: "6px 5px", whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}>
                        {getTotalNetPayment("delivery")}
                      </td>
                      <td></td>
                    </tr>
                    {/* Row 58: Totals (non-delivery) */}
                    <tr style={{ color: "#475569", fontWeight: 600 }}>
                      <td style={{ padding: "6px 6px", textAlign: "left", whiteSpace: "normal", lineHeight: 1.25 }}>Total (non-delivery)</td>
                      {displayedPeriod?.colTotals?.nonDelivery.map((val, idx) => (
                        <td key={"tot_nondel_" + idx} data-sum-key={`sal_tot:nondel:${idx}`} data-sum-value={parseNum(val)} style={{ padding: "6px 4px", whiteSpace: "nowrap" }}>
                          {val}
                        </td>
                      ))}
                      <td data-sum-key="sal_tot:nondel:net" data-sum-value={parseNum(getTotalNetPayment("nonDelivery"))} style={{ padding: "6px 5px", whiteSpace: "nowrap", borderLeft: "1px solid #e2e8f0" }}>
                        {getTotalNetPayment("nonDelivery")}
                      </td>
                      <td></td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              {/* ── SUMMARY SECTION (ROWS 60 TO 77) ── */}
              {displayedPeriod?.summary && (
                <div style={{ padding: "14px 16px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", borderRadius: "0 0 8px 8px" }}>
                  <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", textTransform: "uppercase", letterSpacing: "0.5px", marginBottom: "10px" }}>
                    {isMultiMonth
                      ? `Financial & bank outflow summary (${periodInfo.shortLabel})`
                      : `Monthly financial & bank outflow summary (${currentMonth?.label || ""})`}
                  </div>
                  <div
                    style={{
                      display: "grid",
                      gridTemplateColumns: "repeat(auto-fit, minmax(215px, 1fr))",
                      gap: "10px",
                    }}
                  >
                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Total cost (before Employment Allowance)</div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#0f172a" }}>{displayedPeriod.summary.totalCostBeforeEA}</div>
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>
                        {isMultiMonth
                          ? `Employment Allowance b/f (opening ${displayedPeriod.eaBfMeta?.openingMonthLabel || ""})`
                          : "Employment Allowance b/f"}
                      </div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>{displayedPeriod.summary.employmentAllowanceBf}</div>
                      {isMultiMonth && displayedPeriod.eaBfMeta?.spansTaxYears && (
                        <div style={{ fontSize: "10.5px", color: "#92400e", marginTop: "2px" }}>
                          Spans April EA reset
                        </div>
                      )}
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                          <span style={{ fontSize: "11px", color: "#64748b" }}>Employment Allowance usage</span>
                          {!isMultiMonth && currentMonth?.isoMonth && (
                            <span
                              style={{
                                fontSize: "10px",
                                fontWeight: 600,
                                padding: "1px 6px",
                                borderRadius: "999px",
                                background: currentMonth.eaActualMeta?.isActual ? "#dcfce7" : "#f1f5f9",
                                color: currentMonth.eaActualMeta?.isActual ? "#166534" : "#475569",
                                border: `1px solid ${currentMonth.eaActualMeta?.isActual ? "#86efac" : "#cbd5e1"}`,
                              }}
                            >
                              {currentMonth.eaActualMeta?.isActual ? "Actual" : "Modelled"}
                            </span>
                          )}
                        </div>
                        {!isMultiMonth && currentMonth?.isoMonth && !user?.isReadOnly && isAdmin && eaEditorOpenYm !== currentMonth.isoMonth && (
                          <button
                            type="button"
                            onClick={() => {
                              setEaError("");
                              setEaSuccess("");
                              const seedVal = currentMonth.eaActualMeta?.isActual
                                ? Number(currentMonth.eaActualMeta.amount ?? 0)
                                : Number(displayedPeriod.summaryNum?.employmentAllowanceUsage ?? 0);
                              setEaInputVal(Number.isFinite(seedVal) ? seedVal.toFixed(2) : "0.00");
                              setEaEditorOpenYm(currentMonth.isoMonth);
                            }}
                            style={{
                              fontSize: "11px",
                              fontWeight: 600,
                              color: "#2563eb",
                              background: "none",
                              border: "none",
                              padding: 0,
                              cursor: "pointer",
                            }}
                          >
                            Edit
                          </button>
                        )}
                      </div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#166534", marginTop: "2px" }}>
                        {displayedPeriod.summary.employmentAllowanceUsage}
                      </div>
                      {eaSuccess && !isMultiMonth && (
                        <div style={{ fontSize: "11px", color: "#15803d", marginTop: "3px" }}>{eaSuccess}</div>
                      )}
                      {!isMultiMonth && currentMonth?.isoMonth && eaEditorOpenYm === currentMonth.isoMonth && !user?.isReadOnly && isAdmin && (() => {
                        const submitEaActual = async ({ clear = false } = {}) => {
                          if (!selectedClient || !selectedClientKey) return;
                          setEaError("");
                          setEaSuccess("");
                          let parsedAmt = 0;
                          if (!clear) {
                            const clean = String(eaInputVal || "").replace(/[£$€,\s]/g, "").trim();
                            parsedAmt = Number(clean);
                            if (clean === "" || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 100_000) {
                              setEaError("Enter an amount between 0 and 100,000.");
                              return;
                            }
                          }
                          setSavingEaActual(true);
                          try {
                            const res = await fetch("/api/pma/salaries", {
                              method: "POST",
                              headers: { "Content-Type": "application/json" },
                              body: JSON.stringify({
                                action: "save_ea_actual",
                                clientId: selectedClientKey,
                                clientName: selectedClient.clientName,
                                monthKey: currentMonth.isoMonth,
                                amount: parsedAmt,
                                source: "manual",
                                clear: Boolean(clear),
                              }),
                            });
                            const json = await res.json();
                            if (!res.ok || !json.success) {
                              throw new Error(json.error || "Failed to update actual Employment Allowance");
                            }
                            setEaSuccess(clear ? "Reverted to modelled calculation." : `Saved ${formatSignedCurrency(json.amount, monthCurrencySym)} actual.`);
                            setEaEditorOpenYm("");
                            await fetchSalaries(selectedClient, true, true);
                          } catch (err) {
                            const msg = err.message || "Failed to update actual Employment Allowance";
                            setEaError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
                          } finally {
                            setSavingEaActual(false);
                          }
                        };
                        return (
                          <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0", display: "flex", flexDirection: "column", gap: "6px" }}>
                            <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#fff", overflow: "hidden" }}>
                                <span style={{ padding: "3px 6px", fontSize: "11px", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>{monthCurrencySym}</span>
                                <input
                                  type="number"
                                  step="0.01"
                                  min="0"
                                  value={eaInputVal}
                                  disabled={savingEaActual}
                                  onChange={(e) => setEaInputVal(e.target.value)}
                                  style={{ width: "86px", padding: "3px 6px", border: "none", fontSize: "12px", fontWeight: 600, color: "#0f172a", outline: "none" }}
                                />
                              </div>
                              <button
                                type="button"
                                disabled={savingEaActual}
                                onClick={() => submitEaActual({ clear: false })}
                                style={{ padding: "4px 8px", fontSize: "11px", fontWeight: 600, background: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: savingEaActual ? "wait" : "pointer" }}
                              >
                                {savingEaActual ? "Saving..." : "Save"}
                              </button>
                              {currentMonth.eaActualMeta?.isActual && (
                                <button
                                  type="button"
                                  disabled={savingEaActual}
                                  onClick={() => submitEaActual({ clear: true })}
                                  style={{ padding: "4px 8px", fontSize: "11px", fontWeight: 600, background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: savingEaActual ? "wait" : "pointer" }}
                                >
                                  Revert to modelled
                                </button>
                              )}
                              <button
                                type="button"
                                disabled={savingEaActual}
                                onClick={() => { setEaEditorOpenYm(""); setEaError(""); }}
                                style={{ padding: "4px 6px", fontSize: "11px", color: "#64748b", background: "none", border: "none", cursor: "pointer" }}
                              >
                                Cancel
                              </button>
                            </div>
                            {eaError && <div style={{ fontSize: "11px", color: "#dc2626" }}>{eaError}</div>}
                          </div>
                        );
                      })()}
                    </div>

                    {(parseNum(displayedPeriod?.summary?.statutoryRecovery) > 0.005 ||
                      currentMonth?.statutoryRecoveryMeta?.isActual ||
                      (salariesData?.temporaryAdjustmentsActiveCount || 0) > 0) && (
                      <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                            <span style={{ fontSize: "11px", color: "#64748b" }}>Statutory pay recovery (HMRC)</span>
                            {!isMultiMonth && currentMonth?.isoMonth && (
                              <span
                                style={{
                                  fontSize: "10px",
                                  fontWeight: 600,
                                  padding: "1px 6px",
                                  borderRadius: "999px",
                                  background: currentMonth.statutoryRecoveryMeta?.isActual ? "#dcfce7" : "#f1f5f9",
                                  color: currentMonth.statutoryRecoveryMeta?.isActual ? "#166534" : "#475569",
                                  border: `1px solid ${currentMonth.statutoryRecoveryMeta?.isActual ? "#86efac" : "#cbd5e1"}`,
                                }}
                              >
                                {currentMonth.statutoryRecoveryMeta?.isActual ? "Actual" : "Modelled"}
                              </span>
                            )}
                          </div>
                          {!isMultiMonth && currentMonth?.isoMonth && !user?.isReadOnly && isAdmin && statRecovEditorOpenYm !== currentMonth.isoMonth && (
                            <button
                              type="button"
                              onClick={() => {
                                setStatRecovError("");
                                setStatRecovSuccess("");
                                const seedVal = currentMonth.statutoryRecoveryMeta?.isActual
                                  ? Number(currentMonth.statutoryRecoveryMeta.amount ?? 0)
                                  : Number(currentMonth.summaryNum?.statutoryRecovery ?? 0);
                                setStatRecovInputVal(Number.isFinite(seedVal) ? seedVal.toFixed(2) : "0.00");
                                setStatRecovEditorOpenYm(currentMonth.isoMonth);
                              }}
                              style={{
                                fontSize: "11px",
                                fontWeight: 600,
                                color: "#2563eb",
                                background: "none",
                                border: "none",
                                padding: 0,
                                cursor: "pointer",
                              }}
                            >
                              Edit
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: "14px", fontWeight: 600, color: "#0f766e", marginTop: "2px" }}>
                          {displayedPeriod.summary.statutoryRecovery || formatSignedCurrency(0, monthCurrencySym)}
                        </div>
                        {statRecovSuccess && !isMultiMonth && (
                          <div style={{ fontSize: "11px", color: "#15803d", marginTop: "3px" }}>{statRecovSuccess}</div>
                        )}
                        {!isMultiMonth && currentMonth?.isoMonth && statRecovEditorOpenYm === currentMonth.isoMonth && !user?.isReadOnly && isAdmin && (() => {
                          const submitStatRecovActual = async ({ clear = false } = {}) => {
                            if (!selectedClient || !selectedClientKey) return;
                            setStatRecovError("");
                            setStatRecovSuccess("");
                            let parsedAmt = 0;
                            if (!clear) {
                              const clean = String(statRecovInputVal || "").replace(/[£$€,\s]/g, "").trim();
                              parsedAmt = Number(clean);
                              if (clean === "" || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 1_000_000) {
                                setStatRecovError("Enter an amount between 0 and 1,000,000.");
                                return;
                              }
                            }
                            setSavingStatRecovActual(true);
                            try {
                              const res = await fetch("/api/pma/salary-adjustments", {
                                method: "POST",
                                headers: { "Content-Type": "application/json" },
                                body: JSON.stringify({
                                  action: "save_statutory_recovery_actual",
                                  clientId: selectedClientKey,
                                  clientName: selectedClient.clientName,
                                  monthKey: currentMonth.isoMonth,
                                  amount: parsedAmt,
                                  source: "manual",
                                  clear: Boolean(clear),
                                }),
                              });
                              const json = await res.json();
                              if (!res.ok || !json.success) {
                                throw new Error(json.error || "Failed to update actual statutory pay recovery");
                              }
                              setStatRecovSuccess(clear ? "Reverted to modelled recovery." : `Saved ${formatSignedCurrency(json.amount, monthCurrencySym)} actual.`);
                              setStatRecovEditorOpenYm("");
                              await fetchSalaries(selectedClient, true, true);
                            } catch (err) {
                              const msg = err.message || "Failed to update actual statutory pay recovery";
                              setStatRecovError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
                            } finally {
                              setSavingStatRecovActual(false);
                            }
                          };
                          return (
                            <div style={{ marginTop: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0", display: "flex", flexDirection: "column", gap: "6px" }}>
                              <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "4px", background: "#fff", overflow: "hidden" }}>
                                  <span style={{ padding: "3px 6px", fontSize: "11px", color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>{monthCurrencySym}</span>
                                  <input
                                    type="number"
                                    step="0.01"
                                    min="0"
                                    value={statRecovInputVal}
                                    disabled={savingStatRecovActual}
                                    onChange={(e) => setStatRecovInputVal(e.target.value)}
                                    style={{ width: "86px", padding: "3px 6px", border: "none", fontSize: "12px", fontWeight: 600, color: "#0f172a", outline: "none" }}
                                  />
                                </div>
                                <button
                                  type="button"
                                  disabled={savingStatRecovActual}
                                  onClick={() => submitStatRecovActual({ clear: false })}
                                  style={{ padding: "4px 8px", fontSize: "11px", fontWeight: 600, background: "#2563eb", color: "#fff", border: "none", borderRadius: "4px", cursor: savingStatRecovActual ? "wait" : "pointer" }}
                                >
                                  {savingStatRecovActual ? "Saving..." : "Save"}
                                </button>
                                {currentMonth.statutoryRecoveryMeta?.isActual && (
                                  <button
                                    type="button"
                                    disabled={savingStatRecovActual}
                                    onClick={() => submitStatRecovActual({ clear: true })}
                                    style={{ padding: "4px 8px", fontSize: "11px", fontWeight: 600, background: "#fff", color: "#475569", border: "1px solid #cbd5e1", borderRadius: "4px", cursor: savingStatRecovActual ? "wait" : "pointer" }}
                                  >
                                    Revert to modelled
                                  </button>
                                )}
                                <button
                                  type="button"
                                  disabled={savingStatRecovActual}
                                  onClick={() => { setStatRecovEditorOpenYm(""); setStatRecovError(""); }}
                                  style={{ padding: "4px 6px", fontSize: "11px", color: "#64748b", background: "none", border: "none", cursor: "pointer" }}
                                >
                                  Cancel
                                </button>
                              </div>
                              {statRecovError && <div style={{ fontSize: "11px", color: "#dc2626" }}>{statRecovError}</div>}
                            </div>
                          );
                        })()}
                      </div>
                    )}

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>
                        {isMultiMonth ? "Adjusted Er NICs for period" : "Adjusted Er NICs for month"}
                      </div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>{displayedPeriod.summary.adjustedErNic}</div>
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Delivery staff cost (post-EA)</div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#166534" }}>{displayedPeriod.summary.totalDeliveryStaffCostPostEA}</div>
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Non-delivery staff cost (post-EA)</div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#475569" }}>{displayedPeriod.summary.totalNonDeliveryStaffCostPostEA}</div>
                    </div>

                    <div style={{ background: "#eff6ff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #bfdbfe" }}>
                      <div style={{ fontSize: "11px", color: "#1e40af" }}>
                        {isMultiMonth ? "Total due to HMRC for period" : "Total due to HMRC for month"}
                      </div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#1d4ed8" }}>{displayedPeriod.summary.totalDueHmrc}</div>
                    </div>

                    <div style={{ background: "#fdf4ff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #f0abfc" }}>
                      <div style={{ fontSize: "11px", color: "#86198f" }}>Bank outflow: payroll</div>
                      <div style={{ fontSize: "14px", fontWeight: 700, color: "#a21caf" }}>{displayedPeriod.summary.totalLeavingBankPayroll}</div>
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Bank outflow: HMRC (prev period)</div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>{displayedPeriod.summary.totalLeavingBankHmrc}</div>
                    </div>

                    <div style={{ background: "#fff", padding: "8px 12px", borderRadius: "6px", border: "1px solid #e2e8f0" }}>
                      <div style={{ fontSize: "11px", color: "#64748b" }}>Bank outflow: pension</div>
                      <div style={{ fontSize: "14px", fontWeight: 600, color: "#334155" }}>{displayedPeriod.summary.totalLeavingBankPension}</div>
                    </div>

                    <div style={{ background: "#f0fdf4", padding: "8px 12px", borderRadius: "6px", border: "1px solid #bbf7d0", gridColumn: "span 2" }}>
                      <div style={{ fontSize: "11px", color: "#166534", fontWeight: 600 }}>
                        {isMultiMonth ? "Total leaving bank account in period" : "Total leaving bank account this month"}
                      </div>
                      <div style={{ fontSize: "16px", fontWeight: 800, color: "#15803d" }}>{displayedPeriod.summary.totalLeavingBankMonth}</div>
                    </div>
                  </div>

                  {/* Profit Share Accrual Release Panel (Single-Month View) */}
                  {!isMultiMonth && currentMonth?.isoMonth && (() => {
                    const psConfig = salariesData?.profitShareConfig;
                    const monthPs = currentMonth?.profitShare || null;
                    if (!psConfig?.enabled && !(monthPs?.releasedInMonth > 0)) return null;
                    const hasReleased = (Number(monthPs?.releasedInMonth) || 0) > 0;
                    const hasSuggested = Boolean(monthPs?.isScheduledPayoutMonth && (Number(monthPs?.priorFyAccruedTotal) || 0) > 0);
                    const isPanelExpanded = hasReleased || hasSuggested || psReleaseEditorOpenYm === currentMonth.isoMonth;
                    if (!isPanelExpanded) {
                      return (
                        <div style={{ marginTop: "10px", display: "flex", justifyContent: "flex-end" }}>
                          <button
                            type="button"
                            onClick={() => {
                              setPsReleaseError("");
                              setPsReleaseSuccess("");
                              setPsReleaseInput(
                                monthPs?.suggestedReleaseAmount > 0 ? String(monthPs.suggestedReleaseAmount) : ""
                              );
                              setPsReleaseEditorOpenYm(currentMonth.isoMonth);
                            }}
                            style={{
                              padding: "4px 10px",
                              background: "#ffffff",
                              border: "1px solid #cbd5e1",
                              borderRadius: "6px",
                              fontSize: "11.5px",
                              fontWeight: 600,
                              color: "#475569",
                              cursor: "pointer",
                            }}
                          >
                            + Add profit share accrual release
                          </button>
                        </div>
                      );
                    }
                    const delPctDisp =
                      monthPs?.priorFyDeliveryRatio !== null && monthPs?.priorFyDeliveryRatio !== undefined
                        ? Math.round(monthPs.priorFyDeliveryRatio * 100)
                        : null;
                    const canEditRelease = Boolean(!user?.isReadOnly && isAdmin);
                    const defaultDisplayVal =
                      monthPs?.releasedInMonth > 0
                        ? String(monthPs.releasedInMonth)
                        : monthPs?.suggestedReleaseAmount > 0
                          ? String(monthPs.suggestedReleaseAmount)
                          : "";
                    const inputVal = psReleaseEditorOpenYm === `${currentMonth.isoMonth}:edited` ? psReleaseInput : (psReleaseEditorOpenYm === currentMonth.isoMonth ? (psReleaseInput || defaultDisplayVal) : defaultDisplayVal);

                    const submitPsRelease = async ({ clear = false } = {}) => {
                      if (!canEditRelease || !selectedClient || !selectedClientKey) return;
                      setPsReleaseError("");
                      setPsReleaseSuccess("");
                      let parsedAmt = 0;
                      if (!clear) {
                        const clean = String(inputVal || "").replace(/[£$€,\s]/g, "").trim();
                        parsedAmt = Number(clean);
                        if (!clean || !Number.isFinite(parsedAmt) || parsedAmt < 0 || parsedAmt > 10_000_000) {
                          setPsReleaseError("Enter a valid release amount.");
                          return;
                        }
                      }
                      setSavingPsRelease(true);
                      try {
                        const res = await fetch("/api/pma/salaries", {
                          method: "POST",
                          headers: { "Content-Type": "application/json" },
                          body: JSON.stringify({
                            action: "save_profit_share_release",
                            clientId: selectedClientKey,
                            clientName: selectedClient.clientName,
                            monthKey: currentMonth.isoMonth,
                            amount: parsedAmt,
                            clear: Boolean(clear),
                          }),
                        });
                        const json = await res.json();
                        if (!res.ok || !json.success) {
                          throw new Error(json.error || "Failed to update profit share accrual release");
                        }
                        setPsReleaseSuccess(clear ? "Cleared profit share accrual release." : `Saved ${formatSignedCurrency(json.amount, monthCurrencySym)} release.`);
                        setPsReleaseEditorOpenYm("");
                        await fetchSalaries(selectedClient, true, true);
                      } catch (err) {
                        const msg = err.message || "Failed to update profit share accrual release";
                        setPsReleaseError(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg));
                      } finally {
                        setSavingPsRelease(false);
                      }
                    };

                    return (
                      <div
                        style={{
                          marginTop: "12px",
                          background: hasReleased ? "#f0fdf4" : "#eef2ff",
                          border: `1px solid ${hasReleased ? "#bbf7d0" : "#c7d2fe"}`,
                          borderRadius: "8px",
                          padding: "11px 14px",
                          display: "flex",
                          flexDirection: "column",
                          gap: "8px",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "8px" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#0f172a" }}>
                              Profit share accrual release
                            </span>
                            <span
                              style={{
                                padding: "2px 7px",
                                borderRadius: "10px",
                                fontSize: "10px",
                                fontWeight: 700,
                                background: hasReleased ? "#dcfce7" : "#dbeafe",
                                color: hasReleased ? "#166534" : "#1e40af",
                              }}
                            >
                              {hasReleased ? "Active" : "Payout month"}
                            </span>
                            {monthPs?.sourceFyLabel && (monthPs?.priorFyAccruedTotal || 0) > 0 && (
                              <span style={{ fontSize: "11.5px", color: "#334155" }}>
                                {monthPs.sourceFyLabel} accrued profit share: <strong>{formatSignedCurrency(monthPs.priorFyAccruedTotal, monthCurrencySym)}</strong>
                                {monthPs.remainingToRelease > 0 && hasReleased
                                  ? ` (${formatSignedCurrency(monthPs.remainingToRelease, monthCurrencySym)} remaining)`
                                  : ""}
                              </span>
                            )}
                          </div>
                          {!hasReleased && !hasSuggested && (
                            <button
                              type="button"
                              onClick={() => setPsReleaseEditorOpenYm("")}
                              style={{ border: "none", background: "none", fontSize: "11px", color: "#64748b", cursor: "pointer", fontWeight: 600 }}
                            >
                              Hide
                            </button>
                          )}
                        </div>
                        <div style={{ fontSize: "11.5px", color: "#475569", lineHeight: "1.4" }}>
                          When actual bonus payments are imported into payroll for this month, releasing the prior year&apos;s profit share accrual offsets P&amp;L staff costs
                          {delPctDisp !== null ? ` (split ${delPctDisp}% delivery / ${100 - delPctDisp}% non-delivery)` : ""} and prevents cashflow from double-counting the bonus payout.
                        </div>
                        {canEditRelease && (
                          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                            <div style={{ display: "inline-flex", alignItems: "center", border: "1px solid #cbd5e1", borderRadius: "6px", background: "#ffffff", overflow: "hidden" }}>
                              <span style={{ padding: "5px 8px", fontSize: "12px", fontWeight: 600, color: "#64748b", background: "#f8fafc", borderRight: "1px solid #e2e8f0" }}>
                                {monthCurrencySym}
                              </span>
                              <input
                                type="number"
                                step="0.01"
                                min="0"
                                value={inputVal}
                                disabled={savingPsRelease}
                                onChange={(e) => {
                                  setPsReleaseEditorOpenYm(`${currentMonth.isoMonth}:edited`);
                                  setPsReleaseInput(e.target.value);
                                }}
                                style={{ width: "125px", padding: "5px 8px", border: "none", fontSize: "12px", fontWeight: 600, color: "#0f172a", outline: "none" }}
                                placeholder="0.00"
                              />
                            </div>
                            <button
                              type="button"
                              disabled={savingPsRelease}
                              onClick={() => submitPsRelease({ clear: false })}
                              style={{
                                padding: "5px 12px",
                                background: "#2563eb",
                                color: "#ffffff",
                                border: "none",
                                borderRadius: "6px",
                                fontSize: "12px",
                                fontWeight: 600,
                                cursor: savingPsRelease ? "not-allowed" : "pointer",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "5px",
                              }}
                            >
                              {savingPsRelease ? <><Spinner size={11} color="#fff" /> Saving...</> : (hasReleased ? "Update release" : "Save release")}
                            </button>
                            {hasReleased && (
                              <button
                                type="button"
                                disabled={savingPsRelease}
                                onClick={() => submitPsRelease({ clear: true })}
                                style={{
                                  padding: "5px 10px",
                                  background: "#ffffff",
                                  color: "#b91c1c",
                                  border: "1px solid #fca5a5",
                                  borderRadius: "6px",
                                  fontSize: "12px",
                                  fontWeight: 600,
                                  cursor: savingPsRelease ? "not-allowed" : "pointer",
                                }}
                              >
                                Clear
                              </button>
                            )}
                            {psReleaseSuccess && <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#166534" }}>{psReleaseSuccess}</span>}
                            {psReleaseError && <span style={{ fontSize: "11.5px", fontWeight: 600, color: "#dc2626" }}>{psReleaseError}</span>}
                          </div>
                        )}
                      </div>
                    );
                  })()}
                </div>
              )}
            </div>
          </div>

          {/* =========================================================================
              BOTTOM SECTION: DIVIDENDS IN LIEU OF SALARY (CLIENT SHEET OUTGOINGS TAB)
             ========================================================================= */}
          {currentFy && (
            <div
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                overflow: "hidden",
                marginTop: "16px",
              }}
            >
              {/* Header with FY Navigation and Delivery % Input */}
              <div
                style={{
                  padding: "12px 18px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "14px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
                  <div>
                    <span style={{ fontSize: "15px", fontWeight: 700, color: "#1e293b" }}>
                      Dividends in lieu of salary
                    </span>
                    {isSysAdmin && (
                      <span style={{ fontSize: "12px", color: "#64748b", marginLeft: "8px" }}>
                        (Outgoings Tab · Client Sheet · Rows 118:121)
                      </span>
                    )}
                  </div>
                  {dividendSaveStatus === "saving" && (
                    <span
                      role="status"
                      aria-live="polite"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "6px",
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "#0047AB",
                        background: "#eff6ff",
                        border: "1px solid #bfdbfe",
                        padding: "3px 10px",
                        borderRadius: "12px",
                      }}
                    >
                      <Spinner size={12} color="#0047AB" />
                      <span>Saving changes...</span>
                    </span>
                  )}
                  {dividendSaveStatus === "saved" && (
                    <span
                      role="status"
                      aria-live="polite"
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: "4px",
                        fontSize: "12px",
                        fontWeight: 600,
                        color: "#15803d",
                        background: "#f0fdf4",
                        border: "1px solid #bbf7d0",
                        padding: "3px 10px",
                        borderRadius: "12px",
                      }}
                    >
                      <span>Saved</span>
                    </span>
                  )}
                  {dividendSaveStatus === "error" && (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                      <span style={{ fontSize: "12px", fontWeight: 600, color: "#b91c1c" }}>
                        {dividendSaveError || "Failed to save changes"}
                      </span>
                      {lastFailedDividendActionRef.current && (
                        <button
                          type="button"
                          onClick={handleRetryDividendSave}
                          style={{
                            background: "#fee2e2",
                            border: "1px solid #fca5a5",
                            color: "#dc2626",
                            borderRadius: "6px",
                            padding: "3px 9px",
                            fontSize: "11px",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Retry save
                        </button>
                      )}
                    </div>
                  )}
                </div>

                <div style={{ display: "flex", alignItems: "center", gap: "16px", flexWrap: "wrap" }}>
                  {/* Delivery % Box */}
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: "8px",
                      background: "#eff6ff",
                      border: "1px solid #bfdbfe",
                      padding: "4px 10px",
                      borderRadius: "6px",
                    }}
                  >
                    <span style={{ fontSize: "12px", fontWeight: 700, color: "#1e40af" }}>Delivery %:</span>
                    {isAdmin ? (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                        <input
                          type="text"
                          value={dividendPctInput}
                          onChange={(e) => setDividendPctInput(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === "Enter") {
                              e.preventDefault();
                              handleSaveDividendPct();
                            }
                          }}
                          style={{
                            width: "55px",
                            padding: "3px 6px",
                            fontSize: "13px",
                            fontWeight: 700,
                            borderRadius: "4px",
                            border: "1px solid #93c5fd",
                            textAlign: "center",
                            background: "#ffffff",
                            outline: "none",
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => handleSaveDividendPct()}
                          disabled={saving || savingDividendPct}
                          style={{
                            padding: "3px 8px",
                            fontSize: "11px",
                            fontWeight: 600,
                            background: "#0047AB",
                            color: "#fff",
                            border: "none",
                            borderRadius: "4px",
                            cursor: (saving || savingDividendPct) ? "default" : "pointer",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "4px",
                          }}
                        >
                          {savingDividendPct ? <><Spinner size={10} color="#fff" /> Saving...</> : "Save"}
                        </button>
                      </div>
                    ) : (
                      <span style={{ fontWeight: 700, color: "#1d4ed8" }}>{currentFy.row118.deliveryPct}</span>
                    )}
                  </div>

                  {/* FY Selector Controls */}
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <button
                      type="button"
                      onClick={() => setSelectedFyIdx((prev) => Math.max(0, prev - 1))}
                      disabled={selectedFyIdx <= 0}
                      style={{
                        background: "#fff",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        padding: "4px 8px",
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
                      onChange={(e) => {
                        const idx = parseInt(e.target.value, 10);
                        setSelectedFyIdx(idx);
                        const nextFy = salariesData.dividends.fyConfigs[idx];
                        if (nextFy) setDividendPctInput(nextFy.row118.deliveryPct);
                      }}
                      style={{
                        padding: "5px 10px",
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
                      {salariesData.dividends.fyConfigs.map((fy, idx) => (
                        <option key={fy.label + idx} value={idx}>
                          {fy.label}
                        </option>
                      ))}
                    </select>

                    <button
                      type="button"
                      onClick={() =>
                        setSelectedFyIdx((prev) => Math.min(salariesData.dividends.fyConfigs.length - 1, prev + 1))
                      }
                      disabled={selectedFyIdx >= salariesData.dividends.fyConfigs.length - 1}
                      style={{
                        background: "#fff",
                        border: "1px solid #cbd5e1",
                        borderRadius: "4px",
                        padding: "4px 8px",
                        cursor:
                          selectedFyIdx >= salariesData.dividends.fyConfigs.length - 1 ? "not-allowed" : "pointer",
                        fontSize: "12px",
                        color: selectedFyIdx >= salariesData.dividends.fyConfigs.length - 1 ? "#cbd5e1" : "#1e293b",
                        fontWeight: 700,
                      }}
                      title="Next financial year"
                    >
                      ▶
                    </button>
                  </div>
                </div>
              </div>

              {/* Full Financial Year Table */}
              <div style={{ overflowX: "auto" }}>
                <table
                  data-sum-currency={detectDividendCurrencySymbol(salariesData?.dividends)}
                  style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "right" }}
                >
                  <thead>
                    <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1" }}>
                      <th style={{ padding: "9px 12px", textAlign: "left", fontWeight: 700, color: "#475569", minWidth: "220px" }}>
                        Description
                      </th>
                      {currentFy.monthCols.map((m, mIdx) => {
                        const isDivMonthSelected = Boolean(
                          isMultiMonth && dividendsSelected?.selectedCurrentFyIdxSet?.has(mIdx)
                        );
                        return (
                          <th
                            key={getDivMonthKey(m, mIdx)}
                            style={{
                              padding: "9px 10px",
                              fontWeight: 700,
                              color: isDivMonthSelected ? "#0047AB" : "#475569",
                              background: isDivMonthSelected ? "#eff6ff" : undefined,
                              boxShadow: isDivMonthSelected ? "inset 0 -2px 0 #3b82f6" : undefined,
                              minWidth: "75px",
                            }}
                          >
                            {m.label}
                          </th>
                        );
                      })}
                      <th style={{ padding: "9px 12px", fontWeight: 800, color: "#0047AB", background: "#f0f7ff", minWidth: "90px" }}>
                        {currentFy.label} total
                      </th>
                      {isMultiMonth && dividendsSelected && (
                        <th
                          title={periodInfo.fullTooltip}
                          style={{
                            padding: "9px 12px",
                            fontWeight: 800,
                            color: "#3730a3",
                            background: "#eef2ff",
                            borderLeft: "1px solid #c7d2fe",
                            minWidth: "105px",
                            whiteSpace: "nowrap",
                          }}
                        >
                          <div>Selected ({normalizedSelectedIndices.length} mos)</div>
                          {dividendsSelected.outsideCurrentFyCount > 0 && (
                            <div style={{ fontSize: "10px", fontWeight: 600, color: "#4338ca" }}>
                              Incl. other FY
                            </div>
                          )}
                        </th>
                      )}
                    </tr>
                  </thead>
                  <tbody>
                    {(() => {
                      const commitInlineDivEdit = (dir = null) => {
                        if (!inlineDivEdit) return;
                        const { rowIdx: curR, colIdx: curC, sheetRow: curSr, monthKey: curMk, label: curLbl, editValue, origValue } = inlineDivEdit;
                        setInlineDivEdit(null);
                        const nextNorm = String(editValue ?? "").replace(/[£$€,\s]/g, "").trim();
                        if (nextNorm !== origValue && saveDividendsBatchRef.current) {
                          saveDividendsBatchRef.current(curSr, { [curMk]: editValue }, `Updated ${curLbl} dividend.`);
                        }
                        if (!dir) {
                          return;
                        }
                        const colCount = divRowsList[curR]?.row?.months?.length || 12;
                        const nextCoord = findNextGridCoordinate({
                          row: curR,
                          col: curC,
                          rowCount: divRowsList.length,
                          colCount,
                          dir,
                          wrapHorizontal: true,
                          isEditable: (r, c) => Boolean(divRowsList[r]?.row?.months?.[c]),
                        });
                        if (!nextCoord) {
                          return;
                        }
                        setActiveDivCell({ sheetRow: divRowsList[nextCoord.row].sheetRow, colIdx: nextCoord.col });
                        scrollGridCellIntoView('[data-div-active="true"]');
                      };

                      return divRowsList.map(({ sheetRow, row, rowLabel }, divRowIdx) => {
                      const isDraggingThisRow = dividendDragState && dividendDragState.sheetRow === sheetRow;
                      const dragMin = isDraggingThisRow ? Math.min(dividendDragState.startIdx, dividendDragState.currentIdx) : -1;
                      const dragMax = isDraggingThisRow ? Math.max(dividendDragState.startIdx, dividendDragState.currentIdx) : -1;
                      const hasRowPending = (row.months || []).some((m, mIdx) =>
                        pendingDividendCells.has(`${sheetRow}:${getDivMonthKey(m, mIdx)}`)
                      );
                      return (
                        <tr
                          key={sheetRow}
                          ref={(el) => {
                            dividendRowRefs.current[sheetRow] = el;
                          }}
                          style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0", fontSize: "13px" }}
                        >
                          <td style={{ padding: "9px 12px", textAlign: "left", fontWeight: 600, color: "#1e293b" }}>
                            {rowLabel}
                          </td>
                          {row.months.map((m, colIdx) => {
                            const mk = getDivMonthKey(m, colIdx);
                            const cellKey = `${sheetRow}:${mk}`;
                            const isCellPending = pendingDividendCells.has(cellKey);
                            const isCellRecentlySaved = !isCellPending && recentlySavedDividendCells.has(cellKey);
                            const isInDragRange = isDraggingThisRow && colIdx >= dragMin && colIdx <= dragMax;
                            const isDragTarget = isInDragRange && colIdx !== dividendDragState.startIdx;
                            const isDivActive = activeDivCell?.sheetRow === sheetRow && activeDivCell?.colIdx === colIdx;
                            const isInlineDivEditing = Boolean(inlineDivEdit?.sheetRow === sheetRow && inlineDivEdit?.colIdx === colIdx);
                            const isHovered =
                              canEditDividends &&
                              !dividendDragState &&
                              hoveredDividendCell?.sheetRow === sheetRow &&
                              hoveredDividendCell?.colIdx === colIdx;
                            const showHandle =
                              canEditDividends &&
                              !saving &&
                              !isInlineDivEditing &&
                              (isHovered || (isDraggingThisRow && colIdx === dividendDragState.startIdx));

                            const isDivMonthSelected = Boolean(
                              isMultiMonth && dividendsSelected?.selectedCurrentFyIdxSet?.has(colIdx)
                            );

                            return (
                              <td
                                key={mk}
                                data-div-active={isDivActive ? "true" : undefined}
                                data-sum-key={!isInlineDivEditing ? `div:${currentFy.id}:${sheetRow}:${mk}` : undefined}
                                data-sum-value={!isInlineDivEditing ? parseNum(m.value) : undefined}
                                onClick={() => {
                                  if (suppressDividendClickRef.current || isInlineDivEditing) return;
                                  if (canEditDividends) {
                                    if (isDivActive) {
                                      openInlineDivEdit(divRowIdx, colIdx, { quickEntry: false, selectAllOnOpen: true, caretAtEnd: false });
                                    } else {
                                      setActiveDivCell({ sheetRow, colIdx });
                                    }
                                  }
                                }}
                                onDoubleClick={() => {
                                  if (!canEditDividends) return;
                                  openInlineDivEdit(divRowIdx, colIdx, { quickEntry: false, selectAllOnOpen: true, caretAtEnd: false });
                                }}
                                onContextMenu={(e) => {
                                  if (!canEditDividends) return;
                                  e.preventDefault();
                                  setActiveDivCell({ sheetRow, colIdx });
                                  setInlineDivEdit(null);
                                  setEditingDividendMonth({
                                    sheetRow,
                                    monthKey: mk,
                                    colLetter: m.colLetter || "",
                                    label: m.label,
                                    value: m.value,
                                  });
                                }}
                                onMouseEnter={() => {
                                  const activeDrag = dividendDragRef.current;
                                  if (activeDrag && activeDrag.sheetRow === sheetRow) {
                                    if (activeDrag.currentIdx !== colIdx) {
                                      const updated = { ...activeDrag, currentIdx: colIdx };
                                      dividendDragRef.current = updated;
                                      setDividendDragState(updated);
                                    }
                                    return;
                                  }
                                  if (canEditDividends) {
                                    setHoveredDividendCell({ sheetRow, colIdx });
                                  }
                                }}
                                onMouseLeave={() => {
                                  if (!dividendDragRef.current) {
                                    setHoveredDividendCell((prev) =>
                                      prev?.sheetRow === sheetRow && prev?.colIdx === colIdx ? null : prev
                                    );
                                  }
                                }}
                                style={{
                                  position: "relative",
                                  padding: isInlineDivEditing ? "3px 4px" : "9px 10px",
                                  color: isDragTarget || isCellPending ? "#1d4ed8" : "#0f172a",
                                  fontWeight: 600,
                                  cursor: isDraggingThisRow ? "ew-resize" : canEditDividends ? "cell" : "default",
                                  background: isDragTarget
                                    ? "#dbeafe"
                                    : isDivActive || isInDragRange || isHovered || isCellPending
                                    ? "#eff6ff"
                                    : isCellRecentlySaved
                                    ? "#f0fdf4"
                                    : isDivMonthSelected
                                    ? "#f0f7ff"
                                    : "transparent",
                                  boxShadow: isDivActive
                                    ? "inset 0 0 0 2px #0066cc"
                                    : isInDragRange
                                    ? "inset 0 0 0 1.5px #0066cc"
                                    : isCellPending
                                    ? "inset 0 0 0 1px #93c5fd"
                                    : isCellRecentlySaved
                                    ? "inset 0 0 0 1px #86efac"
                                    : undefined,
                                  opacity: isCellPending ? 0.8 : 1,
                                  userSelect: dividendDragState ? "none" : undefined,
                                  transition: "background 0.2s, box-shadow 0.2s, opacity 0.2s",
                                }}
                                title={
                                  isCellPending
                                    ? `Saving ${m.label} amount...`
                                    : canEditDividends
                                    ? `Click to select, type or double-click to edit ${m.label} amount, or drag corner handle across months`
                                    : undefined
                                }
                              >
                                {isInlineDivEditing ? (
                                  <input
                                    key={`div-edit-${sheetRow}-${colIdx}`}
                                    data-pma-sum-ignore="true"
                                    type="text"
                                    inputMode="decimal"
                                    autoFocus
                                    value={inlineDivEdit.editValue}
                                    onChange={(e) => setInlineDivEdit((prev) => prev ? { ...prev, editValue: e.target.value } : prev)}
                                    onMouseDown={() => setInlineDivEdit((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev)}
                                    onFocus={(e) => {
                                      if (inlineDivEdit?.selectAllOnOpen) e.target.select();
                                      else if (inlineDivEdit?.caretAtEnd) {
                                        const len = e.target.value.length;
                                        try { e.target.setSelectionRange(len, len); } catch { }
                                      }
                                    }}
                                    onBlur={() => {
                                      if (divCommittedByKeyRef.current) {
                                        divCommittedByKeyRef.current = false;
                                        return;
                                      }
                                      commitInlineDivEdit(null);
                                    }}
                                    onKeyDown={(e) => {
                                      if (e.key === "F2") {
                                        e.preventDefault();
                                        setInlineDivEdit((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev);
                                        return;
                                      }
                                      const navAction = resolveSpreadsheetKeyAction(e, {
                                        quickEntryMode: Boolean(inlineDivEdit?.quickEntry),
                                        allowVertical: true,
                                        allowTab: true,
                                      });
                                      if (!navAction) return;
                                      e.preventDefault();
                                      e.stopPropagation();
                                      divCommittedByKeyRef.current = true;
                                      setTimeout(() => {
                                        divCommittedByKeyRef.current = false;
                                      }, 0);
                                      if (navAction.action === "cancel") {
                                        setInlineDivEdit(null);
                                        return;
                                      }
                                      commitInlineDivEdit(navAction.dir);
                                    }}
                                    style={{
                                      width: "100%",
                                      padding: "4px 6px",
                                      fontSize: "12.5px",
                                      fontWeight: 600,
                                      textAlign: "right",
                                      border: "2px solid #0066cc",
                                      borderRadius: "3px",
                                      outline: "none",
                                      boxSizing: "border-box",
                                      background: "#ffffff",
                                      fontFamily: "inherit",
                                    }}
                                  />
                                ) : (
                                  isDragTarget ? dividendDragState.sourceValue : m.value
                                )}
                                {showHandle && (
                                  <div
                                    data-pma-sum-ignore="true"
                                    onMouseDown={(e) => {
                                      e.preventDefault();
                                      e.stopPropagation();
                                      const nextDrag = {
                                        sheetRow,
                                        startIdx: colIdx,
                                        currentIdx: colIdx,
                                        sourceValue: m.value,
                                        monthKeys: row.months.map((item, itemIdx) => getDivMonthKey(item, itemIdx)),
                                      };
                                      dividendDragRef.current = nextDrag;
                                      setDividendDragState(nextDrag);
                                    }}
                                    onClick={(e) => e.stopPropagation()}
                                    title="Drag across months to fill this amount"
                                    style={{
                                      position: "absolute",
                                      right: "-1px",
                                      bottom: "-1px",
                                      width: "8px",
                                      height: "8px",
                                      background: "#0066cc",
                                      border: "1px solid #ffffff",
                                      borderRadius: "1px",
                                      cursor: "ew-resize",
                                      zIndex: 3,
                                    }}
                                  />
                                )}
                              </td>
                            );
                          })}
                          <td
                            data-sum-key={`div_tot:${currentFy.id}:${sheetRow}`}
                            data-sum-value={parseNum(row.total)}
                            style={{
                              padding: "9px 12px",
                              fontWeight: 800,
                              color: "#0047AB",
                              background: "#f0f7ff",
                              opacity: hasRowPending ? 0.85 : 1,
                              transition: "opacity 0.2s",
                            }}
                          >
                            {row.total}
                          </td>
                          {isMultiMonth && dividendsSelected && (
                            <td
                              data-sum-key={`div_sel:${currentFy.id}:${sheetRow}`}
                              data-sum-value={parseNum(sheetRow === 119 ? dividendsSelected.row119Total : dividendsSelected.row118Total)}
                              style={{
                                padding: "9px 12px",
                                fontWeight: 800,
                                color: "#3730a3",
                                background: "#eef2ff",
                                borderLeft: "1px solid #c7d2fe",
                                opacity: hasRowPending ? 0.85 : 1,
                                transition: "opacity 0.2s",
                              }}
                            >
                              {sheetRow === 119 ? dividendsSelected.row119Total : dividendsSelected.row118Total}
                            </td>
                          )}
                        </tr>
                      );
                    });
                    })()}

                    {/* Blank spacer row separating main dividend rows from totals */}
                    <tr style={{ height: "24px", background: "#ffffff" }}>
                      <td
                        colSpan={currentFy.monthCols.length + (isMultiMonth && dividendsSelected ? 3 : 2)}
                        style={{ height: "24px", border: "none", background: "#ffffff", padding: 0 }}
                      />
                    </tr>

                    {/* Row 120: Total div in lieu of salary - delivery */}
                    <tr
                      style={{
                        background: "#f8fafc",
                        borderTop: "1px solid #e2e8f0",
                        borderBottom: "1px solid #e2e8f0",
                        color: "#475569",
                        fontSize: "11px",
                        fontWeight: 600,
                        opacity: dividendSaveStatus === "saving" ? 0.85 : 1,
                        transition: "opacity 0.2s",
                      }}
                    >
                      <td style={{ padding: "6px 12px", textAlign: "left", background: "#f8fafc" }}>
                        {currentFy.totalsDelivery.label}
                      </td>
                      {currentFy.totalsDelivery.months.map((m, idx) => {
                        const isDivMonthSelected = Boolean(
                          isMultiMonth && dividendsSelected?.selectedCurrentFyIdxSet?.has(idx)
                        );
                        return (
                          <td
                            key={"del_div_" + idx}
                            data-sum-key={`div_del:${currentFy.id}:${idx}`}
                            data-sum-value={parseNum(m.value)}
                            style={{ padding: "6px 10px", background: isDivMonthSelected ? "#eff6ff" : "#f8fafc" }}
                          >
                            {m.value}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={`div_del_tot:${currentFy.id}`}
                        data-sum-value={parseNum(currentFy.totalsDelivery.total)}
                        style={{ padding: "6px 12px", fontWeight: 700, background: "#f8fafc", color: "#334155" }}
                      >
                        {currentFy.totalsDelivery.total}
                      </td>
                      {isMultiMonth && dividendsSelected && (
                        <td
                          data-sum-key={`div_del_sel:${currentFy.id}`}
                          data-sum-value={parseNum(dividendsSelected.deliveryTotal)}
                          style={{
                            padding: "6px 12px",
                            fontWeight: 700,
                            background: "#eef2ff",
                            color: "#3730a3",
                            borderLeft: "1px solid #c7d2fe",
                          }}
                        >
                          {dividendsSelected.deliveryTotal}
                        </td>
                      )}
                    </tr>

                    {/* Row 121: Total div in lieu of salary - non-delivery */}
                    <tr
                      style={{
                        background: "#f8fafc",
                        borderBottom: "1px solid #e2e8f0",
                        color: "#475569",
                        fontSize: "11px",
                        fontWeight: 600,
                        opacity: dividendSaveStatus === "saving" ? 0.85 : 1,
                        transition: "opacity 0.2s",
                      }}
                    >
                      <td style={{ padding: "6px 12px", textAlign: "left", background: "#f8fafc" }}>
                        {currentFy.totalsNonDelivery.label}
                      </td>
                      {currentFy.totalsNonDelivery.months.map((m, idx) => {
                        const isDivMonthSelected = Boolean(
                          isMultiMonth && dividendsSelected?.selectedCurrentFyIdxSet?.has(idx)
                        );
                        return (
                          <td
                            key={"nondel_div_" + idx}
                            data-sum-key={`div_nondel:${currentFy.id}:${idx}`}
                            data-sum-value={parseNum(m.value)}
                            style={{ padding: "6px 10px", background: isDivMonthSelected ? "#eff6ff" : "#f8fafc" }}
                          >
                            {m.value}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={`div_nondel_tot:${currentFy.id}`}
                        data-sum-value={parseNum(currentFy.totalsNonDelivery.total)}
                        style={{ padding: "6px 12px", fontWeight: 700, background: "#f8fafc", color: "#334155" }}
                      >
                        {currentFy.totalsNonDelivery.total}
                      </td>
                      {isMultiMonth && dividendsSelected && (
                        <td
                          data-sum-key={`div_nondel_sel:${currentFy.id}`}
                          data-sum-value={parseNum(dividendsSelected.nonDeliveryTotal)}
                          style={{
                            padding: "6px 12px",
                            fontWeight: 700,
                            background: "#eef2ff",
                            color: "#3730a3",
                            borderLeft: "1px solid #c7d2fe",
                          }}
                        >
                          {dividendsSelected.nonDeliveryTotal}
                        </td>
                      )}
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </>
      )}

      {/* ── MODAL: EDIT EMPLOYEE INFORMATION ── */}
      {editingEmployee && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.5)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: "20px",
          }}
          onClick={() => !saving && setEditingEmployee(null)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              width: "100%",
              maxWidth: "540px",
              maxHeight: "90vh",
              overflowY: "auto",
              padding: "24px",
              position: "relative",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "16px" }}>
              <h3 style={{ margin: 0, fontSize: "17px", fontWeight: 700, color: "#1e293b" }}>
                {editingEmployee.isNew ? "Add employee" : `Edit employee${isSysAdmin ? ` (Row ${editingEmployee.sheetRow})` : ""}`}
              </h3>
              <button
                type="button"
                onClick={() => setEditingEmployee(null)}
                style={{ background: "none", border: "none", fontSize: "18px", color: "#64748b", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSaveEmployee(editingEmployee);
              }}
            >
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px", marginBottom: "14px" }}>
                <div style={{ gridColumn: "span 2" }}>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Name *
                  </label>
                  <input
                    type="text"
                    required
                    value={editingEmployee.name || ""}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, name: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                    placeholder="e.g. John Doe"
                  />
                </div>

                <div style={{ gridColumn: "span 2" }}>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Role / Title
                  </label>
                  <input
                    type="text"
                    value={editingEmployee.role || ""}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, role: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                    placeholder="e.g. Senior Designer"
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    FTE Salary
                  </label>
                  <input
                    type="text"
                    value={editingEmployee.fteSalary || ""}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, fteSalary: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                    placeholder="e.g. £50,000"
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    FTE
                  </label>
                  <input
                    type="text"
                    value={editingEmployee.fte || ""}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, fte: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                    placeholder="e.g. 1.00"
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Start date
                  </label>
                  <DateInput
                    outputFormat="iso"
                    value={sheetDateToIso(editingEmployee.startDate)}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, startDate: isoToSheetDate(e.target.value) })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    End date
                  </label>
                  <DateInput
                    outputFormat="iso"
                    value={sheetDateToIso(editingEmployee.endDate)}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, endDate: isoToSheetDate(e.target.value) })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                  />
                </div>

                <div>
                  <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                    Delivery %
                  </label>
                  <input
                    type="text"
                    value={editingEmployee.deliveryPct || ""}
                    onChange={(e) => setEditingEmployee({ ...editingEmployee, deliveryPct: e.target.value })}
                    style={{
                      width: "100%",
                      padding: "7px 10px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      fontSize: "13px",
                      boxSizing: "border-box",
                    }}
                    placeholder="e.g. 100% or 0%"
                  />
                </div>

                <div style={{ display: "flex", gap: "14px", alignItems: "center", paddingTop: "14px" }}>
                  <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", display: "flex", alignItems: "center", gap: "6px" }}>
                    <input
                      type="checkbox"
                      checked={editingEmployee.studentLoan === "Yes"}
                      onChange={(e) => setEditingEmployee({ ...editingEmployee, studentLoan: e.target.checked ? "Yes" : "No" })}
                    />
                    Student loan?
                  </label>

                  <label style={{ fontSize: "12px", fontWeight: 600, color: "#475569", display: "flex", alignItems: "center", gap: "6px" }}>
                    <input
                      type="checkbox"
                      checked={editingEmployee.pension === "Yes"}
                      onChange={(e) => setEditingEmployee({ ...editingEmployee, pension: e.target.checked ? "Yes" : "No" })}
                    />
                    Pension?
                  </label>
                </div>
              </div>

              {/* ── Single Employee Note Section (attached to Name field) ── */}
              <div style={{ marginTop: "14px", borderTop: "1px solid #e2e8f0", paddingTop: "12px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Note
                </label>
                <input
                  type="text"
                  placeholder="Add an optional note for this employee..."
                  value={editingEmployee.notes?.name || ""}
                  onChange={(e) =>
                    setEditingEmployee({
                      ...editingEmployee,
                      notes: { ...(editingEmployee.notes || {}), name: e.target.value },
                    })
                  }
                  style={{
                    width: "100%",
                    padding: "7px 10px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    fontSize: "13px",
                    boxSizing: "border-box",
                  }}
                />
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "10px", marginTop: "18px" }}>
                <div>
                  {editingEmployee?.employeeUuid && isAdmin && !user?.isReadOnly && (
                    <button
                      type="button"
                      onClick={() => {
                        const empId = editingEmployee.employeeUuid;
                        setEditingEmployee(null);
                        setTempAdjustmentsOpen({ initialTab: "form", initialEmployeeId: empId });
                      }}
                      disabled={saving}
                      style={{
                        padding: "7px 12px",
                        borderRadius: "6px",
                        border: "1px solid #f59e0b",
                        background: "#fffbeb",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        color: "#92400e",
                      }}
                    >
                      Temporary adjustment / leave
                    </button>
                  )}
                </div>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                  <button
                    type="button"
                    onClick={() => setEditingEmployee(null)}
                    disabled={saving}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#f8fafc",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                    color: "#475569",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={saving}
                  style={{
                    padding: "8px 18px",
                    borderRadius: "6px",
                    border: "1px solid #0047AB",
                    background: "#0047AB",
                    color: "#ffffff",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving && <Spinner size={14} color="#ffffff" />}
                  Save
                </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL: EDIT SALARY FORECAST ── */}
      {editingForecastSalary && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
            padding: "20px",
          }}
          onClick={() => !savingForecast && setEditingForecastSalary(null)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              width: "100%",
              maxWidth: "430px",
              padding: "22px",
              position: "relative",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", marginBottom: "14px" }}>
              <div>
                <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
                  Edit salary forecast
                </h3>
                <div style={{ fontSize: "13px", fontWeight: 600, color: "#0047AB", marginTop: "3px" }}>
                  {editingForecastSalary.employee.name} · {editingForecastSalary.monthLabel}
                </div>
                <div style={{ fontSize: "11.5px", color: "#64748b", marginTop: "2px" }}>
                  Default forecast: {editingForecastSalary.employee.defaultForecastSalary || formatSignedCurrency(0, monthCurrencySym)}
                </div>
              </div>
              <button
                type="button"
                disabled={savingForecast}
                onClick={() => setEditingForecastSalary(null)}
                style={{ background: "none", border: "none", fontSize: "18px", color: "#64748b", cursor: "pointer" }}
              >
                ✕
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                handleSaveForecastOverride({ clear: false });
              }}
            >
              {editingForecastSalary.employee?.hasTemporaryAdjustment && (
                <div
                  style={{
                    marginBottom: "12px",
                    padding: "9px 11px",
                    borderRadius: "6px",
                    background: "#fffbeb",
                    border: "1px solid #fcd34d",
                    color: "#92400e",
                    fontSize: "12px",
                    lineHeight: 1.45,
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <span>
                    Temporary adjustment active: <strong>{editingForecastSalary.employee.temporaryAdjustmentSummary || "Statutory or temporary adjustment"}</strong>. Saving a manual forecast override here will supersede the modelled adjustment for the selected month(s).
                  </span>
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        const empId = editingForecastSalary.employee?.employeeUuid || "";
                        setEditingForecastSalary(null);
                        setTempAdjustmentsOpen({ initialTab: "list", initialEmployeeId: empId });
                      }}
                      style={{
                        padding: "3px 9px",
                        borderRadius: "5px",
                        border: "1px solid #f59e0b",
                        background: "#ffffff",
                        color: "#92400e",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Manage temporary adjustments
                    </button>
                  </div>
                </div>
              )}

              {editingForecastSalary.employee?.hasOneOffBonus && (
                <div
                  style={{
                    marginBottom: "12px",
                    padding: "9px 11px",
                    borderRadius: "6px",
                    background: "#ecfdf5",
                    border: "1px solid #a7f3d0",
                    color: "#065f46",
                    fontSize: "12px",
                    lineHeight: 1.45,
                    display: "flex",
                    flexDirection: "column",
                    gap: "6px",
                  }}
                >
                  <span>
                    This month includes <strong>{editingForecastSalary.employee.bonusFormatted}</strong> in one-off bonuses. Changes here update the base forecast; one-off bonuses stay added on top.
                  </span>
                  <div>
                    <button
                      type="button"
                      onClick={() => {
                        const ym = editingForecastSalary.isoMonth || "";
                        setEditingForecastSalary(null);
                        setOneOffBonusesOpen({ initialTab: "existing", initialMonthKey: ym });
                      }}
                      style={{
                        padding: "3px 9px",
                        borderRadius: "5px",
                        border: "1px solid #6ee7b7",
                        background: "#ffffff",
                        color: "#065f46",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Manage bonuses
                    </button>
                  </div>
                </div>
              )}

              <div style={{ marginBottom: "14px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "4px" }}>
                  Monthly salary ({monthCurrencySym})
                </label>
                <input
                  type="text"
                  autoFocus
                  required
                  value={editingForecastSalary.salaryInput}
                  onChange={(e) => setEditingForecastSalary({ ...editingForecastSalary, salaryInput: e.target.value })}
                  style={{
                    width: "100%",
                    padding: "8px 10px",
                    fontSize: "14px",
                    fontWeight: 600,
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    boxSizing: "border-box",
                  }}
                  placeholder="e.g. 3500"
                />
              </div>

              <div style={{ marginBottom: "12px" }}>
                <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#475569", marginBottom: "6px" }}>
                  Apply to
                </label>
                <div style={{ display: "flex", flexDirection: "column", gap: "6px", fontSize: "12.5px", color: "#334155" }}>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="forecastApplyScope"
                      checked={editingForecastSalary.applyScope === "single"}
                      onChange={() => setEditingForecastSalary({ ...editingForecastSalary, applyScope: "single" })}
                    />
                    <span>This month only ({editingForecastSalary.monthLabel})</span>
                  </label>
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="forecastApplyScope"
                      checked={editingForecastSalary.applyScope === "range"}
                      onChange={() =>
                        setEditingForecastSalary({
                          ...editingForecastSalary,
                          applyScope: "range",
                          endMonthIndex: Math.max(editingForecastSalary.monthIndex, editingForecastSalary.endMonthIndex ?? editingForecastSalary.monthIndex),
                        })
                      }
                    />
                    <span>Date range</span>
                  </label>
                  {editingForecastSalary.applyScope === "range" && (
                    <div style={{ marginLeft: "22px", display: "flex", alignItems: "center", gap: "8px" }}>
                      <span style={{ fontSize: "12px", color: "#64748b" }}>Through month:</span>
                      <select
                        value={editingForecastSalary.endMonthIndex}
                        onChange={(e) =>
                          setEditingForecastSalary({
                            ...editingForecastSalary,
                            endMonthIndex: parseInt(e.target.value, 10),
                          })
                        }
                        style={{
                          padding: "4px 8px",
                          borderRadius: "5px",
                          border: "1px solid #cbd5e1",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: "#0f172a",
                          background: "#fff",
                        }}
                      >
                        {(salariesData.months || [])
                          .slice(editingForecastSalary.monthIndex)
                          .map((m, offset) => {
                            const idx = editingForecastSalary.monthIndex + offset;
                            return (
                              <option key={m.label + idx} value={idx}>
                                {m.label}
                              </option>
                            );
                          })}
                      </select>
                    </div>
                  )}
                  <label style={{ display: "flex", alignItems: "center", gap: "8px", cursor: "pointer" }}>
                    <input
                      type="radio"
                      name="forecastApplyScope"
                      checked={editingForecastSalary.applyScope === "onwards"}
                      onChange={() => setEditingForecastSalary({ ...editingForecastSalary, applyScope: "onwards" })}
                    />
                    <span>
                      This month onwards ({editingForecastSalary.monthLabel} –{" "}
                      {salariesData.months?.[salariesData.months.length - 1]?.label || ""})
                    </span>
                  </label>
                </div>
              </div>

              <div
                style={{
                  background: "#f8fafc",
                  border: "1px solid #e2e8f0",
                  borderRadius: "6px",
                  padding: "8px 10px",
                  fontSize: "11.5px",
                  color: "#475569",
                  lineHeight: 1.45,
                  marginBottom: "16px",
                }}
              >
                Employee NIC, employer NIC, student loan, pension, and PAYE recalculate automatically. Any months with actuals or where the employee is inactive are skipped. Imported payroll actuals will replace this forecast automatically.
              </div>

              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px" }}>
                {(editingForecastSalary.employee.isForecastOverride || editingForecastSalary.applyScope !== "single") ? (
                  <button
                    type="button"
                    disabled={savingForecast}
                    onClick={() => handleSaveForecastOverride({ clear: true })}
                    style={{
                      padding: "7px 11px",
                      borderRadius: "6px",
                      border: "1px solid #c7d2fe",
                      background: "#eef2ff",
                      color: "#3730a3",
                      fontSize: "12px",
                      fontWeight: 600,
                      cursor: savingForecast ? "default" : "pointer",
                    }}
                  >
                    Reset to default
                  </button>
                ) : (
                  <span />
                )}

                <div style={{ display: "flex", gap: "8px" }}>
                  <button
                    type="button"
                    disabled={savingForecast}
                    onClick={() => setEditingForecastSalary(null)}
                    style={{
                      padding: "7px 12px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      fontSize: "12.5px",
                      fontWeight: 600,
                      color: "#475569",
                      cursor: "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    disabled={savingForecast}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#fff",
                      fontSize: "12.5px",
                      fontWeight: 600,
                      cursor: savingForecast ? "default" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {savingForecast ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save forecast"}
                  </button>
                </div>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ── MODAL: EDIT MONTHLY ACTUALS ── */}
      {editingActuals && (() => {
        const draftRows = editingActuals.rows || [];
        const activeDraftKeys = new Set(draftRows.map((r) => r.rowKey));
        const availableToAdd = (currentMonth?.employeeAmounts || [])
          .filter((ea) => ea?.name && ea.name.trim() !== "")
          .filter((ea) => !activeDraftKeys.has(getEmpKey(ea, ea.employeeIndex)));

        const colSums = [0, 0, 0, 0, 0, 0, 0];
        let totalNetPay = 0;
        let hasInvalidInputs = false;
        let dirtyUpdateCount = 0;
        let dirtyClearCount = 0;

        for (const r of draftRows) {
          if (r.isCleared) {
            dirtyClearCount += 1;
            continue;
          }
          if (r.isDirty || r.wasAdded) {
            dirtyUpdateCount += 1;
          }
          const rowNums = [0, 0, 0, 0, 0, 0, 0];
          for (let i = 0; i < 7; i += 1) {
            const p = parseActualInput(r.values[i]);
            if (!p.ok) {
              if (r.isDirty || r.wasAdded) hasInvalidInputs = true;
            } else {
              rowNums[i] = p.value;
              colSums[i] += p.value;
            }
          }
          totalNetPay += rowNums[0] - rowNums[1] - rowNums[3] - rowNums[4] - rowNums[6];
        }

        const totalDirtyCount = dirtyUpdateCount + dirtyClearCount;
        const clearableActualRows = draftRows.filter((r) => r.wasActual);
        const unclearedActualCount = clearableActualRows.filter((r) => !r.isCleared).length;
        const employerCost = colSums[0] + colSums[2] + colSums[5];
        const dueToHmrc = colSums[1] + colSums[2] + colSums[3] + colSums[6];
        const totalPension = colSums[4] + colSums[5];

        return (
          <div
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(15, 23, 42, 0.5)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 1000,
              padding: "16px",
            }}
            onClick={() => !savingActuals && setEditingActuals(null)}
          >
            <div
              role="dialog"
              aria-modal="true"
              aria-labelledby="edit-actuals-modal-title"
              style={{
                background: "#ffffff",
                borderRadius: "10px",
                boxShadow: "0 20px 45px rgba(15, 23, 42, 0.25)",
                border: "1px solid #cbd5e1",
                width: "min(96vw, 1120px)",
                maxHeight: "88vh",
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
              }}
              onClick={(e) => e.stopPropagation()}
            >
              {/* Modal Header */}
              <div
                style={{
                  padding: "16px 20px",
                  borderBottom: "1px solid #e2e8f0",
                  background: "#f8fafc",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "flex-start",
                  gap: "12px",
                }}
              >
                <div>
                  <h3 id="edit-actuals-modal-title" style={{ margin: 0, fontSize: "16px", fontWeight: 700, color: "#0f172a" }}>
                    Edit actuals — {editingActuals.monthLabel}
                  </h3>
                  <div style={{ marginTop: "3px", fontSize: "12px", color: "#475569" }}>
                    Enter actual payroll figures for each employee. Net payment and totals update automatically. Only modified employees are saved.
                  </div>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: "8px", flexShrink: 0 }}>
                  {clearableActualRows.length > 0 && (
                    unclearedActualCount > 0 ? (
                      <button
                        type="button"
                        disabled={savingActuals}
                        onClick={() => {
                          setActualsError("");
                          setEditingActuals((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  rows: prev.rows.map((r) => (r.wasActual ? { ...r, isCleared: true } : r)),
                                }
                              : prev
                          );
                        }}
                        style={{
                          padding: "5px 10px",
                          fontSize: "12px",
                          fontWeight: 600,
                          borderRadius: "6px",
                          border: "1px solid #fca5a5",
                          background: "#fef2f2",
                          color: "#b91c1c",
                          cursor: savingActuals ? "default" : "pointer",
                        }}
                        title={`Mark all ${clearableActualRows.length} employee actual${clearableActualRows.length === 1 ? "" : "s"} to revert to forecast on save`}
                      >
                        Clear all
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={savingActuals}
                        onClick={() => {
                          setActualsError("");
                          setEditingActuals((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  rows: prev.rows.map((r) => (r.wasActual ? { ...r, isCleared: false } : r)),
                                }
                              : prev
                          );
                        }}
                        style={{
                          padding: "5px 10px",
                          fontSize: "12px",
                          fontWeight: 600,
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#ffffff",
                          color: "#334155",
                          cursor: savingActuals ? "default" : "pointer",
                        }}
                        title="Restore all cleared actuals in this draft"
                      >
                        Undo clear all
                      </button>
                    )
                  )}
                  <button
                    type="button"
                    disabled={savingActuals}
                    onClick={() => setEditingActuals(null)}
                    style={{
                      background: "none",
                      border: "none",
                      fontSize: "18px",
                      color: "#64748b",
                      cursor: savingActuals ? "default" : "pointer",
                      lineHeight: 1,
                      padding: "2px 4px",
                    }}
                    aria-label="Close modal"
                  >
                    ✕
                  </button>
                </div>
              </div>

              {/* Banners */}
              {editingActuals.isFutureMonth && (
                <div
                  style={{
                    padding: "8px 20px",
                    background: "#fffbeb",
                    borderBottom: "1px solid #fde68a",
                    fontSize: "12px",
                    color: "#92400e",
                  }}
                >
                  {editingActuals.monthLabel} is a future month. Saving actuals here will override the salary forecast until cleared.
                </div>
              )}
              {actualsError && (
                <div
                  style={{
                    padding: "8px 20px",
                    background: "#fef2f2",
                    borderBottom: "1px solid #fecaca",
                    fontSize: "12.5px",
                    color: "#b91c1c",
                    fontWeight: 600,
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    gap: "10px",
                  }}
                >
                  <span>{actualsError}</span>
                  <button
                    type="button"
                    onClick={() => setActualsError("")}
                    style={{ background: "none", border: "none", color: "#b91c1c", cursor: "pointer", fontSize: "13px" }}
                  >
                    ✕
                  </button>
                </div>
              )}

              {/* Scrollable Table */}
              <div style={{ overflow: "auto", flex: 1 }}>
                <table style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "right" }}>
                  <thead>
                    <tr style={{ background: "#f1f5f9", position: "sticky", top: 0, zIndex: 10, borderBottom: "1px solid #cbd5e1" }}>
                      <th style={{ padding: "8px 12px", textAlign: "left", fontWeight: 700, color: "#475569", minWidth: "140px" }}>
                        Employee
                      </th>
                      {ACTUAL_FIELD_LABELS.map((lbl) => (
                        <th key={lbl} style={{ padding: "8px 6px", fontWeight: 700, color: "#475569", minWidth: "82px", whiteSpace: "nowrap" }}>
                          {lbl}
                        </th>
                      ))}
                      <th style={{ padding: "8px 10px", fontWeight: 700, color: "#475569", borderLeft: "1px solid #e2e8f0", minWidth: "96px", whiteSpace: "nowrap" }}>
                        Net payment
                      </th>
                      <th style={{ padding: "8px 8px", textAlign: "center", fontWeight: 700, color: "#475569", minWidth: "96px" }}>
                        Status
                      </th>
                      <th style={{ padding: "8px 10px", textAlign: "center", fontWeight: 700, color: "#475569", minWidth: "135px" }}>
                        Actions
                      </th>
                    </tr>
                  </thead>
                  <tbody>
                    {draftRows.length === 0 ? (
                      <tr>
                        <td colSpan={11} style={{ textAlign: "center", padding: "26px", color: "#64748b", fontStyle: "italic" }}>
                          No employees currently have figures for {editingActuals.monthLabel}. Use &ldquo;Add employee&rdquo; below to enter actuals.
                        </td>
                      </tr>
                    ) : (
                      draftRows.map((row, rIdx) => {
                        const isFocused = editingActuals.focusRowKey === row.rowKey;
                        const rowVals = row.values.map((v) => parseActualInput(v));
                        const rowNet = row.isCleared
                          ? 0
                          : (rowVals[0].ok ? rowVals[0].value : 0) -
                            (rowVals[1].ok ? rowVals[1].value : 0) -
                            (rowVals[3].ok ? rowVals[3].value : 0) -
                            (rowVals[4].ok ? rowVals[4].value : 0) -
                            (rowVals[6].ok ? rowVals[6].value : 0);

                        const rowBg = row.isCleared
                          ? "#fffbeb"
                          : row.isDirty || row.wasAdded
                            ? "#eff6ff"
                            : isFocused
                              ? "#f0f9ff"
                              : rIdx % 2 === 0
                                ? "#ffffff"
                                : "#fafafa";

                        const statusLabel = row.isCleared
                          ? "Reverting"
                          : row.wasAdded
                            ? "New actual"
                            : row.isDirty
                              ? "Modified"
                              : row.wasActual
                                ? "Actual"
                                : row.wasForecastOverride
                                  ? "Edited forecast"
                                  : "Forecast";

                        const statusPalette = row.isCleared
                          ? { bg: "#fef3c7", color: "#92400e" }
                          : row.wasAdded || row.isDirty
                            ? { bg: "#e0e7ff", color: "#3730a3" }
                            : row.wasActual
                              ? { bg: "#dcfce7", color: "#166534" }
                              : row.wasForecastOverride
                                ? { bg: "#e0e7ff", color: "#3730a3" }
                                : { bg: "#eff6ff", color: "#2563eb" };

                        return (
                          <tr
                            key={row.rowKey}
                            ref={(el) => {
                              actualsRowRefs.current[row.rowKey] = el;
                            }}
                            style={{
                              background: rowBg,
                              borderBottom: "1px solid #f1f5f9",
                            }}
                          >
                            <td
                              style={{
                                padding: "6px 12px",
                                textAlign: "left",
                                fontWeight: 600,
                                color: row.isCleared ? "#92400e" : "#1e293b",
                                textDecoration: row.isCleared ? "line-through" : "none",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {row.name}
                            </td>

                            {row.isCleared ? (
                              <td
                                colSpan={7}
                                style={{
                                  padding: "7px 10px",
                                  textAlign: "center",
                                  color: "#92400e",
                                  fontStyle: "italic",
                                  fontSize: "11.5px",
                                }}
                              >
                                Will revert to default forecast on save
                              </td>
                            ) : (
                              row.values.map((val, fIdx) => {
                                const parsedCell = rowVals[fIdx];
                                const isInvalid = !parsedCell.ok;
                                return (
                                  <td key={fIdx} style={{ padding: "5px 4px" }}>
                                    <input
                                      ref={(el) => {
                                        actualsInputRefs.current[`${row.rowKey}:${fIdx}`] = el;
                                      }}
                                      data-grid-id="sal-actuals"
                                      data-grid-row={rIdx}
                                      data-grid-col={fIdx}
                                      type="text"
                                      inputMode="decimal"
                                      disabled={savingActuals}
                                      value={val}
                                      onFocus={(e) => e.target.select()}
                                      onKeyDown={(e) => {
                                        handleAlwaysRenderedGridKeyDown(e, {
                                          row: rIdx,
                                          col: fIdx,
                                          rowCount: draftRows.length,
                                          colCount: 7,
                                          gridId: "sal-actuals",
                                        });
                                      }}
                                      onChange={(e) => {
                                        const nextStr = e.target.value;
                                        updateActualRowInDraft(row.rowKey, (cur) => {
                                          const nextVals = [...cur.values];
                                          nextVals[fIdx] = nextStr;
                                          const changedFromInit = nextVals.some((v, idx) => v !== cur.initialValues[idx]);
                                          return {
                                            ...cur,
                                            values: nextVals,
                                            isDirty: cur.wasAdded || changedFromInit || !cur.wasActual,
                                          };
                                        });
                                      }}
                                      aria-label={`${row.name} ${ACTUAL_FIELD_LABELS[fIdx]}`}
                                      style={{
                                        width: "100%",
                                        minWidth: "72px",
                                        padding: "4px 6px",
                                        fontSize: "12px",
                                        fontWeight: fIdx === 0 ? 700 : 500,
                                        textAlign: "right",
                                        borderRadius: "4px",
                                        border: isInvalid ? "1.5px solid #dc2626" : "1px solid #cbd5e1",
                                        background: isInvalid ? "#fef2f2" : "#ffffff",
                                        color: "#0f172a",
                                        boxSizing: "border-box",
                                        outline: "none",
                                      }}
                                      title={isInvalid ? parsedCell.error : undefined}
                                    />
                                  </td>
                                );
                              })
                            )}

                            <td
                              style={{
                                padding: "6px 10px",
                                fontWeight: 700,
                                color: row.isCleared ? "#94a3b8" : "#0f172a",
                                borderLeft: "1px solid #e2e8f0",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {row.isCleared ? "—" : formatSignedCurrency(rowNet, monthCurrencySym)}
                            </td>

                            <td style={{ padding: "6px 8px", textAlign: "center", whiteSpace: "nowrap" }}>
                              <span
                                style={{
                                  display: "inline-block",
                                  padding: "2px 7px",
                                  borderRadius: "10px",
                                  fontSize: "10px",
                                  fontWeight: 700,
                                  background: statusPalette.bg,
                                  color: statusPalette.color,
                                }}
                              >
                                {statusLabel}
                              </span>
                            </td>

                            <td style={{ padding: "6px 10px", textAlign: "center", whiteSpace: "nowrap" }}>
                              <div style={{ display: "inline-flex", alignItems: "center", gap: "4px" }}>
                                {row.isCleared ? (
                                  <button
                                    type="button"
                                    disabled={savingActuals}
                                    onClick={() =>
                                      updateActualRowInDraft(row.rowKey, (cur) => ({
                                        ...cur,
                                        isCleared: false,
                                      }))
                                    }
                                    style={{
                                      padding: "2px 7px",
                                      fontSize: "11px",
                                      fontWeight: 600,
                                      borderRadius: "4px",
                                      border: "1px solid #cbd5e1",
                                      background: "#ffffff",
                                      color: "#334155",
                                      cursor: savingActuals ? "default" : "pointer",
                                    }}
                                  >
                                    Undo
                                  </button>
                                ) : (
                                  <>
                                    {!row.wasActual && !row.wasAdded && !row.isDirty && (
                                      <button
                                        type="button"
                                        disabled={savingActuals}
                                        onClick={() =>
                                          updateActualRowInDraft(row.rowKey, (cur) => ({
                                            ...cur,
                                            isDirty: true,
                                          }))
                                        }
                                        style={{
                                          padding: "2px 7px",
                                          fontSize: "11px",
                                          fontWeight: 600,
                                          borderRadius: "4px",
                                          border: "1px solid #93c5fd",
                                          background: "#eff6ff",
                                          color: "#0047AB",
                                          cursor: savingActuals ? "default" : "pointer",
                                        }}
                                        title="Mark forecast figures to be saved as actuals"
                                      >
                                        Use forecast
                                      </button>
                                    )}
                                    <button
                                      type="button"
                                      disabled={savingActuals}
                                      onClick={() =>
                                        updateActualRowInDraft(row.rowKey, (cur) => ({
                                          ...cur,
                                          values: ["0", "0", "0", "0", "0", "0", "0"],
                                          isDirty: true,
                                          isCleared: false,
                                        }))
                                      }
                                      style={{
                                        padding: "2px 7px",
                                        fontSize: "11px",
                                        fontWeight: 600,
                                        borderRadius: "4px",
                                        border: "1px solid #cbd5e1",
                                        background: "#f8fafc",
                                        color: "#334155",
                                        cursor: savingActuals ? "default" : "pointer",
                                      }}
                                      title="Set all 7 fields to 0"
                                    >
                                      Zero
                                    </button>
                                    {row.wasAdded ? (
                                      <button
                                        type="button"
                                        disabled={savingActuals}
                                        onClick={() =>
                                          setEditingActuals((prev) =>
                                            prev
                                              ? {
                                                  ...prev,
                                                  rows: prev.rows.filter((x) => x.rowKey !== row.rowKey),
                                                }
                                              : prev
                                          )
                                        }
                                        style={{
                                          padding: "2px 7px",
                                          fontSize: "11px",
                                          fontWeight: 600,
                                          borderRadius: "4px",
                                          border: "1px solid #fca5a5",
                                          background: "#fef2f2",
                                          color: "#b91c1c",
                                          cursor: savingActuals ? "default" : "pointer",
                                        }}
                                      >
                                        Remove
                                      </button>
                                    ) : (
                                      <>
                                        {row.isDirty && (
                                          <button
                                            type="button"
                                            disabled={savingActuals}
                                            onClick={() =>
                                              updateActualRowInDraft(row.rowKey, (cur) => ({
                                                ...cur,
                                                values: [...cur.initialValues],
                                                isDirty: false,
                                              }))
                                            }
                                            style={{
                                              padding: "2px 7px",
                                              fontSize: "11px",
                                              fontWeight: 600,
                                              borderRadius: "4px",
                                              border: "1px solid #cbd5e1",
                                              background: "#ffffff",
                                              color: "#475569",
                                              cursor: savingActuals ? "default" : "pointer",
                                            }}
                                            title="Revert changes for this employee"
                                          >
                                            Reset
                                          </button>
                                        )}
                                        {row.wasActual && (
                                          <button
                                            type="button"
                                            disabled={savingActuals}
                                            onClick={() =>
                                              updateActualRowInDraft(row.rowKey, (cur) => ({
                                                ...cur,
                                                isCleared: true,
                                              }))
                                            }
                                            style={{
                                              padding: "2px 7px",
                                              fontSize: "11px",
                                              fontWeight: 600,
                                              borderRadius: "4px",
                                              border: "1px solid #fca5a5",
                                              background: "#fef2f2",
                                              color: "#b91c1c",
                                              cursor: savingActuals ? "default" : "pointer",
                                            }}
                                            title="Clear actuals so this month reverts to forecast"
                                          >
                                            Clear
                                          </button>
                                        )}
                                      </>
                                    )}
                                  </>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                  <tfoot style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1" }}>
                    <tr style={{ fontWeight: 700, color: "#0f172a" }}>
                      <td style={{ padding: "8px 12px", textAlign: "left" }}>Total (all)</td>
                      {colSums.map((sum, idx) => (
                        <td key={idx} style={{ padding: "8px 6px", whiteSpace: "nowrap" }}>
                          {formatSignedCurrency(sum, monthCurrencySym)}
                        </td>
                      ))}
                      <td
                        style={{
                          padding: "8px 10px",
                          color: "#a21caf",
                          background: "#fdf4ff",
                          borderLeft: "1px solid #e2e8f0",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatSignedCurrency(totalNetPay, monthCurrencySym)}
                      </td>
                      <td colSpan={2} />
                    </tr>
                  </tfoot>
                </table>
              </div>

              {/* Live Summary Strip */}
              <div
                style={{
                  padding: "10px 20px",
                  background: "#f8fafc",
                  borderTop: "1px solid #e2e8f0",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "12px",
                  fontSize: "12px",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: "18px", flexWrap: "wrap" }}>
                  <span>
                    <span style={{ color: "#64748b" }}>Employer cost: </span>
                    <strong style={{ color: "#0f172a" }}>{formatSignedCurrency(employerCost, monthCurrencySym)}</strong>
                  </span>
                  <span>
                    <span style={{ color: "#64748b" }}>Due to HMRC: </span>
                    <strong style={{ color: "#1d4ed8" }}>{formatSignedCurrency(dueToHmrc, monthCurrencySym)}</strong>
                  </span>
                  <span>
                    <span style={{ color: "#64748b" }}>Total pension: </span>
                    <strong style={{ color: "#334155" }}>{formatSignedCurrency(totalPension, monthCurrencySym)}</strong>
                  </span>
                  <span>
                    <span style={{ color: "#64748b" }}>Net payroll: </span>
                    <strong style={{ color: "#a21caf" }}>{formatSignedCurrency(totalNetPay, monthCurrencySym)}</strong>
                  </span>
                </div>
                {dirtyClearCount > 0 && (
                  <span style={{ fontSize: "11px", color: "#92400e" }}>
                    Totals exclude rows reverting to forecast until saved.
                  </span>
                )}
              </div>

              {/* Modal Footer */}
              <div
                style={{
                  padding: "12px 20px",
                  borderTop: "1px solid #e2e8f0",
                  background: "#ffffff",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                  gap: "12px",
                }}
              >
                {/* Add Employee Selector */}
                <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                  {availableToAdd.length > 0 && (
                    <>
                      <select
                        value={editingActuals.addEmployeeKey || ""}
                        disabled={savingActuals}
                        onChange={(e) =>
                          setEditingActuals((prev) => (prev ? { ...prev, addEmployeeKey: e.target.value } : prev))
                        }
                        style={{
                          padding: "6px 8px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          fontSize: "12px",
                          color: "#334155",
                          background: "#fff",
                          maxWidth: "220px",
                        }}
                      >
                        <option value="">Add employee...</option>
                        {availableToAdd.map((ea) => {
                          const k = getEmpKey(ea, ea.employeeIndex);
                          return (
                            <option key={k} value={k}>
                              {ea.name}
                            </option>
                          );
                        })}
                      </select>
                      <button
                        type="button"
                        disabled={savingActuals || !editingActuals.addEmployeeKey}
                        onClick={() => {
                          const targetKey = editingActuals.addEmployeeKey;
                          const emp = availableToAdd.find((ea) => getEmpKey(ea, ea.employeeIndex) === targetKey);
                          if (!emp) return;
                          const zeroVals = ["0", "0", "0", "0", "0", "0", "0"];
                          setEditingActuals((prev) =>
                            prev
                              ? {
                                  ...prev,
                                  addEmployeeKey: "",
                                  focusTarget: { rowKey: targetKey, fieldIdx: 0 },
                                  rows: [
                                    ...prev.rows,
                                    {
                                      rowKey: targetKey,
                                      employeeUuid: emp.employeeUuid || null,
                                      sheetRow: emp.sheetRow ?? null,
                                      employeeIndex: emp.employeeIndex,
                                      name: emp.name,
                                      wasActual: false,
                                      wasForecastOverride: false,
                                      wasAdded: true,
                                      initialValues: [...zeroVals],
                                      values: [...zeroVals],
                                      isDirty: true,
                                      isCleared: false,
                                    },
                                  ],
                                }
                              : prev
                          );
                        }}
                        style={{
                          padding: "6px 10px",
                          borderRadius: "6px",
                          border: "1px solid #cbd5e1",
                          background: "#f8fafc",
                          fontSize: "12px",
                          fontWeight: 600,
                          color: !editingActuals.addEmployeeKey || savingActuals ? "#94a3b8" : "#0047AB",
                          cursor: !editingActuals.addEmployeeKey || savingActuals ? "default" : "pointer",
                        }}
                      >
                        Add
                      </button>
                    </>
                  )}
                </div>

                {/* Save / Cancel Controls */}
                <div style={{ display: "flex", alignItems: "center", gap: "10px", marginLeft: "auto" }}>
                  {totalDirtyCount > 0 && (
                    <span style={{ fontSize: "12px", color: "#475569" }}>
                      {dirtyUpdateCount > 0 && `${dirtyUpdateCount} to update`}
                      {dirtyUpdateCount > 0 && dirtyClearCount > 0 && " · "}
                      {dirtyClearCount > 0 && `${dirtyClearCount} to clear`}
                    </span>
                  )}
                  <button
                    type="button"
                    disabled={savingActuals}
                    onClick={() => setEditingActuals(null)}
                    style={{
                      padding: "7px 14px",
                      borderRadius: "6px",
                      border: "1px solid #cbd5e1",
                      background: "#f8fafc",
                      fontSize: "12.5px",
                      fontWeight: 600,
                      color: "#475569",
                      cursor: savingActuals ? "default" : "pointer",
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    type="button"
                    disabled={savingActuals || totalDirtyCount === 0 || hasInvalidInputs}
                    onClick={() => handleSaveActualsBatch(false)}
                    style={{
                      padding: "7px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background:
                        savingActuals || totalDirtyCount === 0 || hasInvalidInputs ? "#94a3b8" : "#0047AB",
                      color: "#ffffff",
                      fontSize: "12.5px",
                      fontWeight: 600,
                      cursor:
                        savingActuals || totalDirtyCount === 0 || hasInvalidInputs ? "not-allowed" : "pointer",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "6px",
                    }}
                  >
                    {savingActuals ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save actuals"}
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {/* ── MODAL: EDIT DIVIDEND MONTHLY AMOUNT ── */}
      {editingDividendMonth && (
        <div
          style={{
            position: "fixed",
            top: 0,
            left: 0,
            right: 0,
            bottom: 0,
            background: "rgba(0, 0, 0, 0.4)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 1000,
          }}
          onClick={() => !saving && setEditingDividendMonth(null)}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              padding: "20px",
              width: "320px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.15)",
            }}
            onClick={(e) => e.stopPropagation()}
          >
            <h4 style={{ margin: "0 0 12px", fontSize: "15px", color: "#1e293b" }}>
              Edit dividend ({editingDividendMonth.label})
            </h4>
            <div style={{ marginBottom: "14px" }}>
              <label style={{ display: "block", fontSize: "12px", color: "#64748b", marginBottom: "4px" }}>
                Amount
              </label>
              <input
                type="text"
                autoFocus
                defaultValue={editingDividendMonth.value}
                id="editDividendInput"
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    handleSaveDividendAmount(editingDividendMonth.monthKey || editingDividendMonth.colLetter, e.target.value);
                  }
                }}
                style={{
                  width: "100%",
                  padding: "7px 10px",
                  fontSize: "14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px" }}>
              <button
                type="button"
                onClick={() => setEditingDividendMonth(null)}
                style={{
                  padding: "6px 12px",
                  borderRadius: "4px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={saving}
                onClick={() => {
                  const val = document.getElementById("editDividendInput")?.value;
                  handleSaveDividendAmount(editingDividendMonth.monthKey || editingDividendMonth.colLetter, val);
                }}
                style={{
                  padding: "6px 14px",
                  borderRadius: "4px",
                  border: "none",
                  background: "#0047AB",
                  color: "#fff",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: saving ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save"}
              </button>
            </div>
          </div>
        </div>
      )}

      {copyMonthModal && (() => {
        const selectableMonths = allMonths.filter((m) => Boolean(m?.isoMonth));
        const srcObj = selectableMonths.find((m) => m.isoMonth === copyMonthModal.sourceMonthKey) || null;
        const tgtObj = selectableMonths.find((m) => m.isoMonth === copyMonthModal.targetMonthKey) || null;
        const srcActuals = (srcObj?.employeeAmounts || []).filter((ea) => ea.isActual);
        const tgtActuals = (tgtObj?.employeeAmounts || []).filter((ea) => ea.isActual);
        const srcEmpKeys = new Set(srcActuals.map((ea) => String(ea.employeeUuid || ea.sheetRow || ea.name || "").toLowerCase()));
        const targetOnlyActuals = tgtActuals.filter(
          (ea) => !srcEmpKeys.has(String(ea.employeeUuid || ea.sheetRow || ea.name || "").toLowerCase())
        );
        const isTargetFuture = Boolean(
          tgtObj?.isoMonth && tgtObj.isoMonth > getCurrentCalendarYm() && !tgtObj.isActualMonth
        );
        const canSubmit =
          Boolean(copyMonthModal.sourceMonthKey && copyMonthModal.targetMonthKey) &&
          copyMonthModal.sourceMonthKey !== copyMonthModal.targetMonthKey &&
          srcActuals.length > 0 &&
          !copyingMonth;

        return (
          <div
            onClick={() => !copyingMonth && setCopyMonthModal(null)}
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
                boxShadow: "0 20px 40px rgba(0, 0, 0, 0.22)",
                width: "100%",
                maxWidth: "520px",
                overflow: "hidden",
                border: "1px solid #cbd5e1",
              }}
            >
              <div style={{ padding: "14px 20px", background: "#0047AB", color: "#ffffff", display: "flex", justifyContent: "space-between", alignItems: "center" }}>
                <div>
                  <h3 style={{ margin: 0, fontSize: "16px", fontWeight: 700 }}>Copy salary data to another month</h3>
                  <div style={{ fontSize: "12px", color: "#dbeafe", marginTop: "2px" }}>
                    Copies Gross salary, NICs, pensions, student loan, and PAYE actuals across all matching staff.
                  </div>
                </div>
                <button
                  type="button"
                  disabled={copyingMonth}
                  onClick={() => setCopyMonthModal(null)}
                  style={{ background: "none", border: "none", color: "#ffffff", fontSize: "18px", cursor: "pointer" }}
                >
                  ✕
                </button>
              </div>

              <div style={{ padding: "18px 20px", display: "flex", flexDirection: "column", gap: "14px", fontSize: "13px" }}>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "12px" }}>
                  <div>
                    <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>
                      Copy from month
                    </label>
                    <select
                      value={copyMonthModal.sourceMonthKey}
                      onChange={(e) => {
                        setCopyMonthError("");
                        setCopyMonthModal((prev) => (prev ? { ...prev, sourceMonthKey: e.target.value } : prev));
                      }}
                      disabled={copyingMonth}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#fff" }}
                    >
                      {selectableMonths.map((m) => {
                        const cnt = (m.employeeAmounts || []).filter((ea) => ea.isActual).length;
                        return (
                          <option key={m.isoMonth} value={m.isoMonth}>
                            {m.label} ({cnt} actual{cnt === 1 ? "" : "s"})
                          </option>
                        );
                      })}
                    </select>
                  </div>

                  <div>
                    <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "5px" }}>
                      Paste onto month
                    </label>
                    <select
                      value={copyMonthModal.targetMonthKey}
                      onChange={(e) => {
                        setCopyMonthError("");
                        setCopyMonthModal((prev) => (prev ? { ...prev, targetMonthKey: e.target.value } : prev));
                      }}
                      disabled={copyingMonth}
                      style={{ width: "100%", padding: "7px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "13px", background: "#fff" }}
                    >
                      {selectableMonths.map((m) => {
                        const cnt = (m.employeeAmounts || []).filter((ea) => ea.isActual).length;
                        return (
                          <option key={m.isoMonth} value={m.isoMonth}>
                            {m.label} ({cnt > 0 ? `${cnt} actual${cnt === 1 ? "" : "s"}` : "forecast"})
                          </option>
                        );
                      })}
                    </select>
                  </div>
                </div>

                {/* Live Preview Box */}
                <div style={{ padding: "10px 12px", borderRadius: "8px", background: "#f8fafc", border: "1px solid #e2e8f0", color: "#334155", fontSize: "12.5px" }}>
                  {srcActuals.length === 0 ? (
                    <span style={{ color: "#b91c1c", fontWeight: 600 }}>
                      No actual salary entries found in {srcObj?.label || "source month"}. Choose a month with entered actuals.
                    </span>
                  ) : (
                    <>
                      <div>
                        Ready to copy actual figures for <strong>{srcActuals.length}</strong> employee{srcActuals.length === 1 ? "" : "s"} from{" "}
                        <strong>{srcObj?.label}</strong> into <strong>{tgtObj?.label}</strong>.
                      </div>
                      <div style={{ marginTop: "6px", fontSize: "11.5px", color: "#64748b", maxHeight: "70px", overflowY: "auto" }}>
                        Staff: {srcActuals.map((ea) => ea.name).filter(Boolean).join(", ")}
                      </div>
                    </>
                  )}
                </div>

                {tgtActuals.length > 0 && copyMonthModal.sourceMonthKey !== copyMonthModal.targetMonthKey && (
                  <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#fffbeb", border: "1px solid #fde68a", color: "#92400e", fontSize: "12px" }}>
                    <strong>{tgtObj?.label}</strong> already has actual figures for {tgtActuals.length} employee{tgtActuals.length === 1 ? "" : "s"}. Matching employees will be overwritten.
                  </div>
                )}

                {isTargetFuture && (
                  <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#eff6ff", border: "1px solid #bfdbfe", color: "#1e40af", fontSize: "12px" }}>
                    <strong>{tgtObj?.label}</strong> is a future forecast month. Copying actuals here will override its forecast until cleared.
                  </div>
                )}

                {targetOnlyActuals.length > 0 && (
                  <label style={{ display: "flex", alignItems: "flex-start", gap: "8px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      checked={Boolean(copyMonthModal.clearTargetOnlyEmployees)}
                      onChange={(e) =>
                        setCopyMonthModal((prev) => (prev ? { ...prev, clearTargetOnlyEmployees: e.target.checked } : prev))
                      }
                      style={{ marginTop: "2px" }}
                    />
                    <span>
                      Clear existing actuals for {targetOnlyActuals.length} employee{targetOnlyActuals.length === 1 ? "" : "s"} only present in {tgtObj?.label} ({targetOnlyActuals.map((e) => e.name).join(", ")})
                    </span>
                  </label>
                )}

                <label style={{ display: "flex", alignItems: "center", gap: "8px", fontSize: "12.5px", color: "#334155", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={Boolean(copyMonthModal.jumpToTarget)}
                    onChange={(e) =>
                      setCopyMonthModal((prev) => (prev ? { ...prev, jumpToTarget: e.target.checked } : prev))
                    }
                  />
                  <span>Switch view to {tgtObj?.label || "target month"} after copying</span>
                </label>

                {copyMonthError && (
                  <div style={{ padding: "9px 12px", borderRadius: "6px", background: "#fef2f2", border: "1px solid #fecaca", color: "#b91c1c", fontSize: "12px" }}>
                    {copyMonthError}
                  </div>
                )}
              </div>

              <div style={{ padding: "12px 20px", borderTop: "1px solid #e2e8f0", background: "#f8fafc", display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  disabled={copyingMonth}
                  onClick={() => setCopyMonthModal(null)}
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
                  disabled={!canSubmit}
                  onClick={() => handleCopySalaryMonthSubmit(false)}
                  style={{
                    padding: "7px 16px",
                    borderRadius: "6px",
                    border: "none",
                    background: canSubmit ? "#0047AB" : "#94a3b8",
                    color: "#ffffff",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: canSubmit ? "pointer" : "not-allowed",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {copyingMonth && <Spinner size={13} color="#ffffff" />}
                  <span>Copy {srcActuals.length} {srcActuals.length === 1 ? "employee" : "employees"} to {tgtObj?.label || "target"}</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {isAdmin && (
        <SalaryIncreasesModal
          isOpen={salaryIncreasesOpen}
          onClose={() => setSalaryIncreasesOpen(false)}
          selectedClient={selectedClient}
          employees={liveSalaryIncreaseEmployees}
          rules={salariesData?.salaryIncreaseRules || []}
          payrollTaxTable={salariesData?.payrollTaxTable}
          currencySymbol={monthCurrencySym}
          formatMoney2={(v) => formatSignedCurrency(v, monthCurrencySym)}
          isSysAdmin={isSysAdmin}
          mode="live"
          surface="pma"
          onSaved={() => {
            const targetKey = getClientId(selectedClient);
            if (targetKey && invalidateCachedClientData) {
              invalidateCachedClientData(targetKey, ["salaries", "outgoings", "expenses", "nbtofind", "budget", "views", "dashboard", "cash"]);
            }
            showSuccess("Saved planned salary increase rules");
            if (selectedClient) fetchSalaries(selectedClient, true, true);
          }}
        />
      )}

      {isAdmin && (
        <OneOffBonusesModal
          isOpen={Boolean(oneOffBonusesOpen)}
          onClose={() => setOneOffBonusesOpen(null)}
          selectedClient={selectedClient}
          clientId={getClientId(selectedClient)}
          months={salariesData?.months || []}
          initialMonthKey={oneOffBonusesOpen?.initialMonthKey || currentMonth?.isoMonth || ""}
          initialTab={oneOffBonusesOpen?.initialTab || "add"}
          currencySymbol={monthCurrencySym}
          isSysAdmin={isSysAdmin}
          onSaved={(msg) => {
            const targetKey = getClientId(selectedClient);
            if (targetKey && invalidateCachedClientData) {
              invalidateCachedClientData(targetKey, ["salaries", "outgoings", "expenses", "nbtofind", "budget", "views", "dashboard", "cash"]);
            }
            showSuccess(msg || "Updated one-off bonuses");
            if (selectedClient) fetchSalaries(selectedClient, true, true);
          }}
        />
      )}

      {isAdmin && (
        <TemporaryAdjustmentsModal
          isOpen={Boolean(tempAdjustmentsOpen)}
          onClose={() => setTempAdjustmentsOpen(null)}
          selectedClient={selectedClient}
          employees={salariesData?.employees || []}
          salaryIncreaseRules={salariesData?.salaryIncreaseRules || []}
          payrollTaxTables={salariesData?.payrollTaxTables || null}
          currencySymbol={monthCurrencySym}
          isSysAdmin={isSysAdmin}
          mode="live"
          surface="pma"
          initialTab={tempAdjustmentsOpen?.initialTab || "list"}
          initialEmployeeId={tempAdjustmentsOpen?.initialEmployeeId || ""}
          onSaved={(_data, msg) => {
            const targetKey = getClientId(selectedClient);
            if (targetKey && invalidateCachedClientData) {
              invalidateCachedClientData(targetKey, ["salaries", "outgoings", "expenses", "nbtofind", "budget", "views", "dashboard", "cash"]);
            }
            showSuccess(msg || "Updated temporary adjustments");
            if (selectedClient) fetchSalaries(selectedClient, true, true);
          }}
        />
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={savingDividendPct || savingActuals || copyingMonth || zeroingRow !== null}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      <style jsx>{`
        .pma-salaries-page-container {
          max-width: 1680px !important;
          padding: 20px 24px 60px !important;
        }
        .pma-salaries-split {
          flex-wrap: nowrap;
        }
        .pma-salaries-left-pane {
          flex: 0 1 39%;
          max-width: 39%;
          min-width: 340px;
        }
        .pma-salaries-right-pane {
          flex: 1 1 61%;
          min-width: 0;
        }
        @media (max-width: 1440px) {
          .pma-salaries-page-container {
            padding: 20px 18px 60px !important;
          }
          .pma-salaries-left-pane {
            flex: 0 1 37%;
            max-width: 37%;
            min-width: 320px;
          }
          .pma-salaries-right-pane {
            flex: 1 1 63%;
          }
        }
        @media (min-width: 1200px) and (max-width: 1360px) {
          .pma-salaries-amounts-table {
            font-size: 11px !important;
          }
          .pma-salaries-amounts-table th,
          .pma-salaries-amounts-table td {
            padding-left: 3px !important;
            padding-right: 3px !important;
          }
        }
        @media (max-width: 1199px) {
          .pma-salaries-split {
            flex-wrap: wrap;
          }
          .pma-salaries-left-pane,
          .pma-salaries-right-pane {
            flex: 1 1 100%;
            max-width: 100%;
            min-width: 0;
          }
        }
        @media (max-width: 768px) {
          .pma-salaries-page-container {
            padding: 16px 16px 48px !important;
          }
        }
      `}</style>
    </div>
  );
}
