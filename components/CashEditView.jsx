import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import { PmaCashSkeleton } from "./Skeleton";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../hooks/useModalEscape";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import ActualTaxBillModal from "./ActualTaxBillModal";
import PmaPortalVisibilityPill from "./PmaPortalVisibilityPill";
import CellNoteIndicator from "./CellNoteIndicator";
import CellNoteModal from "./CellNoteModal";
import CashBankBreakdownModal from "./CashBankBreakdownModal";
import EditClientSelector from "./EditClientSelector";
import { sanitizeSpreadsheetTerms } from "../utils/helpers";
import { formatMoney as universalFormatMoney, parseMoney } from "../services/deepDiveHelper";
import {
  CASH_ACTUAL_CLOSING_ROW_KEY,
  CASH_T2_MIRROR_KEY_PAIRS,
  cashRowNumToKey,
  getCashRowMeta,
  isCashCellEditableByRowKey,
} from "../utils/cashRowKeys";
import {
  getCashEffectiveFormat,
  cashRgbToCss,
  isCashResolvedGreenCss,
} from "../utils/cashEffectiveFormat";
import { resolveSpreadsheetKeyAction, findNextGridCoordinate, scrollGridCellIntoView } from "../utils/spreadsheetNav";

const CASH_CF_ROW_NUMS = [4, 19, 21, 45, 61, 62, 63, 64, 65, 66, 67, 68];

export function colIdxToLetter(colIdx) {
  let temp = colIdx + 1;
  let letter = "";
  while (temp > 0) {
    const rem = (temp - 1) % 26;
    letter = String.fromCharCode(65 + rem) + letter;
    temp = Math.floor((temp - 1) / 26);
  }
  return letter;
}

export function isCashCellEditable(rowNum, colIdx) {
  if (colIdx < 1) return false;

  // 1. Whitelisted Single Override Cells
  if (rowNum === 4 && colIdx === 1) return true;  // B4
  if (rowNum === 6 && colIdx === 1) return true;  // B6
  if (rowNum === 8 && colIdx === 1) return true;  // B8
  if (rowNum === 12 && colIdx === 1) return true; // B12
  if (rowNum === 16 && colIdx === 1) return true; // B16
  if (rowNum === 19 && colIdx === 1) return true; // B19
  if (rowNum === 21 && colIdx === 1) return true; // B21
  if (rowNum === 19 && colIdx === 9) return true; // J19
  if (rowNum === 45 && colIdx === 1) return true; // B45
  if (rowNum === 54 && colIdx === 1) return true; // B54
  if (rowNum === 61 && colIdx === 1) return true; // B61
  if (rowNum === 63 && colIdx === 1) return true; // B63
  if (rowNum === 61 && colIdx === 9) return true; // J61

  // 2. Table 1 Adjustment Rows (All months, Col B onwards)
  const adjustmentRows = [7, 9, 11, 13, 15, 17, 20, 22, 25, 27, 29, 30];
  if (adjustmentRows.includes(rowNum)) return true;

  // 3. Actual Closing Balance Row (Row 36, all months)
  if (rowNum === 36) return true;

  return false;
}

// Helper to parse numbers from sheet currency strings (handles GBP/USD/EUR `.` thousands separators)
function parseNum(val, thousandsSep = ",") {
  if (val === null || val === undefined || val === "") return 0;
  if (typeof val === "number") return Number.isFinite(val) ? val : 0;
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-" || s === "€-") return 0;
  return parseMoney(s, thousandsSep);
}

