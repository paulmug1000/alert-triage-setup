import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import Spinner from "./Spinner";
import CellNoteIndicator from "./CellNoteIndicator";
import EditClientSelector from "./EditClientSelector";
import { PmaNBToFindSkeleton } from "./Skeleton";
import FormulaOverrideConfirmModal from "./FormulaOverrideConfirmModal";
import { useAuth } from "../hooks/useAuth";
import { useAppGlobals } from "../hooks/useAppGlobals";
import { useFocusRevalidate } from "../hooks/useFocusRevalidate";
import { useModalEscape } from "../hooks/useModalEscape";
import {
  getNbMonthKey,
  parseNbAmount,
  formatNbCurrency,
  normalizeNbDragSourceValue,
  buildSetForYearPlan,
  buildDragFillPlan,
  applyOptimisticNbRowUpdate,
} from "../utils/nbToFindFillHelpers";
import { resolveSpreadsheetKeyAction, findNextGridCoordinate, scrollGridCellIntoView } from "../utils/spreadsheetNav";

const formatCurrency = (val) => {
  if (val === null || val === undefined || val === "") return "£0";
  const s = String(val).trim();
  if (!s || s === "-" || s === "£-" || s === "$-") return "£0";
  if (s.startsWith("£") || s.startsWith("$") || s.startsWith("€")) return s;
  const num = parseFloat(s.replace(/[£$€,\s]/g, ""));
  if (isNaN(num)) return s;
  return "£" + Math.round(num).toLocaleString("en-GB");
};

