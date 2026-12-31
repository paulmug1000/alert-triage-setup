import React, { useState, useEffect, useMemo, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import CellNoteIndicator from "../CellNoteIndicator";
import PmaQuickSumBar from "../PmaQuickSumBar";
import { PortalTableSkeleton } from "../Skeleton";
import PortalErrorCard from "./PortalErrorCard";
import PulseNoteTrigger from "./PulseNoteTrigger";
import {
  NBSetForYearModal,
  NBEntryEditModal,
  NBDirectCostPctModal,
  NBFormulaOverrideModal,
  NBModeSwitchConfirmModal,
} from "../nbtofind/NBToFindModals";
import {
  resolveNbToFindDualBucketState,
  buildNbToFindNetIncomeState,
  buildNbToFindKpisForDetail,
} from "../nbtofind/nbToFindDualModeHelpers";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { formatMoney, parseMoney } from "../../services/deepDiveHelper";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { computeNbToFindKpis } from "../../utils/portalKeyDataKpis";
import { resolveCalendarFyLabel } from "../../utils/fyLabelHelper";
import {
  NB_FIELD_KEY_TO_LEGACY_ROW,
  NB_LEGACY_ROW_TO_FIELD_KEY,
  resolveNbSemanticFieldKey,
  nbFieldKeyToLegacyRowNum,
  getNbMonthKey,
  parseNbAmount,
  formatNbCurrency,
  normalizeNbDragSourceValue,
  buildSetForYearPlan,
  buildDragFillPlan,
  applyOptimisticNbRowUpdate,
} from "../../utils/nbToFindFillHelpers";
import {
  resolveSpreadsheetKeyAction,
  resolveReadyCellKeyAction,
  findNextGridCoordinate,
  scrollGridCellIntoView,
} from "../../utils/spreadsheetNav";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findYearNumberByParam,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { toast } from "../../utils/toastManager";

const NB_ROW_KEY_TO_FIELD = NB_LEGACY_ROW_TO_FIELD_KEY;

export default function PortalNBToFindView({
  clientName,
  clientId,
  data,
  performanceData = null,
  detailData: propDetailData = null,
  detailLoading: propDetailLoading = false,
  onRefreshDetail = null,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  onMutated = null,
  isReadOnly = true,
  user = null,
  isAdmin = false,
  showKpis = true,
  showQuickSumBar = true,
  syncUrl = true,
  surface = "portal",
  pmaHeaderActionsEl = null,
}) {
  const { openNotes, getEntitySummary } = usePulseNotes();
  const isSysAdmin = Boolean(!isReadOnly && user?.role !== "ClientManager" && (user?.isAdmin || user?.role === "Admin" || isAdmin));
  const canEditNbToFind = Boolean(!isReadOnly && (isSysAdmin || user?.role === "ClientManager"));

  const [fetchedDetailData, setFetchedDetailData] = useState(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const detailReqSeqRef = useRef(0);
  const activeClientIdRef = useRef(clientId || "");
  const quickSumScopeRef = useRef(null);
  activeClientIdRef.current = clientId || "";

  // Use detail payload passed by PMA container when supplied; otherwise fetch cleanly from /api/portal/nbtofind
  const [optimisticDetailData, setOptimisticDetailData] = useState(null);
  const rawDetail = propDetailData || fetchedDetailData || null;
  const activeDetail = optimisticDetailData || rawDetail;

  useEffect(() => {
    setOptimisticDetailData(null);
  }, [rawDetail]);

  useEffect(() => {
    setFetchedDetailData(null);
    setOptimisticDetailData(null);
    setActiveEntry(null);
    setInlineEditEntry(null);
    setPendingEntries(new Set());
    setRecentlySavedEntries(new Set());
    setPendingModeSwitch(null);
  }, [clientId, clientName]);

  const loadPortalNbDetail = useCallback(
    async (silent = false, bypass = false) => {
      if (!clientId && !clientName) return;
      const cid = clientId || "";
      const reqSeq = ++detailReqSeqRef.current;
      if (!silent) setDetailLoading(true);
      try {
        const params = new URLSearchParams();
        if (cid) params.set("clientId", cid);
        if (clientName) params.set("clientName", clientName);
        if (bypass && !isReadOnly) params.set("bypassCache", "true");
        const res = await fetch(`/api/portal/nbtofind?${params.toString()}`);
        const json = await res.json().catch(() => ({}));
        if (!res.ok || json?.success === false) {
          throw new Error(json?.error || "Failed to load new business targets.");
        }
        if (activeClientIdRef.current === cid && reqSeq === detailReqSeqRef.current) {
          setFetchedDetailData(json);
          setOptimisticDetailData(null);
        }
      } catch (err) {
        if (!silent) {
          console.warn("Portal NBToFind detail fetch failed:", err?.message || err);
        }
      } finally {
        if (activeClientIdRef.current === cid && reqSeq === detailReqSeqRef.current) {
          setDetailLoading(false);
        }
      }
    },
    [clientId, clientName, isReadOnly]
  );

  useEffect(() => {
    if (propDetailData) return;
    if (!clientId && !clientName) return;
    loadPortalNbDetail(false, false);
  }, [propDetailData, clientId, clientName, loadPortalNbDetail]);

  const activeDetailRef = useRef(activeDetail);
  activeDetailRef.current = activeDetail;
  const activeClientGenRef = useRef(0);
  useEffect(() => {
    activeClientGenRef.current += 1;
  }, [clientId, clientName]);

  const nbData = data?.nbtofind;
  const fallbackDefaultYear = nbData?.currentYear || (activeDetail?.defaultFyIndex !== undefined ? activeDetail.defaultFyIndex + 1 : 1);
  const [userSelectedYear, setUserSelectedYear] = useState(null);
  const selectedYear = userSelectedYear !== null ? userSelectedYear : fallbackDefaultYear;
  const setSelectedYear = useCallback(
    (next) => {
      setUserSelectedYear((prev) => {
        const base = prev !== null ? prev : fallbackDefaultYear;
        return typeof next === "function" ? next(base) : next;
      });
    },
    [fallbackDefaultYear]
  );

  const mode = activeDetail?.revenueFocus || nbData?.mode || data?.mode || data?.outgoingsMeta?.mode || "Revenue";
  const isRevenueMode = String(mode).toLowerCase() === "revenue";
  const modeTermLower = isRevenueMode ? "revenue" : "income";
  const directCostsMode = activeDetail?.directCostsMode || nbData?.directCostsMode || data?.directCostsMode || "Contractors";
  const isPassThroughCosts = String(directCostsMode).toLowerCase().includes("pass");
  const dcTerm = isPassThroughCosts ? "pass-through costs" : "direct costs";

  const fyConfigs = useMemo(() => {
    if (Array.isArray(activeDetail?.fyConfigs) && activeDetail.fyConfigs.length > 0) {
      return activeDetail.fyConfigs;
    }
    return [1, 2, 3].map((yr) => {
      const monthCols = (nbData?.headers?.[yr] || data?.headers?.[yr] || []).map((lbl, idx) => ({
        label: lbl,
        isoMonth: nbData?.monthYms?.[yr]?.[idx] || data?.monthYms?.[yr]?.[idx] || null,
      }));
      const fyStartYm = nbData?.monthYms?.[yr]?.[0] || "";
      return {
        index: yr - 1,
        id: `fy${yr}`,
        label: resolveCalendarFyLabel({
          rawHeader: nbData?.fyLabels?.[yr] || data?.fyLabels?.[yr] || "",
          months: monthCols,
          fyStartYm,
          fallback: `FY${yr}`,
        }),
        fyStartYm,
        monthCols,
      };
    });
  }, [activeDetail, nbData, data]);

  const currentFy = fyConfigs[selectedYear - 1] || fyConfigs[0] || null;
  const fyId = currentFy?.id || `fy${selectedYear}`;

  const fyLabels = useMemo(() => {
    const out = {};
    fyConfigs.forEach((fy, idx) => {
      out[idx + 1] = resolveCalendarFyLabel({
        rawHeader: fy?.label || "",
        months: fy?.monthCols,
        fyStartYm: fy?.fyStartYm || "",
        fallback: `FY${idx + 1}`,
      });
    });
    return out;
  }, [fyConfigs]);
  const maxNbYear = fyConfigs.length || 3;

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [fyUrlHydratedKey, setFyUrlHydratedKey] = useState("");
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const fyReady = Object.keys(fyLabels || {}).length > 0;
  const hasRealFyLabels = Boolean(
    (Array.isArray(activeDetail?.fyConfigs) && activeDetail.fyConfigs.length > 0) ||
    nbData?.fyLabels?.[1] ||
    data?.fyLabels?.[1]
  );

  useEffect(() => {
    if (!syncUrl || surface !== "portal") {
      setUrlHydratedKey(hydrateKey);
      return;
    }
    setUrlHydratedKey(hydrateKey);
  }, [syncUrl, surface, hydrateKey]);

  useEffect(() => {
    if (!syncUrl || surface !== "portal") {
      setFyUrlHydratedKey(hydrateKey);
      return;
    }
    if (!fyReady || !hasRealFyLabels || fyUrlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const rawFy = sp.get("fy");
    if (rawFy) {
      const matchedYr = findYearNumberByParam(fyLabels, rawFy);
      if (matchedYr) {
        setUserSelectedYear(matchedYr);
      }
    } else if (popstateTick > 0) {
      setUserSelectedYear(null);
    }
    setFyUrlHydratedKey(hydrateKey);
  }, [syncUrl, surface, fyReady, hasRealFyLabels, fyUrlHydratedKey, fyLabels, hydrateKey, popstateTick]);

  useEffect(() => {
    if (!syncUrl || surface !== "portal") return;
    if (!hasRealFyLabels || fyUrlHydratedKey !== hydrateKey || urlHydratedKey !== hydrateKey) return;
    const currentFyStr = formatFyParam(fyLabels[selectedYear]);
    syncPortalViewParams("nbtofind", { fy: currentFyStr });
  }, [syncUrl, surface, hasRealFyLabels, fyUrlHydratedKey, urlHydratedKey, hydrateKey, selectedYear, fyLabels]);

  const monthHeaders = useMemo(() => {
    if (Array.isArray(currentFy?.monthCols) && currentFy.monthCols.length > 0) {
      return currentFy.monthCols.map((m) => m.label || m.monthLabel || "");
    }
    return nbData?.headers?.[selectedYear] || data?.headers?.[selectedYear] || nbData?.monthHeaders || data?.monthHeaders || [];
  }, [currentFy, nbData, data, selectedYear]);

  const rawSymbol = propCurrencySymbol || activeDetail?.currencySymbol || data?.currencySymbol || data?.clientInfo?.currencySymbol || "£";
  const currencySymbol =
    rawSymbol === "EUR" ? "€" : rawSymbol === "GBP" ? "£" : rawSymbol === "USD" ? "$" : rawSymbol;
  const thousandsSeparator =
    (propThousandsSeparator && propThousandsSeparator !== "," ? propThousandsSeparator : null) ||
    activeDetail?.thousandsSeparator ||
    data?.thousandsSeparator ||
    data?.clientInfo?.thousandsSeparator ||
    propThousandsSeparator ||
    (currencySymbol === "€" ? "." : ",");

  const formatGBP = useCallback(
    (val) => formatMoney(val, 0, currencySymbol, thousandsSeparator),
    [currencySymbol, thousandsSeparator]
  );

  // Settings resolution
  const activeFyStartYm = currentFy?.fyStartYm || currentFy?.monthCols?.[0]?.isoMonth || "";
  const useTargetsSetting = String(activeDetail?.settings?.useTargets || "No").trim().toLowerCase() === "yes" ? "Yes" : "No";
  const activeFyBudgetSetting = (() => {
    const byFy = activeDetail?.settings?.useBudgetByFy;
    if (activeFyStartYm && byFy && byFy[activeFyStartYm]) {
      return String(byFy[activeFyStartYm]).trim().toLowerCase() === "yes" ? "Yes" : "No";
    }
    return String(activeDetail?.settings?.useBudgetForIncomeTargets || "No").trim().toLowerCase() === "yes" ? "Yes" : "No";
  })();

  const activeMode = useMemo(() => {
    if (useTargetsSetting === "No") return "manual";
    return activeFyBudgetSetting === "Yes" ? "budget" : "custom";
  }, [useTargetsSetting, activeFyBudgetSetting]);

  const directCostsPctStr = activeDetail?.settings?.directCostsPercentage || "0%";
  const parsedDirectCostsPct = useMemo(() => {
    const n = parseFloat(String(directCostsPctStr || "0").replace(/[^0-9.]/g, ""));
    return Number.isFinite(n) ? n : 0;
  }, [directCostsPctStr]);
  const {
    useDirectContractorCosts, useDirectPassthroughCosts, hasBothDcBuckets, isPassThroughOnly,
    contractorPctRatio, passthroughPctRatio, directContractorCostsPctStr, directPassthroughCostsPctStr,
    effectiveTotalDcPctStr, isDcManualMode, showDirectCostsRow, rowDPillText,
  } = useMemo(() => resolveNbToFindDualBucketState({ activeDetail, isRevenueMode, isPassThroughCosts, parsedDirectCostsPct, directCostsPctStr, dcTerm }), [activeDetail, isRevenueMode, isPassThroughCosts, parsedDirectCostsPct, directCostsPctStr, dcTerm]);

  // Waterfall rows from detail payload (with clean fallback to key-data + performanceData while detail hydrates)
  const fyRow3 = activeDetail?.sections?.row3?.fyData?.[fyId] || null;
  const fyRow5 = activeDetail?.sections?.row5?.fyData?.[fyId] || null;
  const fyRow10 = activeDetail?.sections?.row10?.fyData?.[fyId] || null;
  const fyRow12 = activeDetail?.sections?.row12?.fyData?.[fyId] || null;
  const fyRow18 = activeDetail?.sections?.row18?.fyData?.[fyId] || null;
  const fyRow23 = activeDetail?.sections?.row23?.fyData?.[fyId] || null;
  const fyRow25 = activeDetail?.sections?.row25?.fyData?.[fyId] || null;
  const fyConfirmedPipe = activeDetail?.sections?.confirmedAndPipeline?.fyData?.[fyId] || null;

  const fallbackAllocations = useMemo(() => {
    return nbData?.allocations?.[selectedYear] || nbData?.monthlyAllocations || [];
  }, [nbData, selectedYear]);
  const fallbackDirectCosts = useMemo(() => {
    return nbData?.directCosts?.[selectedYear] || nbData?.monthlyDirectCosts || [];
  }, [nbData, selectedYear]);

  const perfConfirmedAndPipelineFallback = useMemo(() => {
    const perfFy = performanceData?.years?.[selectedYear];
    if (!perfFy || !Array.isArray(perfFy.rows)) return null;
    const findRow = (substr) =>
      perfFy.rows.find((r) => String(r?.label || "").toLowerCase().includes(substr)) || null;
    const confRow = findRow(isRevenueMode ? "confirmed revenue" : "confirmed income") || findRow("confirmed");
    const pipeRow = findRow(isRevenueMode ? "pipeline revenue" : "pipeline income") || findRow("pipeline");
    if (!confRow && !pipeRow) return null;
    let sum = 0;
    const months = monthHeaders.map((_, idx) => {
      const cVal = parseMoney(confRow?.values?.[idx], thousandsSeparator);
      const pVal = parseMoney(pipeRow?.values?.[idx], thousandsSeparator);
      const tot = (Number.isFinite(cVal) ? cVal : 0) + (Number.isFinite(pVal) ? pVal : 0);
      sum += tot;
      return { value: formatGBP(tot), numericValue: tot };
    });
    return { months, total: formatGBP(sum), hasData: true };
  }, [performanceData, selectedYear, isRevenueMode, monthHeaders, thousandsSeparator, formatGBP]);

  const confirmedPipelineRow = fyConfirmedPipe?.hasData ? fyConfirmedPipe : perfConfirmedAndPipelineFallback;

  // Month inclusion lookup for display and Set for year active_only calculation
  const monthActiveFlags = useMemo(() => {
    if (Array.isArray(fyRow25?.months) && fyRow25.months.length > 0) {
      return fyRow25.months;
    }
    return monthHeaders.map(() => ({ value: "Yes" }));
  }, [fyRow25, monthHeaders]);

  // Save & Edit State
  const [saving, setSaving] = useState(false);
  const [pendingEntries, setPendingEntries] = useState(() => new Set());
  const [recentlySavedEntries, setRecentlySavedEntries] = useState(() => new Set());
  const [formulaOverridePrompt, setFormulaOverridePrompt] = useState(null);
  const [pendingModeSwitch, setPendingModeSwitch] = useState(null);
  const [dcPctModalOpen, setDcPctModalOpen] = useState(false);
  const [entryModalData, setEntryModalData] = useState(null);
  const [entryModalValue, setEntryModalValue] = useState("");
  const [entryModalNote, setEntryModalNote] = useState("");
  const [setYearModal, setSetYearModal] = useState({
    isOpen: false,
    fieldKey: "total_income_targets",
    rowNum: NB_FIELD_KEY_TO_LEGACY_ROW.total_income_targets,
    rowLabel: "",
    mode: "monthly",
    amount: "",
    scope: "all",
  });

  // Grid interaction state (semantic fieldKey primary; rowNum derived for legacy DOM/API compat)
  const [activeEntry, setActiveEntry] = useState(null); // { fieldKey, rowNum, colIdx }
  const [inlineEditEntry, setInlineEditEntry] = useState(null);
  const [hoveredHandleEntry, setHoveredHandleEntry] = useState(null);
  const [dragState, setDragState] = useState(null);
  const inlineInputRef = useRef(null);
  const committedByKeyRef = useRef(false);
  const appliedInitialSelectionKeyRef = useRef("");
  const rowRefs = useRef(new Map());
  const recentlySavedTimerRef = useRef(null);

  useEffect(() => {
    return () => {
      if (recentlySavedTimerRef.current) clearTimeout(recentlySavedTimerRef.current);
    };
  }, []);

  const flashSavedKeys = useCallback((keys = []) => {
    if (!Array.isArray(keys) || keys.length === 0) return;
    setRecentlySavedEntries(new Set(keys));
    if (recentlySavedTimerRef.current) clearTimeout(recentlySavedTimerRef.current);
    recentlySavedTimerRef.current = setTimeout(() => {
      setRecentlySavedEntries(new Set());
    }, 1200);
  }, []);

  const notifyParentRefresh = useCallback(
    async (forceDetail = true) => {
      if (typeof onMutated === "function") {
        onMutated();
      } else {
        onRefresh?.();
      }
      if (typeof onRefreshDetail === "function") {
        await onRefreshDetail();
      } else if (forceDetail && !propDetailData) {
        await loadPortalNbDetail(true, true);
      }
    },
    [onMutated, onRefresh, onRefreshDetail, propDetailData, loadPortalNbDetail]
  );

  const normalizeCurrency = useCallback(
    (val) => {
      if (val === null || val === undefined || val === "") return "";
      const s = String(val).trim();
      if (!s || s === "—" || s === "-" || s === "–") return "";
      const num = parseNbAmount(s, thousandsSeparator);
      if (!Number.isFinite(num)) return s;
      return formatNbCurrency(num, currencySymbol, thousandsSeparator);
    },
    [currencySymbol, thousandsSeparator]
  );

  const getMonthObjectsForRow = useCallback(
    (fieldKeyOrRowNum) => {
      const fk = resolveNbSemanticFieldKey(fieldKeyOrRowNum);
      const targetRow =
        fk === "manual_revenue_targets"
          ? fyRow3
          : fk === "manual_direct_costs"
            ? fyRow5
            : fk === "total_income_targets"
              ? fyRow10
              : null;
      if (Array.isArray(targetRow?.months) && targetRow.months.length > 0) return targetRow.months;
      return (currentFy?.monthCols || []).map((m) => ({
        monthLabel: m.label,
        isoMonth: m.isoMonth || null,
        value: "",
        note: "",
      }));
    },
    [fyRow3, fyRow5, fyRow10, currentFy]
  );

  // Save settings: 3-mode switch or direct cost %
  const handleSaveSettings = useCallback(
    async (newTargets, newBudget, newDirectPct, dualPcts = null) => {
      if (!canEditNbToFind || (!clientId && !clientName)) return;
      setSaving(true);
      try {
        const res = await fetch("/api/portal/nbtofind", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_settings",
            clientId,
            clientName,
            ...(newTargets !== undefined ? { useTargets: newTargets } : {}),
            ...(newBudget !== undefined ? { useBudgetForIncomeTargets: newBudget } : {}),
            ...(newBudget !== undefined && activeFyStartYm ? { fyStartYm: activeFyStartYm } : {}),
            ...(newDirectPct !== undefined ? { directCostsPercentage: newDirectPct } : {}),
            ...(dualPcts?.directContractorCostsPct !== undefined
              ? { directContractorCostsPct: dualPcts.directContractorCostsPct }
              : {}),
            ...(dualPcts?.directPassthroughCostsPct !== undefined
              ? { directPassthroughCostsPct: dualPcts.directPassthroughCostsPct }
              : {}),
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to update settings.");
        }
        toast.success("Settings updated", { id: "portal-nb-save", duration: 2500 });
        await notifyParentRefresh(true);
      } catch (err) {
        const msg = err?.message || "Failed to update settings.";
        toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-nb-error" });
      } finally {
        setSaving(false);
      }
    },
    [canEditNbToFind, clientId, clientName, activeFyStartYm, isSysAdmin, notifyParentRefresh]
  );

  const handleSelectMode = useCallback(
    (targetMode) => {
      if (!canEditNbToFind || saving || targetMode === activeMode) return;
      setPendingModeSwitch(targetMode);
    },
    [canEditNbToFind, saving, activeMode]
  );

  const handleConfirmModeSwitch = useCallback(async () => {
    const targetMode = pendingModeSwitch;
    if (!canEditNbToFind || saving || !targetMode) return;
    if (targetMode === "budget") {
      await handleSaveSettings("Yes", "Yes", undefined);
    } else if (targetMode === "custom") {
      await handleSaveSettings("Yes", "No", undefined);
    } else if (targetMode === "manual") {
      await handleSaveSettings("No", undefined, undefined);
    }
    setPendingModeSwitch(null);
  }, [pendingModeSwitch, canEditNbToFind, saving, handleSaveSettings]);

  // Toggle month inclusion (Row 25 / use_nb_flags)
  const handleToggleMonthActive = useCallback(
    async (monthKey, explicitIdx = null) => {
      if (!canEditNbToFind || !fyRow25 || saving) return;
      const targetIdx =
        explicitIdx !== null
          ? explicitIdx
          : fyRow25.months.findIndex((m, idx) => getNbMonthKey(m, idx) === monthKey);
      const targetMonthObj = targetIdx >= 0 ? fyRow25.months[targetIdx] : null;
      if (!targetMonthObj) return;

      const effectiveKey = targetMonthObj.isoMonth || getNbMonthKey(targetMonthObj, targetIdx);
      const currentVal = String(targetMonthObj.value || "Yes").trim();
      const nextVal = currentVal.toLowerCase() === "no" ? "Yes" : "No";

      const prevSnapshot = activeDetailRef.current;
      const reqGen = activeClientGenRef.current;
      if (prevSnapshot?.sections?.row25?.fyData?.[fyId]?.months) {
        const cloned = JSON.parse(JSON.stringify(prevSnapshot));
        if (cloned.sections.row25.fyData[fyId].months[targetIdx]) {
          cloned.sections.row25.fyData[fyId].months[targetIdx].value = nextVal;
          setOptimisticDetailData(cloned);
        }
      }

      setSaving(true);
      try {
        const res = await fetch("/api/portal/nbtofind", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_monthly_values",
            clientId,
            clientName,
            fieldKey: "use_nb_flags",
            monthlyValues: { [effectiveKey]: nextVal },
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (activeClientGenRef.current !== reqGen) return;
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to toggle month inclusion.");
        }
        toast.success(
          nextVal === "Yes"
            ? `Included ${targetMonthObj.monthLabel || "month"} in calculations`
            : `Closed ${targetMonthObj.monthLabel || "month"} (set to zero)`,
          { id: "portal-nb-save", duration: 2500 }
        );
        await notifyParentRefresh(true);
      } catch (err) {
        if (activeClientGenRef.current !== reqGen) return;
        setOptimisticDetailData(null);
        const msg = err?.message || "Failed to toggle month.";
        toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-nb-error" });
      } finally {
        if (activeClientGenRef.current === reqGen) setSaving(false);
      }
    },
    [canEditNbToFind, fyRow25, fyId, saving, clientId, clientName, isSysAdmin, notifyParentRefresh]
  );

  // Batch save monthly values (inline, drag-fill, set for year)
  const saveRowMonthlyBatch = useCallback(
    async ({ rowNum, updates, successMessage, confirmFormulaOverride = false, closeSetYearModal = false }) => {
      if (!canEditNbToFind || !Array.isArray(updates) || updates.length === 0) return;
      const fieldKey = NB_ROW_KEY_TO_FIELD[rowNum];
      if (!fieldKey) return;

      const monthlyValues = {};
      for (const u of updates) {
        const key = u.isoMonth || u.monthKey;
        if (key) monthlyValues[key] = u.sendValue;
      }
      if (Object.keys(monthlyValues).length === 0) return;

      const entryKeys = updates.map((u) => `${rowNum}:${u.monthKey}`);
      setPendingEntries((prev) => {
        const next = new Set(prev);
        entryKeys.forEach((k) => next.add(k));
        return next;
      });
      if (closeSetYearModal) setSaving(true);

      const prevSnapshot = activeDetailRef.current;
      const reqGen = activeClientGenRef.current;
      if (prevSnapshot) {
        const optimistic = applyOptimisticNbRowUpdate(prevSnapshot, {
          rowNum,
          fyId,
          updates,
          currencySymbol,
          thousandsSeparator,
        });
        setOptimisticDetailData(optimistic);
      }
      if (closeSetYearModal) {
        setSetYearModal((prev) => ({ ...prev, isOpen: false }));
      }

      try {
        const res = await fetch("/api/portal/nbtofind", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_monthly_values",
            clientId,
            clientName,
            fieldKey,
            monthlyValues,
            ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (activeClientGenRef.current !== reqGen) return;
        if (json?.requiresFormulaOverride) {
          if (prevSnapshot) setOptimisticDetailData(prevSnapshot);
          setFormulaOverridePrompt({
            conflicts: json.formulaConflicts || [],
            message: json.error || "",
            onConfirmAction: () =>
              saveRowMonthlyBatch({
                rowNum,
                updates,
                successMessage,
                confirmFormulaOverride: true,
                closeSetYearModal: false,
              }),
          });
          return;
        }
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to save monthly amounts.");
        }
        flashSavedKeys(entryKeys);
        if (successMessage) {
          toast.success(successMessage, { id: "portal-nb-save", duration: 2500 });
        }
        await notifyParentRefresh(true);
      } catch (err) {
        if (activeClientGenRef.current !== reqGen) return;
        if (prevSnapshot) setOptimisticDetailData(prevSnapshot);
        const msg = err?.message || "Failed to save monthly amounts.";
        toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-nb-error" });
      } finally {
        if (activeClientGenRef.current === reqGen) {
          setPendingEntries((prev) => {
            const next = new Set(prev);
            entryKeys.forEach((k) => next.delete(k));
            return next;
          });
          if (closeSetYearModal) setSaving(false);
        }
      }
    },
    [
      canEditNbToFind,
      fyId,
      currencySymbol,
      thousandsSeparator,
      clientId,
      clientName,
      flashSavedKeys,
      notifyParentRefresh,
      isSysAdmin,
    ]
  );

  // Single entry edit modal save (with note)
  const handleSaveEntryModal = useCallback(
    async (confirmFormulaOverride = false) => {
      if (!entryModalData || !canEditNbToFind) return;
      const fieldKey = NB_ROW_KEY_TO_FIELD[entryModalData.rowNum];
      const semanticKey = entryModalData.isoMonth || entryModalData.monthKey;
      if (!fieldKey || !semanticKey) return;

      setSaving(true);
      try {
        const res = await fetch("/api/portal/nbtofind", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            action: "save_monthly_values",
            clientId,
            clientName,
            fieldKey,
            monthlyValues: { [semanticKey]: entryModalValue },
            cellNotes: { [semanticKey]: entryModalNote },
            ...(confirmFormulaOverride === true ? { confirmFormulaOverride: true } : {}),
          }),
        });
        const json = await res.json().catch(() => ({}));
        if (json?.requiresFormulaOverride) {
          setFormulaOverridePrompt({
            conflicts: json.formulaConflicts || [],
            message: json.error || "",
            onConfirmAction: () => handleSaveEntryModal(true),
          });
          return;
        }
        if (!res.ok || !json.success) {
          throw new Error(json?.error || "Failed to update value.");
        }
        flashSavedKeys([`${entryModalData.rowNum}:${entryModalData.monthKey}`]);
        setEntryModalData(null);
        toast.success(`Updated ${entryModalData.label || "month"}`, { id: "portal-nb-save", duration: 2500 });
        await notifyParentRefresh(true);
      } catch (err) {
        const msg = err?.message || "Failed to update value.";
        toast.error(isSysAdmin ? msg : sanitizeSpreadsheetTerms(msg), { id: "portal-nb-error" });
      } finally {
        setSaving(false);
      }
    },
    [entryModalData, canEditNbToFind, clientId, clientName, entryModalValue, entryModalNote, flashSavedKeys, notifyParentRefresh, isSysAdmin]
  );

  // Set for year plan + submit
  const setYearPlan = useMemo(() => {
    const activeFieldKey = resolveNbSemanticFieldKey(setYearModal.fieldKey || setYearModal.rowNum);
    const targetMonths = getMonthObjectsForRow(activeFieldKey);
    return buildSetForYearPlan({
      months: targetMonths,
      activeFlags: monthActiveFlags,
      mode: setYearModal.mode,
      amountRaw: setYearModal.amount,
      scope: setYearModal.scope,
      currencySymbol,
      thousandsSeparator,
    });
  }, [getMonthObjectsForRow, setYearModal, monthActiveFlags, currencySymbol, thousandsSeparator]);

  const handleApplySetForYear = useCallback(() => {
    if (!setYearPlan.valid || setYearPlan.updates.length === 0) return;
    const activeFieldKey = resolveNbSemanticFieldKey(setYearModal.fieldKey || setYearModal.rowNum);
    const resolvedRowNum = nbFieldKeyToLegacyRowNum(activeFieldKey) ?? setYearModal.rowNum;
    const isDcRow = activeFieldKey === "manual_direct_costs";
    saveRowMonthlyBatch({
      rowNum: resolvedRowNum,
      updates: setYearPlan.updates,
      successMessage: isDcRow
        ? `Updated ${setYearPlan.targetCount} monthly ${dcTerm} amounts`
        : `Updated ${setYearPlan.targetCount} monthly targets`,
      closeSetYearModal: true,
    });
  }, [setYearPlan, setYearModal.fieldKey, setYearModal.rowNum, saveRowMonthlyBatch, dcTerm]);

  // Visible editable rows for keyboard navigation
  const visibleEditableRowNums = useMemo(() => {
    if (!canEditNbToFind) return [];
    const rows = [];
    if (activeMode === "custom" && fyRow10) rows.push(10);
    if (activeMode === "manual" && fyRow3) rows.push(3);
    if (showDirectCostsRow && isDcManualMode && fyRow5) rows.push(5);
    return rows;
  }, [canEditNbToFind, activeMode, fyRow10, fyRow3, showDirectCostsRow, isDcManualMode, fyRow5]);

  const startInlineNbCellEdit = useCallback(
    (rowNum, colIdx, { initialValue = null, quickEntry = false, selectAllOnOpen = true, caretAtEnd = false } = {}) => {
      if (!canEditNbToFind || !visibleEditableRowNums.includes(rowNum)) return;
      const months = getMonthObjectsForRow(rowNum);
      const m = months[colIdx];
      if (!m) return;
      const monthKey = getNbMonthKey(m, colIdx);
      const origNorm = normalizeCurrency(m.value);
      committedByKeyRef.current = false;
      const fieldKey = resolveNbSemanticFieldKey(rowNum);
      setActiveEntry({ fieldKey, rowNum, colIdx });
      setInlineEditEntry({
        fieldKey,
        rowNum,
        colIdx,
        monthKey,
        isoMonth: m.isoMonth || null,
        label: m.monthLabel || monthHeaders[colIdx] || "",
        editValue: initialValue !== null ? initialValue : origNorm,
        originalValue: origNorm,
        quickEntry,
        selectAllOnOpen,
        caretAtEnd,
      });
    },
    [canEditNbToFind, visibleEditableRowNums, getMonthObjectsForRow, normalizeCurrency, monthHeaders]
  );

  const inlineEditCellKey = inlineEditEntry
    ? `${inlineEditEntry.fieldKey || inlineEditEntry.rowNum}:${inlineEditEntry.colIdx}`
    : "";
  const inlineEditSelectAll = Boolean(inlineEditEntry?.selectAllOnOpen);
  const inlineEditCaretAtEnd = Boolean(inlineEditEntry?.caretAtEnd);

  useEffect(() => {
    if (!inlineEditCellKey || !inlineInputRef.current) {
      if (!inlineEditCellKey) {
        appliedInitialSelectionKeyRef.current = "";
      }
      return;
    }
    if (appliedInitialSelectionKeyRef.current === inlineEditCellKey) return;
    appliedInitialSelectionKeyRef.current = inlineEditCellKey;
    const el = inlineInputRef.current;
    el.focus();
    const len = el.value.length;
    if (inlineEditSelectAll && !inlineEditCaretAtEnd) {
      el.select();
    } else if (inlineEditCaretAtEnd) {
      el.setSelectionRange(len, len);
    }
  }, [inlineEditCellKey, inlineEditSelectAll, inlineEditCaretAtEnd]);

  useEffect(() => {
    scrollGridCellIntoView('[data-nb-active="true"]');
  }, [activeEntry]);

  const commitInlineNbEditAndMove = useCallback(
    (navDir = null, { stayActive = true, wrapHorizontal = true } = {}) => {
      const ed = inlineEditEntry;
      if (!ed) return;
      committedByKeyRef.current = true;
      setInlineEditEntry(null);

      const months = getMonthObjectsForRow(ed.rowNum);
      const origNorm = ed.originalValue || "";
      const newStr = String(ed.editValue ?? "").trim();
      const normalizedNew = normalizeCurrency(newStr);
      const isFormulaVal = newStr.startsWith("=");
      if (isFormulaVal && !isSysAdmin) {
        return;
      }
      const sendValue = isFormulaVal
        ? newStr
        : (() => {
            const p = parseNbAmount(newStr, thousandsSeparator);
            return Number.isFinite(p) ? String(Math.round(p)) : newStr;
          })();
      const displayValue = isFormulaVal ? newStr : normalizedNew || `${currencySymbol}0`;

      if (normalizedNew !== origNorm || (isFormulaVal && isSysAdmin)) {
        saveRowMonthlyBatch({
          rowNum: ed.rowNum,
          updates: [
            {
              idx: ed.colIdx,
              monthKey: ed.monthKey,
              isoMonth: ed.isoMonth,
              monthLabel: ed.label,
              sendValue,
              displayValue,
            },
          ],
          successMessage: null,
        });
      }

      if (!stayActive) {
        setActiveEntry(null);
      } else if (navDir) {
        const curRowIdx = visibleEditableRowNums.indexOf(ed.rowNum);
        const nextCoord =
          curRowIdx >= 0
            ? findNextGridCoordinate({
                row: curRowIdx,
                col: ed.colIdx,
                rowCount: visibleEditableRowNums.length,
                colCount: months.length || 12,
                dir: navDir,
                wrapHorizontal,
              })
            : null;
        if (nextCoord) {
          const nextRowNum = visibleEditableRowNums[nextCoord.row];
          setActiveEntry({
            fieldKey: resolveNbSemanticFieldKey(nextRowNum),
            rowNum: nextRowNum,
            colIdx: nextCoord.col,
          });
        }
      }
    },
    [
      inlineEditEntry,
      getMonthObjectsForRow,
      normalizeCurrency,
      isSysAdmin,
      thousandsSeparator,
      currencySymbol,
      saveRowMonthlyBatch,
      visibleEditableRowNums,
    ]
  );

  // Keyboard navigation handler across editable waterfall rows
  useEffect(() => {
    const anyModalOpen = Boolean(entryModalData || setYearModal.isOpen || dcPctModalOpen || formulaOverridePrompt);
    const isTypingInFormControl = () => {
      const ae = /** @type {HTMLElement | null} */ (document.activeElement);
      if (!ae) return false;
      const tag = ae.tagName;
      if (tag === "TEXTAREA" || tag === "SELECT") return true;
      if (tag === "INPUT" && ae !== inlineInputRef.current) return true;
      return Boolean(ae.isContentEditable);
    };

    const handleKeyDown = (e) => {
      if (anyModalOpen || isTypingInFormControl()) return;
      if (!canEditNbToFind || !activeEntry || visibleEditableRowNums.length === 0) return;

      if (inlineEditEntry) {
        if (e.key === "F2") {
          e.preventDefault();
          setInlineEditEntry((prev) =>
            prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: true } : null
          );
          const el = inlineInputRef.current;
          if (el) {
            const len = el.value.length;
            el.setSelectionRange(len, len);
          }
          return;
        }
        const navAction = resolveSpreadsheetKeyAction(e, {
          quickEntryMode: Boolean(inlineEditEntry.quickEntry),
          allowVertical: true,
          allowTab: true,
        });
        if (!navAction) return;
        if (navAction.action === "cancel") {
          e.preventDefault();
          committedByKeyRef.current = true;
          setInlineEditEntry(null);
        } else if (navAction.action === "move") {
          e.preventDefault();
          commitInlineNbEditAndMove(navAction.dir, {
            stayActive: true,
            wrapHorizontal: e.key === "Tab",
          });
        }
        return;
      }

      const readyAction = resolveReadyCellKeyAction(e, {
        mode: "numeric",
        allowNegative: false,
        allowFormula: isSysAdmin,
        currencySymbol,
        allowVertical: true,
        allowTab: true,
      });
      if (!readyAction) return;
      if (readyAction.action === "clearSelection") {
        e.preventDefault();
        setActiveEntry(null);
      } else if (readyAction.action === "move") {
        e.preventDefault();
        const months = getMonthObjectsForRow(activeEntry.rowNum);
        const curRowIdx = visibleEditableRowNums.indexOf(activeEntry.rowNum);
        const nextCoord =
          curRowIdx >= 0
            ? findNextGridCoordinate({
                row: curRowIdx,
                col: activeEntry.colIdx,
                rowCount: visibleEditableRowNums.length,
                colCount: months.length || 12,
                dir: readyAction.dir,
                wrapHorizontal: Boolean(readyAction.wrapHorizontal),
              })
            : null;
        if (nextCoord) {
          const nextRowNum = visibleEditableRowNums[nextCoord.row];
          setActiveEntry({
            fieldKey: resolveNbSemanticFieldKey(nextRowNum),
            rowNum: nextRowNum,
            colIdx: nextCoord.col,
          });
        }
      } else if (readyAction.action === "edit") {
        e.preventDefault();
        startInlineNbCellEdit(activeEntry.rowNum, activeEntry.colIdx, {
          initialValue: null,
          quickEntry: Boolean(readyAction.quickEntry),
          selectAllOnOpen: Boolean(readyAction.selectAllOnOpen),
          caretAtEnd: Boolean(readyAction.caretAtEnd),
        });
      } else if (readyAction.action === "type") {
        e.preventDefault();
        startInlineNbCellEdit(activeEntry.rowNum, activeEntry.colIdx, {
          initialValue: readyAction.initialValue ?? "",
          quickEntry: true,
          selectAllOnOpen: false,
          caretAtEnd: true,
        });
      } else if (readyAction.action === "clearValue") {
        e.preventDefault();
        const months = getMonthObjectsForRow(activeEntry.rowNum);
        const m = months[activeEntry.colIdx];
        if (!m) return;
        saveRowMonthlyBatch({
          rowNum: activeEntry.rowNum,
          updates: [
            {
              idx: activeEntry.colIdx,
              monthKey: getNbMonthKey(m, activeEntry.colIdx),
              isoMonth: m.isoMonth || null,
              monthLabel: m.monthLabel || "",
              sendValue: "0",
              displayValue: formatNbCurrency(0, currencySymbol, thousandsSeparator),
            },
          ],
          successMessage: null,
        });
      }
    };

    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [
    entryModalData,
    setYearModal.isOpen,
    dcPctModalOpen,
    formulaOverridePrompt,
    canEditNbToFind,
    activeEntry,
    inlineEditEntry,
    visibleEditableRowNums,
    isSysAdmin,
    currencySymbol,
    thousandsSeparator,
    getMonthObjectsForRow,
    startInlineNbCellEdit,
    commitInlineNbEditAndMove,
    saveRowMonthlyBatch,
  ]);

  // Horizontal drag-to-fill handle
  const handleStartDragFill = useCallback(
    (e, rowNum, colIdx) => {
      if (!canEditNbToFind) return;
      e.preventDefault();
      e.stopPropagation();
      const months = getMonthObjectsForRow(rowNum);
      const src = months[colIdx];
      if (!src) return;
      const { displayValue } = normalizeNbDragSourceValue(src.value, currencySymbol, thousandsSeparator);
      const fieldKey = resolveNbSemanticFieldKey(rowNum);
      const startState = {
        fieldKey,
        rowNum,
        startIdx: colIdx,
        endIdx: colIdx,
        sourceValue: src.value,
        previewValue: displayValue || formatGBP(0),
      };
      setDragState(startState);

      let latestEndIdx = colIdx;

      const onMouseMove = (moveEv) => {
        const trEl = rowRefs.current.get(rowNum);
        if (!trEl) return;
        const children = Array.from(trEl.children || []);
        for (let i = 0; i < months.length; i++) {
          const tdEl = children[i + 1];
          if (!tdEl) continue;
          const rect = tdEl.getBoundingClientRect();
          if (moveEv.clientX >= rect.left && moveEv.clientX <= rect.right) {
            latestEndIdx = i;
            setDragState((prev) => (prev ? { ...prev, endIdx: i } : null));
            break;
          }
        }
      };

      const onCancelKey = (ke) => {
        if (ke.key === "Escape") cleanup();
      };

      const onMouseUp = () => {
        cleanup();
        if (latestEndIdx !== colIdx) {
          const plan = buildDragFillPlan({
            months,
            startIdx: colIdx,
            endIdx: latestEndIdx,
            sourceValue: src.value,
            currencySymbol,
            thousandsSeparator,
          });
          if (plan.updates.length > 0) {
            saveRowMonthlyBatch({
              rowNum,
              updates: plan.updates,
              successMessage: `Filled ${plan.updates.length} ${plan.updates.length === 1 ? "month" : "months"}`,
            });
          }
        }
      };

      const cleanup = () => {
        setDragState(null);
        window.removeEventListener("mousemove", onMouseMove);
        window.removeEventListener("mouseup", onMouseUp);
        window.removeEventListener("keydown", onCancelKey);
      };

      window.addEventListener("mousemove", onMouseMove);
      window.addEventListener("mouseup", onMouseUp);
      window.addEventListener("keydown", onCancelKey);
    },
    [canEditNbToFind, getMonthObjectsForRow, currencySymbol, thousandsSeparator, formatGBP, saveRowMonthlyBatch]
  );

  // Resolved row arrays for display and CSV export
  const targetRowMonths = useMemo(() => {
    if (activeMode === "budget" && Array.isArray(fyRow12?.months)) return fyRow12.months;
    if (activeMode === "custom" && Array.isArray(fyRow10?.months)) return fyRow10.months;
    return null;
  }, [activeMode, fyRow12, fyRow10]);

  const targetRowTotal = useMemo(() => {
    if (activeMode === "budget") return fyRow12?.total || formatGBP(0);
    if (activeMode === "custom") return fyRow10?.total || formatGBP(0);
    return formatGBP(0);
  }, [activeMode, fyRow12, fyRow10, formatGBP]);

  const nbOutputMonths = useMemo(() => {
    if (activeMode === "manual") {
      if (canEditNbToFind && Array.isArray(fyRow3?.months)) {
        return fyRow3.months.map((m, idx) => {
          const isClosed = String(monthActiveFlags[idx]?.value || "Yes").toLowerCase() === "no";
          return isClosed ? { ...m, displayOverride: formatGBP(0), isClosed: true } : m;
        });
      }
      if (Array.isArray(fyRow18?.months)) return fyRow18.months;
      return fallbackAllocations.map((v) => ({ value: v }));
    }
    if (Array.isArray(fyRow18?.months)) return fyRow18.months;
    return fallbackAllocations.map((v) => ({ value: v }));
  }, [activeMode, canEditNbToFind, fyRow3, fyRow18, fallbackAllocations, monthActiveFlags, formatGBP]);

  const nbOutputTotal = useMemo(() => {
    if (fyRow18?.total) return fyRow18.total;
    const sum = fallbackAllocations.reduce((acc, v) => acc + (parseMoney(v, thousandsSeparator) || 0), 0);
    return formatGBP(sum);
  }, [fyRow18, fallbackAllocations, thousandsSeparator, formatGBP]);

  const directCostMonths = useMemo(() => {
    if (isDcManualMode && Array.isArray(fyRow5?.months)) {
      return fyRow5.months.map((m, idx) => {
        const isClosed = String(monthActiveFlags[idx]?.value || "Yes").toLowerCase() === "no";
        return isClosed ? { ...m, displayOverride: formatGBP(0), isClosed: true } : m;
      });
    }
    if (Array.isArray(fyRow23?.months)) return fyRow23.months;
    return fallbackDirectCosts.map((v) => ({ value: v }));
  }, [isDcManualMode, fyRow5, fyRow23, fallbackDirectCosts, monthActiveFlags, formatGBP]);

  const directCostTotal = useMemo(() => {
    if (isDcManualMode) {
      let sum = 0;
      directCostMonths.forEach((m, idx) => {
        if (String(monthActiveFlags[idx]?.value || "Yes").toLowerCase() === "no") return;
        const n = parseNbAmount(m?.value, thousandsSeparator);
        if (Number.isFinite(n)) sum += n;
      });
      return formatGBP(sum);
    }
    if (fyRow23?.total) return fyRow23.total;
    const sum = fallbackDirectCosts.reduce((acc, v) => acc + (parseMoney(v, thousandsSeparator) || 0), 0);
    return formatGBP(sum);
  }, [isDcManualMode, directCostMonths, monthActiveFlags, thousandsSeparator, formatGBP, fyRow23, fallbackDirectCosts]);

  const { isIncomeWithPassthrough, nbNetIncomeRow, rowDLabelText } = useMemo(
    () => buildNbToFindNetIncomeState({
      isRevenueMode, useDirectPassthroughCosts, passthroughPctRatio, isPassThroughOnly, dcTerm,
      monthHeaders, monthActiveFlags, nbOutputMonths, directCostMonths, thousandsSeparator,
      formatGBP, parseNbAmount, activeMode, fyRow18, nbOutputTotal, isDcManualMode, fyRow23, directCostTotal,
    }),
    [
      isRevenueMode, useDirectPassthroughCosts, passthroughPctRatio, isPassThroughOnly, dcTerm,
      monthHeaders, monthActiveFlags, nbOutputMonths, directCostMonths, thousandsSeparator,
      formatGBP, activeMode, fyRow18, nbOutputTotal, isDcManualMode, fyRow23, directCostTotal,
    ]
  );

  const nbKpis = useMemo(
    () => buildNbToFindKpisForDetail({
      showKpis, nbData, performanceData, selectedYear, fyLabels, thousandsSeparator,
      activeDetail, activeMode, fyRow18, isIncomeWithPassthrough, nbNetIncomeRow,
      nbOutputMonths, directCostMonths, nbOutputTotal, directCostTotal, parseMoney, computeNbToFindKpis,
    }),
    [
      showKpis, nbData, performanceData, selectedYear, fyLabels, thousandsSeparator,
      activeDetail, activeMode, fyRow18, isIncomeWithPassthrough, nbNetIncomeRow,
      nbOutputMonths, directCostMonths, nbOutputTotal, directCostTotal,
    ]
  );

  const handleDownloadCSV = useCallback(() => {
    const dateStr = new Date().toISOString().split("T")[0];
    const header = ["", ...(monthHeaders || []), "FY total"];
    const rows = [];

    if (activeMode !== "manual" && targetRowMonths) {
      rows.push([
        activeMode === "budget" ? "Monthly target (from budget)" : "Monthly target",
        ...monthHeaders.map((_, i) => targetRowMonths[i]?.value || formatGBP(0)),
        targetRowTotal,
      ]);
    }
    if (activeMode !== "manual" && confirmedPipelineRow) {
      rows.push([
        "Less: Confirmed & weighted pipeline",
        ...monthHeaders.map((_, i) => confirmedPipelineRow.months?.[i]?.value || formatGBP(0)),
        confirmedPipelineRow.total || formatGBP(0),
      ]);
    }
    rows.push([
      isIncomeWithPassthrough
        ? (activeMode === "manual" ? "New business to find (gross revenue)" : "New business still to find (gross revenue)")
        : (activeMode === "manual" ? `New business to find (${modeTermLower})` : `New business still to find (${modeTermLower})`),
      ...monthHeaders.map((_, i) => nbOutputMonths[i]?.displayOverride || nbOutputMonths[i]?.value || formatGBP(0)),
      nbOutputTotal,
    ]);
    if (showDirectCostsRow) {
      rows.push([
        rowDLabelText,
        ...monthHeaders.map((_, i) => directCostMonths[i]?.displayOverride || directCostMonths[i]?.value || formatGBP(0)),
        directCostTotal,
      ]);
    }
    if (isIncomeWithPassthrough && nbNetIncomeRow) {
      rows.push([
        activeMode === "manual" ? "New business to find (income)" : "New business still to find (income)",
        ...monthHeaders.map((_, i) => nbNetIncomeRow.months[i]?.value || formatGBP(0)),
        nbNetIncomeRow.total,
      ]);
    }

    downloadCsv(`Pulse_NB_To_Find_Year_${selectedYear}_${dateStr}.csv`, [header, ...rows]);
  }, [
    monthHeaders,
    activeMode,
    targetRowMonths,
    targetRowTotal,
    confirmedPipelineRow,
    modeTermLower,
    isIncomeWithPassthrough,
    nbNetIncomeRow,
    nbOutputMonths,
    nbOutputTotal,
    showDirectCostsRow,
    rowDLabelText,
    directCostMonths,
    directCostTotal,
    selectedYear,
    formatGBP,
  ]);

  if (error && !nbData && !activeDetail) {
    return <PortalErrorCard title="Unable to load new business data" error={error} onRetry={onRefresh} />;
  }

  if (!nbData && !activeDetail) {
    return <PortalTableSkeleton title="New business to find" columns={6} embedded={surface === "pma"} />;
  }

  const renderNoteControl = () => {
    const fyStr = fyLabels[selectedYear] || `Year ${selectedYear}`;
    const noteKey = buildScreenNoteKey("performance", fyStr);
    const noteSum = getEntitySummary(noteKey);
    return (
      <PulseNoteTrigger
        variant="toolbar"
        count={noteSum?.count || 0}
        openNotifyCount={noteSum?.openNotifyCount || 0}
        unreadReplyCount={noteSum?.unreadReplyCount || 0}
        latestSnippet={noteSum?.latestSnippet || ""}
        onClick={() =>
          openNotes({
            scopeType: "screen",
            entityType: "performance",
            entityKey: noteKey,
            entityLabel: `New business to find — ${fyStr}`,
            drawerTitle: "Notes",
            contextMeta: { fyLabel: fyStr, subView: "nbtofind" },
          })
        }
      />
    );
  };

  const renderCsvButton = () => (
    <button
      type="button"
      onClick={handleDownloadCSV}
      title="Download CSV"
      aria-label="Download CSV"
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
  );

  const renderEditableDataTd = (rowNum, mObj, idx, { isClosed = false, isHero = false, textColor = "#1e293b", title = "" } = {}) => {
    const mKey = getNbMonthKey(mObj, idx);
    const cellKey = `${rowNum}:${mKey}`;
    const isPending = pendingEntries.has(cellKey);
    const isJustSaved = recentlySavedEntries.has(cellKey);
    const fieldKey = resolveNbSemanticFieldKey(rowNum);
    const isActive = Boolean(
      activeEntry && (activeEntry.fieldKey ? activeEntry.fieldKey === fieldKey : activeEntry.rowNum === rowNum) && activeEntry.colIdx === idx
    );
    const isEditingThis = Boolean(
      inlineEditEntry && (inlineEditEntry.fieldKey ? inlineEditEntry.fieldKey === fieldKey : inlineEditEntry.rowNum === rowNum) && inlineEditEntry.colIdx === idx
    );
    const inDragPreview = Boolean(
      dragState &&
        (dragState.fieldKey ? dragState.fieldKey === fieldKey : dragState.rowNum === rowNum) &&
        idx !== dragState.startIdx &&
        idx >= Math.min(dragState.startIdx, dragState.endIdx) &&
        idx <= Math.max(dragState.startIdx, dragState.endIdx)
    );
    const isEditableCell = Boolean(canEditNbToFind && visibleEditableRowNums.includes(rowNum));
    const displayStr = isClosed
      ? formatGBP(0)
      : mObj?.value !== undefined && mObj?.value !== ""
        ? formatGBP(parseNbAmount(mObj.value, thousandsSeparator) || 0)
        : formatGBP(0);
    const parsedNum = parseNbAmount(isClosed ? 0 : mObj?.value ?? 0, thousandsSeparator);

    return (
      <td
        key={mKey}
        data-nb-active={isActive ? "true" : undefined}
        data-sum-key={!isEditingThis && !isNaN(parsedNum) ? `nb:${fyId}:${rowNum}:${mKey}` : undefined}
        data-sum-value={!isEditingThis && !isNaN(parsedNum) ? parsedNum : undefined}
        onMouseEnter={() => {
          if (isEditableCell) setHoveredHandleEntry({ fieldKey, rowNum, colIdx: idx });
        }}
        onMouseLeave={() => {
          if (
            (hoveredHandleEntry?.fieldKey ? hoveredHandleEntry.fieldKey === fieldKey : hoveredHandleEntry?.rowNum === rowNum) &&
            hoveredHandleEntry?.colIdx === idx
          ) {
            setHoveredHandleEntry(null);
          }
        }}
        onClick={() => {
          if (!isEditableCell) return;
          if (isActive && !isEditingThis) {
            startInlineNbCellEdit(rowNum, idx, { selectAllOnOpen: true });
          } else if (!isEditingThis) {
            setActiveEntry({ fieldKey, rowNum, colIdx: idx });
          }
        }}
        onDoubleClick={() => {
          if (isEditableCell && !isEditingThis) {
            startInlineNbCellEdit(rowNum, idx, { selectAllOnOpen: true });
          }
        }}
        onContextMenu={(e) => {
          if (!isEditableCell) return;
          e.preventDefault();
          setEntryModalData({
            rowNum,
            monthKey: mKey,
            isoMonth: mObj?.isoMonth || null,
            label: mObj?.monthLabel || monthHeaders[idx] || "",
            title: title || "monthly amount",
            amountLabel: rowNum === 5 ? `${dcTerm.charAt(0).toUpperCase() + dcTerm.slice(1)} amount (${currencySymbol})` : `Amount (${currencySymbol})`,
          });
          setEntryModalValue(normalizeCurrency(mObj?.value) || "");
          setEntryModalNote(mObj?.note || "");
        }}
        style={{
          position: "relative",
          padding: isEditingThis ? "3px 4px" : "8px 6px",
          textAlign: "right",
          fontSize: isHero ? "12px" : "11.5px",
          fontWeight: isHero ? 700 : 600,
          color: isClosed ? "#94a3b8" : inDragPreview ? "#1d4ed8" : textColor,
          cursor: isEditableCell ? "pointer" : "default",
          background: isPending
            ? "#eff6ff"
            : isJustSaved
              ? "#dcfce7"
              : inDragPreview
                ? "#dbeafe"
                : isClosed
                  ? "#f8fafc"
                  : isHero
                    ? "#f8fbff"
                    : "transparent",
          outline: isActive && !isEditingThis ? "2px solid #0047AB" : undefined,
          outlineOffset: isActive && !isEditingThis ? "-2px" : undefined,
          transition: "background 0.2s ease",
          opacity: isClosed ? 0.72 : 1,
        }}
        title={
          isClosed
            ? "Month closed (set to zero)"
            : isEditableCell
              ? "Click to select, double-click or type to edit, right-click to add a note"
              : undefined
        }
      >
        {mObj?.note && !isEditingThis && (
          <div data-pma-sum-ignore="true" style={{ position: "absolute", top: 2, right: 2 }}>
            <CellNoteIndicator note={mObj.note} />
          </div>
        )}
        {isEditingThis ? (
          <input
            ref={inlineInputRef}
            data-pma-sum-ignore="true"
            type="text"
            value={inlineEditEntry.editValue}
            onMouseDown={() =>
              setInlineEditEntry((prev) =>
                prev ? { ...prev, quickEntry: false, selectAllOnOpen: false, caretAtEnd: false } : null
              )
            }
            onClick={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onChange={(e) =>
              setInlineEditEntry((prev) =>
                prev ? { ...prev, editValue: e.target.value, selectAllOnOpen: false, caretAtEnd: false } : null
              )
            }
            onBlur={() => {
              if (!committedByKeyRef.current) commitInlineNbEditAndMove(null, { stayActive: false });
            }}
            style={{
              width: "100%",
              padding: "4px 6px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 600,
              textAlign: "right",
              border: "1.5px solid #0047AB",
              borderRadius: "4px",
              outline: "none",
              boxSizing: "border-box",
              background: "#ffffff",
            }}
          />
        ) : (
          <span>{inDragPreview ? dragState.previewValue : displayStr}</span>
        )}
        {isEditableCell &&
          !isEditingThis &&
          (isActive || (hoveredHandleEntry?.rowNum === rowNum && hoveredHandleEntry?.colIdx === idx)) && (
            <div
              data-pma-sum-ignore="true"
              onMouseDown={(e) => handleStartDragFill(e, rowNum, idx)}
              title="Drag across months to fill"
              style={{
                position: "absolute",
                right: 0,
                bottom: 0,
                width: "8px",
                height: "8px",
                background: "#0047AB",
                border: "1px solid #ffffff",
                borderRadius: "1px",
                cursor: "crosshair",
                zIndex: 3,
              }}
            />
          )}
      </td>
    );
  };

  const renderReadOnlyDataTd = (key, displayVal, numericVal, { isHero = false, isClosed = false, textColor = "#1e293b", bgColor = "transparent" } = {}) => {
    const parsedNum = Number.isFinite(numericVal) ? numericVal : parseNbAmount(displayVal, thousandsSeparator);
    return (
      <td
        key={key}
        data-sum-key={!isNaN(parsedNum) ? `nb:${fyId}:${key}` : undefined}
        data-sum-value={!isNaN(parsedNum) ? parsedNum : undefined}
        style={{
          padding: "8px 6px",
          textAlign: "right",
          fontSize: isHero ? "12px" : "11.5px",
          fontWeight: isHero ? 800 : 600,
          color: isClosed ? "#94a3b8" : textColor,
          background: isClosed ? "#f8fafc" : bgColor,
          opacity: isClosed ? 0.72 : 1,
        }}
      >
        {isClosed ? formatGBP(0) : displayVal}
      </td>
    );
  };

  const modeLabelMap = {
    budget: "Gap to budget",
    custom: "Gap to custom targets",
    manual: "Manual monthly amounts",
  };

  const toolbarActionsJsx = (
    <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
      {renderNoteControl()}
      <button
        type="button"
        className="refresh-btn no-click-spinner"
        onClick={() => {
          onRefresh?.();
          if (!propDetailData) loadPortalNbDetail(false, true);
        }}
        disabled={isLoading || detailLoading || propDetailLoading}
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
            animation: isLoading || detailLoading || propDetailLoading ? "spin 1s linear infinite" : "none",
          }}
        >
          <path d="M23 4v6h-6" />
          <path d="M1 20v-6h6" />
          <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
        </svg>
      </button>
      {renderCsvButton()}
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: "1rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}>
      {pmaHeaderActionsEl ? createPortal(toolbarActionsJsx, pmaHeaderActionsEl) : null}
      {/* Action Bar */}
      {surface !== "pma" && !pmaHeaderActionsEl && (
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
                New business to find
              </h2>
            )}

            {toolbarActionsJsx}
          </div>
        </div>
      )}

      {/* 4 Summary KPI Cards */}
      {nbKpis && (
        <div
          className="portal-kpi-grid"
          style={{
            display: "grid",
            gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
            gap: "12px",
          }}
        >
          {/* Card 1: Total to find */}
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
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Total to find</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>{nbKpis.totalToFind.fyLabel}</span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatGBP(nbKpis.totalToFind.amount)}
            </div>
            <div
              title={
                nbKpis.totalToFind.isRevenueMode && nbKpis.totalToFind.directCosts > 0
                  ? `${formatGBP(nbKpis.totalToFind.netContribution)} net after ${dcTerm} · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / mo`
                  : `${nbKpis.totalToFind.activeMonthCount} active months · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / month across FY`
              }
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {nbKpis.totalToFind.activeMonthCount > 0
                ? nbKpis.totalToFind.isRevenueMode && nbKpis.totalToFind.directCosts > 0
                  ? `${formatGBP(nbKpis.totalToFind.netContribution)} net · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / mo`
                  : `${nbKpis.totalToFind.activeMonthCount} active mo · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / mo`
                : "No new business gap set"}
            </div>
          </div>

          {/* Card 2: Remaining to find */}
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
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Remaining to find</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>{nbKpis.remaining.windowBadge}</span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatGBP(nbKpis.remaining.amount)}
            </div>
            <div
              title={
                !nbKpis.remaining.isPastFy
                  ? `${nbKpis.remaining.remainingMonthCount} ${nbKpis.remaining.remainingMonthCount === 1 ? "month" : "months"} remaining`
                  : "Financial year closed"
              }
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {nbKpis.remaining.isCurrentFy
                ? `This mo: ${formatGBP(nbKpis.remaining.thisMonthAmount)} · Next: ${formatGBP(nbKpis.remaining.nextMonthAmount)}`
                : nbKpis.remaining.isFutureFy
                  ? `${nbKpis.remaining.remainingMonthCount} months · Avg ${formatGBP(nbKpis.totalToFind.avgMonthly)} / mo`
                  : "Financial year closed"}
            </div>
          </div>

          {/* Card 3: Share of FY plan */}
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
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Share of FY plan</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>{nbKpis.shareOfPlan.fyLabel}</span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0369a1", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {nbKpis.shareOfPlan.hasPlanData ? `${nbKpis.shareOfPlan.sharePct}%` : "—"}
              {nbKpis.shareOfPlan.hasPlanData && (
                <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
                  of FY {modeTermLower}
                </span>
              )}
            </div>
            <div
              title={
                nbKpis.shareOfPlan.hasPlanData
                  ? `${formatGBP(nbKpis.shareOfPlan.securedAndPipeline)} confirmed & weighted pipeline of ${formatGBP(nbKpis.shareOfPlan.totalPlanRevenue)} total FY ${modeTermLower}`
                  : undefined
              }
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {nbKpis.shareOfPlan.hasPlanData
                ? `${formatGBP(nbKpis.shareOfPlan.securedAndPipeline)} of ${formatGBP(nbKpis.shareOfPlan.totalPlanRevenue)} FY ${modeTermLower}`
                : "FY forecast loading"}
            </div>
          </div>

          {/* Card 4: Peak month gap */}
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
              <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>Peak month gap</span>
              <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
                {nbKpis.peakMonth.monthLabel || nbKpis.totalToFind.fyLabel}
              </span>
            </div>
            <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              {formatGBP(nbKpis.peakMonth.amount)}
            </div>
            <div
              title={`Monthly avg: ${formatGBP(nbKpis.peakMonth.avgMonthly)}`}
              style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
            >
              {nbKpis.remaining.isCurrentFy
                ? `Next 3 mo: ${formatGBP(nbKpis.peakMonth.next3MonthsTotal)} · Avg ${formatGBP(nbKpis.peakMonth.avgMonthly)} / mo`
                : nbKpis.peakMonth.hasGap
                  ? `${nbKpis.peakMonth.peakSharePct}% of FY gap · Avg ${formatGBP(nbKpis.peakMonth.avgMonthly)} / mo`
                  : "No remaining monthly gap"}
            </div>
          </div>
        </div>
      )}

      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
        {/* Subbar: FY Selector + 3-mode selector + current-month inclusion + PMA utilities */}
        <div
          className="portal-subbar-row"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px 12px",
            width: "100%",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px 12px" }}>
            <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px" }}>
              <button
                type="button"
                onClick={() => setSelectedYear((prev) => Math.max(1, prev - 1))}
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
                onClick={() => setSelectedYear((prev) => Math.min(maxNbYear, prev + 1))}
                disabled={selectedYear >= maxNbYear}
                aria-label="Next year"
                title="Next year"
                style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: selectedYear < maxNbYear ? "#0047AB" : "#94a3b8", cursor: selectedYear < maxNbYear ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
              >
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
              </button>
            </div>

            {activeDetail && (
              canEditNbToFind ? (
                <div
                  role="group"
                  aria-label="Target calculation mode"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    background: "#f1f5f9",
                    border: "1px solid #cbd5e1",
                    borderRadius: "7px",
                    padding: "2px",
                    gap: "2px",
                    flexWrap: "wrap",
                  }}
                >
                  {[
                    { id: "budget", label: "Gap to budget" },
                    { id: "custom", label: "Gap to custom targets" },
                    { id: "manual", label: "Manual monthly amounts" },
                  ].map((opt) => {
                    const active = activeMode === opt.id;
                    return (
                      <button
                        key={opt.id}
                        type="button"
                        disabled={saving}
                        onClick={() => handleSelectMode(opt.id)}
                        style={{
                          padding: "5px 10px",
                          fontSize: "var(--pma-text-sm, 12px)",
                          fontWeight: active ? 700 : 600,
                          borderRadius: "5px",
                          border: "none",
                          background: active ? "#0047AB" : "transparent",
                          color: active ? "#ffffff" : "#475569",
                          cursor: saving ? "not-allowed" : "pointer",
                          whiteSpace: "nowrap",
                          transition: "all 0.15s ease",
                        }}
                      >
                        {opt.label}
                      </button>
                    );
                  })}
                </div>
              ) : (
                <span
                  style={{
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: 600,
                    color: "#334155",
                    background: "#f8fafc",
                    border: "1px solid #e2e8f0",
                    borderRadius: "6px",
                    padding: "5px 10px",
                    whiteSpace: "nowrap",
                  }}
                >
                  Mode: {modeLabelMap[activeMode]}
                </span>
              )
            )}

            {saving && (
              <span style={{ display: "inline-flex", alignItems: "center", gap: "5px", fontSize: "var(--pma-text-sm, 12px)", color: "#0047AB", fontWeight: 600 }}>
                <Spinner size={12} color="#0047AB" /> Saving...
              </span>
            )}
          </div>

          {surface === "pma" && !pmaHeaderActionsEl && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
              {renderCsvButton()}
              {renderNoteControl()}
            </div>
          )}
        </div>

        {/* Mobile horizontal scroll hint */}
        <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>

        {/* Target Breakdown Table */}
        <div ref={quickSumScopeRef} style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>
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
            <div style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
              <table
                data-sum-currency={currencySymbol}
                data-sum-thousands={thousandsSeparator}
                style={{
                  width: "100%",
                  minWidth: "900px",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "var(--pma-text-xs, 12px)",
                  tableLayout: "fixed",
                }}
              >
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                    <th
                      style={{
                        padding: "8px 10px",
                        textAlign: "left",
                        fontWeight: 700,
                        width: "21%",
                        position: "sticky",
                        left: 0,
                        background: "#0047AB",
                        zIndex: 6,
                      }}
                    />
                    {monthHeaders.map((m, idx) => {
                      const flagObj = fyRow25?.months?.[idx] || null;
                      const isClosed = String(flagObj?.value || "Yes").toLowerCase() === "no";
                      return (
                        <th
                          key={idx}
                          style={{
                            padding: "6px 4px",
                            textAlign: "right",
                            fontWeight: 700,
                            fontSize: "var(--pma-text-xs, 11px)",
                            width: "5.85%",
                            background: isClosed ? "#00398a" : "#0047AB",
                            color: isClosed ? "#cbd5e1" : "#ffffff",
                          }}
                        >
                          <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: "2px" }}>
                            <span>{m}</span>
                            {isClosed && (
                              canEditNbToFind && flagObj ? (
                                <button
                                  type="button"
                                  disabled={saving}
                                  onClick={() => handleToggleMonthActive(getNbMonthKey(flagObj, idx), idx)}
                                  title="Month closed — click to reopen"
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 9.5px)",
                                    fontWeight: 700,
                                    padding: "1px 4px",
                                    borderRadius: "3px",
                                    border: "1px solid rgba(255,255,255,0.35)",
                                    background: "rgba(255,255,255,0.14)",
                                    color: "#e2e8f0",
                                    cursor: saving ? "not-allowed" : "pointer",
                                    lineHeight: 1.1,
                                  }}
                                >
                                  Closed
                                </button>
                              ) : (
                                <span
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 9.5px)",
                                    fontWeight: 700,
                                    padding: "1px 4px",
                                    borderRadius: "3px",
                                    background: "rgba(255,255,255,0.14)",
                                    color: "#cbd5e1",
                                    lineHeight: 1.1,
                                  }}
                                >
                                  Closed
                                </span>
                              )
                            )}
                          </div>
                        </th>
                      );
                    })}
                    <th
                      style={{
                        padding: "8px 10px",
                        textAlign: "right",
                        fontWeight: 800,
                        width: "8.8%",
                        background: "#0047AB",
                      }}
                    >
                      FY total
                    </th>
                  </tr>
                </thead>

                <tbody>
                  {/* Month inclusion toggle row (Use NB to find?) */}
                  {monthHeaders.length > 0 && (() => {
                    const openMonthsCount = monthHeaders.reduce((acc, _, idx) => {
                      const f = fyRow25?.months?.[idx] || monthActiveFlags[idx] || { value: "Yes" };
                      return String(f?.value || "Yes").trim().toLowerCase() !== "no" ? acc + 1 : acc;
                    }, 0);
                    return (
                      <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                        <td
                          style={{
                            padding: "6px 10px",
                            fontWeight: 600,
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            color: "#334155",
                            position: "sticky",
                            left: 0,
                            background: "#f8fafc",
                            zIndex: 5,
                            borderRight: "1px solid #e2e8f0",
                          }}
                        >
                          Use NB to find?
                        </td>
                        {monthHeaders.map((mLbl, mIdx) => {
                          const flagObj = fyRow25?.months?.[mIdx] || monthActiveFlags[mIdx] || { value: "Yes" };
                          const isIncluded = String(flagObj?.value || "Yes").trim().toLowerCase() !== "no";
                          const pillStyle = {
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            minWidth: "36px",
                            padding: "2px 7px",
                            borderRadius: "999px",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 700,
                            lineHeight: 1.25,
                            background: isIncluded ? "#dcfce7" : "#f1f5f9",
                            color: isIncluded ? "#166534" : "#64748b",
                            border: isIncluded ? "1px solid #86efac" : "1px solid #cbd5e1",
                            fontFamily: "inherit",
                          };
                          return (
                            <td
                              key={`use-nb-${mIdx}`}
                              style={{
                                padding: "5px 4px",
                                textAlign: "right",
                                background: "#f8fafc",
                                verticalAlign: "middle",
                              }}
                            >
                              {canEditNbToFind && fyRow25 ? (
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={isIncluded}
                                  aria-label={`${isIncluded ? "Exclude" : "Include"} ${mLbl || `month ${mIdx + 1}`}`}
                                  disabled={saving}
                                  onClick={() => handleToggleMonthActive(getNbMonthKey(flagObj, mIdx), mIdx)}
                                  title={
                                    isIncluded
                                      ? `Included in ${mLbl || "this month"} — click to exclude`
                                      : `Excluded in ${mLbl || "this month"} — click to include`
                                  }
                                  style={{
                                    ...pillStyle,
                                    cursor: saving ? "not-allowed" : "pointer",
                                    opacity: saving ? 0.65 : 1,
                                  }}
                                >
                                  {isIncluded ? "Yes" : "No"}
                                </button>
                              ) : (
                                <span style={pillStyle}>{isIncluded ? "Yes" : "No"}</span>
                              )}
                            </td>
                          );
                        })}
                        <td
                          style={{
                            padding: "6px 10px",
                            textAlign: "right",
                            fontWeight: 600,
                            fontSize: "var(--pma-text-xs, 11.5px)",
                            color: "#475569",
                            background: "#f8fafc",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {`${openMonthsCount} of ${monthHeaders.length}`}
                        </td>
                      </tr>
                    );
                  })()}

                  {/* Waterfall Row A: Monthly target (Gap to budget or Gap to custom targets) */}
                  {activeMode !== "manual" && targetRowMonths && (
                    <tr
                      ref={(el) => {
                        if (activeMode === "custom") rowRefs.current.set(10, el);
                      }}
                      style={{ background: "#ffffff", borderBottom: "1px solid #e2e8f0" }}
                    >
                      <td
                        style={{
                          padding: "8px 10px",
                          fontWeight: 600,
                          color: "#1e293b",
                          position: "sticky",
                          left: 0,
                          background: "#ffffff",
                          zIndex: 5,
                          borderRight: "1px solid #e2e8f0",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                          <span>
                            Monthly target
                            {activeMode === "budget" && (
                              <span style={{ display: "block", fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 500, color: "#64748b" }}>
                                From budget
                              </span>
                            )}
                          </span>
                          {activeMode === "custom" && canEditNbToFind && (
                            <button
                              type="button"
                              onClick={() =>
                                setSetYearModal({
                                  isOpen: true,
                                  fieldKey: "total_income_targets",
                                  rowNum: NB_FIELD_KEY_TO_LEGACY_ROW.total_income_targets,
                                  rowLabel: `Monthly ${modeTermLower} targets`,
                                  mode: "monthly",
                                  amount: "",
                                  scope: "all",
                                })
                              }
                              style={{
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: 700,
                                padding: "2px 6px",
                                borderRadius: "4px",
                                border: "1px solid #cbd5e1",
                                background: "#f8fafc",
                                color: "#0047AB",
                                cursor: "pointer",
                                whiteSpace: "nowrap",
                              }}
                            >
                              Set for year
                            </button>
                          )}
                        </div>
                      </td>

                      {monthHeaders.map((_, mIdx) => {
                        const mObj = targetRowMonths[mIdx] || {};
                        if (activeMode === "custom" && canEditNbToFind) {
                          return renderEditableDataTd(10, mObj, mIdx, { title: "monthly target" });
                        }
                        const disp = mObj?.value ? formatGBP(parseNbAmount(mObj.value, thousandsSeparator) || 0) : formatGBP(0);
                        return renderReadOnlyDataTd(`target-${mIdx}`, disp, parseNbAmount(mObj?.value ?? 0, thousandsSeparator), { textColor: "#334155" });
                      })}

                      <td
                        style={{
                          padding: "8px 10px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#1e293b",
                          fontSize: "var(--pma-text-xs, 12px)",
                          background: "#ffffff",
                        }}
                      >
                        {targetRowTotal}
                      </td>
                    </tr>
                  )}

                  {/* Waterfall Row B: Less: Confirmed & weighted pipeline */}
                  {activeMode !== "manual" && confirmedPipelineRow && (
                    <tr style={{ background: "#f8fafc", borderBottom: "1px solid #e2e8f0" }}>
                      <td
                        style={{
                          padding: "8px 10px",
                          fontWeight: 500,
                          color: "#475569",
                          position: "sticky",
                          left: 0,
                          background: "#f8fafc",
                          zIndex: 5,
                          borderRight: "1px solid #e2e8f0",
                        }}
                      >
                        Less: Confirmed &amp; weighted pipeline
                      </td>

                      {monthHeaders.map((_, mIdx) => {
                        const mObj = confirmedPipelineRow.months?.[mIdx] || {};
                        const n = Number.isFinite(mObj.numericValue) ? mObj.numericValue : parseNbAmount(mObj.value, thousandsSeparator);
                        const disp = Number.isFinite(n) ? formatGBP(n) : formatGBP(0);
                        return renderReadOnlyDataTd(`cp-${mIdx}`, disp, Number.isFinite(n) ? n : 0, { textColor: "#475569", bgColor: "#f8fafc" });
                      })}

                      <td
                        style={{
                          padding: "8px 10px",
                          textAlign: "right",
                          fontWeight: 700,
                          color: "#475569",
                          fontSize: "var(--pma-text-xs, 12px)",
                          background: "#f8fafc",
                        }}
                      >
                        {confirmedPipelineRow.total || formatGBP(0)}
                      </td>
                    </tr>
                  )}

                  {/* Waterfall Row C: Hero New business (still) to find */}
                  <tr
                    ref={(el) => {
                      if (activeMode === "manual") rowRefs.current.set(3, el);
                    }}
                    style={{
                      background: isIncomeWithPassthrough ? "#f8fafc" : "#eff6ff",
                      borderBottom: showDirectCostsRow ? "1px solid #bfdbfe" : "none",
                    }}
                  >
                    <td
                      style={{
                        padding: "9px 10px",
                        fontWeight: isIncomeWithPassthrough ? 700 : 800,
                        color: isIncomeWithPassthrough ? "#1e293b" : "#0047AB",
                        position: "sticky",
                        left: 0,
                        background: isIncomeWithPassthrough ? "#f8fafc" : "#eff6ff",
                        zIndex: 5,
                        borderRight: isIncomeWithPassthrough ? "1px solid #e2e8f0" : "1px solid #bfdbfe",
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                        <span>
                          {isIncomeWithPassthrough
                            ? (activeMode === "manual"
                                ? "New business to find (gross revenue)"
                                : "New business still to find (gross revenue)")
                            : (activeMode === "manual"
                                ? `New business to find (${modeTermLower})`
                                : `New business still to find (${modeTermLower})`)}
                        </span>
                        {activeMode === "manual" && canEditNbToFind && fyRow3 && (
                          <button
                            type="button"
                            onClick={() =>
                              setSetYearModal({
                                isOpen: true,
                                fieldKey: "manual_revenue_targets",
                                rowNum: NB_FIELD_KEY_TO_LEGACY_ROW.manual_revenue_targets,
                                rowLabel: `New business to find (${modeTermLower})`,
                                mode: "monthly",
                                amount: "",
                                scope: "all",
                              })
                            }
                            style={{
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 700,
                              padding: "2px 6px",
                              borderRadius: "4px",
                              border: "1px solid #93c5fd",
                              background: "#ffffff",
                              color: "#0047AB",
                              cursor: "pointer",
                              whiteSpace: "nowrap",
                            }}
                          >
                            Set for year
                          </button>
                        )}
                      </div>
                    </td>

                    {monthHeaders.map((_, mIdx) => {
                      const mObj = nbOutputMonths[mIdx] || {};
                      const isClosed = String(monthActiveFlags[mIdx]?.value || "Yes").toLowerCase() === "no";
                      if (activeMode === "manual" && canEditNbToFind && fyRow3) {
                        return renderEditableDataTd(3, mObj, mIdx, {
                          isClosed,
                          isHero: !isIncomeWithPassthrough,
                          textColor: isIncomeWithPassthrough ? "#1e293b" : "#0047AB",
                          title: isIncomeWithPassthrough ? "new business to find gross revenue" : `new business to find ${modeTermLower}`,
                        });
                      }
                      const rawV = mObj?.value !== undefined ? mObj.value : `${currencySymbol}0`;
                      const disp = formatGBP(rawV);
                      return renderReadOnlyDataTd(`nb-${mIdx}`, disp, Number.isFinite(Number(mObj?.numericValue)) ? Number(mObj.numericValue) : parseNbAmount(rawV, thousandsSeparator), {
                        isHero: !isIncomeWithPassthrough,
                        isClosed,
                        textColor: isIncomeWithPassthrough ? "#1e293b" : "#0047AB",
                        bgColor: isIncomeWithPassthrough ? "#f8fafc" : "#eff6ff",
                      });
                    })}

                    <td
                      style={{
                        padding: "9px 10px",
                        textAlign: "right",
                        fontWeight: isIncomeWithPassthrough ? 700 : 800,
                        color: isIncomeWithPassthrough ? "#1e293b" : "#0047AB",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        background: isIncomeWithPassthrough ? "#f8fafc" : "#eff6ff",
                      }}
                    >
                      {nbOutputTotal}
                    </td>
                  </tr>

                  {/* Waterfall Row D: Estimated direct / pass-through costs */}
                  {showDirectCostsRow && (
                    <tr
                      ref={(el) => {
                        if (isDcManualMode) rowRefs.current.set(5, el);
                      }}
                      style={{ background: "#fff8f8", borderBottom: isIncomeWithPassthrough ? "1px solid #fecaca" : "none" }}
                    >
                      <td
                        style={{
                          padding: "8px 10px",
                          fontWeight: 700,
                          color: "#991b1b",
                          position: "sticky",
                          left: 0,
                          background: "#fff8f8",
                          zIndex: 5,
                          borderRight: "1px solid #fecaca",
                        }}
                      >
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", flexWrap: "wrap" }}>
                          <div>
                            <div>{rowDLabelText}</div>
                            <div style={{ marginTop: "3px", display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              {canEditNbToFind ? (
                                <button
                                  type="button"
                                  onClick={() => setDcPctModalOpen(true)}
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: 700,
                                    padding: "2px 7px",
                                    borderRadius: "999px",
                                    border: "1px solid #fecaca",
                                    background: "#ffffff",
                                    color: "#991b1b",
                                    cursor: "pointer",
                                  }}
                                >
                                  {`${rowDPillText} · Edit`}
                                </button>
                              ) : (
                                <span
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: 600,
                                    padding: "1px 6px",
                                    borderRadius: "999px",
                                    border: "1px solid #fecaca",
                                    background: "#ffffff",
                                    color: "#991b1b",
                                  }}
                                >
                                  {isDcManualMode ? "Manual amounts" : rowDPillText}
                                </span>
                              )}
                              {isDcManualMode && canEditNbToFind && fyRow5 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    setSetYearModal({
                                      isOpen: true,
                                      fieldKey: "manual_direct_costs",
                                      rowNum: NB_FIELD_KEY_TO_LEGACY_ROW.manual_direct_costs,
                                      rowLabel: `New business ${dcTerm}`,
                                      mode: "monthly",
                                      amount: "",
                                      scope: "all",
                                    })
                                  }
                                  style={{
                                    fontSize: "var(--pma-text-2xs, 10.5px)",
                                    fontWeight: 700,
                                    padding: "2px 6px",
                                    borderRadius: "4px",
                                    border: "1px solid #cbd5e1",
                                    background: "#ffffff",
                                    color: "#0047AB",
                                    cursor: "pointer",
                                  }}
                                >
                                  Set for year
                                </button>
                              )}
                            </div>
                          </div>
                        </div>
                      </td>

                      {monthHeaders.map((_, mIdx) => {
                        const mObj = directCostMonths[mIdx] || {};
                        const isClosed = String(monthActiveFlags[mIdx]?.value || "Yes").toLowerCase() === "no";
                        if (isDcManualMode && canEditNbToFind && fyRow5) {
                          return renderEditableDataTd(5, mObj, mIdx, {
                            isClosed,
                            textColor: "#991b1b",
                            title: dcTerm,
                          });
                        }
                        const rawV = mObj?.value !== undefined ? mObj.value : `${currencySymbol}0`;
                        const disp = formatGBP(rawV);
                        return renderReadOnlyDataTd(`dc-${mIdx}`, disp, parseNbAmount(rawV, thousandsSeparator), {
                          isClosed,
                          textColor: "#991b1b",
                          bgColor: "#fff8f8",
                        });
                      })}

                      <td
                        style={{
                          padding: "8px 10px",
                          textAlign: "right",
                          fontWeight: 800,
                          color: "#991b1b",
                          fontSize: "var(--pma-text-xs, 12px)",
                          background: "#fff8f8",
                        }}
                      >
                        {directCostTotal}
                      </td>
                    </tr>
                  )}

                  {/* Waterfall Row E: Synthesized net-income target row (Income mode + pass-through costs) */}
                  {isIncomeWithPassthrough && nbNetIncomeRow && (
                    <tr style={{ background: "#eff6ff", borderTop: "1px solid #bfdbfe" }}>
                      <td style={{ padding: "9px 10px", fontWeight: 800, color: "#0047AB", position: "sticky", left: 0, background: "#eff6ff", zIndex: 5, borderRight: "1px solid #bfdbfe" }}>
                        {activeMode === "manual" ? "New business to find (income)" : "New business still to find (income)"}
                      </td>
                      {monthHeaders.map((_, mIdx) => {
                        const mObj = nbNetIncomeRow.months[mIdx] || { value: formatGBP(0), numericValue: 0, isClosed: false };
                        return renderReadOnlyDataTd(`nb-net-${mIdx}`, mObj.value, mObj.numericValue, { isHero: true, isClosed: mObj.isClosed, textColor: "#0047AB", bgColor: "#eff6ff" });
                      })}
                      <td style={{ padding: "9px 10px", textAlign: "right", fontWeight: 800, color: "#0047AB", fontSize: "var(--pma-text-sm, 12.5px)", background: "#eff6ff" }}>{nbNetIncomeRow.total}</td>
                    </tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </div>

      {showQuickSumBar && (
        <PmaQuickSumBar
          scopeRef={quickSumScopeRef}
          resetKey={`${clientId || ""}_nb_${selectedYear}`}
        />
      )}

      <NBSetForYearModal
        isOpen={setYearModal.isOpen}
        fyLabel={fyLabels[selectedYear] || ""}
        rowLabel={setYearModal.rowLabel}
        mode={setYearModal.mode}
        amount={setYearModal.amount}
        scope={setYearModal.scope}
        plan={setYearPlan}
        currencySymbol={currencySymbol}
        saving={saving}
        onChangeMode={(m) => setSetYearModal((prev) => ({ ...prev, mode: m }))}
        onChangeAmount={(a) => setSetYearModal((prev) => ({ ...prev, amount: a }))}
        onChangeScope={(s) => setSetYearModal((prev) => ({ ...prev, scope: s }))}
        onApply={handleApplySetForYear}
        onClose={() => setSetYearModal((prev) => ({ ...prev, isOpen: false }))}
      />

      <NBEntryEditModal
        entry={entryModalData}
        value={entryModalValue}
        note={entryModalNote}
        currencySymbol={currencySymbol}
        saving={saving}
        onChangeValue={setEntryModalValue}
        onChangeNote={setEntryModalNote}
        onSave={() => handleSaveEntryModal(false)}
        onClose={() => setEntryModalData(null)}
      />

      <NBDirectCostPctModal
        isOpen={dcPctModalOpen}
        currentPct={effectiveTotalDcPctStr}
        currentContractorPct={directContractorCostsPctStr}
        currentPassthroughPct={directPassthroughCostsPctStr}
        useDirectContractorCosts={useDirectContractorCosts}
        useDirectPassthroughCosts={useDirectPassthroughCosts}
        dcTerm={dcTerm}
        saving={saving}
        onSave={async (pctStr, dualPcts = null) => {
          setDcPctModalOpen(false);
          await handleSaveSettings(undefined, undefined, pctStr, dualPcts);
        }}
        onClose={() => setDcPctModalOpen(false)}
      />

      <NBFormulaOverrideModal
        prompt={formulaOverridePrompt}
        isSysAdmin={isSysAdmin}
        saving={saving}
        onCancel={() => setFormulaOverridePrompt(null)}
        onConfirm={() => {
          const actionFn = formulaOverridePrompt?.onConfirmAction;
          setFormulaOverridePrompt(null);
          if (typeof actionFn === "function") actionFn();
        }}
      />

      <NBModeSwitchConfirmModal
        isOpen={Boolean(pendingModeSwitch)}
        targetMode={pendingModeSwitch}
        fyLabel={fyLabels[selectedYear] || ""}
        modeTermLower={modeTermLower}
        saving={saving}
        onConfirm={handleConfirmModeSwitch}
        onClose={() => !saving && setPendingModeSwitch(null)}
      />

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
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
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