export default function CashEditView({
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
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback(
    (c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()),
    [resolveClientCacheKey]
  );

  // Selected Client State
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

  // Data & Matrix State
  const [cashData, setCashData] = useState(null);
  const [matrix, setMatrix] = useState({}); // `${rowKey}_${colIdx}` -> { formattedValue, formula, note, isEditable }
  const matrixRef = useRef({});
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(null);

  // Auto-Save Status: "idle" | "saving" | "saved" | "error"
  const [saveStatus, setSaveStatus] = useState("idle");
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [taxBillConfirmPrompt, setTaxBillConfirmPrompt] = useState(null);
  const [taxBillModalCtx, setTaxBillModalCtx] = useState(null);
  const [taxBillsScheduleMeta, setTaxBillsScheduleMeta] = useState({ taxPaymentMethod: "Standard", horizonMonths: [] });
  const [loadingTaxBillModal, setLoadingTaxBillModal] = useState(false);

  useModalEscape(Boolean(taxBillConfirmPrompt), () => setTaxBillConfirmPrompt(null), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
    isSaving: Boolean(loadingTaxBillModal),
  });
  const saveTimeoutRef = useRef(null);
  const pendingUpdatesRef = useRef(new Map()); // key: `${rowKey}_${colIdx}` -> { rowKey, sheetRow?, colIdx, colLetter?, value }
  const pendingNotesRef = useRef(new Map()); // key: `${rowKey}_${colIdx}` -> { rowKey, sheetRow?, colIdx, colLetter?, note }
  const pendingClientRef = useRef(null);
  const loadReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);
  const readOnly = !isAdmin;

  // Undo / Redo History
  const [undoStack, setUndoStack] = useState([]);
  const [redoStack, setRedoStack] = useState([]);

  // Active Selected Cell & In-Place Editing
  const [activeCell, setActiveCell] = useState(null); // { rowKey, colIdx }
  const [editingCell, setEditingCell] = useState(null); // { rowKey, colIdx, editValue, quickEntry?, selectAllOnOpen?, caretAtEnd? }
  const committedByKeyRef = useRef(false);
  const [dragRange, setDragRange] = useState(null); // { startRowKey, startCol, endCol }
  const dragRangeRef = useRef(null);
  const isDraggingRef = useRef(false);
  const internalClipboardRef = useRef(null); // { val, note }

  // Cell Note Modal State
  const [noteModal, setNoteModal] = useState({
    isOpen: false,
    rowKey: null,
    sheetRow: null,
    colIdx: null,
    colLetter: "",
    title: "",
    subtitle: "",
    initialNote: "",
  });

  // Bank Breakdown Hover & Edit Modal State (Row 36: Actual closing balance)
  const [hoveredBreakdownCell, setHoveredBreakdownCell] = useState(null); // { colIdx, monthLabel, breakdown, rect, hasValue }
  const hoveringNoteRef = useRef(false);
  const [bankModal, setBankModal] = useState({
    isOpen: false,
    colIdx: null,
    monthKey: "",
    monthLabel: "",
    colLetter: "",
  });
  const [bankModalSaving, setBankModalSaving] = useState(false);
  const [bankModalError, setBankModalError] = useState(null);

  // Collapsible Sections
  const [table1Open, setTable1Open] = useState(true);
  const [table2Open, setTable2Open] = useState(true);

  // Currency
  const currencySymbol = cashData?.currencySymbol || "£";
  const thousandsSeparator = cashData?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");
  const formatMoney = useCallback((val) => universalFormatMoney(val, 0, currencySymbol, thousandsSeparator), [currencySymbol, thousandsSeparator]);
  const formatMoney2 = useCallback((val) => universalFormatMoney(val, 2, currencySymbol, thousandsSeparator), [currencySymbol, thousandsSeparator]);

  // Horizontal Scroll Reference for Timeline
  const scrollContainerRef = useRef(null);
  const hasAutoScrolledRef = useRef(false);

  // Synchronize client selection from managedClient or initialClient
  useEffect(() => {
    if (managedClient) {
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
      setSelectedClient(match);
      return;
    }
    if (initialClient) {
      const targetStr = typeof initialClient === "string" ? initialClient.toLowerCase() : initialClient?.clientName?.toLowerCase();
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === targetStr
      ) || (typeof initialClient === "object" ? initialClient : null);
      if (match) {
        setSelectedClient(match);
      }
    }
  }, [managedClient, initialClient, allOutgoingsClients]);

  // Back to client selector navigation handler (matches other Edit screens)
  const handleBackToClients = () => {
    if (managedClient && onClearManagedClient) {
      onClearManagedClient();
    } else {
      setSelectedClient(null);
      setCashData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_cash_client");
        const url = new URL(window.location.href);
        url.searchParams.delete("client");
        window.history.replaceState(null, "", url.toString());
      }
    }
  };

  // Fetch Cash Data (with Global Preload Cache Integration)
  const loadCashData = useCallback(async (client, bypassCache = false, silent = false) => {
    const cleanId = getClientId(client);
    if (!cleanId) return;
    const reqSeq = ++loadReqSeqRef.current;
    const isStale = () => loadReqSeqRef.current !== reqSeq || activeClientIdRef.current !== cleanId;

    // 1. Check L1 Memory / Global Prefetch Cache
    if (!bypassCache && !silent) {
      const cached = getCachedClientData(cleanId, "cash");
      if (cached?.data && !cached.isStale) {
        if (isStale()) return;
        initDataState(cached.data, false);
        return;
      }

      if (typeof getInFlightPrefetch === "function") {
        const inFlight = getInFlightPrefetch(`cash_${cleanId}`);
        if (inFlight) {
          try {
            setLoading(true);
            const d = await inFlight;
            if (isStale()) return;
            if (d?.success) {
              initDataState(d, false);
              setLoading(false);
              return;
            }
          } catch (e) {
            console.warn("In-flight cash prefetch failed:", e);
          }
        }
      }
    }

    if (isStale()) return;
    if (!silent) {
      setLoading(true);
      setError(null);
    }

    const doNetworkFetch = async () => {
      const url = `/api/pma/cash?clientId=${encodeURIComponent(cleanId)}&clientName=${encodeURIComponent(client.clientName || "")}${bypassCache ? "&bypassCache=true" : ""}`;
      const res = await fetch(url);
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to load cash data");
      }
      if (!silent || (pendingUpdatesRef.current.size === 0 && pendingNotesRef.current.size === 0)) {
        setCachedClientData(cleanId, "cash", json);
      }
      return json;
    };

    const shouldPauseManual = !silent && (bypassCache || typeof safeFetchOnce !== "function");
    if (shouldPauseManual) pauseBackgroundPreload?.();
    try {
      const json =
        !bypassCache && typeof safeFetchOnce === "function"
          ? await safeFetchOnce(`cash_${cleanId}`, doNetworkFetch, !silent, { clientId: cleanId, dataType: "cash" })
          : await doNetworkFetch();
      if (isStale()) return;

      if (!json || !json.success) {
        throw new Error(json?.error || "Failed to load cash data");
      }

      if (silent && (pendingUpdatesRef.current.size > 0 || pendingNotesRef.current.size > 0)) {
        return;
      }

      initDataState(getCachedClientData(cleanId, "cash")?.data || json, silent);
    } catch (err) {
      if (isStale()) return;
      console.error("loadCashData error:", err);
      if (!silent) setError(isSysAdmin ? (err.message || "Failed to load cash data") : sanitizeSpreadsheetTerms(err.message || "Failed to load cash data"));
    } finally {
      if (shouldPauseManual) resumeBackgroundPreload?.();
      if (!silent && !isStale()) setLoading(false);
    }
  }, [isSysAdmin, getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch, safeFetchOnce, pauseBackgroundPreload, resumeBackgroundPreload]);

  // Initialize Matrix and Rows from API payload
  const initDataState = (payload, preserveViewState = false) => {
    const normalizedMonthCols = (payload?.monthCols || []).map((m, mIdx) => ({
      ...m,
      colIdx: m?.colIdx ?? (mIdx + 1),
    }));
    const monthColIdxByKey = new Map();
    normalizedMonthCols.forEach((m) => {
      if (m?.monthKey) monthColIdxByKey.set(m.monthKey, m.colIdx);
    });
    const normalizedPayload = payload ? { ...payload, monthCols: normalizedMonthCols } : payload;
    setCashData(normalizedPayload);
    const newMatrix = {};

    const populate = (rows) => {
      (rows || []).forEach((r) => {
        const resolvedRowKey = r.rowKey || cashRowNumToKey(r.sheetRow) || r.lineKey || "";
        (r.cells || []).forEach((c, cIdx) => {
          const cellRowKey = c.rowKey || resolvedRowKey || cashRowNumToKey(c.sheetRow);
          if (!cellRowKey) return;
          const resolvedColIdx =
            c.colIdx ??
            (c.monthKey ? monthColIdxByKey.get(c.monthKey) : undefined) ??
            normalizedMonthCols[cIdx]?.colIdx ??
            (cIdx + 1);
          const resolvedMonthKey = c.monthKey || normalizedMonthCols[cIdx]?.monthKey || null;
          newMatrix[`${cellRowKey}_${resolvedColIdx}`] = {
            rowKey: cellRowKey,
            sheetRow: c.sheetRow ?? r.sheetRow ?? null,
            colIdx: resolvedColIdx,
            colLetter: c.colLetter || null,
            lineKey: r.lineKey || r.label || "",
            monthKey: resolvedMonthKey,
            formattedValue: c.formattedValue || "",
            numericValue: c.numericValue ?? null,
            formula: c.formula || "",
            note: c.note || "",
            isEditable: c.isEditable,
            bgColor: c.bgColor || null,
            isBold: Boolean(c.isBold),
            bankBreakdown: c.bankBreakdown || null,
          };
        });
      });
    };

    populate(payload.table1Rows);
    populate(payload.table2Rows);

    matrixRef.current = newMatrix;
    setMatrix(newMatrix);
    if (!preserveViewState) {
      setUndoStack([]);
      setRedoStack([]);
      hasAutoScrolledRef.current = false;
    }
  };

  useEffect(() => {
    if (getClientId(selectedClient)) {
      loadCashData(selectedClient, false);
    }
  }, [selectedClient, getClientId, loadCashData]);

  useFocusRevalidate({
    enabled: Boolean(getClientId(selectedClient)),
    client: selectedClient,
    resetKey: getClientId(selectedClient),
    canRevalidate: () =>
      !loading &&
      saveStatus !== "saving" &&
      pendingUpdatesRef.current.size === 0 &&
      pendingNotesRef.current.size === 0 &&
      !editingCell &&
      !noteModal.isOpen &&
      !bankModal.isOpen &&
      !isDraggingRef.current,
    onRevalidate: () => {
      if (getClientId(selectedClient)) {
        loadCashData(selectedClient, true, true);
      }
    },
  });

  // Auto-scroll timeline to Previous Month (M-1) on load
  useEffect(() => {
    if (!cashData || hasAutoScrolledRef.current || !scrollContainerRef.current) return;
    const prevColIdx =
      cashData.previousMonthColIdx ||
      (cashData.previousMonthKey
        ? cashData.monthCols?.find((m) => m.monthKey === cashData.previousMonthKey)?.colIdx
        : null) ||
      1;
    const colHeaderElem = document.getElementById(`cash-header-col-${prevColIdx}`);

    if (colHeaderElem && scrollContainerRef.current) {
      // Find offset of previous month relative to scroll container
      const containerLeft = scrollContainerRef.current.getBoundingClientRect().left;
      const elemLeft = colHeaderElem.getBoundingClientRect().left;
      const stickyColWidth = 230; // Width of pinned Category Column A
      const targetScroll = scrollContainerRef.current.scrollLeft + (elemLeft - containerLeft) - stickyColWidth;

      scrollContainerRef.current.scrollTo({
        left: Math.max(0, targetScroll),
        behavior: "smooth",
      });
      hasAutoScrolledRef.current = true;
    }
  }, [cashData]);

  // ─────────────────────────────────────────────────────────────────────────────
  // INSTANT LOCAL SIMULATION ENGINE
  // ─────────────────────────────────────────────────────────────────────────────
  const simulateCashFlow = useCallback((currentMatrix, monthCols) => {
    const updated = { ...currentMatrix };
    const numCols = monthCols.length;
    const t1MovementKeys = [];
    for (let r = 5; r <= 31; r++) t1MovementKeys.push(cashRowNumToKey(r));
    const t2MovementKeys = [];
    for (let r = 46; r <= 73; r++) t2MovementKeys.push(cashRowNumToKey(r));

    // Simulation for Table 1 (Excluding pipeline)
    for (let c = 1; c <= numCols; c++) {
      // Table 1 Opening balance
      let openingBal = 0;
      if (c === 1) {
        // Month 1 uses manual opening balance entry
        openingBal = parseNum(updated[`t1_opening_balance_${c}`]?.formattedValue, thousandsSeparator);
      } else {
        // Subsequent months use previous month's actual closing balance if present, else calculated closing balance
        const prevActual = updated[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${c - 1}`]?.formattedValue;
        if (prevActual !== null && prevActual !== undefined && String(prevActual).trim() !== "") {
          openingBal = parseNum(prevActual, thousandsSeparator);
        } else {
          openingBal = parseNum(updated[`t1_closing_balance_${c - 1}`]?.formattedValue, thousandsSeparator);
        }
        if (updated[`t1_opening_balance_${c}`]) {
          updated[`t1_opening_balance_${c}`] = {
            ...updated[`t1_opening_balance_${c}`],
            formattedValue: formatMoney(openingBal),
            numericValue: openingBal,
          };
        }
      }

      // Sum all Table 1 incoming & outgoing movement lines
      let netMovement = 0;
      for (const rk of t1MovementKeys) {
        const cell = updated[`${rk}_${c}`];
        if (cell?.formattedValue) {
          netMovement += parseNum(cell.formattedValue, thousandsSeparator);
        }
      }

      // Table 1 Net cash movement
      if (updated[`t1_net_cash_movement_${c}`]) {
        updated[`t1_net_cash_movement_${c}`] = {
          ...updated[`t1_net_cash_movement_${c}`],
          formattedValue: formatMoney(netMovement),
          numericValue: netMovement,
        };
      }

      // Table 1 Closing balance = Opening + Net movement
      const closingBal = openingBal + netMovement;
      if (updated[`t1_closing_balance_${c}`]) {
        updated[`t1_closing_balance_${c}`] = {
          ...updated[`t1_closing_balance_${c}`],
          formattedValue: formatMoney(closingBal),
          numericValue: closingBal,
        };
      }

      // Difference = Actual closing - Calculated closing (when present)
      const actualVal = updated[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${c}`]?.formattedValue;
      if (updated[`t1_difference_${c}`]) {
        if (actualVal && String(actualVal).trim() !== "") {
          const diff = parseNum(actualVal, thousandsSeparator) - closingBal;
          updated[`t1_difference_${c}`] = {
            ...updated[`t1_difference_${c}`],
            formattedValue: formatMoney(diff),
            numericValue: diff,
          };
        } else {
          updated[`t1_difference_${c}`] = {
            ...updated[`t1_difference_${c}`],
            formattedValue: "",
            numericValue: null,
          };
        }
      }

      // Table 2 Linkage: Opening balance for Table 2
      if (updated[`t2_opening_balance_${c}`]) {
        if (c === 1) {
          updated[`t2_opening_balance_${c}`] = { ...updated[`t2_opening_balance_${c}`], formattedValue: formatMoney(openingBal), numericValue: openingBal };
        } else {
          const prevActualTable2 = updated[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${c - 1}`]?.formattedValue;
          const prevClosingTable2 = parseNum(updated[`t2_closing_balance_${c - 1}`]?.formattedValue, thousandsSeparator);
          const t2Opening = (prevActualTable2 && String(prevActualTable2).trim() !== "")
            ? parseNum(prevActualTable2, thousandsSeparator)
            : prevClosingTable2;
          updated[`t2_opening_balance_${c}`] = { ...updated[`t2_opening_balance_${c}`], formattedValue: formatMoney(t2Opening), numericValue: t2Opening };
        }
      }

      // Mirror Table 1 adjustment lines to Table 2
      CASH_T2_MIRROR_KEY_PAIRS.forEach(([srcKey, destKey]) => {
        if (updated[`${srcKey}_${c}`] && updated[`${destKey}_${c}`]) {
          updated[`${destKey}_${c}`] = {
            ...updated[`${destKey}_${c}`],
            formattedValue: updated[`${srcKey}_${c}`].formattedValue,
            numericValue: updated[`${srcKey}_${c}`].numericValue ?? parseNum(updated[`${srcKey}_${c}`].formattedValue, thousandsSeparator),
          };
        }
      });

      // Table 2 Net Cash Movement & Closing Balance
      let t2Net = 0;
      for (const rk of t2MovementKeys) {
        const cell = updated[`${rk}_${c}`];
        if (cell?.formattedValue) {
          t2Net += parseNum(cell.formattedValue, thousandsSeparator);
        }
      }
      if (updated[`t2_net_cash_movement_${c}`]) {
        updated[`t2_net_cash_movement_${c}`] = { ...updated[`t2_net_cash_movement_${c}`], formattedValue: formatMoney(t2Net), numericValue: t2Net };
      }
      if (updated[`t2_closing_balance_${c}`]) {
        const t2Open = parseNum(updated[`t2_opening_balance_${c}`]?.formattedValue, thousandsSeparator);
        updated[`t2_closing_balance_${c}`] = { ...updated[`t2_closing_balance_${c}`], formattedValue: formatMoney(t2Open + t2Net), numericValue: t2Open + t2Net };
      }

      const prevActualForPink = c > 1 ? updated[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${c - 1}`]?.formattedValue : "";
      for (const rNum of CASH_CF_ROW_NUMS) {
        const rk = cashRowNumToKey(rNum);
        const cellKey = rk ? `${rk}_${c}` : "";
        if (!cellKey || !updated[cellKey]) continue;
        if (!isCashResolvedGreenCss(updated[cellKey].bgColor)) {
          const nextBg = cashRgbToCss(
            getCashEffectiveFormat(rNum - 1, c, {
              cellValue: updated[cellKey].formattedValue,
              prevActualClosingVal: prevActualForPink,
            }).backgroundColor
          );
          updated[cellKey] = {
            ...updated[cellKey],
            bgColor: nextBg,
          };
        }
      }
    }

    return updated;
  }, [formatMoney, thousandsSeparator]);

  // ─────────────────────────────────────────────────────────────────────────────
  // AUTO-SAVE DISPATCHER (DEBOUNCED BATCHING)
  // ─────────────────────────────────────────────────────────────────────────────
  const flushBatchSave = useCallback(async ({ targetClient = undefined, updates = undefined, cellNotes = undefined, confirmFormulaOverride = false } = {}) => {
    const targetCleanId = getClientId(targetClient);
    if (!isAdmin || !targetCleanId) return;
    if ((!updates || updates.length === 0) && (!cellNotes || cellNotes.length === 0)) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    if (activeClientIdRef.current === targetCleanId) {
      setSaveStatus("saving");
    }

    try {
      const res = await fetch("/api/pma/cash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_batch",
          clientName: targetClient.clientName,
          clientId: targetCleanId,
          updates,
          cellNotes,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        if (activeClientIdRef.current === targetCleanId) {
          setSaveStatus("idle");
          setFormulaOverridePrompt({
            conflicts: data.formulaConflicts || [],
            message: data.error || "",
            onConfirmAction: () => flushBatchSave({ targetClient, updates, cellNotes, confirmFormulaOverride: true }),
          });
        }
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to save cash changes");
      }

      invalidateCachedClientData(targetCleanId, "cash");
      if (activeClientIdRef.current === targetCleanId) {
        setSaveStatus("saved");
        setTimeout(() => {
          setSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
        }, 2500);
      }
    } catch (err) {
      console.error("Batch save error:", err);
      if (activeClientIdRef.current === targetCleanId) {
        setSaveStatus("error");
      }
    }
  }, [isAdmin, getClientId, invalidateCachedClientData]);

  const triggerBatchSave = useCallback(async ({ confirmFormulaOverride = false } = {}) => {
    const targetClient = pendingClientRef.current || selectedClient;
    if (!isAdmin || !getClientId(targetClient)) return;
    const updates = Array.from(pendingUpdatesRef.current.values());
    const cellNotes = Array.from(pendingNotesRef.current.values());
    if (updates.length === 0 && cellNotes.length === 0) return;

    pendingUpdatesRef.current.clear();
    pendingNotesRef.current.clear();
    pendingClientRef.current = null;
    await flushBatchSave({ targetClient, updates, cellNotes, confirmFormulaOverride });
  }, [isAdmin, selectedClient, getClientId, flushBatchSave]);

  const queueSave = useCallback((cellUpdates = [], noteUpdates = []) => {
    if (!isAdmin || !getClientId(selectedClient)) return;
    pendingClientRef.current = selectedClient;
    cellUpdates.forEach((up) => {
      const k = `${up.rowKey || cashRowNumToKey(up.sheetRow)}_${up.colIdx}`;
      pendingUpdatesRef.current.set(k, up);
    });
    noteUpdates.forEach((nu) => {
      const k = `${nu.rowKey || cashRowNumToKey(nu.sheetRow)}_${nu.colIdx}`;
      pendingNotesRef.current.set(k, nu);
    });

    setSaveStatus("saving");
    if (saveTimeoutRef.current) clearTimeout(saveTimeoutRef.current);
    saveTimeoutRef.current = setTimeout(() => {
      triggerBatchSave();
    }, 600);
  }, [isAdmin, selectedClient, getClientId, triggerBatchSave]);

  // Flush or clear any pending edits when switching clients or unmounting so edits never cross clients
  useEffect(() => {
    const pendingUpdatesMap = pendingUpdatesRef.current;
    const pendingNotesMap = pendingNotesRef.current;
    return () => {
      if (saveTimeoutRef.current) {
        clearTimeout(saveTimeoutRef.current);
        saveTimeoutRef.current = null;
      }
      const outgoingClient = pendingClientRef.current;
      const updates = Array.from(pendingUpdatesMap.values());
      const cellNotes = Array.from(pendingNotesMap.values());
      pendingUpdatesMap.clear();
      pendingNotesMap.clear();
      pendingClientRef.current = null;
      if (getClientId(outgoingClient) && (updates.length > 0 || cellNotes.length > 0)) {
        void flushBatchSave({ targetClient: outgoingClient, updates, cellNotes });
      }
    };
  }, [selectedClient?.clientId, getClientId, flushBatchSave]);

  // ─────────────────────────────────────────────────────────────────────────────
  // APPLY CELL VALUE CHANGES (WITH UNDO HISTORY & SIMULATION)
  // ─────────────────────────────────────────────────────────────────────────────
  const applyCellChanges = useCallback((changes = [], isUndoRedo = false) => {
    if (!isAdmin || !changes.length || !cashData?.monthCols) return;

    const prev = matrixRef.current || {};
    const next = { ...prev };
    const undoRecord = [];
    const queuedValues = [];
    const queuedNotes = [];

    changes.forEach(({ rowKey, sheetRow, colIdx, value, note }) => {
      const resolvedRowKey = rowKey || cashRowNumToKey(sheetRow);
      if (!resolvedRowKey) return;
      const key = `${resolvedRowKey}_${colIdx}`;
      const existing = next[key] || {};
      const oldVal = existing.formattedValue ?? "";
      const oldNote = existing.note ?? "";

      const isEditable = isCashCellEditableByRowKey(resolvedRowKey, colIdx);
      let updatedVal = oldVal;
      let updatedNote = oldNote;
      const effectiveSheetRow = sheetRow ?? existing.sheetRow ?? null;

      // Apply numeric value if cell is editable
      const rawNum = value !== undefined ? parseNum(value, thousandsSeparator) : 0;
      if (value !== undefined && isEditable) {
        updatedVal = formatMoney(rawNum);
        const resolvedMonthKey =
          existing.monthKey ||
          cashData?.monthCols?.find((m) => m.colIdx === colIdx)?.monthKey ||
          null;
        queuedValues.push({
          rowKey: resolvedRowKey,
          ...(isSysAdmin && effectiveSheetRow ? { sheetRow: effectiveSheetRow } : {}),
          ...(isSysAdmin || !resolvedMonthKey ? { colIdx } : {}),
          ...(isSysAdmin && existing.colLetter ? { colLetter: existing.colLetter } : {}),
          ...(existing.lineKey ? { lineKey: existing.lineKey } : {}),
          ...(resolvedMonthKey ? { monthKey: resolvedMonthKey } : {}),
          value: rawNum,
        });
      }

      // Apply note if provided (allowed for all cells Col B onwards)
      if (note !== undefined && colIdx >= 1) {
        updatedNote = String(note).trim();
        const resolvedMonthKey =
          existing.monthKey ||
          cashData?.monthCols?.find((m) => m.colIdx === colIdx)?.monthKey ||
          null;
        queuedNotes.push({
          rowKey: resolvedRowKey,
          ...(isSysAdmin && effectiveSheetRow ? { sheetRow: effectiveSheetRow } : {}),
          ...(isSysAdmin || !resolvedMonthKey ? { colIdx } : {}),
          ...(isSysAdmin && existing.colLetter ? { colLetter: existing.colLetter } : {}),
          ...(existing.lineKey ? { lineKey: existing.lineKey } : {}),
          ...(resolvedMonthKey ? { monthKey: resolvedMonthKey } : {}),
          note: updatedNote,
        });
      }

      next[key] = {
        ...existing,
        rowKey: resolvedRowKey,
        colIdx,
        formattedValue: updatedVal,
        note: updatedNote,
        ...(value !== undefined && isEditable ? { numericValue: rawNum } : {}),
        ...(resolvedRowKey === CASH_ACTUAL_CLOSING_ROW_KEY && value !== undefined
          ? { numericValue: rawNum, bankBreakdown: null }
          : {}),
      };

      undoRecord.push({
        rowKey: resolvedRowKey,
        sheetRow: effectiveSheetRow,
        colIdx,
        oldValue: oldVal,
        newValue: updatedVal,
        oldNote,
        newNote: updatedNote,
      });
    });

    const simulated = simulateCashFlow(next, cashData.monthCols);
    matrixRef.current = simulated;
    setMatrix(simulated);

    if (!isUndoRedo && undoRecord.length > 0) {
      setUndoStack((prevStack) => [...prevStack, undoRecord]);
      setRedoStack([]);
    }

    queueSave(queuedValues, queuedNotes);
  }, [isAdmin, isSysAdmin, cashData, formatMoney, queueSave, simulateCashFlow, thousandsSeparator]);

  // ─────────────────────────────────────────────────────────────────────────────
  // UNDO & REDO DISPATCHERS
  // ─────────────────────────────────────────────────────────────────────────────
  const handleUndo = useCallback(() => {
    if (!isAdmin || undoStack.length === 0) return;
    const lastAction = undoStack[undoStack.length - 1];
    setUndoStack((prev) => prev.slice(0, -1));

    const reverseChanges = lastAction.map((item) => ({
      rowKey: item.rowKey,
      sheetRow: item.sheetRow,
      colIdx: item.colIdx,
      value: item.oldValue,
      note: item.oldNote,
    }));

    applyCellChanges(reverseChanges, true);
    setRedoStack((prev) => [...prev, lastAction]);
  }, [isAdmin, undoStack, applyCellChanges]);

  const handleRedo = useCallback(() => {
    if (!isAdmin || redoStack.length === 0) return;
    const actionToRedo = redoStack[redoStack.length - 1];
    setRedoStack((prev) => prev.slice(0, -1));

    const applyAgain = actionToRedo.map((item) => ({
      rowKey: item.rowKey,
      sheetRow: item.sheetRow,
      colIdx: item.colIdx,
      value: item.newValue,
      note: item.newNote,
    }));

    applyCellChanges(applyAgain, true);
    setUndoStack((prev) => [...prev, actionToRedo]);
  }, [isAdmin, redoStack, applyCellChanges]);

  const openNoteModalForCell = useCallback((rowKey, colIdx) => {
    const key = `${rowKey}_${colIdx}`;
    const cellData = matrixRef.current?.[key] || matrix[key];
    if (!isAdmin && !cellData?.note) return;
    const sheetRow = cellData?.sheetRow ?? null;
    const colLetter = cellData?.colLetter || (isSysAdmin ? colIdxToLetter(colIdx) : "");
    const monthLabel =
      cashData?.monthCols?.find((m) => m.colIdx === colIdx)?.label ||
      (isSysAdmin && colLetter ? `Col ${colLetter}` : `Month ${colIdx}`);

    const t1 = cashData?.table1Rows?.find((r) => (r.rowKey || cashRowNumToKey(r.sheetRow)) === rowKey);
    const t2 = cashData?.table2Rows?.find((r) => (r.rowKey || cashRowNumToKey(r.sheetRow)) === rowKey);
    let rowLabel = isSysAdmin && sheetRow ? `Row ${sheetRow}` : "Cash line";
    if (t1?.label) rowLabel = t1.label;
    else if (t2?.label) rowLabel = t2.label;

    const zeroLabel = `${currencySymbol}0`;
    setNoteModal({
      isOpen: true,
      rowKey,
      sheetRow,
      colIdx,
      colLetter,
      title: `${rowLabel} • ${monthLabel}`,
      subtitle:
        isSysAdmin && sheetRow && colLetter
          ? `Cell Cash!${colLetter}${sheetRow} • ${cellData?.formattedValue || zeroLabel}`
          : (cellData?.formattedValue || zeroLabel),
      initialNote: cellData?.note || "",
    });
  }, [isAdmin, matrix, cashData, isSysAdmin, currencySymbol]);

  const openBankBreakdownModalForCell = useCallback((colIdx) => {
    if (!isAdmin || user?.isReadOnly) return;
    const monthCol = cashData?.monthCols?.find((m) => m.colIdx === colIdx);
    if (!monthCol?.monthKey) return;
    const cellData = (matrixRef.current || matrix)[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${colIdx}`];
    setHoveredBreakdownCell(null);
    setBankModalError(null);
    setBankModal({
      isOpen: true,
      colIdx,
      monthKey: monthCol.monthKey,
      monthLabel: monthCol.label || monthCol.monthKey,
      colLetter: cellData?.colLetter || monthCol.colLetter || (isSysAdmin ? colIdxToLetter(colIdx) : ""),
    });
  }, [isAdmin, user?.isReadOnly, cashData, matrix, isSysAdmin]);

  const handleSaveBankBreakdown = async (accounts) => {
    const cleanId = getClientId(selectedClient);
    if (!cleanId || !bankModal.monthKey) return;
    setBankModalSaving(true);
    setBankModalError(null);
    try {
      const res = await fetch("/api/pma/cash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_bank_breakdown",
          clientName: selectedClient.clientName,
          clientId: cleanId,
          monthKey: bankModal.monthKey,
          accounts,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to save bank balances");
      }

      const colIdx = bankModal.colIdx;
      const newFormatted = json.formattedValue || formatMoney(json.total ?? 0);
      const prevMatrix = matrixRef.current || {};
      const key = `${CASH_ACTUAL_CLOSING_ROW_KEY}_${colIdx}`;
      const existing = prevMatrix[key] || {
        rowKey: CASH_ACTUAL_CLOSING_ROW_KEY,
        colIdx,
        colLetter: bankModal.colLetter,
        isEditable: true,
      };
      const nextMatrix = simulateCashFlow(
        {
          ...prevMatrix,
          [key]: {
            ...existing,
            formattedValue: newFormatted,
            numericValue: json.numericValue ?? json.total ?? 0,
            bankBreakdown: json.bankBreakdown || null,
          },
        },
        cashData?.monthCols || []
      );
      matrixRef.current = nextMatrix;
      setMatrix(nextMatrix);

      if (cashData) {
        const updatedCashData = {
          ...cashData,
          table1Rows: (cashData.table1Rows || []).map((r) =>
            (r.rowKey || cashRowNumToKey(r.sheetRow)) === CASH_ACTUAL_CLOSING_ROW_KEY
              ? {
                  ...r,
                  cells: (r.cells || []).map((c) =>
                    c.colIdx === colIdx
                      ? {
                          ...c,
                          formattedValue: newFormatted,
                          numericValue: json.numericValue ?? json.total ?? 0,
                          bankBreakdown: json.bankBreakdown || null,
                        }
                      : c
                  ),
                }
              : r
          ),
        };
        setCashData(updatedCashData);
        setCachedClientData(cleanId, "cash", updatedCashData);
      }

      setBankModal((prev) => ({ ...prev, isOpen: false }));
      setSaveStatus("saved");
      setTimeout(() => {
        setSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
      }, 2500);
    } catch (err) {
      setBankModalError(isSysAdmin ? (err.message || "Failed to save bank balances") : sanitizeSpreadsheetTerms(err.message || "Failed to save bank balances"));
    } finally {
      setBankModalSaving(false);
    }
  };

  const handleClearBankBreakdown = async () => {
    const cleanId = getClientId(selectedClient);
    if (!cleanId || !bankModal.monthKey) return;
    setBankModalSaving(true);
    setBankModalError(null);
    try {
      const res = await fetch("/api/pma/cash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_bank_breakdown",
          clientName: selectedClient.clientName,
          clientId: cleanId,
          monthKey: bankModal.monthKey,
          clear: true,
        }),
      });
      const json = await res.json();
      if (!res.ok || !json.success) {
        throw new Error(json.error || "Failed to clear actual closing balance");
      }

      const colIdx = bankModal.colIdx;
      const prevMatrix = matrixRef.current || {};
      const key = `${CASH_ACTUAL_CLOSING_ROW_KEY}_${colIdx}`;
      const existing = prevMatrix[key] || {
        rowKey: CASH_ACTUAL_CLOSING_ROW_KEY,
        colIdx,
        colLetter: bankModal.colLetter,
        isEditable: true,
      };
      const nextMatrix = simulateCashFlow(
        {
          ...prevMatrix,
          [key]: {
            ...existing,
            formattedValue: "",
            numericValue: null,
            bankBreakdown: null,
          },
        },
        cashData?.monthCols || []
      );
      matrixRef.current = nextMatrix;
      setMatrix(nextMatrix);

      if (cashData) {
        const updatedCashData = {
          ...cashData,
          table1Rows: (cashData.table1Rows || []).map((r) =>
            (r.rowKey || cashRowNumToKey(r.sheetRow)) === CASH_ACTUAL_CLOSING_ROW_KEY
              ? {
                  ...r,
                  cells: (r.cells || []).map((c) =>
                    c.colIdx === colIdx
                      ? { ...c, formattedValue: "", numericValue: null, bankBreakdown: null }
                      : c
                  ),
                }
              : r
          ),
        };
        setCashData(updatedCashData);
        setCachedClientData(cleanId, "cash", updatedCashData);
      }

      setBankModal((prev) => ({ ...prev, isOpen: false }));
      setSaveStatus("saved");
      setTimeout(() => {
        setSaveStatus((prev) => (prev === "saved" ? "idle" : prev));
      }, 2500);
    } catch (err) {
      setBankModalError(isSysAdmin ? (err.message || "Failed to clear actual closing balance") : sanitizeSpreadsheetTerms(err.message || "Failed to clear actual closing balance"));
    } finally {
      setBankModalSaving(false);
    }
  };

  const visibleRowKeys = useMemo(() => {
    const keys = [];
    if (table1Open) {
      (cashData?.table1Rows || []).forEach((r) => {
        if (r.isSpacer) return;
        const k = r.rowKey || cashRowNumToKey(r.sheetRow);
        if (k) keys.push(k);
      });
    }
    if (table2Open) {
      (cashData?.table2Rows || []).forEach((r) => {
        if (r.isSpacer) return;
        const k = r.rowKey || cashRowNumToKey(r.sheetRow);
        if (k) keys.push(k);
      });
    }
    return keys;
  }, [cashData, table1Open, table2Open]);

  // ─────────────────────────────────────────────────────────────────────────────
  // KEYBOARD NAVIGATION & SHORTCUTS (CTRL+C, CTRL+V, CTRL+Z, SHIFT+F2)
  // ─────────────────────────────────────────────────────────────────────────────
  useEffect(() => {
    const handleKeyDown = (e) => {
      // Don't intercept if user is typing in a modal or non-grid input
      if (noteModal.isOpen || bankModal.isOpen || taxBillConfirmPrompt || taxBillModalCtx || formulaOverridePrompt) return;
      if (document.activeElement?.tagName === "TEXTAREA" || (document.activeElement?.tagName === "INPUT" && !document.activeElement?.classList.contains("cash-grid-input"))) {
        return;
      }

      // Undo: Ctrl+Z / Cmd+Z
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "z" && !e.shiftKey) {
        if (!isAdmin) return;
        e.preventDefault();
        handleUndo();
        return;
      }

      // Redo: Ctrl+Y / Cmd+Y or Ctrl+Shift+Z / Cmd+Shift+Z
      if (((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "y") || ((e.ctrlKey || e.metaKey) && e.shiftKey && e.key.toLowerCase() === "z")) {
        if (!isAdmin) return;
        e.preventDefault();
        handleRedo();
        return;
      }

      // Edit Note: Shift + F2
      if (e.shiftKey && e.key === "F2" && activeCell) {
        if (!isAdmin) return;
        e.preventDefault();
        openNoteModalForCell(activeCell.rowKey, activeCell.colIdx);
        return;
      }

      // Copy: Ctrl+C
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "c" && activeCell && !editingCell) {
        const key = `${activeCell.rowKey}_${activeCell.colIdx}`;
        const cellData = (matrixRef.current || matrix)[key];
        if (cellData) {
          internalClipboardRef.current = {
            val: cellData.formattedValue || "",
            note: cellData.note || "",
          };
          if (navigator.clipboard) {
            navigator.clipboard.writeText(cellData.formattedValue || "").catch(() => { });
          }
        }
        return;
      }

      // Paste: Ctrl+V
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "v" && activeCell && !editingCell) {
        if (!isAdmin) return;
        e.preventDefault();
        const key = `${activeCell.rowKey}_${activeCell.colIdx}`;
        const target = (matrixRef.current || matrix)[key];
        if (!target) return;

        // Use internal clipboard if available (contains both value + note)
        if (internalClipboardRef.current) {
          applyCellChanges([{
            rowKey: activeCell.rowKey,
            colIdx: activeCell.colIdx,
            value: internalClipboardRef.current.val,
            note: internalClipboardRef.current.note,
          }]);
        } else if (navigator.clipboard) {
          navigator.clipboard.readText().then((text) => {
            if (text) {
              applyCellChanges([{
                rowKey: activeCell.rowKey,
                colIdx: activeCell.colIdx,
                value: text.trim(),
              }]);
            }
          }).catch(() => { });
        }
        return;
      }

      // Tab, Arrow Navigation & Direct Typing
      if (activeCell && !editingCell) {
        const { rowKey, colIdx } = activeCell;
        const totalCols = cashData?.monthCols?.length || 36;
        const rowPos = visibleRowKeys.indexOf(rowKey);

        let navDir = null;
        if (e.key === "Tab") navDir = e.shiftKey ? "left" : "right";
        else if (e.key === "ArrowRight") navDir = "right";
        else if (e.key === "ArrowLeft") navDir = "left";
        else if (e.key === "ArrowDown") navDir = "down";
        else if (e.key === "ArrowUp") navDir = "up";

        if (navDir && rowPos >= 0 && totalCols > 0) {
          const nextCoord = findNextGridCoordinate({
            row: rowPos,
            col: colIdx - 1,
            rowCount: visibleRowKeys.length,
            colCount: totalCols,
            dir: navDir,
            wrapHorizontal: e.key === "Tab",
            isEditable: () => true,
          });
          if (nextCoord) {
            e.preventDefault();
            setActiveCell({ rowKey: visibleRowKeys[nextCoord.row], colIdx: nextCoord.col + 1 });
            scrollGridCellIntoView('[data-cash-active="true"]');
          }
          return;
        }

        if (e.key === "Enter" || e.key === "F2") {
          if (!isAdmin) return;
          const isEditable = isCashCellEditableByRowKey(rowKey, colIdx);
          if (isEditable) {
            e.preventDefault();
            if (rowKey === CASH_ACTUAL_CLOSING_ROW_KEY) {
              openBankBreakdownModalForCell(colIdx);
            } else {
              const cellObj = (matrixRef.current || matrix)[`${rowKey}_${colIdx}`] || {};
              const curVal = cellObj.formattedValue || "";
              if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
                setTaxBillConfirmPrompt({ rowKey, colIdx, curVal, taxBillMeta: cellObj.taxBillMeta });
              } else {
                committedByKeyRef.current = false;
                setEditingCell({
                  rowKey,
                  colIdx,
                  editValue: curVal,
                  quickEntry: e.key === "Enter",
                  selectAllOnOpen: true,
                  caretAtEnd: false,
                });
              }
            }
          }
        } else if ((e.key === "Delete" || e.key === "Backspace") && isAdmin && isCashCellEditableByRowKey(rowKey, colIdx)) {
          e.preventDefault();
          applyCellChanges([{ rowKey, colIdx, value: "0" }]);
        } else if (
          isAdmin &&
          !e.ctrlKey &&
          !e.metaKey &&
          !e.altKey &&
          (/^[0-9.\-]$/.test(e.key) || e.key === currencySymbol || (isSysAdmin && e.key === "=")) &&
          rowKey !== CASH_ACTUAL_CLOSING_ROW_KEY &&
          isCashCellEditableByRowKey(rowKey, colIdx)
        ) {
          const cellObj = (matrixRef.current || matrix)[`${rowKey}_${colIdx}`] || {};
          if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
            e.preventDefault();
            setTaxBillConfirmPrompt({ rowKey, colIdx, curVal: cellObj.formattedValue || "", taxBillMeta: cellObj.taxBillMeta });
          } else {
            e.preventDefault();
            committedByKeyRef.current = false;
            setEditingCell({
              rowKey,
              colIdx,
              editValue: e.key === currencySymbol ? "" : e.key,
              quickEntry: true,
              selectAllOnOpen: false,
              caretAtEnd: true,
            });
          }
        }
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [isAdmin, isSysAdmin, currencySymbol, activeCell, editingCell, matrix, visibleRowKeys, noteModal.isOpen, bankModal.isOpen, taxBillConfirmPrompt, taxBillModalCtx, formulaOverridePrompt, cashData, handleUndo, handleRedo, applyCellChanges, openNoteModalForCell, openBankBreakdownModalForCell]);

  const openTaxBillModalFromCell = useCallback(async (meta) => {
    const cid = getClientId(selectedClient);
    if (!cid || !meta || loadingTaxBillModal) return;
    setLoadingTaxBillModal(true);
    try {
      const res = await fetch(
        `/api/pma/tax-bills?clientId=${encodeURIComponent(cid)}&clientName=${encodeURIComponent(selectedClient?.clientName || "")}`
      );
      const json = await res.json();
      if (res.ok && json?.success) {
        const list = meta.taxType === "vat" ? (json.vatBills || []) : (json.corpTaxBills || []);
        const matched = list.find((b) => b.periodKey === meta.periodKey) || null;
        setTaxBillsScheduleMeta({
          taxPaymentMethod: json.taxPaymentMethod || "Standard",
          horizonMonths: json.horizonMonths || [],
        });
        if (matched) {
          setTaxBillModalCtx(matched);
          return;
        }
      }
      setTaxBillModalCtx({
        taxType: meta.taxType,
        periodKey: meta.periodKey,
        periodStartYm: String(meta.periodKey || "").split("..")[0] || meta.defaultDueYm,
        periodEndYm: String(meta.periodKey || "").split("..")[1] || meta.defaultDueYm,
        periodLabel: meta.periodLabel || meta.periodKey,
        defaultDueYm: meta.defaultDueYm,
        defaultDueLabel: meta.defaultDueYm,
        modelledAmount: null,
        existingBill: {
          actualAmount: meta.actualAmount,
          cashflowMode: meta.cashflowMode || "standard",
          status: meta.status || "confirmed",
          paymentSchedule: [],
          rebalanceSchedule: [],
        },
      });
    } catch (err) {
      console.error("Failed opening tax bill editor:", err);
    } finally {
      setLoadingTaxBillModal(false);
    }
  }, [getClientId, selectedClient, loadingTaxBillModal]);

  // ─────────────────────────────────────────────────────────────────────────────
  // DRAG-TO-FILL MOUSE HANDLERS
  // ─────────────────────────────────────────────────────────────────────────────
  const handleDragHandleMouseDown = (e, rowKey, colIdx) => {
    if (!isAdmin) return;
    e.stopPropagation();
    e.preventDefault();
    isDraggingRef.current = true;
    const initialRange = { startRowKey: rowKey, startCol: colIdx, endCol: colIdx };
    dragRangeRef.current = initialRange;
    setDragRange(initialRange);

    const handleWindowMouseMove = (moveEvent) => {
      if (!isDraggingRef.current) return;
      const targetElem = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const cellElem = targetElem?.closest("[data-cash-col-idx]");
      if (cellElem) {
        const targetCol = parseInt(cellElem.getAttribute("data-cash-col-idx"), 10);
        if (!isNaN(targetCol) && dragRangeRef.current) {
          const nextRange = { ...dragRangeRef.current, endCol: targetCol };
          dragRangeRef.current = nextRange;
          setDragRange(nextRange);
        }
      }
    };

    const handleWindowMouseUp = () => {
      isDraggingRef.current = false;
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);

      const currentRange = dragRangeRef.current;
      dragRangeRef.current = null;
      setDragRange(null);

      if (!currentRange || currentRange.startCol === currentRange.endCol) return;
      const targetRowKey = currentRange.startRowKey;
      const srcCol = currentRange.startCol;
      const minCol = Math.min(srcCol, currentRange.endCol);
      const maxCol = Math.max(srcCol, currentRange.endCol);

      const srcData = (matrixRef.current || {})[`${targetRowKey}_${srcCol}`];
      if (!srcData) return;

      const changes = [];
      for (let c = minCol; c <= maxCol; c++) {
        if (c === srcCol) continue;
        changes.push({
          rowKey: targetRowKey,
          colIdx: c,
          value: srcData.formattedValue,
          note: srcData.note,
        });
      }

      if (changes.length > 0) {
        applyCellChanges(changes);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // NOTE MODAL HANDLERS
  // ─────────────────────────────────────────────────────────────────────────────
  const handleSaveNote = async (newNoteText) => {
    if (!isAdmin || !noteModal.rowKey || !noteModal.colIdx) return;
    applyCellChanges([{
      rowKey: noteModal.rowKey,
      sheetRow: noteModal.sheetRow,
      colIdx: noteModal.colIdx,
      note: newNoteText,
    }]);
  };

  // ─────────────────────────────────────────────────────────────────────────────
  // CELL EDIT COMMIT / CANCEL
  // ─────────────────────────────────────────────────────────────────────────────
  const commitCashEditAndMove = (dir = null) => {
    if (!editingCell) return;
    const { rowKey, colIdx, editValue } = editingCell;
    setEditingCell(null);
    if (!isAdmin) {
      return;
    }
    applyCellChanges([{ rowKey, colIdx, value: editValue }]);

    if (!dir) {
      return;
    }

    const totalCols = cashData?.monthCols?.length || 36;
    const rowPos = visibleRowKeys.indexOf(rowKey);
    const liveMatrix = matrixRef.current || matrix;
    if (rowPos < 0 || totalCols <= 0) {
      return;
    }

    const nextCoord = findNextGridCoordinate({
      row: rowPos,
      col: colIdx - 1,
      rowCount: visibleRowKeys.length,
      colCount: totalCols,
      dir,
      wrapHorizontal: true,
      isEditable: (r, c) => {
        const candRk = visibleRowKeys[r];
        const candCol = c + 1;
        if (!candRk || candRk === CASH_ACTUAL_CLOSING_ROW_KEY) return false;
        if (!isCashCellEditableByRowKey(candRk, candCol)) return false;
        const cellObj = liveMatrix?.[`${candRk}_${candCol}`];
        return !cellObj?.isManagedByTaxBill;
      },
    });

    if (!nextCoord) {
      return;
    }

    const nextRk = visibleRowKeys[nextCoord.row];
    const nextCol = nextCoord.col + 1;
    setActiveCell({ rowKey: nextRk, colIdx: nextCol });
    scrollGridCellIntoView('[data-cash-active="true"]');
  };

  const commitCellEdit = () => {
    if (committedByKeyRef.current) {
      committedByKeyRef.current = false;
      return;
    }
    commitCashEditAndMove(null);
  };

  const handleCashEditKeyDown = (e) => {
    if (e.key === "F2") {
      e.preventDefault();
      setEditingCell((prev) =>
        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
      );
      return;
    }
    const navAction = resolveSpreadsheetKeyAction(e, {
      quickEntryMode: Boolean(editingCell?.quickEntry),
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
      setEditingCell(null);
      return;
    }
    commitCashEditAndMove(navAction.dir);
  };

  // If no client selected, show standardized EditClientSelector
  if (!selectedClient) {
    return (
      <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 110px", boxSizing: "border-box" }}>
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
            borderRadius: "10px",
            boxShadow: "0 1px 3px rgba(15, 23, 42, 0.04)",
            border: "1px solid #e2e8f0",
          }}
        >
          <div>
            <h1 style={{ margin: 0, fontSize: "20px", fontWeight: 700, color: "#0f172a" }}>Cash</h1>
          </div>
        </div>
        <EditClientSelector
          clients={allOutgoingsClients}
          loading={(allOutgoingsClients || []).length === 0}
          onSelectClient={(c) => {
            setCashData(null);
            setError("");
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          title="Select a client to view and edit cashflow forecast and actuals:"
        />
      </div>
    );
  }

  const monthCols = cashData?.monthCols || [];

  return (
    <div
      className="pma-page-container"
      style={{
        width: "100%",
        maxWidth: "100%",
        margin: "0 auto",
        padding: "20px 32px 110px",
        boxSizing: "border-box",
        minHeight: "100vh",
        background: "#f8fafc",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {/* ── HEADER / TOOLBAR (MATCHES OTHER EDIT SCREENS) ──────────────────────── */}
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
              <span>Cash</span>
              {selectedClient && cashData && (
                <PmaPortalVisibilityPill
                  clientId={selectedClient?.clientId || ""}
                  clientName={selectedClient?.clientName || ""}
                  pageKey="cash"
                  pageLabel="Cash"
                  isVisibleInPortal={cashData?.showCashInPortal}
                  canManage={isAdmin}
                  onMadeVisible={() => {
                    setCashData((prev) => {
                      if (!prev) return prev;
                      const next = { ...prev, showCashInPortal: true };
                      const cid = selectedClient?.clientId || "";
                      if (cid) setCachedClientData(cid, "cash", next);
                      return next;
                    });
                  }}
                />
              )}
            </h1>
            {selectedClient && (
              <div style={{ margin: "3px 0 0", fontSize: "14px", fontWeight: 600, color: "#0047AB" }}>
                {selectedClient.clientName}
              </div>
            )}
          </div>
        </div>

        {/* Right Tools: Undo/Redo, Auto-Save Status, Refresh */}
        <div style={{ display: "flex", alignItems: "center", gap: "12px", flexWrap: "wrap" }}>
          {/* Undo / Redo Buttons */}
          {isAdmin && (
          <div style={{ display: "inline-flex", border: "1px solid #cbd5e1", borderRadius: "6px", overflow: "hidden" }}>
            <button
              type="button"
              onClick={handleUndo}
              disabled={undoStack.length === 0}
              style={{
                background: undoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                border: "none",
                padding: "6px 11px",
                fontSize: "12px",
                fontWeight: 600,
                color: undoStack.length > 0 ? "#1e293b" : "#94a3b8",
                cursor: undoStack.length > 0 ? "pointer" : "not-allowed",
                borderRight: "1px solid #cbd5e1",
              }}
              title="Undo (Ctrl+Z)"
            >
              ↶ Undo
            </button>
            <button
              type="button"
              onClick={handleRedo}
              disabled={redoStack.length === 0}
              style={{
                background: redoStack.length > 0 ? "#ffffff" : "#f1f5f9",
                border: "none",
                padding: "6px 11px",
                fontSize: "12px",
                fontWeight: 600,
                color: redoStack.length > 0 ? "#1e293b" : "#94a3b8",
                cursor: redoStack.length > 0 ? "pointer" : "not-allowed",
              }}
              title="Redo (Ctrl+Y)"
            >
              ↷ Redo
            </button>
          </div>
          )}

          {/* Save Status Badge */}
          {saveStatus === "saving" && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "6px", fontSize: "12px", color: "#64748b" }}>
              <Spinner size={12} color="#0047AB" />
              <span>Saving changes...</span>
            </div>
          )}
          {saveStatus === "saved" && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "12px", color: "#16a34a", fontWeight: 600 }}>
              <span>✓ All changes saved</span>
            </div>
          )}
          {saveStatus === "error" && (
            <button
              type="button"
              onClick={triggerBatchSave}
              style={{
                background: "#fee2e2",
                border: "1px solid #fca5a5",
                color: "#dc2626",
                borderRadius: "6px",
                padding: "4px 8px",
                fontSize: "11px",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Retry save
            </button>
          )}

          {/* Refresh Button */}
          <button
            type="button"
            onClick={() => loadCashData(selectedClient, true)}
            disabled={loading}
            style={{
              background: "#ffffff",
              border: "1px solid #cbd5e1",
              borderRadius: "6px",
              padding: "5px 10px",
              fontSize: "12px",
              fontWeight: 600,
              color: "#334155",
              cursor: loading ? "not-allowed" : "pointer",
              display: "inline-flex",
              alignItems: "center",
              gap: "6px",
            }}
            title={isSysAdmin ? "Refresh from Google Sheet" : "Refresh cashflow data"}
          >
            {loading ? <><Spinner size={12} color="#334155" /> Refreshing...</> : "↻ Refresh"}
          </button>
        </div>
      </div>

      {/* ── LOADING / ERROR STATES ─────────────────────────────────────────────── */}
      {(loading || (!cashData && !error)) && !cashData && (
        <PmaCashSkeleton showKpis={false} />
      )}

      {error && !cashData && (
        <div style={{ padding: "24px", background: "#fef2f2", borderRadius: "10px", border: "1px solid #fecaca", color: "#991b1b" }}>
          <div style={{ fontWeight: 700, fontSize: "14px", marginBottom: "4px" }}>Unable to load Cash data</div>
          <div style={{ fontSize: "13px" }}>{error}</div>
          <button
            type="button"
            onClick={() => loadCashData(selectedClient, true)}
            style={{
              marginTop: "12px",
              background: "#991b1b",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              padding: "6px 12px",
              fontSize: "12px",
              fontWeight: 600,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </div>
      )}

      {/* ── SPREADSHEET GRID ───────────────────────────────────────────────────── */}
      {cashData && (
        <div
          ref={scrollContainerRef}
          onScroll={() => {
            if (hoveredBreakdownCell) setHoveredBreakdownCell(null);
          }}
          style={{
            background: "#ffffff",
            borderRadius: "10px",
            border: "1px solid #cbd5e1",
            boxShadow: "0 4px 6px -1px rgba(0,0,0,0.05)",
            overflowX: "auto",
            position: "relative",
          }}
        >
          <table
            data-sum-currency={currencySymbol}
            data-sum-thousands={cashData?.thousandsSeparator || (currencySymbol === "€" ? "." : ",")}
            style={{
              borderCollapse: "separate",
              borderSpacing: 0,
              width: "max-content",
              minWidth: "100%",
              fontSize: "12px",
            }}
          >
            {/* ── HEADER ROW (MONTHS) ────────────────────────────────────────────── */}
            <thead>
              <tr style={{ position: "sticky", top: 0, zIndex: 30, background: "#0047AB", color: "#ffffff" }}>
                {/* Top-Left Pinned Cell (No text) */}
                <th
                  style={{
                    position: "sticky",
                    left: 0,
                    top: 0,
                    zIndex: 40,
                    background: "#0047AB",
                    color: "#ffffff",
                    padding: "10px 14px",
                    textAlign: "left",
                    fontWeight: 700,
                    fontSize: "12px",
                    width: "230px",
                    minWidth: "230px",
                    maxWidth: "230px",
                    borderRight: "2px solid rgba(255,255,255,0.25)",
                    borderBottom: "1px solid rgba(255,255,255,0.2)",
                  }}
                />

                {/* 36 Month Columns */}
                {monthCols.map((m) => {
                  return (
                    <th
                      key={m.colIdx}
                      id={`cash-header-col-${m.colIdx}`}
                      data-cash-col-idx={m.colIdx}
                      style={{
                        padding: "9px 12px",
                        textAlign: "right",
                        fontWeight: 600,
                        fontSize: "12px",
                        minWidth: "110px",
                        width: "110px",
                        background: "#0047AB",
                        borderRight: "1px solid rgba(255,255,255,0.15)",
                        borderBottom: "1px solid rgba(255,255,255,0.2)",
                        letterSpacing: "0.2px",
                        whiteSpace: "nowrap",
                      }}
                    >
                      <span>{m.label}</span>
                    </th>
                  );
                })}
              </tr>
            </thead>

            {/* ── TABLE BODY ─────────────────────────────────────────────────────── */}
            <tbody>
              {/* SECTION 1: Excluding Pipeline Header Banner */}
              <tr
                onClick={() => setTable1Open((v) => !v)}
                style={{ cursor: "pointer", userSelect: "none" }}
              >
                <td
                  style={{
                    position: "sticky",
                    left: 0,
                    zIndex: 4,
                    background: "#f1f5f9",
                    padding: "8px 14px",
                    fontWeight: 800,
                    fontSize: "13px",
                    color: "#0f172a",
                    borderTop: "1px solid #cbd5e1",
                    borderBottom: "1px solid #cbd5e1",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ marginRight: "8px", color: "#0047AB" }}>{table1Open ? "▼" : "▶"}</span>
                  <span>Excluding pipeline</span>
                </td>
                <td
                  colSpan={monthCols.length}
                  style={{
                    background: "#f1f5f9",
                    padding: "8px 14px",
                    fontSize: "11px",
                    fontWeight: 500,
                    color: "#64748b",
                    borderTop: "1px solid #cbd5e1",
                    borderBottom: "1px solid #cbd5e1",
                  }}
                >
                  (Adjustments and actual closing balance are editable)
                </td>
              </tr>

              {/* Render Table 1 Rows */}
              {table1Open && (cashData.table1Rows || []).map((rowDef, rIdx) => {
                if (rowDef.isSpacer) return null;
                const cleanRowLbl = String(rowDef.label || "").trim().toLowerCase();
                const hasEditableCell = (rowDef.cells || []).some((c) => c?.isEditable);
                if (!hasEditableCell && cleanRowLbl === "excluding pipeline") return null;
                if (!hasEditableCell && cleanRowLbl === "vat") {
                  const nonEmptyCells = (rowDef.cells || []).map((c) => String(c?.formattedValue || "").trim()).filter(Boolean);
                  if (nonEmptyCells.length === 0 || nonEmptyCells.every((v) => v.toLowerCase() === "vat")) return null;
                }
                const rowKey = rowDef.rowKey || cashRowNumToKey(rowDef.sheetRow) || `t1_idx_${rIdx}`;
                return (
                  <CashRow
                    key={`t1_${rowKey}`}
                    rowDef={rowDef}
                    rowKey={rowKey}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    monthCols={monthCols}
                    matrix={matrix}
                    activeCell={activeCell}
                    editingCell={editingCell}
                    dragRange={dragRange}
                    readOnly={readOnly}
                    onCellClick={(rk, colIdx) => {
                      if (
                        isAdmin &&
                        activeCell?.rowKey === rk &&
                        activeCell?.colIdx === colIdx &&
                        isCashCellEditableByRowKey(rk, colIdx) &&
                        rk !== CASH_ACTUAL_CLOSING_ROW_KEY
                      ) {
                        const cellObj = matrix[`${rk}_${colIdx}`] || {};
                        const curVal = cellObj.formattedValue || "";
                        if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
                          setTaxBillConfirmPrompt({ rowKey: rk, colIdx, curVal, taxBillMeta: cellObj.taxBillMeta });
                        } else {
                          committedByKeyRef.current = false;
                          setEditingCell({
                            rowKey: rk,
                            colIdx,
                            editValue: curVal,
                            quickEntry: false,
                            selectAllOnOpen: true,
                            caretAtEnd: false,
                          });
                        }
                        return;
                      }
                      setActiveCell({ rowKey: rk, colIdx });
                      setEditingCell(null);
                    }}
                    onCellDoubleClick={(rk, colIdx) => {
                      if (!isAdmin) return;
                      if (isCashCellEditableByRowKey(rk, colIdx)) {
                        setActiveCell({ rowKey: rk, colIdx });
                        if (rk === CASH_ACTUAL_CLOSING_ROW_KEY) {
                          openBankBreakdownModalForCell(colIdx);
                        } else {
                          const cellObj = matrix[`${rk}_${colIdx}`] || {};
                          const curVal = cellObj.formattedValue || "";
                          if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
                            setTaxBillConfirmPrompt({ rowKey: rk, colIdx, curVal, taxBillMeta: cellObj.taxBillMeta });
                          } else {
                            committedByKeyRef.current = false;
                            setEditingCell({
                              rowKey: rk,
                              colIdx,
                              editValue: curVal,
                              quickEntry: false,
                              selectAllOnOpen: true,
                              caretAtEnd: false,
                            });
                          }
                        }
                      }
                    }}
                    onOpenTaxBillModal={openTaxBillModalFromCell}
                    onEditChange={(editValue) => setEditingCell((prev) => prev ? { ...prev, editValue } : null)}
                    onEditInteraction={() => setEditingCell((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev)}
                    onEditBlur={commitCellEdit}
                    onEditKeyDown={handleCashEditKeyDown}
                    onDragStart={handleDragHandleMouseDown}
                    onOpenNoteModal={openNoteModalForCell}
                    onActualClosingHover={(e, monthObj, cellData) => {
                      if (editingCell || bankModal.isOpen || hoveringNoteRef.current) return;
                      const hasValue = Boolean(
                        (cellData?.formattedValue && String(cellData.formattedValue).trim() !== "") ||
                          (cellData?.numericValue !== null && cellData?.numericValue !== undefined)
                      );
                      if (!cellData?.bankBreakdown && !hasValue) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      setHoveredBreakdownCell({
                        colIdx: monthObj.colIdx,
                        monthLabel: monthObj.label,
                        breakdown: cellData?.bankBreakdown || null,
                        hasValue,
                        rect: {
                          top: rect.top,
                          bottom: rect.bottom,
                          left: rect.left,
                          right: rect.right,
                          width: rect.width,
                        },
                      });
                    }}
                    onActualClosingLeave={() => {
                      setHoveredBreakdownCell(null);
                    }}
                    onNoteHoverChange={(isOverNote) => {
                      hoveringNoteRef.current = isOverNote;
                      if (isOverNote) setHoveredBreakdownCell(null);
                    }}
                  />
                );
              })}

              {/* SECTION 2: Including Pipeline Header Banner */}
              <tr
                onClick={() => setTable2Open((v) => !v)}
                style={{ cursor: "pointer", userSelect: "none" }}
              >
                <td
                  style={{
                    position: "sticky",
                    left: 0,
                    zIndex: 4,
                    background: "#f1f5f9",
                    padding: "8px 14px",
                    fontWeight: 800,
                    fontSize: "13px",
                    color: "#0f172a",
                    borderTop: "2px solid #cbd5e1",
                    borderBottom: "1px solid #cbd5e1",
                    whiteSpace: "nowrap",
                  }}
                >
                  <span style={{ marginRight: "8px", color: "#0047AB" }}>{table2Open ? "▼" : "▶"}</span>
                  <span>Including pipeline</span>
                </td>
                <td
                  colSpan={monthCols.length}
                  style={{
                    background: "#f1f5f9",
                    padding: "8px 14px",
                    fontSize: "11px",
                    fontWeight: 500,
                    color: "#64748b",
                    borderTop: "2px solid #cbd5e1",
                    borderBottom: "1px solid #cbd5e1",
                  }}
                >
                  {isSysAdmin ? "(Linked dynamically to Table 1; B61, B63 and J61 overrides editable)" : "(Linked dynamically to Table 1; balance and debtor/creditor overrides editable)"}
                </td>
              </tr>

              {/* Render Table 2 Rows */}
              {table2Open && (cashData.table2Rows || []).map((rowDef, rIdx) => {
                if (rowDef.isSpacer) return null;
                const cleanRowLbl = String(rowDef.label || "").trim().toLowerCase();
                const hasEditableCell = (rowDef.cells || []).some((c) => c?.isEditable);
                if (!hasEditableCell && cleanRowLbl === "including pipeline") return null;
                if (!hasEditableCell && cleanRowLbl === "vat") {
                  const nonEmptyCells = (rowDef.cells || []).map((c) => String(c?.formattedValue || "").trim()).filter(Boolean);
                  if (nonEmptyCells.length === 0 || nonEmptyCells.every((v) => v.toLowerCase() === "vat")) return null;
                }
                const rowKey = rowDef.rowKey || cashRowNumToKey(rowDef.sheetRow) || `t2_idx_${rIdx}`;
                return (
                  <CashRow
                    key={`t2_${rowKey}`}
                    rowDef={rowDef}
                    rowKey={rowKey}
                    currencySymbol={currencySymbol}
                    thousandsSeparator={thousandsSeparator}
                    monthCols={monthCols}
                    matrix={matrix}
                    activeCell={activeCell}
                    editingCell={editingCell}
                    dragRange={dragRange}
                    readOnly={readOnly}
                    onCellClick={(rk, colIdx) => {
                      if (
                        isAdmin &&
                        activeCell?.rowKey === rk &&
                        activeCell?.colIdx === colIdx &&
                        isCashCellEditableByRowKey(rk, colIdx) &&
                        rk !== CASH_ACTUAL_CLOSING_ROW_KEY
                      ) {
                        const cellObj = matrix[`${rk}_${colIdx}`] || {};
                        const curVal = cellObj.formattedValue || "";
                        if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
                          setTaxBillConfirmPrompt({ rowKey: rk, colIdx, curVal, taxBillMeta: cellObj.taxBillMeta });
                        } else {
                          committedByKeyRef.current = false;
                          setEditingCell({
                            rowKey: rk,
                            colIdx,
                            editValue: curVal,
                            quickEntry: false,
                            selectAllOnOpen: true,
                            caretAtEnd: false,
                          });
                        }
                        return;
                      }
                      setActiveCell({ rowKey: rk, colIdx });
                      setEditingCell(null);
                    }}
                    onCellDoubleClick={(rk, colIdx) => {
                      if (!isAdmin) return;
                      if (isCashCellEditableByRowKey(rk, colIdx)) {
                        setActiveCell({ rowKey: rk, colIdx });
                        if (rk === CASH_ACTUAL_CLOSING_ROW_KEY) {
                          openBankBreakdownModalForCell(colIdx);
                        } else {
                          const cellObj = matrix[`${rk}_${colIdx}`] || {};
                          const curVal = cellObj.formattedValue || "";
                          if (cellObj.isManagedByTaxBill && cellObj.taxBillMeta) {
                            setTaxBillConfirmPrompt({ rowKey: rk, colIdx, curVal, taxBillMeta: cellObj.taxBillMeta });
                          } else {
                            committedByKeyRef.current = false;
                            setEditingCell({
                              rowKey: rk,
                              colIdx,
                              editValue: curVal,
                              quickEntry: false,
                              selectAllOnOpen: true,
                              caretAtEnd: false,
                            });
                          }
                        }
                      }
                    }}
                    onOpenTaxBillModal={openTaxBillModalFromCell}
                    onEditChange={(editValue) => setEditingCell((prev) => prev ? { ...prev, editValue } : null)}
                    onEditInteraction={() => setEditingCell((prev) => prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev)}
                    onEditBlur={commitCellEdit}
                    onEditKeyDown={handleCashEditKeyDown}
                    onDragStart={handleDragHandleMouseDown}
                    onOpenNoteModal={openNoteModalForCell}
                    onActualClosingHover={(e, monthObj, cellData) => {
                      if (editingCell || bankModal.isOpen || hoveringNoteRef.current) return;
                      const hasValue = Boolean(
                        (cellData?.formattedValue && String(cellData.formattedValue).trim() !== "") ||
                          (cellData?.numericValue !== null && cellData?.numericValue !== undefined)
                      );
                      if (!cellData?.bankBreakdown && !hasValue) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      setHoveredBreakdownCell({
                        colIdx: monthObj.colIdx,
                        monthLabel: monthObj.label,
                        breakdown: cellData?.bankBreakdown || null,
                        hasValue,
                        rect: {
                          top: rect.top,
                          bottom: rect.bottom,
                          left: rect.left,
                          right: rect.right,
                          width: rect.width,
                        },
                      });
                    }}
                    onActualClosingLeave={() => {
                      setHoveredBreakdownCell(null);
                    }}
                    onNoteHoverChange={(isOverNote) => {
                      hoveringNoteRef.current = isOverNote;
                      if (isOverNote) setHoveredBreakdownCell(null);
                    }}
                  />
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      {/* ── HOVER BANK BREAKDOWN TOOLTIP (ROW 36) ──────────────────────────────── */}
      {hoveredBreakdownCell && !bankModal.isOpen && typeof window !== "undefined" && (() => {
        const { rect, monthLabel, breakdown, hasValue } = hoveredBreakdownCell;
        const tooltipWidth = 290;
        const showBelow = rect.top < 220;
        const centerX = rect.left + rect.width / 2;
        const clampedLeft = Math.max(12, Math.min(window.innerWidth - tooltipWidth - 12, centerX - tooltipWidth / 2));
        const stylePos = showBelow
          ? { top: `${rect.bottom + 6}px`, left: `${clampedLeft}px` }
          : { bottom: `${window.innerHeight - rect.top + 6}px`, left: `${clampedLeft}px` };

        return (
          <div
            style={{
              position: "fixed",
              ...stylePos,
              width: `${tooltipWidth}px`,
              background: "#1e293b",
              color: "#f8fafc",
              padding: "10px 12px",
              borderRadius: "8px",
              fontSize: "12px",
              lineHeight: "1.45",
              boxShadow: "0 12px 28px -4px rgba(0, 0, 0, 0.35), 0 8px 12px -6px rgba(0, 0, 0, 0.25)",
              border: "1px solid #334155",
              zIndex: 9999,
              pointerEvents: "none",
              textAlign: "left",
            }}
          >
            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", marginBottom: "6px" }}>
              <span style={{ fontSize: "11px", fontWeight: 700, color: "#94a3b8" }}>
                Bank balance breakdown
              </span>
              <span style={{ fontSize: "11px", fontWeight: 600, color: "#cbd5e1" }}>
                {monthLabel}
              </span>
            </div>

            {breakdown && Array.isArray(breakdown.accounts) && breakdown.accounts.length > 0 ? (
              <>
                <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                  {breakdown.accounts.map((acct, idx) => (
                    <div
                      key={`${acct.name}_${idx}`}
                      style={{
                        display: "flex",
                        justifyContent: "space-between",
                        alignItems: "baseline",
                        gap: "10px",
                      }}
                    >
                      <span
                        style={{
                          color: "#f8fafc",
                          fontWeight: 500,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {acct.name}
                      </span>
                      <span
                        style={{
                          color: Number(acct.amount) < 0 ? "#fca5a5" : "#ffffff",
                          fontWeight: 600,
                          fontVariantNumeric: "tabular-nums",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {formatMoney2(acct.amount)}
                      </span>
                    </div>
                  ))}
                </div>

                <div
                  style={{
                    marginTop: "7px",
                    paddingTop: "6px",
                    borderTop: "1px solid #334155",
                    display: "flex",
                    justifyContent: "space-between",
                    alignItems: "center",
                    fontWeight: 700,
                  }}
                >
                  <span style={{ color: "#cbd5e1" }}>Total</span>
                  <span style={{ color: Number(breakdown.total) < 0 ? "#fca5a5" : "#93c5fd", fontVariantNumeric: "tabular-nums" }}>
                    {formatMoney2(breakdown.total)}
                  </span>
                </div>

                {breakdown.matchesCell === false && (
                  <div style={{ marginTop: "6px", fontSize: "11px", color: "#fbbf24" }}>
                    Breakdown total differs from displayed balance
                  </div>
                )}

                {breakdown.labelsInferred && (
                  <div style={{ marginTop: "5px", fontSize: "11px", color: "#93c5fd" }}>
                    Account names were not recorded — double-click to confirm
                  </div>
                )}
              </>
            ) : hasValue ? (
              <div style={{ color: "#cbd5e1", fontSize: "11.5px" }}>
                No bank breakdown recorded
              </div>
            ) : null}

            {isAdmin && (
              <div
                style={{
                  marginTop: "6px",
                  paddingTop: "5px",
                  borderTop: "1px solid #334155",
                  fontSize: "10.5px",
                  color: "#60a5fa",
                  fontWeight: 600,
                }}
              >
                {breakdown ? "Double-click to edit bank balances" : "Double-click to add bank balances"}
              </div>
            )}
          </div>
        );
      })()}

      {/* ── BANK BALANCE BREAKDOWN MODAL ───────────────────────────────────────── */}
      <CashBankBreakdownModal
        isOpen={bankModal.isOpen}
        monthLabel={bankModal.monthLabel}
        monthKey={bankModal.monthKey}
        colLetter={bankModal.colLetter}
        isSysAdmin={isSysAdmin}
        currencySymbol={currencySymbol}
        thousandsSeparator={thousandsSeparator}
        configuredBankAccounts={cashData?.bankAccounts || []}
        initialBreakdown={bankModal.colIdx != null ? matrix[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${bankModal.colIdx}`]?.bankBreakdown || null : null}
        currentCellNumericValue={bankModal.colIdx != null ? matrix[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${bankModal.colIdx}`]?.numericValue ?? null : null}
        currentFormattedValue={bankModal.colIdx != null ? matrix[`${CASH_ACTUAL_CLOSING_ROW_KEY}_${bankModal.colIdx}`]?.formattedValue || "" : ""}
        saving={bankModalSaving}
        error={bankModalError}
        onSave={handleSaveBankBreakdown}
        onClear={handleClearBankBreakdown}
        onClose={() => {
          if (!bankModalSaving) setBankModal((prev) => ({ ...prev, isOpen: false }));
        }}
      />

      {/* ── CELL NOTE MODAL ────────────────────────────────────────────────────── */}
      <CellNoteModal
        isOpen={noteModal.isOpen}
        title={noteModal.title}
        subtitle={noteModal.subtitle}
        initialNote={noteModal.initialNote}
        readOnly={readOnly}
        onSave={handleSaveNote}
        onDelete={() => handleSaveNote("")}
        onClose={() => setNoteModal((prev) => ({ ...prev, isOpen: false }))}
      />

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={saveStatus === "saving"}
        onCancel={() => {
          setFormulaOverridePrompt(null);
          pendingUpdatesRef.current.clear();
          pendingNotesRef.current.clear();
          setSaveStatus("idle");
          if (selectedClient) {
            loadCashData(selectedClient, true);
          }
        }}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      {taxBillConfirmPrompt && (
        <div
          style={{
            position: "fixed",
            inset: 0,
            background: "rgba(15, 23, 42, 0.45)",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            zIndex: 10050,
            padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              width: "100%",
              maxWidth: "460px",
              padding: "20px 22px",
              boxShadow: "0 18px 40px rgba(15, 23, 42, 0.22)",
              border: "1px solid #cbd5e1",
            }}
          >
            <h3 style={{ margin: "0 0 8px 0", fontSize: "15.5px", fontWeight: 700, color: "#0f172a" }}>
              Managed by confirmed actual tax bill
            </h3>
            <p style={{ margin: "0 0 14px 0", fontSize: "13px", color: "#475569", lineHeight: 1.5 }}>
              This figure is automatically linked to the confirmed{" "}
              {taxBillConfirmPrompt.taxBillMeta?.taxType === "vat" ? "VAT" : "Corporation tax"} bill (
              {taxBillConfirmPrompt.taxBillMeta?.periodLabel || taxBillConfirmPrompt.taxBillMeta?.periodKey}
              ). Editing it here will disconnect automatic bill updates for this month.
            </p>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "8px", flexWrap: "wrap" }}>
              <button
                type="button"
                onClick={() => setTaxBillConfirmPrompt(null)}
                style={{
                  padding: "7px 12px",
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
              <button
                type="button"
                onClick={() => {
                  const p = taxBillConfirmPrompt;
                  setTaxBillConfirmPrompt(null);
                  committedByKeyRef.current = false;
                  setEditingCell({ rowKey: p.rowKey, colIdx: p.colIdx, editValue: p.curVal });
                }}
                style={{
                  padding: "7px 12px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#0f172a",
                  fontSize: "12.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                Override manually
              </button>
              <button
                type="button"
                onClick={() => {
                  const meta = taxBillConfirmPrompt.taxBillMeta;
                  setTaxBillConfirmPrompt(null);
                  openTaxBillModalFromCell(meta);
                }}
                style={{
                  padding: "7px 14px",
                  borderRadius: "6px",
                  border: "1px solid #0047AB",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "12.5px",
                  fontWeight: 700,
                  cursor: "pointer",
                }}
              >
                Edit actual tax bill
              </button>
            </div>
          </div>
        </div>
      )}

      <ActualTaxBillModal
        isOpen={Boolean(taxBillModalCtx)}
        onClose={() => setTaxBillModalCtx(null)}
        clientId={getClientId(selectedClient)}
        clientName={selectedClient?.clientName || ""}
        billContext={taxBillModalCtx}
        taxPaymentMethod={taxBillsScheduleMeta.taxPaymentMethod || "Standard"}
        currencySymbol={currencySymbol}
        thousandsSeparator={cashData?.thousandsSeparator || ","}
        horizonMonths={taxBillsScheduleMeta.horizonMonths || []}
        isSysAdmin={isSysAdmin}
        onSaved={async () => {
          const cid = getClientId(selectedClient);
          if (cid && typeof invalidateCachedClientData === "function") {
            invalidateCachedClientData(cid, "vat");
            invalidateCachedClientData(cid, "cash");
            invalidateCachedClientData(cid, "views");
            invalidateCachedClientData(cid, "dashboard");
          }
          if (selectedClient) {
            await loadCashData(selectedClient, true);
          }
        }}
      />
    </div>
  );
}

// ─────────────────────────────────────────────────────────────────────────────
// SUB-COMPONENT: CashRow
// ─────────────────────────────────────────────────────────────────────────────
const CashRow = React.memo(function CashRow({
  rowDef,
  rowKey,
  currencySymbol = "£",
  thousandsSeparator = ",",
  monthCols,
  matrix,
  activeCell,
  editingCell,
  dragRange,
  onCellClick,
  onCellDoubleClick,
  onEditChange,
  onEditInteraction,
  onEditBlur,
  onEditKeyDown,
  onDragStart,
  onOpenNoteModal,
  onActualClosingHover,
  onActualClosingLeave,
  onNoteHoverChange,
  onOpenTaxBillModal,
  readOnly = false,
}) {
  const { sheetRow, label, labelBg, isBold: isRowBold } = rowDef;
  const resolvedMeta = rowDef.rowRole
    ? rowDef
    : getCashRowMeta(parseInt(sheetRow, 10));
  const rowRole = resolvedMeta?.rowRole || "item";
  const resolvedRowKey = rowKey || resolvedMeta?.rowKey || "";

  // Row Styling Variants based on accounting function
  const isNetCashRow = rowRole === "net_cash_movement";
  const isClosingBalRow = rowRole === "closing_balance";
  const isOpeningBalRow = rowRole === "opening_balance";
  const isActualClosingRow = rowRole === "actual_closing_balance" || resolvedRowKey === CASH_ACTUAL_CLOSING_ROW_KEY;
  const isAdjustmentRow = Boolean(resolvedMeta?.isAdjustmentLine || resolvedMeta?.isManualOverrideNote || label?.toLowerCase().includes("adjustment"));

  // Background tint for special rows
  let rowBg = "#ffffff";
  if (isClosingBalRow) rowBg = "#f8fafc";
  else if (isActualClosingRow) rowBg = "#eff6ff";
  else if (isNetCashRow) rowBg = "#f8fafc";
  else if (isAdjustmentRow) rowBg = "#fcfeff";

  const zeroDisplay = `${currencySymbol}0`;

  return (
    <tr style={{ background: rowBg }}>
      {/* Pinned Category Column A (with source sheet background shading if present) */}
      <td
        style={{
          position: "sticky",
          left: 0,
          zIndex: 10,
          background: labelBg || rowBg,
          padding: "6px 14px",
          fontWeight: isRowBold || isClosingBalRow || isNetCashRow || isOpeningBalRow || isActualClosingRow ? 700 : 500,
          fontSize: "12px",
          color: isActualClosingRow ? "#0047AB" : (isClosingBalRow ? "#0f172a" : "#334155"),
          borderRight: "2px solid #cbd5e1",
          borderBottom: isClosingBalRow ? "2px solid #94a3b8" : "1px solid #e2e8f0",
          width: "230px",
          minWidth: "230px",
          maxWidth: "230px",
          overflow: "hidden",
          textOverflow: "ellipsis",
          whiteSpace: "nowrap",
        }}
        title={label}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
          <span>{label}</span>
          {isAdjustmentRow && (
            <span style={{ fontSize: "10px", color: "#64748b", background: "#f1f5f9", padding: "1px 4px", borderRadius: "3px" }}>
              adj
            </span>
          )}
        </div>
      </td>

      {/* 36 Monthly Value Cells (with source sheet background shading if present) */}
      {monthCols.map((m) => {
        const key = `${resolvedRowKey}_${m.colIdx}`;
        const cellData = matrix[key] || {};
        const isEditable = !readOnly && isCashCellEditableByRowKey(resolvedRowKey, m.colIdx);
        const isActive = activeCell?.rowKey === resolvedRowKey && activeCell?.colIdx === m.colIdx;
        const isEditing = editingCell?.rowKey === resolvedRowKey && editingCell?.colIdx === m.colIdx;

        // Is this cell part of an active drag-to-fill selection?
        const isDragTarget =
          dragRange &&
          dragRange.startRowKey === resolvedRowKey &&
          m.colIdx >= Math.min(dragRange.startCol, dragRange.endCol) &&
          m.colIdx <= Math.max(dragRange.startCol, dragRange.endCol);

        const val = cellData.formattedValue || zeroDisplay;
        const cellBg = cellData.bgColor;

        let background = rowBg;
        if (cellBg) {
          background = cellBg;
        } else if (isEditable) {
          background = "#ffffff";
        }
        if (isActive) {
          background = "#eff6ff";
        } else if (isDragTarget) {
          background = "#dbeafe";
        }

        const isBoldCell = Boolean(cellData.isBold || isRowBold || isClosingBalRow || isNetCashRow || isOpeningBalRow || isActualClosingRow);
        const hasBreakdown = Boolean(isActualClosingRow && cellData.bankBreakdown?.accounts?.length > 0);
        const hasNumericValue =
          (typeof cellData.numericValue === "number" && !Number.isNaN(cellData.numericValue)) ||
          Boolean(cellData.formattedValue && String(cellData.formattedValue).trim() !== "");
        const exactSumNum =
          typeof cellData.numericValue === "number" && !Number.isNaN(cellData.numericValue)
            ? cellData.numericValue
            : parseNum(cellData.formattedValue, thousandsSeparator);

        return (
          <td
            key={m.colIdx}
            data-cash-col-idx={m.colIdx}
            data-cash-active={isActive ? "true" : undefined}
            data-sum-key={hasNumericValue && !isEditing ? `cash:${resolvedRowKey}:${m.colIdx}` : undefined}
            data-sum-value={hasNumericValue && !isEditing ? exactSumNum : undefined}
            onClick={() => onCellClick(resolvedRowKey, m.colIdx)}
            onDoubleClick={() => onCellDoubleClick(resolvedRowKey, m.colIdx)}
            onMouseEnter={isActualClosingRow && onActualClosingHover ? (e) => onActualClosingHover(e, m, cellData) : undefined}
            onMouseLeave={isActualClosingRow && onActualClosingLeave ? onActualClosingLeave : undefined}
            onContextMenu={(e) => {
              e.preventDefault();
              if (readOnly && !cellData.note) return;
              onOpenNoteModal(resolvedRowKey, m.colIdx);
            }}
            style={{
              padding: isEditing ? "0" : "6px 10px",
              textAlign: "right",
              minWidth: "110px",
              width: "110px",
              borderRight: "1px solid #e2e8f0",
              borderBottom: isClosingBalRow ? "2px solid #94a3b8" : "1px solid #e2e8f0",
              position: "relative",
              userSelect: "none",
              cursor: isActualClosingRow && !readOnly ? "pointer" : (isEditable ? "cell" : "default"),
              fontWeight: isBoldCell ? 700 : 400,
              color: isActualClosingRow ? "#0047AB" : (val.startsWith("-") || val.startsWith("(") ? "#dc2626" : "#0f172a"),
              background,
              boxShadow: isActive
                ? "inset 0 0 0 2px #0066cc"
                : (isDragTarget ? "inset 0 0 0 1px #3b82f6" : "none"),
            }}
          >
            {/* Note Indicator Triangle */}
            <div
              onMouseEnter={isActualClosingRow && onNoteHoverChange ? () => onNoteHoverChange(true) : undefined}
              onMouseLeave={isActualClosingRow && onNoteHoverChange ? () => onNoteHoverChange(false) : undefined}
              style={{ position: "absolute", top: 0, right: 0, width: "12px", height: "12px", zIndex: 3 }}
            >
              <CellNoteIndicator
                note={cellData.note}
                onClick={() => onOpenNoteModal(resolvedRowKey, m.colIdx)}
                showAddOnHover={!readOnly}
              />
            </div>

            {/* Confirmed Actual Tax Bill Indicator */}
            {cellData.taxBillMeta && !isEditing && (
              <button
                type="button"
                data-pma-sum-ignore="true"
                onClick={(e) => {
                  e.stopPropagation();
                  if (!readOnly && onOpenTaxBillModal) {
                    onOpenTaxBillModal(cellData.taxBillMeta);
                  }
                }}
                title={`Confirmed ${cellData.taxBillMeta.taxType === "vat" ? "VAT" : "Corporation tax"} bill (${cellData.taxBillMeta.periodLabel || cellData.taxBillMeta.periodKey})${readOnly ? "" : " — click to view or edit"}`}
                style={{
                  position: "absolute",
                  top: "3px",
                  left: "3px",
                  width: "7px",
                  height: "7px",
                  padding: 0,
                  borderRadius: "50%",
                  border: "none",
                  background: cellData.isManagedByTaxBill ? "#0047AB" : "#64748b",
                  cursor: readOnly ? "default" : "pointer",
                  zIndex: 3,
                }}
              />
            )}

            {/* In-Cell Edit Mode Input */}
            {isEditing ? (
              <input
                key={`cash-edit-${resolvedRowKey}-${m.colIdx}`}
                autoFocus
                data-pma-sum-ignore="true"
                className="cash-grid-input"
                type="text"
                value={editingCell.editValue}
                onChange={(e) => onEditChange(e.target.value)}
                onMouseDown={() => onEditInteraction?.()}
                onFocus={(e) => {
                  if (editingCell?.caretAtEnd) {
                    const len = e.target.value.length;
                    try {
                      e.target.setSelectionRange(len, len);
                    } catch { }
                  } else {
                    e.target.select();
                  }
                }}
                onBlur={onEditBlur}
                onKeyDown={onEditKeyDown}
                style={{
                  width: "100%",
                  height: "100%",
                  padding: "5px 8px",
                  fontSize: "12px",
                  fontWeight: 600,
                  textAlign: "right",
                  border: "2px solid #0066cc",
                  borderRadius: "2px",
                  outline: "none",
                  boxSizing: "border-box",
                  background: "#ffffff",
                  fontFamily: "inherit",
                }}
              />
            ) : (
              <span
                style={{
                  display: "block",
                  overflow: "hidden",
                  textOverflow: "ellipsis",
                  whiteSpace: "nowrap",
                  textDecoration: hasBreakdown ? "underline dotted rgba(0, 71, 171, 0.45)" : "none",
                  textUnderlineOffset: hasBreakdown ? "3px" : undefined,
                }}
              >
                {val === zeroDisplay && !isEditable && !isClosingBalRow && !isNetCashRow ? "—" : val}
              </span>
            )}

            {/* Bottom-right Drag Fill Handle on Active Editable Cell */}
            {isActive && !isEditing && isEditable && !isActualClosingRow && (
              <div
                data-pma-sum-ignore="true"
                onMouseDown={(e) => onDragStart(e, resolvedRowKey, m.colIdx)}
                style={{
                  position: "absolute",
                  bottom: "-3px",
                  right: "-3px",
                  width: "7px",
                  height: "7px",
                  background: "#0066cc",
                  border: "1px solid #ffffff",
                  cursor: "crosshair",
                  zIndex: 25,
                }}
                title="Drag horizontally to autofill months"
              />
            )}
          </td>
        );
      })}
    </tr>
  );
}, function areCashRowPropsEqual(prev, next) {
  if (
    prev.rowDef !== next.rowDef ||
    prev.rowKey !== next.rowKey ||
    prev.currencySymbol !== next.currencySymbol ||
    prev.thousandsSeparator !== next.thousandsSeparator ||
    prev.monthCols !== next.monthCols ||
    prev.readOnly !== next.readOnly
  ) {
    return false;
  }
  const rk = next.rowKey || next.rowDef?.rowKey || "";
  const prevActive = prev.activeCell?.rowKey === rk ? prev.activeCell.colIdx : -1;
  const nextActive = next.activeCell?.rowKey === rk ? next.activeCell.colIdx : -1;
  if (prevActive !== nextActive) return false;

  const prevEditing =
    prev.editingCell?.rowKey === rk
      ? `${prev.editingCell.colIdx}:${prev.editingCell.editValue}:${Boolean(prev.editingCell.quickEntry)}:${Boolean(prev.editingCell.selectAllOnOpen)}:${Boolean(prev.editingCell.caretAtEnd)}`
      : "";
  const nextEditing =
    next.editingCell?.rowKey === rk
      ? `${next.editingCell.colIdx}:${next.editingCell.editValue}:${Boolean(next.editingCell.quickEntry)}:${Boolean(next.editingCell.selectAllOnOpen)}:${Boolean(next.editingCell.caretAtEnd)}`
      : "";
  if (prevEditing !== nextEditing) return false;

  const prevDrag = prev.dragRange?.startRowKey === rk ? `${prev.dragRange.startCol}:${prev.dragRange.endCol}` : "";
  const nextDrag = next.dragRange?.startRowKey === rk ? `${next.dragRange.startCol}:${next.dragRange.endCol}` : "";
  if (prevDrag !== nextDrag) return false;

  if (prev.matrix !== next.matrix) {
    const cols = next.monthCols || [];
    for (let i = 0; i < cols.length; i++) {
      const k = `${rk}_${cols[i].colIdx}`;
      if (prev.matrix?.[k] !== next.matrix?.[k]) return false;
    }
  }
  return true;
});