export default function NBToFindView({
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
  const { getCachedClientData, setCachedClientData, invalidateCachedClientData, getInFlightPrefetch, resolveClientCacheKey } = useAppGlobals();
  const getClientId = useCallback((c) => (resolveClientCacheKey ? resolveClientCacheKey(c) : String(c?.clientId || "").trim()), [resolveClientCacheKey]);

  // Client Selection State (synchronous initial selection from managedClient or initialClient to eliminate flash)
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
  const [nbData, setNbData] = useState(() => {
    const target = managedClient || (typeof initialClient === "object" ? initialClient : null);
    const cid = resolveClientCacheKey ? resolveClientCacheKey(target) : String(target?.clientId || "").trim();
    if (cid) {
      const cached = getCachedClientData(cid, "nbtofind");
      if (cached?.data) return cached.data;
    }
    return null;
  });
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(null);
  const [saveSuccessMsg, setSaveSuccessMsg] = useState("");
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);

  // FY Navigation
  const [selectedFyIdx, setSelectedFyIdx] = useState(() => nbData?.defaultFyIndex ?? 0);

  // Settings State (Cells A9, A12 & A21)
  const [targetsSetting, setTargetsSetting] = useState(() => nbData?.settings?.useTargets || "No"); // "Yes" | "No" (Cell A9)
  const [budgetSetting, setBudgetSetting] = useState(() => nbData?.settings?.useBudgetForIncomeTargets || "No"); // "Yes" | "No" (Cell A12)
  const [directCostsPct, setDirectCostsPct] = useState(() => nbData?.settings?.directCostsPercentage || "0%"); // Cell A21

  // Edit Monthly Targets (Row 3 or Row 10)
  const [editingTargets, setEditingTargets] = useState(false);
  const [editingTargetsRow, setEditingTargetsRow] = useState(3); // 3 or 10
  const [targetInputs, setTargetInputs] = useState({}); // { [colLetter]: value }

  // Quick Single Cell Edit (Row 3, Row 5, or Row 10) + Inline Spreadsheet Navigation
  const [editingSingleCell, setEditingSingleCell] = useState(null); // { rowNum, colLetter, isoMonth, label, title, note }
  const [singleCellValue, setSingleCellValue] = useState("");
  const [singleCellNoteValue, setSingleCellNoteValue] = useState("");
  const [activeCell, setActiveCell] = useState(null); // { rowNum, colIdx }
  const [inlineEditCell, setInlineEditCell] = useState(null); // { rowNum, colIdx, monthKey, colLetter, isoMonth, label, modalTitle, editValue, origValue, quickEntry, selectAllOnOpen, caretAtEnd }
  const committedByKeyRef = useRef(false);

  // Set for year modal (Option 1)
  const [setYearModal, setSetYearModal] = useState({
    isOpen: false,
    rowNum: null,
    rowLabel: "",
    mode: "monthly", // "monthly" | "annual"
    amount: "",
    scope: "all", // "all" | "active_only"
  });
  const targetsBaselineRef = useRef("{}");
  const singleCellBaselineRef = useRef({ value: "", note: "" });
  const setYearBaselineRef = useRef({ mode: "monthly", scope: "all" });

  // Drag-to-fill & per-cell save feedback (Option 2)
  const [dragState, setDragState] = useState(null);
  const [hoveredCell, setHoveredCell] = useState(null); // { rowNum, colIdx }
  const [pendingCells, setPendingCells] = useState(() => new Set());
  const [recentlySavedCells, setRecentlySavedCells] = useState(() => new Set());
  const dragRef = useRef(null);
  const rowRefs = useRef({});
  const suppressClickRef = useRef(false);
  const recentlySavedTimerRef = useRef(null);
  const nbDataRef = useRef(nbData);
  nbDataRef.current = nbData;
  const saveRowMonthlyBatchRef = useRef(null);
  const fetchReqSeqRef = useRef(0);
  const activeClientIdRef = useRef("");
  activeClientIdRef.current = getClientId(selectedClient);

  const [savingAction, setSavingAction] = useState(null);

  // Resolve active client
  useEffect(() => {
    if (managedClient) {
      const match = (allOutgoingsClients || []).find(
        (c) => c.clientName?.toLowerCase() === managedClient.clientName?.toLowerCase()
      ) || managedClient;
      setSelectedClient((prev) => {
        if (prev?.clientName?.toLowerCase() !== match?.clientName?.toLowerCase()) {
          setNbData(null);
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
            setNbData(null);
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
      setNbData(null);
      onSelectClient?.(null);
      if (typeof window !== "undefined") {
        sessionStorage.removeItem("pma_nbtofind_client");
      }
    }
  };

  // Fetch NBtoFind Data with caching
  const fetchNBData = useCallback(async (client, bypassCache = false, silent = false) => {
    const cid = getClientId(client);
    if (!client || !cid) return;
    const reqSeq = ++fetchReqSeqRef.current;
    const isStale = () => fetchReqSeqRef.current !== reqSeq || activeClientIdRef.current !== cid;

    const cached = !bypassCache ? getCachedClientData(cid, "nbtofind") : null;
    if (cached?.data) {
      if (isStale()) return;
      setNbData(cached.data);
      setSelectedFyIdx(cached.data.defaultFyIndex ?? 0);
      setTargetsSetting(cached.data.settings?.useTargets || "No");
      setBudgetSetting(cached.data.settings?.useBudgetForIncomeTargets || "No");
      setDirectCostsPct(cached.data.settings?.directCostsPercentage || "0%");
      setLoading(false);
      if (!cached.isStale) return;
    } else if (!silent) {
      setLoading(true);
    }

    if (!bypassCache && typeof getInFlightPrefetch === "function") {
      const inFlight = getInFlightPrefetch(`nbtofind_${cid}`);
      if (inFlight) {
        try {
          await inFlight;
          if (isStale()) return;
          const fresh = getCachedClientData(cid, "nbtofind");
          if (fresh?.data) {
            setNbData(fresh.data);
            setSelectedFyIdx(fresh.data.defaultFyIndex ?? 0);
            setTargetsSetting(fresh.data.settings?.useTargets || "No");
            setBudgetSetting(fresh.data.settings?.useBudgetForIncomeTargets || "No");
            setDirectCostsPct(fresh.data.settings?.directCostsPercentage || "0%");
            setLoading(false);
            return;
          }
        } catch { }
      }
    }

    if (isStale()) return;
    if (!silent) setError(null);
    try {
      const res = await fetch(
        `/api/pma/nbtofind?clientName=${encodeURIComponent(client.clientName)}&clientId=${encodeURIComponent(
          cid
        )}${bypassCache ? "&bypassCache=true" : ""}`
      );
      const data = await res.json();
      if (isStale()) return;
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to load New Business to Find data");
      }
      setNbData(data);
      if (!silent) {
        setSelectedFyIdx(data.defaultFyIndex ?? 0);
      }
      setTargetsSetting(data.settings?.useTargets || "No");
      setBudgetSetting(data.settings?.useBudgetForIncomeTargets || "No");
      setDirectCostsPct(data.settings?.directCostsPercentage || "0%");
      setCachedClientData(cid, "nbtofind", data);
    } catch (err) {
      if (isStale()) return;
      console.error("Failed to fetch NBtoFind:", err);
      if (!silent) setError(err.message || "Failed to load New Business to Find data");
    } finally {
      if (!silent && !isStale()) setLoading(false);
    }
  }, [getClientId, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    if (selectedClient) {
      if (typeof window !== "undefined") {
        sessionStorage.setItem("pma_nbtofind_client", selectedClient.clientName);
      }
      fetchNBData(selectedClient);
    }
  }, [selectedClient, fetchNBData]);

  useFocusRevalidate({
    enabled: Boolean(selectedClient?.clientId),
    resetKey: selectedClient?.clientId || "",
    canRevalidate: () =>
      !loading &&
      !saving &&
      !savingAction &&
      !editingTargets &&
      !editingSingleCell &&
      !inlineEditCell &&
      !setYearModal.isOpen &&
      !dragState,
    onRevalidate: () => {
      if (selectedClient?.clientId) {
        fetchNBData(selectedClient, true, true);
      }
    },
  });

  // Reset transient drag/modal state when switching client or financial year
  useEffect(() => {
    dragRef.current = null;
    setDragState(null);
    setHoveredCell(null);
    setSetYearModal((prev) => (prev.isOpen ? { ...prev, isOpen: false } : prev));
  }, [selectedFyIdx, selectedClient?.clientId]);

  // Clear saved-cell highlight timer on unmount
  useEffect(() => {
    return () => {
      if (recentlySavedTimerRef.current) {
        clearTimeout(recentlySavedTimerRef.current);
      }
    };
  }, []);

  const showSuccess = (msg) => {
    setSaveSuccessMsg(msg);
    setTimeout(() => setSaveSuccessMsg(""), 4000);
  };

  const filteredClients = useMemo(() => {
    if (!clientSearch.trim()) return allOutgoingsClients;
    const q = clientSearch.toLowerCase().trim();
    return allOutgoingsClients.filter((c) => c.clientName?.toLowerCase().includes(q));
  }, [allOutgoingsClients, clientSearch]);

  const currentFy = nbData?.fyConfigs?.[selectedFyIdx] || null;

  useModalEscape(Boolean(editingTargets && currentFy), () => setEditingTargets(false), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: Boolean(
      editingTargets && currentFy && JSON.stringify(targetInputs) !== targetsBaselineRef.current
    ),
  });
  useModalEscape(Boolean(editingSingleCell), () => setEditingSingleCell(null), {
    isSaving: Boolean(saving),
    hasUnsavedChanges: Boolean(
      editingSingleCell &&
        (singleCellValue !== singleCellBaselineRef.current.value ||
          singleCellNoteValue !== singleCellBaselineRef.current.note)
    ),
  });
  useModalEscape(
    Boolean(setYearModal.isOpen && currentFy),
    () => setSetYearModal((prev) => ({ ...prev, isOpen: false })),
    {
      isSaving: Boolean(saving),
      hasUnsavedChanges: Boolean(
        setYearModal.isOpen &&
          currentFy &&
          (String(setYearModal.amount || "").trim() !== "" ||
            setYearModal.mode !== setYearBaselineRef.current.mode ||
            setYearModal.scope !== setYearBaselineRef.current.scope)
      ),
    }
  );
  const activeFyStartYm = currentFy?.fyStartYm || currentFy?.monthCols?.[0]?.isoMonth || "";
  const activeFyBudgetSetting =
    (activeFyStartYm && nbData?.settings?.useBudgetByFy?.[activeFyStartYm]) ||
    budgetSetting ||
    "No";
  const revenueFocus = nbData?.revenueFocus || nbData?.settings?.revenueFocus || "Revenue";
  const modeTerm = revenueFocus === "Income" ? "Income" : "Revenue";
  const modeTermLower = modeTerm.toLowerCase();
  const isRevenueMode = modeTerm === "Revenue";
  const directCostsMode =
    nbData?.directCostsMode ||
    nbData?.settings?.directCostsMode ||
    selectedClient?.directCostsMode ||
    (isRevenueMode ? "Contractors" : "Pass-through");
  const dcTerm = directCostsMode === "Pass-through" ? "pass-through costs" : "direct costs";
  const dcTermCap = directCostsMode === "Pass-through" ? "Pass-through costs" : "Direct costs";

  const rawSymbol = nbData?.currencySymbol || selectedClient?.currencySymbol || "£";
  const currencySymbol = rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;
  const thousandsSeparator = nbData?.thousandsSeparator || (currencySymbol === "€" ? "." : ",");

  const normalizeCurrency = useCallback((val) => {
    if (!val && val !== 0) return "";
    const s = String(val).trim();
    if (!s || s === "—" || s === "-" || s === "–") return "";
    const num = parseNbAmount(s, thousandsSeparator);
    if (!Number.isFinite(num)) return s;
    return formatNbCurrency(num, currencySymbol, thousandsSeparator);
  }, [currencySymbol, thousandsSeparator]);

  // ── SAVE SETTINGS (Cell A9, Cell A12 and/or Cell A21) ───────────────────────
  const handleSaveSettings = async (newTargets, newBudget, newDirectPct, actionKey = "settings") => {
    if (!selectedClient || !isAdmin) return;
    setSaving(true);
    setSavingAction(actionKey);
    setError(null);
    try {
      const res = await fetch("/api/pma/nbtofind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_settings",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          ...(newTargets !== undefined ? { useTargets: newTargets } : {}),
          ...(newBudget !== undefined ? { useBudgetForIncomeTargets: newBudget } : {}),
          ...(newBudget !== undefined && activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
          ...(newDirectPct !== undefined ? { directCostsPercentage: newDirectPct } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to save settings");
      if (newTargets !== undefined) setTargetsSetting(newTargets);
      if (newBudget !== undefined && !activeFyStartYm) setBudgetSetting(newBudget);
      if (newDirectPct !== undefined) setDirectCostsPct(newDirectPct);
      const cid = getClientId(selectedClient);
      if (cid && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(cid, ["budget", "views", "dashboard"]);
      }
      setNbData((prev) => {
        if (!prev) return prev;
        const nextUseBudgetByFy =
          newBudget !== undefined && activeFyStartYm
            ? { ...(prev.settings?.useBudgetByFy || {}), [activeFyStartYm]: newBudget }
            : prev.settings?.useBudgetByFy;
        return {
          ...prev,
          settings: {
            ...prev.settings,
            useTargets: newTargets !== undefined ? newTargets : prev.settings?.useTargets,
            useBudgetForIncomeTargets: newBudget !== undefined && !activeFyStartYm ? newBudget : prev.settings?.useBudgetForIncomeTargets,
            ...(nextUseBudgetByFy ? { useBudgetByFy: nextUseBudgetByFy } : {}),
            directCostsPercentage: newDirectPct !== undefined ? newDirectPct : prev.settings?.directCostsPercentage,
          },
        };
      });
      showSuccess("Updated New Business configuration settings.");
      fetchNBData(selectedClient, true, true);
    } catch (err) {
      console.error("Save settings error:", err);
      setError(err.message || "Failed to save settings");
    } finally {
      setSaving(false);
      setSavingAction(null);
    }
  };

  // ── SEMANTIC FIELD / MONTH HELPERS ─────────────────────────────────────────
  const nbFieldKeyForRow = (r) =>
  ({
    3: "manual_revenue_targets",
    5: "manual_direct_costs",
    10: "total_income_targets",
    25: "use_nb_flags",
  }[Number(r)] || null);

  const resolveIsoMonthForCol = (data, colLetter) => {
    for (const fy of data?.fyConfigs || []) {
      const found = (fy?.monthCols || []).find((m) => m.colLetter === colLetter);
      if (found?.isoMonth) return found.isoMonth;
    }
    return colLetter;
  };

  // ── SAVE ROW 25 YES/NO DROPDOWN (Underneath Each Month) ───────────────────
  const handleToggleMonthActive = async (monthKeyOrCol, currentVal, colLetterOpt = "", confirmFormulaOverride = false) => {
    if (!selectedClient || !isAdmin) return;
    const nextVal = currentVal === "Yes" ? "No" : "Yes";
    const monthKey = /^\d{4}-\d{2}$/.test(String(monthKeyOrCol || ""))
      ? monthKeyOrCol
      : resolveIsoMonthForCol(nbData, monthKeyOrCol);
    const isConfirmedOverride = confirmFormulaOverride === true;
    setSaving(true);
    setSavingAction(`month-${monthKey}`);
    setError(null);
    try {
      const res = await fetch("/api/pma/nbtofind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_monthly_values",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: 25,
          fieldKey: "use_nb_flags",
          monthlyValues: {
            [monthKey]: nextVal,
          },
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleToggleMonthActive(monthKeyOrCol, currentVal, colLetterOpt, true),
        });
        return;
      }
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to update month status");
      setNbData((prev) => {
        if (!prev?.sections?.row25?.fyData) return prev;
        const newFyData = { ...prev.sections.row25.fyData };
        Object.keys(newFyData).forEach((fyKey) => {
          const fy = newFyData[fyKey];
          if (fy?.months) {
            newFyData[fyKey] = {
              ...fy,
              months: fy.months.map((m, idx) => {
                const mk = getNbMonthKey(m, idx);
                const matches = mk === monthKeyOrCol || mk === monthKey || (colLetterOpt && m.colLetter === colLetterOpt);
                return matches ? { ...m, value: nextVal } : m;
              }),
            };
          }
        });
        return {
          ...prev,
          sections: {
            ...prev.sections,
            row25: {
              ...prev.sections.row25,
              fyData: newFyData,
            },
          },
        };
      });
      showSuccess(isSysAdmin && colLetterOpt ? `Updated ${colLetterOpt}25 to ${nextVal}.` : `Updated month status to ${nextVal}.`);
      fetchNBData(selectedClient, true, true);
    } catch (err) {
      console.error("Toggle month error:", err);
      setError(err.message || "Failed to update month status");
    } finally {
      setSaving(false);
      setSavingAction(null);
    }
  };

  // ── SAVE ROW 3 OR ROW 10 TARGETS ───────────────────────────────────────────
  const handleSaveAllTargets = async (confirmFormulaOverride = false) => {
    if (!selectedClient || !isAdmin) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    setSaving(true);
    setSavingAction("all-targets");
    setError(null);
    try {
      const semanticTargetInputs = {};
      for (const [key, val] of Object.entries(targetInputs || {})) {
        const semanticKey = /^\d{4}-\d{2}$/.test(String(key || "")) ? key : resolveIsoMonthForCol(nbData, key);
        semanticTargetInputs[semanticKey] = val;
      }
      const res = await fetch("/api/pma/nbtofind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_monthly_values",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: editingTargetsRow,
          fieldKey: nbFieldKeyForRow(editingTargetsRow),
          monthlyValues: semanticTargetInputs,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleSaveAllTargets(true),
        });
        return;
      }
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to save targets");
      const rowKey = `row${editingTargetsRow}`;
      setNbData((prev) => {
        if (!prev?.sections?.[rowKey]?.fyData) return prev;
        const newFyData = { ...prev.sections[rowKey].fyData };
        Object.keys(newFyData).forEach((fyKey) => {
          const fy = newFyData[fyKey];
          if (fy?.months) {
            newFyData[fyKey] = {
              ...fy,
              months: fy.months.map((m, idx) => {
                const mk = getNbMonthKey(m, idx);
                const nextVal = targetInputs[mk] !== undefined ? targetInputs[mk] : targetInputs[m.colLetter];
                return nextVal !== undefined ? { ...m, value: nextVal } : m;
              }),
            };
          }
        });
        return {
          ...prev,
          sections: {
            ...prev.sections,
            [rowKey]: {
              ...prev.sections[rowKey],
              fyData: newFyData,
            },
          },
        };
      });
      setEditingTargets(false);
      const cid = getClientId(selectedClient);
      if (cid && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(cid, ["budget", "views", "dashboard"]);
      }
      showSuccess(`Saved monthly ${modeTermLower} targets${isSysAdmin ? ` (Row ${editingTargetsRow})` : ""} successfully.`);
      fetchNBData(selectedClient, true, true);
    } catch (err) {
      console.error("Save targets error:", err);
      setError(err.message || "Failed to save targets");
    } finally {
      setSaving(false);
      setSavingAction(null);
    }
  };

  // ── SAVE SINGLE CELL (Row 3, Row 5, or Row 10) ────────────────────────────
  const handleSaveSingleCell = async (confirmFormulaOverride = false) => {
    if (!selectedClient || !editingSingleCell || !isAdmin) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    setSaving(true);
    setSavingAction("single-cell");
    setError(null);
    try {
      const semanticCellKey = editingSingleCell.isoMonth || resolveIsoMonthForCol(nbData, editingSingleCell.colLetter);
      const res = await fetch("/api/pma/nbtofind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_monthly_values",
          clientName: selectedClient.clientName,
          clientId: getClientId(selectedClient),
          sheetRow: editingSingleCell.rowNum,
          fieldKey: nbFieldKeyForRow(editingSingleCell.rowNum),
          monthlyValues: {
            [semanticCellKey]: singleCellValue,
          },
          cellNotes: {
            [semanticCellKey]: singleCellNoteValue,
          },
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () => handleSaveSingleCell(true),
        });
        return;
      }
      if (!res.ok || !data.success) throw new Error(data.error || "Failed to update value");
      const rowKey = `row${editingSingleCell.rowNum}`;
      setNbData((prev) => {
        if (!prev?.sections?.[rowKey]?.fyData) return prev;
        const newFyData = { ...prev.sections[rowKey].fyData };
        Object.keys(newFyData).forEach((fyKey) => {
          const fy = newFyData[fyKey];
          if (fy?.months) {
            newFyData[fyKey] = {
              ...fy,
              months: fy.months.map((m, idx) => {
                const mk = getNbMonthKey(m, idx);
                const matches =
                  (editingSingleCell.isoMonth && m.isoMonth === editingSingleCell.isoMonth) ||
                  (editingSingleCell.colLetter && m.colLetter === editingSingleCell.colLetter) ||
                  mk === semanticCellKey;
                return matches
                  ? { ...m, value: singleCellValue, note: singleCellNoteValue }
                  : m;
              }),
            };
          }
        });
        return {
          ...prev,
          sections: {
            ...prev.sections,
            [rowKey]: {
              ...prev.sections[rowKey],
              fyData: newFyData,
            },
          },
        };
      });
      setEditingSingleCell(null);
      const cid = getClientId(selectedClient);
      if (cid && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(cid, ["budget", "views", "dashboard"]);
      }
      showSuccess(`Updated ${editingSingleCell.label} amount.`);
      fetchNBData(selectedClient, true, true);
    } catch (err) {
      console.error("Save single cell error:", err);
      setError(err.message || "Failed to update value");
    } finally {
      setSaving(false);
      setSavingAction(null);
    }
  };

  // ── SAVE BATCH MONTHLY VALUES (Set for year & Drag-to-fill) ────────────────
  const saveRowMonthlyBatch = useCallback(async ({
    rowNum,
    fyId,
    updates,
    successMessage,
    confirmFormulaOverride = false,
    closeSetYearModal = false,
  }) => {
    const clientSnapshot = selectedClient;
    if (!clientSnapshot || !isAdmin || !Array.isArray(updates) || updates.length === 0) return;
    const isConfirmedOverride = confirmFormulaOverride === true;
    const prevNbData = nbDataRef.current;

    const monthlyValues = {};
    for (const u of updates) {
      const key = u.isoMonth || u.colLetter || resolveIsoMonthForCol(prevNbData, u.colLetter);
      if (key) monthlyValues[key] = u.sendValue;
    }
    if (Object.keys(monthlyValues).length === 0) return;

    const cellKeys = updates.map((u) => `${rowNum}:${u.monthKey}`);
    setPendingCells((prev) => {
      const next = new Set(prev);
      cellKeys.forEach((k) => next.add(k));
      return next;
    });
    setSaving(true);
    setSavingAction(`batch-row-${rowNum}`);
    setError(null);

    const optimisticData = applyOptimisticNbRowUpdate(prevNbData, {
      rowNum,
      fyId,
      updates,
      currencySymbol,
      thousandsSeparator,
    });
    if (optimisticData && optimisticData !== prevNbData) {
      nbDataRef.current = optimisticData;
      setNbData(optimisticData);
    }

    try {
      const res = await fetch("/api/pma/nbtofind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          action: "save_monthly_values",
          clientName: clientSnapshot.clientName,
          clientId: getClientId(clientSnapshot),
          sheetRow: rowNum,
          fieldKey: nbFieldKeyForRow(rowNum),
          monthlyValues,
          ...(isConfirmedOverride ? { confirmFormulaOverride: true } : {}),
        }),
      });
      const data = await res.json();
      if (data?.requiresFormulaOverride) {
        if (prevNbData) {
          nbDataRef.current = prevNbData;
          setNbData(prevNbData);
        }
        if (closeSetYearModal) {
          setSetYearModal((prev) => ({ ...prev, isOpen: false }));
        }
        setFormulaOverridePrompt({
          conflicts: data.formulaConflicts || [],
          message: data.error || "",
          onConfirmAction: () =>
            saveRowMonthlyBatch({
              rowNum,
              fyId,
              updates,
              successMessage,
              confirmFormulaOverride: true,
              closeSetYearModal,
            }),
        });
        return;
      }
      if (!res.ok || !data.success) {
        throw new Error(data.error || "Failed to update monthly values");
      }

      if (closeSetYearModal) {
        setSetYearModal((prev) => ({ ...prev, isOpen: false }));
      }

      if (recentlySavedTimerRef.current) clearTimeout(recentlySavedTimerRef.current);
      setRecentlySavedCells((prev) => {
        const next = new Set(prev);
        cellKeys.forEach((k) => next.add(k));
        return next;
      });
      recentlySavedTimerRef.current = setTimeout(() => {
        setRecentlySavedCells(new Set());
      }, 1200);

      const cid = getClientId(clientSnapshot);
      if (cid && typeof invalidateCachedClientData === "function") {
        invalidateCachedClientData(cid, ["budget", "views", "dashboard"]);
      }
      showSuccess(successMessage);
      fetchNBData(clientSnapshot, true, true);
    } catch (err) {
      console.error("Batch save NBtoFind error:", err);
      if (prevNbData) {
        nbDataRef.current = prevNbData;
        setNbData(prevNbData);
      }
      setError(err.message || "Failed to update monthly values");
    } finally {
      setPendingCells((prev) => {
        const next = new Set(prev);
        cellKeys.forEach((k) => next.delete(k));
        return next;
      });
      setSaving(false);
      setSavingAction(null);
    }
  }, [selectedClient, getClientId, isAdmin, currencySymbol, thousandsSeparator, fetchNBData, invalidateCachedClientData]);
  saveRowMonthlyBatchRef.current = saveRowMonthlyBatch;

  // Drag-fill mousemove (vertical-drift tolerant), Escape cancel & mouseup commit
  const isDraggingFill = Boolean(dragState);
  useEffect(() => {
    if (!isDraggingFill) return undefined;

    const handleWindowMouseMove = (e) => {
      const drag = dragRef.current;
      if (!drag) return;
      const rowEl = rowRefs.current?.[drag.rowNum];
      if (!rowEl || !rowEl.children) return;
      const colCount = drag.months?.length || 0;
      if (colCount === 0) return;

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

      if (matchedIdx === null) {
        const firstCell = rowEl.children[1];
        const lastCell = rowEl.children[colCount];
        if (firstCell && lastCell) {
          const firstRect = firstCell.getBoundingClientRect();
          const lastRect = lastCell.getBoundingClientRect();
          if (e.clientX < firstRect.left) matchedIdx = 0;
          else if (e.clientX > lastRect.right) matchedIdx = colCount - 1;
        }
      }

      if (matchedIdx !== null && matchedIdx !== drag.currentIdx) {
        const updated = { ...drag, currentIdx: matchedIdx };
        dragRef.current = updated;
        setDragState(updated);
      }
    };

    const handleWindowMouseUp = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      setDragState(null);
      setHoveredCell(null);
      if (drag.currentIdx !== drag.startIdx) {
        suppressClickRef.current = true;
        setTimeout(() => {
          suppressClickRef.current = false;
        }, 150);
        const plan = buildDragFillPlan({
          months: drag.months,
          startIdx: drag.startIdx,
          endIdx: drag.currentIdx,
          sourceValue: drag.sourceValue,
          currencySymbol: drag.currencySymbol,
          thousandsSeparator: drag.thousandsSeparator,
        });
        if (plan.updates.length > 0) {
          saveRowMonthlyBatchRef.current?.({
            rowNum: drag.rowNum,
            fyId: drag.fyId,
            updates: plan.updates,
            successMessage: `Updated ${drag.rowLabel.toLowerCase()} across ${plan.spanCount} months.`,
          });
        }
      }
    };

    const handleWindowKeyDown = (e) => {
      if (e.key === "Escape") {
        dragRef.current = null;
        setDragState(null);
        setHoveredCell(null);
      }
    };

    window.addEventListener("mousemove", handleWindowMouseMove);
    window.addEventListener("mouseup", handleWindowMouseUp);
    window.addEventListener("keydown", handleWindowKeyDown);
    return () => {
      window.removeEventListener("mousemove", handleWindowMouseMove);
      window.removeEventListener("mouseup", handleWindowMouseUp);
      window.removeEventListener("keydown", handleWindowKeyDown);
    };
  }, [isDraggingFill]);

  // Open multi-month target editor for current FY
  const startEditingAllTargets = () => {
    if (!currentFy) return;
    const targetRow = targetsSetting === "Yes" && activeFyBudgetSetting === "No" ? 10 : 3;
    const rowObj = targetRow === 10 ? nbData?.sections?.row10 : nbData?.sections?.row3;
    if (!rowObj?.fyData?.[currentFy.id]) return;
    const months = rowObj.fyData[currentFy.id].months;
    const initial = {};
    months.forEach((m, idx) => {
      initial[getNbMonthKey(m, idx)] = normalizeCurrency(m.value);
    });
    setEditingTargetsRow(targetRow);
    targetsBaselineRef.current = JSON.stringify(initial);
    setTargetInputs(initial);
    setEditingTargets(true);
  };

  // Section data helpers for current FY
  const fyRow3 = nbData?.sections?.row3?.fyData?.[currentFy?.id];
  const fyRow5 = nbData?.sections?.row5?.fyData?.[currentFy?.id];
  const fyRow10 = nbData?.sections?.row10?.fyData?.[currentFy?.id];
  const fyRow12 = nbData?.sections?.row12?.fyData?.[currentFy?.id];
  const fyRow14 = nbData?.sections?.row14?.fyData?.[currentFy?.id];
  const fyRow18 = nbData?.sections?.row18?.fyData?.[currentFy?.id];

  const visibleEditableNbRowNums = useMemo(() => {
    const rows = [];
    if (targetsSetting === "No" && fyRow3) rows.push(3);
    if (targetsSetting === "Yes" && activeFyBudgetSetting === "No" && fyRow10) rows.push(10);
    if (isRevenueMode && fyRow5) rows.push(5);
    return rows;
  }, [targetsSetting, activeFyBudgetSetting, isRevenueMode, fyRow3, fyRow10, fyRow5]);

  const getNbRowDataByNum = useCallback((rNum) => {
    if (rNum === 3) return fyRow3;
    if (rNum === 5) return fyRow5;
    if (rNum === 10) return fyRow10;
    return null;
  }, [fyRow3, fyRow5, fyRow10]);

  const startInlineNbCellEdit = useCallback((rowNum, colIdx, { initialValue = null, quickEntry = false, selectAllOnOpen = true, caretAtEnd = false } = {}) => {
    if (!isAdmin || !currentFy) return;
    const rowData = getNbRowDataByNum(rowNum);
    const monthsArr = rowData?.months || [];
    const m = monthsArr[colIdx];
    if (!m) return;
    const monthKey = getNbMonthKey(m, colIdx);
    const origNorm = normalizeCurrency(m.value);
    committedByKeyRef.current = false;
    setActiveCell({ rowNum, colIdx });
    setInlineEditCell({
      rowNum,
      colIdx,
      monthKey,
      colLetter: m.colLetter,
      isoMonth: m.isoMonth || null,
      label: m.monthLabel,
      modalTitle: rowNum === 5 ? "NB to find direct costs" : rowNum === 10 ? "Total target" : "New business to find target",
      editValue: initialValue !== null ? initialValue : origNorm,
      origValue: origNorm,
      quickEntry,
      selectAllOnOpen,
      caretAtEnd,
    });
  }, [isAdmin, currentFy, getNbRowDataByNum, normalizeCurrency]);

  const commitInlineNbEditAndMove = useCallback((dir = null) => {
    if (!inlineEditCell || !currentFy) {
      setInlineEditCell(null);
      return;
    }
    const { rowNum, colIdx, monthKey, colLetter, isoMonth, label, editValue, origValue } = inlineEditCell;
    setInlineEditCell(null);
    if (String(editValue ?? "") !== String(origValue ?? "")) {
      saveRowMonthlyBatchRef.current?.({
        rowNum,
        fyId: currentFy.id,
        updates: [{
          monthKey,
          colLetter,
          isoMonth: isoMonth || resolveIsoMonthForCol(nbDataRef.current, colLetter),
          value: editValue,
        }],
        successMessage: `Updated ${label} amount.`,
      });
    }

    if (!dir || visibleEditableNbRowNums.length === 0) {
      return;
    }

    const rowPos = visibleEditableNbRowNums.indexOf(rowNum);
    const colCount = currentFy.monthCols?.length || 12;
    if (rowPos < 0 || colCount <= 0) {
      return;
    }

    const nextCoord = findNextGridCoordinate({
      row: rowPos,
      col: colIdx,
      rowCount: visibleEditableNbRowNums.length,
      colCount,
      dir,
      wrapHorizontal: true,
      isEditable: (r, c) => {
        const candRowNum = visibleEditableNbRowNums[r];
        const candRow = getNbRowDataByNum(candRowNum);
        return Boolean(candRow?.months?.[c]);
      },
    });
    if (!nextCoord) {
      return;
    }
    const nextRowNum = visibleEditableNbRowNums[nextCoord.row];
    setActiveCell({ rowNum: nextRowNum, colIdx: nextCoord.col });
    scrollGridCellIntoView('[data-nb-active="true"]');
  }, [inlineEditCell, currentFy, visibleEditableNbRowNums, getNbRowDataByNum]);

  // Keyboard navigation & direct-typing spreadsheet entry for NBToFind
  useEffect(() => {
    if (!activeCell || inlineEditCell || editingSingleCell || editingTargets || setYearModal.isOpen || dragState || !currentFy) {
      return undefined;
    }
    const handleKeyDown = (e) => {
      const ae = document.activeElement;
      if (ae && (ae.tagName === "INPUT" || ae.tagName === "TEXTAREA" || ae.tagName === "SELECT")) return;
      if (e.key === "Escape") {
        setActiveCell(null);
        return;
      }
      const rowPos = visibleEditableNbRowNums.indexOf(activeCell.rowNum);
      const colCount = currentFy.monthCols?.length || 12;
      if (rowPos < 0 || colCount <= 0) return;

      let navDir = null;
      if (e.key === "Tab") navDir = e.shiftKey ? "left" : "right";
      else if (e.key === "ArrowRight") navDir = "right";
      else if (e.key === "ArrowLeft") navDir = "left";
      else if (e.key === "ArrowDown") navDir = "down";
      else if (e.key === "ArrowUp") navDir = "up";

      if (navDir) {
        const nextCoord = findNextGridCoordinate({
          row: rowPos,
          col: activeCell.colIdx,
          rowCount: visibleEditableNbRowNums.length,
          colCount,
          dir: navDir,
          wrapHorizontal: e.key === "Tab",
          isEditable: () => true,
        });
        if (nextCoord) {
          e.preventDefault();
          setActiveCell({ rowNum: visibleEditableNbRowNums[nextCoord.row], colIdx: nextCoord.col });
          scrollGridCellIntoView('[data-nb-active="true"]');
        }
        return;
      }

      if (!isAdmin) return;
      if (e.key === "Enter" || e.key === "F2") {
        e.preventDefault();
        startInlineNbCellEdit(activeCell.rowNum, activeCell.colIdx, {
          quickEntry: e.key === "Enter",
          selectAllOnOpen: true,
          caretAtEnd: false,
        });
        return;
      }
      if (e.key === "Delete" || e.key === "Backspace") {
        e.preventDefault();
        const rowData = getNbRowDataByNum(activeCell.rowNum);
        const m = rowData?.months?.[activeCell.colIdx];
        if (!m) return;
        const monthKey = getNbMonthKey(m, activeCell.colIdx);
        saveRowMonthlyBatchRef.current?.({
          rowNum: activeCell.rowNum,
          fyId: currentFy.id,
          updates: [{
            monthKey,
            colLetter: m.colLetter,
            isoMonth: m.isoMonth || resolveIsoMonthForCol(nbDataRef.current, m.colLetter),
            value: "0",
          }],
          successMessage: `Cleared ${m.monthLabel} amount.`,
        });
        return;
      }
      if (
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        (/^[0-9.\-]$/.test(e.key) || e.key === currencySymbol || (isSysAdmin && e.key === "="))
      ) {
        e.preventDefault();
        startInlineNbCellEdit(activeCell.rowNum, activeCell.colIdx, {
          initialValue: e.key === currencySymbol ? "" : e.key,
          quickEntry: true,
          selectAllOnOpen: false,
          caretAtEnd: true,
        });
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [activeCell, inlineEditCell, editingSingleCell, editingTargets, setYearModal.isOpen, dragState, currentFy, visibleEditableNbRowNums, isAdmin, isSysAdmin, currencySymbol, getNbRowDataByNum, startInlineNbCellEdit]);
  const fyRow20 = nbData?.sections?.row20?.fyData?.[currentFy?.id];
  const fyRow23 = nbData?.sections?.row23?.fyData?.[currentFy?.id];
  const fyRow25 = nbData?.sections?.row25?.fyData?.[currentFy?.id];

  // Live plan preview for "Set for year" modal
  const setYearRowMonths = useMemo(() => {
    if (!setYearModal.isOpen || !setYearModal.rowNum || !currentFy?.id) return [];
    const sec = nbData?.sections?.[`row${setYearModal.rowNum}`];
    return sec?.fyData?.[currentFy.id]?.months || [];
  }, [setYearModal.isOpen, setYearModal.rowNum, nbData, currentFy?.id]);

  const setYearPlan = useMemo(() => {
    if (!setYearModal.isOpen) {
      return {
        valid: false,
        reason: "closed",
        error: "",
        activeCount: 0,
        targetCount: 0,
        totalMonthsCount: 0,
        updates: [],
      };
    }
    return buildSetForYearPlan({
      months: setYearRowMonths,
      activeFlags: fyRow25?.months || [],
      mode: setYearModal.mode,
      amountRaw: setYearModal.amount,
      scope: setYearModal.scope,
      currencySymbol,
      thousandsSeparator,
    });
  }, [
    setYearModal.isOpen,
    setYearModal.mode,
    setYearModal.amount,
    setYearModal.scope,
    setYearRowMonths,
    fyRow25?.months,
    currencySymbol,
    thousandsSeparator,
  ]);

  const handleApplySetForYear = () => {
    if (!setYearModal.isOpen || !setYearPlan.valid || !currentFy?.id || saving) return;
    const monthWord = setYearPlan.targetCount === 1 ? "month" : "months";
    saveRowMonthlyBatch({
      rowNum: setYearModal.rowNum,
      fyId: currentFy.id,
      updates: setYearPlan.updates,
      closeSetYearModal: true,
      successMessage: `Applied ${setYearPlan.displayValue}/month across ${setYearPlan.targetCount} ${monthWord} of ${currentFy.label}.`,
    });
  };

  // Shared renderer for editable amount rows (Row 3, Row 10, Row 5) with "Set for year" + drag-to-fill
  const renderEditableAmountRow = ({
    rowNum,
    fyRow,
    rowLabel,
    modalTitle,
    cellActionLabel,
    totalColor = "#0047AB",
    totalBg = "#f0f7ff",
    totalFallback = null,
    rowTextColor = undefined,
  }) => {
    if (!fyRow || !currentFy) return null;
    const monthsArr = fyRow.months || [];
    const isDraggingThisRow = Boolean(dragState && dragState.rowNum === rowNum);
    const dragMin = isDraggingThisRow ? Math.min(dragState.startIdx, dragState.currentIdx) : -1;
    const dragMax = isDraggingThisRow ? Math.max(dragState.startIdx, dragState.currentIdx) : -1;

    return (
      <tr
        ref={(el) => {
          rowRefs.current[rowNum] = el;
        }}
        style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0", ...(rowTextColor ? { color: rowTextColor } : {}) }}
      >
        <td style={{ padding: "9px 14px", textAlign: "left", fontWeight: 600, color: "#1e293b" }}>
          <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
            <span>{rowLabel}</span>
            <span style={{ fontSize: "10px", background: "#eff6ff", color: "#1d4ed8", padding: "1px 5px", borderRadius: "4px", fontWeight: 700 }}>
              {isSysAdmin ? `Editable (Row ${rowNum})` : "Editable"}
            </span>
            {isAdmin && (
              <button
                type="button"
                disabled={saving || loading}
                onClick={() => {
                  setYearBaselineRef.current = { mode: "monthly", scope: "all" };
                  setSetYearModal({
                    isOpen: true,
                    rowNum,
                    rowLabel,
                    mode: "monthly",
                    amount: "",
                    scope: "all",
                  });
                }}
                title={`Set a monthly or annual amount for ${currentFy.label}`}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "2px 7px",
                  fontSize: "11px",
                  fontWeight: 600,
                  color: "#0047AB",
                  background: "#f0f7ff",
                  border: "1px solid #bfdbfe",
                  borderRadius: "4px",
                  cursor: saving || loading ? "not-allowed" : "pointer",
                  opacity: saving || loading ? 0.6 : 1,
                  whiteSpace: "nowrap",
                }}
              >
                <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                  <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
                  <line x1="16" y1="2" x2="16" y2="6" />
                  <line x1="8" y1="2" x2="8" y2="6" />
                  <line x1="3" y1="10" x2="21" y2="10" />
                </svg>
                <span>Set for year</span>
              </button>
            )}
          </div>
        </td>
        {monthsArr.map((m, colIdx) => {
          const monthKey = getNbMonthKey(m, colIdx);
          const cellKey = `${rowNum}:${monthKey}`;
          const isCellPending = pendingCells.has(cellKey);
          const isCellRecentlySaved = !isCellPending && recentlySavedCells.has(cellKey);
          const isInDragRange = isDraggingThisRow && colIdx >= dragMin && colIdx <= dragMax;
          const isDragTarget = isInDragRange && colIdx !== dragState.startIdx;
          const isHovered =
            isAdmin &&
            !dragState &&
            hoveredCell?.rowNum === rowNum &&
            hoveredCell?.colIdx === colIdx;
          const showHandle =
            isAdmin &&
            !saving &&
            !loading &&
            (isHovered || (isDraggingThisRow && colIdx === dragState.startIdx));

          const parsedNum = parseNbAmount(m.value, thousandsSeparator);
          const hasNum = !Number.isNaN(parsedNum);
          const isActiveCell = activeCell?.rowNum === rowNum && activeCell?.colIdx === colIdx;
          const isInlineEditing = Boolean(inlineEditCell?.rowNum === rowNum && inlineEditCell?.colIdx === colIdx);

          return (
            <td
              key={monthKey}
              data-nb-active={isActiveCell ? "true" : undefined}
              data-sum-key={hasNum && !isInlineEditing ? `nb:${currentFy.id}:${rowNum}:${monthKey}` : undefined}
              data-sum-value={hasNum && !isInlineEditing ? parsedNum : undefined}
              onClick={() => {
                if (suppressClickRef.current || isInlineEditing) return;
                if (!isAdmin) return;
                if (isActiveCell) {
                  startInlineNbCellEdit(rowNum, colIdx, { quickEntry: false, selectAllOnOpen: true, caretAtEnd: false });
                } else {
                  setActiveCell({ rowNum, colIdx });
                }
              }}
              onDoubleClick={() => {
                if (!isAdmin) return;
                startInlineNbCellEdit(rowNum, colIdx, { quickEntry: false, selectAllOnOpen: true, caretAtEnd: false });
              }}
              onContextMenu={(e) => {
                if (!isAdmin) return;
                e.preventDefault();
                setActiveCell({ rowNum, colIdx });
                setInlineEditCell(null);
                const normVal = normalizeCurrency(m.value);
                const initNote = m.note || "";
                singleCellBaselineRef.current = { value: normVal, note: initNote };
                setEditingSingleCell({
                  rowNum,
                  colLetter: m.colLetter,
                  isoMonth: m.isoMonth || null,
                  label: m.monthLabel,
                  value: m.value,
                  title: modalTitle,
                  note: initNote,
                });
                setSingleCellValue(normVal);
                setSingleCellNoteValue(initNote);
              }}
              onMouseEnter={() => {
                const activeDrag = dragRef.current;
                if (activeDrag && activeDrag.rowNum === rowNum) {
                  if (activeDrag.currentIdx !== colIdx) {
                    const updated = { ...activeDrag, currentIdx: colIdx };
                    dragRef.current = updated;
                    setDragState(updated);
                  }
                  return;
                }
                if (isAdmin) {
                  setHoveredCell({ rowNum, colIdx });
                }
              }}
              onMouseLeave={() => {
                if (!dragRef.current) {
                  setHoveredCell((prev) =>
                    prev?.rowNum === rowNum && prev?.colIdx === colIdx ? null : prev
                  );
                }
              }}
              style={{
                position: "relative",
                padding: isInlineEditing ? "2px 4px" : "9px 10px",
                color: isDragTarget || isCellPending ? "#1d4ed8" : "#0f172a",
                fontWeight: 600,
                cursor: isDraggingThisRow ? "ew-resize" : isAdmin ? "cell" : "default",
                background: isDragTarget
                  ? "#dbeafe"
                  : isActiveCell || isInDragRange || isHovered || isCellPending
                    ? "#eff6ff"
                    : isCellRecentlySaved
                      ? "#f0fdf4"
                      : "transparent",
                boxShadow: isActiveCell
                  ? "inset 0 0 0 2px #0066cc"
                  : isInDragRange
                    ? "inset 0 0 0 1.5px #0066cc"
                    : isCellPending
                      ? "inset 0 0 0 1px #93c5fd"
                      : isCellRecentlySaved
                        ? "inset 0 0 0 1px #86efac"
                        : undefined,
                opacity: isCellPending ? 0.8 : 1,
                userSelect: dragState ? "none" : undefined,
                transition: "background 0.15s, box-shadow 0.15s, opacity 0.15s",
              }}
              title={
                isCellPending
                  ? `Saving ${m.monthLabel} amount...`
                  : isAdmin
                    ? `Click to select, type or double-click to edit ${cellActionLabel(m.monthLabel)}, right-click to edit note, or drag corner handle across months`
                    : undefined
              }
            >
              <CellNoteIndicator note={m.note} />
              {isInlineEditing ? (
                <input
                  key={`nb-edit-${rowNum}-${colIdx}`}
                  data-pma-sum-ignore="true"
                  type="text"
                  autoFocus
                  value={inlineEditCell.editValue}
                  onChange={(e) =>
                    setInlineEditCell((prev) => prev ? { ...prev, editValue: e.target.value } : prev)
                  }
                  onMouseDown={() =>
                    setInlineEditCell((prev) =>
                      prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : prev
                    )
                  }
                  onFocus={(e) => {
                    if (inlineEditCell?.selectAllOnOpen) {
                      e.target.select();
                    } else if (inlineEditCell?.caretAtEnd) {
                      const len = e.target.value.length;
                      try { e.target.setSelectionRange(len, len); } catch { }
                    }
                  }}
                  onBlur={() => {
                    if (committedByKeyRef.current) {
                      committedByKeyRef.current = false;
                      return;
                    }
                    commitInlineNbEditAndMove(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "F2") {
                      e.preventDefault();
                      setInlineEditCell((prev) =>
                        prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : prev
                      );
                      return;
                    }
                    const navAction = resolveSpreadsheetKeyAction(e, {
                      quickEntryMode: Boolean(inlineEditCell?.quickEntry),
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
                      setInlineEditCell(null);
                      return;
                    }
                    commitInlineNbEditAndMove(navAction.dir);
                  }}
                  style={{
                    width: "100%",
                    padding: "5px 6px",
                    fontSize: "13px",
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
              ) : isDragTarget ? (
                dragState.previewDisplay || "-"
              ) : (
                m.value || "-"
              )}
              {showHandle && !isInlineEditing && (
                <div
                  data-pma-sum-ignore="true"
                  onMouseDown={(e) => {
                    e.preventDefault();
                    e.stopPropagation();
                    const preview = normalizeNbDragSourceValue(m.value, currencySymbol, thousandsSeparator);
                    const nextDrag = {
                      rowNum,
                      rowLabel,
                      fyId: currentFy.id,
                      startIdx: colIdx,
                      currentIdx: colIdx,
                      sourceValue: m.value,
                      previewDisplay: preview.displayValue,
                      months: monthsArr,
                      currencySymbol,
                      thousandsSeparator,
                    };
                    dragRef.current = nextDrag;
                    setDragState(nextDrag);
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
        {(() => {
          const totDisplay = totalFallback !== null ? (fyRow.total || totalFallback) : fyRow.total;
          const totNum = parseNbAmount(totDisplay, thousandsSeparator);
          const hasTot = !Number.isNaN(totNum);
          return (
            <td
              data-sum-key={hasTot ? `nb_tot:${currentFy.id}:${rowNum}` : undefined}
              data-sum-value={hasTot ? totNum : undefined}
              style={{ padding: "9px 14px", fontWeight: 800, color: totalColor, background: totalBg }}
            >
              {totDisplay}
            </td>
          );
        })()}
      </tr>
    );
  };

  return (
    <div className="pma-page-container" style={{ width: "100%", maxWidth: "100%", margin: "0 auto", padding: "20px 32px 60px", boxSizing: "border-box" }}>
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
              <span>New business to find</span>
              {selectedClient && nbData && (
                <span style={{ fontSize: "12px", background: "#f0fdf4", color: "#166534", padding: "2px 8px", borderRadius: "12px", fontWeight: 700, border: "1px solid #bbf7d0" }}>
                  Target: {fyRow18?.total || `${currencySymbol}0`}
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
            {/* FY Navigator */}
            {nbData?.fyConfigs && (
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
                  {nbData.fyConfigs.map((fy, idx) => (
                    <option key={fy.id} value={idx}>
                      {fy.label}
                    </option>
                  ))}
                </select>

                <button
                  type="button"
                  onClick={() => setSelectedFyIdx((prev) => Math.min(nbData.fyConfigs.length - 1, prev + 1))}
                  disabled={selectedFyIdx >= nbData.fyConfigs.length - 1}
                  style={{
                    background: "#fff",
                    border: "1px solid #cbd5e1",
                    borderRadius: "4px",
                    padding: "5px 8px",
                    cursor: selectedFyIdx >= nbData.fyConfigs.length - 1 ? "not-allowed" : "pointer",
                    fontSize: "12px",
                    color: selectedFyIdx >= nbData.fyConfigs.length - 1 ? "#cbd5e1" : "#1e293b",
                    fontWeight: 700,
                  }}
                  title="Next financial year"
                >
                  ▶
                </button>
              </div>
            )}

            <button
              type="button"
              onClick={() => selectedClient && fetchNBData(selectedClient, true)}
              disabled={loading || saving}
              title="Refresh data"
              style={{
                padding: "7px 14px",
                background: "#f8fafc",
                border: "1px solid #cbd5e1",
                borderRadius: "6px",
                fontSize: "13px",
                fontWeight: 600,
                color: "#334155",
                cursor: loading || saving ? "not-allowed" : "pointer",
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
              }}
            >
              {loading ? (
                <Spinner size={13} color="#0066cc" />
              ) : (
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <polyline points="23 4 23 10 17 10" />
                  <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10" />
                </svg>
              )}
              <span>Refresh</span>
            </button>

            {isAdmin && (
              <button
                type="button"
                onClick={startEditingAllTargets}
                disabled={loading || saving || !nbData || (targetsSetting === "Yes" && activeFyBudgetSetting === "Yes")}
                title={
                  targetsSetting === "Yes" && activeFyBudgetSetting === "Yes"
                    ? (isSysAdmin ? "Targets are derived from Budget!Row 26" : "Targets are derived from the budget")
                    : targetsSetting === "Yes"
                      ? `Edit monthly total ${modeTermLower} targets${isSysAdmin ? " (Row 10)" : ""}`
                      : `Edit monthly new business ${modeTermLower} figures${isSysAdmin ? " (Row 3)" : ""}`
                }
                style={{
                  padding: "7px 14px",
                  background: targetsSetting === "Yes" && activeFyBudgetSetting === "Yes" ? "#94a3b8" : "#0047AB",
                  border: `1px solid ${targetsSetting === "Yes" && activeFyBudgetSetting === "Yes" ? "#94a3b8" : "#0047AB"}`,
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#ffffff",
                  cursor: targetsSetting === "Yes" && activeFyBudgetSetting === "Yes" ? "not-allowed" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  boxShadow: "0 1px 2px rgba(0,0,0,0.1)",
                }}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                  <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z" />
                </svg>
                <span>Edit monthly {targetsSetting === "Yes" ? `total ${modeTermLower} targets` : `${modeTermLower} targets`}</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* ── CLIENT SELECTOR SCREEN (WHEN NO CLIENT SELECTED) ── */}
      {!selectedClient && !managedClient && (
        <EditClientSelector
          clients={allOutgoingsClients}
          onSelectClient={(c) => {
            setNbData(null);
            setError(null);
            setLoading(true);
            setSelectedClient(c);
            onSelectClient?.(c);
          }}
          loading={(allOutgoingsClients || []).length === 0}
          title="Select a client to view and edit new business to find:"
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

      {(selectedClient || managedClient) && (loading || !nbData) && !nbData && !error && (
        <PmaNBToFindSkeleton />
      )}

      {selectedClient && nbData && currentFy && (
        <>
          {/* ── TOP CONFIGURATION CARDS (CELLS A9, A12 & A21) ── */}
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(300px, 1fr))",
              gap: "16px",
              marginBottom: "20px",
            }}
          >
            {/* Card 1: Target Settings (Cell A9: Use targets?, Cell A12: Use budget?) */}
            <div
              style={{
                background: "#ffffff",
                border: "1px solid #cbd5e1",
                borderRadius: "8px",
                padding: "14px 18px",
                boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
              }}
            >
              <div>
                {/* Question 1: Use targets to determine NB to find amounts? */}
                <div>
                  {isSysAdmin && (
                    <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                      Options Cell A9
                    </div>
                  )}
                  <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b", marginTop: isSysAdmin ? "4px" : 0 }}>
                    Use targets to determine NB to find amounts?
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "4px" }}>
                    {targetsSetting === "Yes"
                      ? "Target-driven forecasting mode is enabled."
                      : `Manual monthly ${modeTermLower} inputs entered directly${isSysAdmin ? " in Row 3" : ""}.`}
                  </div>
                </div>

                <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                  {isAdmin ? (
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      <div style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                        <button
                          type="button"
                          disabled={saving || loading}
                          onClick={() => {
                            setTargetsSetting("Yes");
                            handleSaveSettings("Yes", undefined, undefined, "targets");
                          }}
                          style={{
                            padding: "4px 14px",
                            fontSize: "12px",
                            fontWeight: 700,
                            borderRadius: "4px",
                            border: "none",
                            cursor: saving || loading ? "not-allowed" : "pointer",
                            opacity: (saving || loading) && targetsSetting !== "Yes" ? 0.6 : 1,
                            background: targetsSetting === "Yes" ? "#16a34a" : "transparent",
                            color: targetsSetting === "Yes" ? "#ffffff" : "#475569",
                            boxShadow: targetsSetting === "Yes" ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          {savingAction === "targets" && targetsSetting === "Yes" && <Spinner size={12} color="#ffffff" />}
                          <span>Yes</span>
                        </button>
                        <button
                          type="button"
                          disabled={saving || loading}
                          onClick={() => {
                            setTargetsSetting("No");
                            handleSaveSettings("No", undefined, undefined, "targets");
                          }}
                          style={{
                            padding: "4px 14px",
                            fontSize: "12px",
                            fontWeight: 700,
                            borderRadius: "4px",
                            border: "none",
                            cursor: saving || loading ? "not-allowed" : "pointer",
                            opacity: (saving || loading) && targetsSetting !== "No" ? 0.6 : 1,
                            background: targetsSetting === "No" ? "#dc2626" : "transparent",
                            color: targetsSetting === "No" ? "#ffffff" : "#475569",
                            boxShadow: targetsSetting === "No" ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "5px",
                          }}
                        >
                          {savingAction === "targets" && targetsSetting === "No" && <Spinner size={12} color="#ffffff" />}
                          <span>No</span>
                        </button>
                      </div>

                      {savingAction === "targets" ? (
                        <div
                          style={{
                            display: "inline-flex",
                            alignItems: "center",
                            gap: "6px",
                            fontSize: "12px",
                            color: "#1d4ed8",
                            fontWeight: 600,
                            background: "#eff6ff",
                            border: "1px solid #bfdbfe",
                            padding: "3px 8px",
                            borderRadius: "4px",
                          }}
                        >
                          <Spinner size={12} color="#1d4ed8" />
                          <span>Updating data...</span>
                        </div>
                      ) : (
                        <span style={{ fontSize: "11px", color: "#64748b" }}>
                          {targetsSetting === "Yes" ? "✓ Targets active" : `Manual ${modeTermLower} inputs`}
                        </span>
                      )}
                    </div>
                  ) : (
                    <span
                      style={{
                        padding: "4px 12px",
                        borderRadius: "6px",
                        fontSize: "13px",
                        fontWeight: 700,
                        background: targetsSetting === "Yes" ? "#dcfce7" : "#fee2e2",
                        color: targetsSetting === "Yes" ? "#166534" : "#991b1b",
                      }}
                    >
                      {targetsSetting}
                    </span>
                  )}
                </div>

                {/* Question 2: If "Yes" is selected here, the "Use budget to determine targets?" question appears */}
                {targetsSetting === "Yes" && (
                  <div style={{ marginTop: "14px", paddingTop: "14px", borderTop: "1px dashed #cbd5e1" }}>
                    {isSysAdmin && (
                      <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                        Options Cell A12
                      </div>
                    )}
                    <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b", marginTop: isSysAdmin ? "4px" : 0 }}>
                      Use budget to determine targets ({currentFy.label})?
                    </div>
                    <div style={{ fontSize: "12px", color: "#64748b", marginTop: "4px" }}>
                      {activeFyBudgetSetting === "Yes"
                        ? `Targets dynamically populated from Budget${isSysAdmin ? " tab (Row 26)" : ""}. Shared with Budget and management report targets.`
                        : `Manual total ${modeTermLower} targets entered${isSysAdmin ? " in Row 10" : ""}. Shared with Budget and management report targets.`}
                    </div>

                    <div style={{ marginTop: "10px", display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                      {isAdmin ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
                          <div style={{ display: "inline-flex", background: "#f1f5f9", padding: "3px", borderRadius: "6px", border: "1px solid #cbd5e1" }}>
                            <button
                              type="button"
                              disabled={saving || loading}
                              onClick={() => {
                                handleSaveSettings(undefined, "Yes", undefined, "budget");
                              }}
                              style={{
                                padding: "4px 14px",
                                fontSize: "12px",
                                fontWeight: 700,
                                borderRadius: "4px",
                                border: "none",
                                cursor: saving || loading ? "not-allowed" : "pointer",
                                opacity: (saving || loading) && activeFyBudgetSetting !== "Yes" ? 0.6 : 1,
                                background: activeFyBudgetSetting === "Yes" ? "#16a34a" : "transparent",
                                color: activeFyBudgetSetting === "Yes" ? "#ffffff" : "#475569",
                                boxShadow: activeFyBudgetSetting === "Yes" ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "5px",
                              }}
                            >
                              {savingAction === "budget" && activeFyBudgetSetting === "Yes" && <Spinner size={12} color="#ffffff" />}
                              <span>Yes</span>
                            </button>
                            <button
                              type="button"
                              disabled={saving || loading}
                              onClick={() => {
                                handleSaveSettings(undefined, "No", undefined, "budget");
                              }}
                              style={{
                                padding: "4px 14px",
                                fontSize: "12px",
                                fontWeight: 700,
                                borderRadius: "4px",
                                border: "none",
                                cursor: saving || loading ? "not-allowed" : "pointer",
                                opacity: (saving || loading) && activeFyBudgetSetting !== "No" ? 0.6 : 1,
                                background: activeFyBudgetSetting === "No" ? "#dc2626" : "transparent",
                                color: activeFyBudgetSetting === "No" ? "#ffffff" : "#475569",
                                boxShadow: activeFyBudgetSetting === "No" ? "0 1px 2px rgba(0,0,0,0.1)" : "none",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "5px",
                              }}
                            >
                              {savingAction === "budget" && activeFyBudgetSetting === "No" && <Spinner size={12} color="#ffffff" />}
                              <span>No</span>
                            </button>
                          </div>

                          {savingAction === "budget" ? (
                            <div
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                gap: "6px",
                                fontSize: "12px",
                                color: "#1d4ed8",
                                fontWeight: 600,
                                background: "#eff6ff",
                                border: "1px solid #bfdbfe",
                                padding: "3px 8px",
                                borderRadius: "4px",
                              }}
                            >
                              <Spinner size={12} color="#1d4ed8" />
                              <span>Updating data...</span>
                            </div>
                          ) : (
                            <span style={{ fontSize: "11px", color: "#64748b" }}>
                              {activeFyBudgetSetting === "Yes" ? "✓ Budget active" : `Manual ${modeTermLower} targets`}
                            </span>
                          )}
                        </div>
                      ) : (
                        <span
                          style={{
                            padding: "4px 12px",
                            borderRadius: "6px",
                            fontSize: "13px",
                            fontWeight: 700,
                            background: activeFyBudgetSetting === "Yes" ? "#dcfce7" : "#fee2e2",
                            color: activeFyBudgetSetting === "Yes" ? "#166534" : "#991b1b",
                          }}
                        >
                          {activeFyBudgetSetting}
                        </span>
                      )}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {/* Card 2: Cell A21 - Direct costs percentage (Only present if in Revenue mode) */}
            {isRevenueMode && (
              <div
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  borderRadius: "8px",
                  padding: "14px 18px",
                  boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                  display: "flex",
                  flexDirection: "column",
                  justifyContent: "space-between",
                }}
              >
                <div>
                  {isSysAdmin && (
                    <div style={{ fontSize: "11px", fontWeight: 700, color: "#64748b", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                      Options Cell A21
                    </div>
                  )}
                  <div style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b", marginTop: isSysAdmin ? "4px" : 0 }}>
                    NB {dcTerm} as a percentage?
                  </div>
                  <div style={{ fontSize: "12px", color: "#64748b", marginTop: "4px" }}>
                    When 0%, no {dcTerm} are deducted. Set a custom % to apply {dcTerm.replace(/s$/, "")} allocations.
                  </div>
                </div>

                <div style={{ marginTop: "12px", display: "flex", alignItems: "center", gap: "10px" }}>
                  {isAdmin ? (
                    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                      <input
                        type="text"
                        value={directCostsPct}
                        onChange={(e) => setDirectCostsPct(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            handleSaveSettings(undefined, undefined, directCostsPct, "pct");
                          }
                        }}
                        style={{
                          width: "60px",
                          padding: "4px 8px",
                          fontSize: "13px",
                          fontWeight: 700,
                          borderRadius: "4px",
                          border: "1px solid #cbd5e1",
                          textAlign: "center",
                          outline: "none",
                        }}
                      />
                      <button
                        type="button"
                        onClick={() => handleSaveSettings(undefined, undefined, directCostsPct, "pct")}
                        disabled={saving || loading}
                        style={{
                          padding: "4px 10px",
                          fontSize: "12px",
                          fontWeight: 600,
                          background: "#0047AB",
                          color: "#fff",
                          border: "none",
                          borderRadius: "4px",
                          cursor: saving || loading ? "not-allowed" : "pointer",
                          opacity: saving || loading ? 0.7 : 1,
                          display: "inline-flex",
                          alignItems: "center",
                          gap: "5px",
                        }}
                      >
                        {savingAction === "pct" && <Spinner size={12} color="#ffffff" />}
                        <span>Save</span>
                      </button>
                      <div style={{ display: "flex", gap: "4px" }}>
                        {["0%", "10%", "15%", "20%"].map((pct) => (
                          <button
                            key={pct}
                            type="button"
                            disabled={saving || loading}
                            onClick={() => {
                              setDirectCostsPct(pct);
                              handleSaveSettings(undefined, undefined, pct, "pct");
                            }}
                            style={{
                              padding: "3px 6px",
                              fontSize: "11px",
                              borderRadius: "4px",
                              border: "1px solid #e2e8f0",
                              background: directCostsPct === pct ? "#eff6ff" : "#ffffff",
                              color: directCostsPct === pct ? "#0047AB" : "#64748b",
                              cursor: saving || loading ? "not-allowed" : "pointer",
                              fontWeight: directCostsPct === pct ? 700 : 500,
                              opacity: saving || loading ? 0.6 : 1,
                            }}
                          >
                            {pct}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <span style={{ fontSize: "14px", fontWeight: 700, color: "#1e293b" }}>{directCostsPct}</span>
                  )}
                </div>
              </div>
            )}

            {/* Card 3: Summary Highlights */}
            <div
              style={{
                background: "#f0fdf4",
                border: "1px solid #bbf7d0",
                borderRadius: "8px",
                padding: "14px 18px",
                boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
                display: "flex",
                flexDirection: "column",
                justifyContent: "space-between",
              }}
            >
              <div>
                <div style={{ fontSize: "11px", fontWeight: 700, color: "#166534", textTransform: "uppercase", letterSpacing: "0.5px" }}>
                  {currentFy.label} Annual Forecast Summary
                </div>
                <div style={{ marginTop: "6px", display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                  <span style={{ fontSize: "12px", color: "#166534", fontWeight: 600 }}>Total NB to find {modeTermLower} to use:</span>
                  <span style={{ fontSize: "18px", fontWeight: 800, color: "#15803d" }}>{fyRow18?.total || `${currencySymbol}0`}</span>
                </div>
                {isRevenueMode && (
                  <div style={{ marginTop: "4px", display: "flex", justifyContent: "space-between", alignItems: "baseline" }}>
                    <span style={{ fontSize: "12px", color: "#475569" }}>NB {dcTerm} to use:</span>
                    <span style={{ fontSize: "13px", fontWeight: 700, color: "#dc2626" }}>{fyRow23?.total || `${currencySymbol}0`}</span>
                  </div>
                )}
              </div>
              <div style={{ fontSize: "11px", color: "#15803d", fontStyle: "italic", marginTop: "8px" }}>
                Active months contributing: {(fyRow25?.months || []).filter((m) => m.value === "Yes").length} of 12
              </div>
            </div>
          </div>

          {/* ── MAIN BREAKDOWN TABLE ── */}
          <div
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
              overflow: "hidden",
              position: "relative",
              opacity: saving ? 0.75 : 1,
              pointerEvents: saving ? "none" : "auto",
              transition: "opacity 0.2s ease",
            }}
          >
            <div style={{ overflowX: "auto" }}>
              <table
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{ width: "100%", borderCollapse: "collapse", fontSize: "12px", textAlign: "right" }}
              >
                <thead>
                  <tr style={{ background: "#f1f5f9", borderBottom: "1px solid #cbd5e1" }}>
                    <th style={{ padding: "10px 14px", textAlign: "left", fontWeight: 700, color: "#475569", minWidth: "250px" }}>
                      Metric / Calculation Step
                    </th>
                    {currentFy.monthCols.map((m, idx) => (
                      <th key={getNbMonthKey(m, idx)} style={{ padding: "10px 10px", fontWeight: 700, color: "#475569", minWidth: "75px" }}>
                        {m.label}
                      </th>
                    ))}
                    <th style={{ padding: "10px 14px", fontWeight: 800, color: "#0047AB", background: "#f0f7ff", minWidth: "95px" }}>
                      {currentFy.label} Total
                    </th>
                  </tr>
                </thead>
                <tbody>
                  {/* Row 3: New Business to Find Income/Revenue (Visible & Editable when "Use targets?" is "No") */}
                  {targetsSetting === "No" && fyRow3 && renderEditableAmountRow({
                    rowNum: 3,
                    fyRow: fyRow3,
                    rowLabel: fyRow3.label,
                    modalTitle: `New business to find ${modeTermLower} target`,
                    cellActionLabel: (lbl) => `${lbl} target & note`,
                    totalColor: "#0047AB",
                    totalBg: "#f0f7ff",
                  })}

                  {/* Row 10: Total Income/Revenue Target (Visible & Editable when "Use targets?" is "Yes" and "Use budget?" is "No") */}
                  {targetsSetting === "Yes" && activeFyBudgetSetting === "No" && fyRow10 && renderEditableAmountRow({
                    rowNum: 10,
                    fyRow: fyRow10,
                    rowLabel: fyRow10.label,
                    modalTitle: `Total ${modeTermLower} target`,
                    cellActionLabel: (lbl) => `${lbl} total ${modeTermLower} target & note`,
                    totalColor: "#0047AB",
                    totalBg: "#f0f7ff",
                    rowTextColor: "#475569",
                  })}

                  {/* Row 12: Budget Targets (Visible when "Use targets?" is "Yes" and "Use budget?" is "Yes") */}
                  {targetsSetting === "Yes" && activeFyBudgetSetting === "Yes" && fyRow12 && (
                    <tr style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0", color: "#64748b" }}>
                      <td style={{ padding: "9px 14px", textAlign: "left", fontWeight: 600 }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                          <span>Budget {modeTermLower} target</span>
                          {isSysAdmin && (
                            <span style={{ fontSize: "10px", background: "#f1f5f9", color: "#64748b", padding: "1px 5px", borderRadius: "4px", fontWeight: 600 }}>
                              Budget!Row 26
                            </span>
                          )}
                        </div>
                      </td>
                      {fyRow12.months.map((m, idx) => {
                        const mk = getNbMonthKey(m, idx);
                        const num = parseNbAmount(m.value, thousandsSeparator);
                        return (
                          <td
                            key={mk}
                            data-sum-key={!Number.isNaN(num) ? `nb:${currentFy.id}:12:${mk}` : undefined}
                            data-sum-value={!Number.isNaN(num) ? num : undefined}
                            style={{ padding: "9px 10px", color: "#334155", fontWeight: 500 }}
                          >
                            {m.value || "-"}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={!Number.isNaN(parseNbAmount(fyRow12.total, thousandsSeparator)) ? `nb_tot:${currentFy.id}:12` : undefined}
                        data-sum-value={!Number.isNaN(parseNbAmount(fyRow12.total, thousandsSeparator)) ? parseNbAmount(fyRow12.total, thousandsSeparator) : undefined}
                        style={{ padding: "9px 14px", fontWeight: 700, color: "#334155", background: "#f8fafc" }}
                      >
                        {fyRow12.total}
                      </td>
                    </tr>
                  )}

                  {/* Row 14: NB to find figure based on target (Visible when "Use targets?" is "Yes") */}
                  {targetsSetting === "Yes" && fyRow14 && (
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0", color: "#475569" }}>
                      <td style={{ padding: "9px 14px", textAlign: "left", fontWeight: 600 }}>
                        <span>{fyRow14.label}</span>
                      </td>
                      {fyRow14.months.map((m, idx) => {
                        const mk = getNbMonthKey(m, idx);
                        const num = parseNbAmount(m.value, thousandsSeparator);
                        return (
                          <td
                            key={mk}
                            data-sum-key={!Number.isNaN(num) ? `nb:${currentFy.id}:14:${mk}` : undefined}
                            data-sum-value={!Number.isNaN(num) ? num : undefined}
                            style={{ padding: "9px 10px", color: "#334155", fontWeight: 500 }}
                          >
                            {m.value || "-"}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={!Number.isNaN(parseNbAmount(fyRow14.total, thousandsSeparator)) ? `nb_tot:${currentFy.id}:14` : undefined}
                        data-sum-value={!Number.isNaN(parseNbAmount(fyRow14.total, thousandsSeparator)) ? parseNbAmount(fyRow14.total, thousandsSeparator) : undefined}
                        style={{ padding: "9px 14px", fontWeight: 700, color: "#334155", background: "#f1f5f9" }}
                      >
                        {fyRow14.total}
                      </td>
                    </tr>
                  )}

                  {/* Row 5: NB to find direct/pass-through costs (Visible & Editable in all modes ONLY IF in Revenue mode) */}
                  {isRevenueMode && fyRow5 && renderEditableAmountRow({
                    rowNum: 5,
                    fyRow: fyRow5,
                    rowLabel: `NB to find ${dcTerm}`,
                    modalTitle: `NB to find ${dcTerm}`,
                    cellActionLabel: (lbl) => `${lbl} ${dcTerm} & note`,
                    totalColor: "#dc2626",
                    totalBg: "#fef2f2",
                    totalFallback: `${currencySymbol}0`,
                  })}

                  {/* ── GAP ROW: Distinct visual separator between editable inputs and calculation outputs ── */}
                  <tr style={{ background: "#f8fafc", borderTop: "2px dashed #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>
                    <td
                      colSpan={currentFy.monthCols.length + 2}
                      style={{
                        padding: "8px 14px",
                        textAlign: "left",
                        fontSize: "11px",
                        fontWeight: 700,
                        color: "#64748b",
                        textTransform: "uppercase",
                        letterSpacing: "0.5px",
                        background: "#f8fafc",
                      }}
                    >
                      ↓ Figures to use in calculations (Non-editable calculated outputs)
                    </td>
                  </tr>

                  {/* Row 18: NB to find figure to use (HERO ROW - Present in all modes) */}
                  {fyRow18 && (
                    <tr style={{ background: "#f0fdf4", borderTop: "2px solid #bbf7d0", borderBottom: "2px solid #bbf7d0" }}>
                      <td style={{ padding: "10px 14px", textAlign: "left", fontWeight: 700, color: "#166534" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                          <span style={{ display: "inline-block", width: "8px", height: "8px", borderRadius: "50%", background: "#16a34a" }} />
                          <span>{fyRow18.label}</span>
                        </div>
                      </td>
                      {fyRow18.months.map((m, idx) => {
                        const mk = getNbMonthKey(m, idx);
                        const disp = m.value || `${currencySymbol}0`;
                        const num = parseNbAmount(disp, thousandsSeparator);
                        return (
                          <td
                            key={mk}
                            data-sum-key={!Number.isNaN(num) ? `nb:${currentFy.id}:18:${mk}` : undefined}
                            data-sum-value={!Number.isNaN(num) ? num : undefined}
                            style={{ padding: "10px 10px", fontWeight: 700, color: "#15803d", fontSize: "13px" }}
                          >
                            {disp}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={!Number.isNaN(parseNbAmount(fyRow18.total || `${currencySymbol}0`, thousandsSeparator)) ? `nb_tot:${currentFy.id}:18` : undefined}
                        data-sum-value={!Number.isNaN(parseNbAmount(fyRow18.total || `${currencySymbol}0`, thousandsSeparator)) ? parseNbAmount(fyRow18.total || `${currencySymbol}0`, thousandsSeparator) : undefined}
                        style={{ padding: "10px 14px", fontWeight: 800, color: "#166534", background: "#dcfce7", fontSize: "14px" }}
                      >
                        {fyRow18.total}
                      </td>
                    </tr>
                  )}

                  {/* Row 23: NB to find direct costs to use (Present only in Revenue mode) */}
                  {isRevenueMode && fyRow23 && (
                    <tr style={{ background: "#fef2f2", borderBottom: "1px solid #fecaca", color: "#991b1b" }}>
                      <td style={{ padding: "8px 14px", textAlign: "left", fontWeight: 600 }}>
                        {fyRow23.label}
                      </td>
                      {fyRow23.months.map((m, idx) => {
                        const mk = getNbMonthKey(m, idx);
                        const disp = m.value || `${currencySymbol}0`;
                        const num = parseNbAmount(disp, thousandsSeparator);
                        return (
                          <td
                            key={mk}
                            data-sum-key={!Number.isNaN(num) ? `nb:${currentFy.id}:23:${mk}` : undefined}
                            data-sum-value={!Number.isNaN(num) ? num : undefined}
                            style={{ padding: "8px 10px", fontWeight: 600 }}
                          >
                            {disp}
                          </td>
                        );
                      })}
                      <td
                        data-sum-key={!Number.isNaN(parseNbAmount(fyRow23.total || `${currencySymbol}0`, thousandsSeparator)) ? `nb_tot:${currentFy.id}:23` : undefined}
                        data-sum-value={!Number.isNaN(parseNbAmount(fyRow23.total || `${currencySymbol}0`, thousandsSeparator)) ? parseNbAmount(fyRow23.total || `${currencySymbol}0`, thousandsSeparator) : undefined}
                        style={{ padding: "8px 14px", fontWeight: 700, color: "#991b1b", background: "#fee2e2" }}
                      >
                        {fyRow23.total}
                      </td>
                    </tr>
                  )}

                  {/* Row 25: "Use NB to find?" Yes/No dropdown underneath each month */}
                  {fyRow25 && (
                    <tr style={{ background: "#ffffff", borderTop: "2px solid #cbd5e1" }}>
                      <td style={{ padding: "10px 14px", textAlign: "left", fontWeight: 700, color: "#1e293b" }}>
                        <div style={{ display: "flex", flexDirection: "column" }}>
                          <span>{fyRow25.label}</span>
                          <span style={{ fontSize: "11px", color: "#64748b", fontWeight: 400 }}>
                            Toggle Yes/No per month to include/exclude
                          </span>
                        </div>
                      </td>
                      {fyRow25.months.map((m, idx) => (
                        <td key={getNbMonthKey(m, idx)} style={{ position: "relative", padding: "8px 10px", textAlign: "center" }}>
                          <CellNoteIndicator note={m.note} />
                          {isAdmin ? (
                            <button
                              type="button"
                              onClick={() => handleToggleMonthActive(getNbMonthKey(m, idx), m.value, m.colLetter || "")}
                              disabled={saving || loading}
                              style={{
                                padding: "4px 8px",
                                borderRadius: "4px",
                                fontSize: "11px",
                                fontWeight: 700,
                                border: "1px solid",
                                borderColor: m.value === "Yes" ? "#86efac" : "#fca5a5",
                                background: m.value === "Yes" ? "#dcfce7" : "#fee2e2",
                                color: m.value === "Yes" ? "#166534" : "#991b1b",
                                cursor: saving || loading ? "not-allowed" : "pointer",
                                opacity: saving || loading ? 0.7 : 1,
                                width: "50px",
                                transition: "all 0.1s",
                              }}
                              title={`Click to set ${m.monthLabel} to ${m.value === "Yes" ? "No" : "Yes"}`}
                            >
                              {m.value}
                            </button>
                          ) : (
                            <span
                              style={{
                                display: "inline-block",
                                padding: "3px 8px",
                                borderRadius: "4px",
                                fontSize: "11px",
                                fontWeight: 700,
                                background: m.value === "Yes" ? "#dcfce7" : "#fee2e2",
                                color: m.value === "Yes" ? "#166534" : "#991b1b",
                              }}
                            >
                              {m.value}
                            </span>
                          )}
                        </td>
                      ))}
                      <td style={{ padding: "10px 14px", textAlign: "center", color: "#64748b", fontSize: "11px" }}>
                        {isSysAdmin ? "Row 25" : ""}
                      </td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </>
      )}

      {/* ── MODAL: EDIT ALL MONTHLY TARGETS (ROW 3) ── */}
      {editingTargets && currentFy && (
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
            zIndex: 9999,
            padding: "16px",
          }}
        >
          <div
            style={{
              background: "#ffffff",
              padding: "24px",
              borderRadius: "8px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.2)",
              width: "100%",
              maxWidth: "680px",
              maxHeight: "90vh",
              overflowY: "auto",
            }}
          >
            <h3 style={{ margin: "0 0 8px", fontSize: "18px", fontWeight: 700, color: "#1e293b" }}>
              Edit monthly targets ({currentFy.label})
            </h3>
            <p style={{ margin: "0 0 16px", fontSize: "13px", color: "#64748b" }}>
              Input monthly {modeTermLower} targets{isSysAdmin ? ` (writes directly to NBtoFind!Row ${editingTargetsRow})` : ""}.
            </p>

            <div
              style={{
                display: "grid",
                gridTemplateColumns: "repeat(auto-fit, minmax(130px, 1fr))",
                gap: "12px",
                marginBottom: "20px",
              }}
            >
              {currentFy.monthCols.map((m, idx) => {
                const mk = getNbMonthKey(m, idx);
                return (
                  <div key={mk}>
                    <label style={{ display: "block", fontSize: "11px", fontWeight: 700, color: "#475569", marginBottom: "4px" }}>
                      {m.label}{isSysAdmin && m.colLetter ? ` (${m.colLetter}${editingTargetsRow})` : ""}
                    </label>
                    <input
                      type="text"
                      value={targetInputs[mk] ?? ""}
                      onChange={(e) => {
                        const val = e.target.value;
                        setTargetInputs((prev) => ({ ...prev, [mk]: val }));
                      }}
                      placeholder={`${currencySymbol}0`}
                      style={{
                        width: "100%",
                        padding: "6px 8px",
                        fontSize: "13px",
                        borderRadius: "4px",
                        border: "1px solid #cbd5e1",
                        outline: "none",
                        boxSizing: "border-box",
                      }}
                    />
                  </div>
                );
              })}
            </div>

            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                onClick={() => setEditingTargets(false)}
                style={{
                  padding: "8px 14px",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "6px",
                  fontSize: "13px",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveAllTargets}
                disabled={saving}
                style={{
                  padding: "8px 18px",
                  background: "#0047AB",
                  color: "#fff",
                  border: "none",
                  borderRadius: "6px",
                  fontSize: "13px",
                  fontWeight: 700,
                  cursor: saving ? "default" : "pointer",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                }}
              >
                {saving ? <><Spinner size={12} color="#fff" /> Saving...</> : "Save all targets"}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ── MODAL: EDIT SINGLE CELL (Row 3, Row 5, or Row 10) ── */}
      {editingSingleCell && (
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
            zIndex: 9999,
          }}
        >
          <div
            style={{
              background: "#ffffff",
              padding: "20px 24px",
              borderRadius: "8px",
              boxShadow: "0 10px 25px rgba(0,0,0,0.2)",
              width: "100%",
              maxWidth: "360px",
            }}
          >
            <h3 style={{ margin: "0 0 10px", fontSize: "16px", fontWeight: 700, color: "#1e293b" }}>
              Edit {editingSingleCell.title}
            </h3>
            <p style={{ margin: "0 0 14px", fontSize: "12px", color: "#64748b" }}>
              Month: <strong>{editingSingleCell.label}</strong>{isSysAdmin ? ` (Row ${editingSingleCell.rowNum}, Col ${editingSingleCell.colLetter})` : ""}
            </p>
            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                {editingSingleCell.rowNum === 5 ? `${dcTermCap} amount` : `${modeTerm} target amount`} ({currencySymbol})
              </label>
              <input
                type="text"
                value={singleCellValue}
                onChange={(e) => setSingleCellValue(e.target.value)}
                autoFocus
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey) handleSaveSingleCell();
                }}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "14px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                }}
              />
            </div>
            <div style={{ marginBottom: "16px" }}>
              <label style={{ display: "block", fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "4px" }}>
                {isSysAdmin ? "Cell note" : "Note"}
              </label>
              <textarea
                value={singleCellNoteValue}
                onChange={(e) => setSingleCellNoteValue(e.target.value)}
                placeholder="Add note..."
                rows={3}
                style={{
                  width: "100%",
                  padding: "8px 10px",
                  fontSize: "13px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  outline: "none",
                  boxSizing: "border-box",
                  fontFamily: "inherit",
                  resize: "vertical",
                }}
              />
            </div>
            <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
              <button
                type="button"
                onClick={() => setEditingSingleCell(null)}
                style={{
                  padding: "6px 12px",
                  background: "#f1f5f9",
                  border: "1px solid #cbd5e1",
                  borderRadius: "4px",
                  fontSize: "12px",
                  cursor: "pointer",
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                onClick={handleSaveSingleCell}
                disabled={saving}
                style={{
                  padding: "6px 14px",
                  background: "#0047AB",
                  color: "#fff",
                  border: "none",
                  borderRadius: "4px",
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

      {/* ── MODAL: SET FOR YEAR (Option 1) ── */}
      {setYearModal.isOpen && currentFy && (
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
          onClick={() => !saving && setSetYearModal((prev) => ({ ...prev, isOpen: false }))}
        >
          <div
            style={{
              background: "#ffffff",
              borderRadius: "10px",
              boxShadow: "0 20px 25px -5px rgba(0, 0, 0, 0.2)",
              width: "100%",
              maxWidth: "480px",
              overflow: "hidden",
              border: "1px solid #cbd5e1",
            }}
            onClick={(e) => e.stopPropagation()}
          >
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
                Set {setYearModal.rowLabel.toLowerCase()} for {currentFy.label}
              </h3>
              <button
                type="button"
                onClick={() => setSetYearModal((prev) => ({ ...prev, isOpen: false }))}
                disabled={saving}
                style={{
                  background: "none",
                  border: "none",
                  color: "#ffffff",
                  fontSize: "18px",
                  cursor: saving ? "not-allowed" : "pointer",
                }}
              >
                ✕
              </button>
            </div>

            <div style={{ padding: "20px" }}>
              <p style={{ margin: "0 0 14px 0", fontSize: "13px", color: "#475569" }}>
                Apply a single amount across months in <strong>{currentFy.label}</strong>
                {isSysAdmin ? ` (Row ${setYearModal.rowNum})` : ""}.
              </p>

              {/* Input mode toggle */}
              <div
                style={{
                  display: "grid",
                  gridTemplateColumns: "1fr 1fr",
                  gap: "6px",
                  background: "#f1f5f9",
                  padding: "4px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  marginBottom: "16px",
                }}
              >
                {[
                  { id: "monthly", label: "Monthly amount" },
                  { id: "annual", label: "Annual total (split evenly)" },
                ].map((opt) => {
                  const active = setYearModal.mode === opt.id;
                  return (
                    <button
                      key={opt.id}
                      type="button"
                      disabled={saving}
                      onClick={() => setSetYearModal((prev) => ({ ...prev, mode: opt.id }))}
                      style={{
                        padding: "7px 10px",
                        fontSize: "12px",
                        fontWeight: 700,
                        borderRadius: "4px",
                        border: "none",
                        cursor: saving ? "not-allowed" : "pointer",
                        background: active ? "#ffffff" : "transparent",
                        color: active ? "#0047AB" : "#475569",
                        boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                      }}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {/* Amount input */}
              <label
                style={{
                  display: "block",
                  fontSize: "13px",
                  fontWeight: 600,
                  color: "#1e293b",
                  marginBottom: "6px",
                }}
              >
                {setYearModal.mode === "monthly"
                  ? `Monthly amount (${currencySymbol})`
                  : `Annual total (${currencySymbol})`}
              </label>
              <input
                type="text"
                autoFocus
                placeholder={setYearModal.mode === "monthly" ? "e.g. 10,000" : "e.g. 120,000"}
                value={setYearModal.amount}
                onChange={(e) => setSetYearModal((prev) => ({ ...prev, amount: e.target.value }))}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && setYearPlan.valid && !saving) {
                    e.preventDefault();
                    handleApplySetForYear();
                  }
                }}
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

              {/* Scope selector */}
              <div style={{ marginBottom: "14px" }}>
                <div style={{ fontSize: "12px", fontWeight: 600, color: "#334155", marginBottom: "6px" }}>
                  Apply to
                </div>
                <div
                  style={{
                    display: "grid",
                    gridTemplateColumns: "1fr 1fr",
                    gap: "6px",
                    background: "#f1f5f9",
                    padding: "4px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                  }}
                >
                  {[
                    { id: "all", label: `All ${setYearPlan.totalMonthsCount || 12} months` },
                    {
                      id: "active_only",
                      label: `Active months only (${setYearPlan.activeCount} of ${setYearPlan.totalMonthsCount || 12})`,
                    },
                  ].map((opt) => {
                    const active = setYearModal.scope === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={saving}
                        onClick={() => setSetYearModal((prev) => ({ ...prev, scope: opt.id }))}
                        style={{
                          padding: "6px 8px",
                          fontSize: "12px",
                          fontWeight: 600,
                          borderRadius: "4px",
                          border: "none",
                          cursor: saving ? "not-allowed" : "pointer",
                          background: active ? "#ffffff" : "transparent",
                          color: active ? "#0047AB" : "#475569",
                          boxShadow: active ? "0 1px 2px rgba(0,0,0,0.08)" : "none",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
                {setYearModal.scope === "active_only" && (
                  <div style={{ fontSize: "11px", color: "#64748b", marginTop: "5px" }}>
                    Updates only months where &ldquo;Use NB to find?&rdquo; is set to Yes.
                  </div>
                )}
              </div>

              {/* Validation feedback */}
              {setYearPlan.error && (
                <div
                  style={{
                    background: "#fef2f2",
                    border: "1px solid #fecaca",
                    color: "#b91c1c",
                    padding: "8px 10px",
                    borderRadius: "6px",
                    fontSize: "12px",
                    marginBottom: "14px",
                  }}
                >
                  {setYearPlan.error}
                </div>
              )}

              {/* Live preview */}
              {setYearPlan.valid && (
                <div
                  style={{
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "12px",
                    marginBottom: "18px",
                  }}
                >
                  <div style={{ fontSize: "12px", color: "#64748b", marginBottom: "4px" }}>
                    Preview
                  </div>
                  {setYearModal.mode === "monthly" ? (
                    <>
                      <div style={{ fontSize: "16px", fontWeight: 700, color: "#0047AB" }}>
                        {setYearPlan.displayValue} / month across {setYearPlan.targetCount}{" "}
                        {setYearPlan.targetCount === 1 ? "month" : "months"}
                      </div>
                      <div style={{ fontSize: "12px", color: "#475569", marginTop: "4px" }}>
                        Total across applied months: <strong>{setYearPlan.appliedTotalFormatted}</strong>
                      </div>
                    </>
                  ) : (
                    <>
                      <div style={{ fontSize: "16px", fontWeight: 700, color: "#0047AB" }}>
                        {setYearPlan.displayValue} / month ({setYearPlan.targetCount}{" "}
                        {setYearPlan.targetCount === 1 ? "month" : "months"})
                      </div>
                      {setYearPlan.isRoundedDiff && (
                        <div style={{ fontSize: "12px", color: "#475569", marginTop: "4px" }}>
                          Rounded total: <strong>{setYearPlan.appliedTotalFormatted}</strong>
                        </div>
                      )}
                    </>
                  )}
                </div>
              )}

              {/* Action buttons */}
              <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px" }}>
                <button
                  type="button"
                  onClick={() => setSetYearModal((prev) => ({ ...prev, isOpen: false }))}
                  disabled={saving}
                  style={{
                    padding: "8px 16px",
                    borderRadius: "6px",
                    border: "1px solid #cbd5e1",
                    background: "#ffffff",
                    color: "#475569",
                    fontSize: "13px",
                    fontWeight: 600,
                    cursor: saving ? "not-allowed" : "pointer",
                  }}
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={saving || !setYearPlan.valid}
                  onClick={handleApplySetForYear}
                  style={{
                    padding: "8px 18px",
                    borderRadius: "6px",
                    border: "none",
                    background: saving || !setYearPlan.valid ? "#94a3b8" : "#0047AB",
                    color: "#ffffff",
                    fontSize: "13px",
                    fontWeight: 700,
                    cursor: saving || !setYearPlan.valid ? "not-allowed" : "pointer",
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "6px",
                  }}
                >
                  {saving ? (
                    <>
                      <Spinner size={12} color="#ffffff" />
                      <span>Saving...</span>
                    </>
                  ) : (
                    <span>
                      Apply to {setYearPlan.targetCount} {setYearPlan.targetCount === 1 ? "month" : "months"}
                    </span>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      <FormulaOverrideConfirmModal
        isOpen={Boolean(formulaOverridePrompt)}
        conflicts={formulaOverridePrompt?.conflicts || []}
        message={formulaOverridePrompt?.message || ""}
        isAdmin={isSysAdmin}
        saving={saving}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />
    </div>
  );
}
