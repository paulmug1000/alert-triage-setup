import React, { useState, useMemo, useEffect, useCallback, useRef } from "react";
import { createPortal } from "react-dom";
import { useIsMobileViewport, useMobileMatrixColSizes, findAutoScrollMonthIndex, formatConciseMobileFinLabel } from "../../hooks/useMobilePortrait";
import { PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import Spinner from "../Spinner";
import Skeleton, { PerformanceSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import BelowOperatingProfitToggle, {
  POST_TAX_PROFIT_BAR_BG,
  POST_TAX_PROFIT_ACCENT,
} from "./BelowOperatingProfitToggle";
import { buildCorpTaxDeepDiveData } from "../../utils/corpTaxCalcHelper";
import { getMarginThresholdStyle } from "../../utils/marginThresholds";
import { PulseMath, mutateFYDataForScenarios, getDeepDiveType, buildDeepDiveData, formatMoney as universalFormatMoney, parseMoney, formatCurrencyString, isNBToFindLabel, hasNBToFindInPerformance } from "../../services/deepDiveHelper";
import { resolveDirectCostsUiState } from "../../utils/directCostsUiVisibility";
import { resolveScenarioDualFlags, buildScenarioManualAdjRows, formatScenarioJobDualTooltip, normalizeScenarioYearAdjs, normalizeScenarioAdjsByYear } from "../../utils/scenarioDualDirectCostsHelper";
import { isNoEndDateSentinel, downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { useModalEscape, MODAL_ESCAPE_PRIORITY } from "../../hooks/useModalEscape";
import { toast } from "../../utils/toastManager";
import {
  getPerformanceRowExpansionType,
  getAvailableGroupDimensions,
  isGroupingExpansionType,
  buildDimensionFolderNodes,
  buildPerformanceExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper";
import { SubtleExpansionArrow, PerformanceExpandedRows } from "./PerformanceExpandedRows";
import { JobPushedDateRange, JobPushedDateText } from "../PushedDateIndicator";
import { resolveJobDisplayDates } from "../../utils/pipelineDateShiftHelpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
} from "../../services/figureComparisonHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey, buildScenarioSnapshot } from "../../utils/pulseNotesKeys";
import {
  compileScenarioEffectiveAdjsByYear,
  computeScenarioCashRunway,
  isHistoricalYearObj,
} from "../../services/scenarioCashRunwayHelper";
import {
  ScenariosSavedToolbar,
  ScenariosMultiYearPlanners,
  ScenariosCashRunwayPanel,
} from "./ScenariosHorizonPanels";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  formatFyParam,
  findFyIndexByParam,
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";

export default function ScenariosView({
  clientName,
  clientId = "",
  performanceData,
  keyData,
  cashData = null,
  loadingCash = false,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isSenior = false,
  isReadOnly = false,
  showCashMenu = true,
  canManagePrivacy = false,
  showExpansionBreakdowns = true,
  showKpis = true,
}) {
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      performanceData?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const years = useMemo(() => performanceData?.years || [], [performanceData?.years]);
  const defaultYearIdx =
    performanceData?.currentYearIdx !== undefined
      ? performanceData.currentYearIdx
      : years.length > 0
        ? years.length - 2
        : 0;
  const [selectedYearIdx, setSelectedYearIdx] = useState(null);
  const [pipelineSort, setPipelineSort] = useState("likelihood-desc");
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const [showBelowOpProfit, setShowBelowOpProfit] = useState(false);
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();

  const resolvedYearIdx = selectedYearIdx !== null ? selectedYearIdx : defaultYearIdx;
  const activeYearIdx = Math.min(Math.max(0, resolvedYearIdx), Math.max(0, years.length - 1));
  const activeYear = years[activeYearIdx];

  const prevClientKeyRef = useRef(`${clientId || ""}::${clientName || ""}`);
  const scenariosSeqRef = useRef(0);
  const scenariosAbortRef = useRef(null);

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
  }, [clientName]);

  const isYear0 = Boolean(
    activeYear?.id === "hist" ||
    activeYear?.id === "year0" ||
    activeYear?.yearIndex === 0 ||
    String(activeYear?.name || "").toLowerCase().includes("historical") ||
    String(activeYear?.name || "").toLowerCase().includes("year 0") ||
    String(activeYear?.fyLabel || "").toLowerCase().includes("year 0") ||
    (activeYearIdx === 0 && (!activeYear?.yearIndex || activeYear.yearIndex === 0) && activeYear?.id !== "year1")
  );

  const pipelineJobs = useMemo(() => {
    const rawList = keyData?.jobs?.pipeline || [];
    // Exclude any job marked copied to confirmed or with 0% likelihood (matching webappserver.gs line 5592)
    return rawList.filter((j) => {
      const copiedStr = String(j.copiedToConfirmed || j.copiedToConf || "").trim().toLowerCase();
      if (copiedStr === "yes" || copiedStr === "y" || copiedStr === "true") return false;
      const likelihoodStr = String(j.likelihood || "").trim();
      if (likelihoodStr === "") return true;
      const parsed = parseFloat(likelihoodStr.replace("%", ""));
      return isNaN(parsed) || parsed > 0;
    });
  }, [keyData]);

  const createEmptyAdjs = () => ({
    nbChecked: new Array(12).fill(true),
    rev: new Array(12).fill(0),
    delStaff: new Array(12).fill(0),
    passthrough: new Array(12).fill(0),
    delExp: new Array(12).fill(0),
    nonDelStaff: new Array(12).fill(0),
    nonDelExp: new Array(12).fill(0),
  });

  const createEmptyRawInputs = () => ({
    rev: new Array(12).fill(undefined),
    delStaff: new Array(12).fill(undefined),
    passthrough: new Array(12).fill(undefined),
    delExp: new Array(12).fill(undefined),
    nonDelStaff: new Array(12).fill(undefined),
    nonDelExp: new Array(12).fill(undefined),
  });

  // Adjustments state stored per financial year (matching WebApp.html getScenarioAdjs)
  const [adjsByYear, setAdjsByYear] = useState({});
  const [rawAdjInputsByYear, setRawAdjInputsByYear] = useState({});
  const [viewMode, setViewMode] = useState("pnl"); // "pnl" | "runway"
  const effectiveViewMode = showCashMenu ? viewMode : "pnl";
  const isMobileLabels = useIsMobileViewport(640);
  const pnlTableScrollRef = useRef(null);
  const mobileCols = useMobileMatrixColSizes(pnlTableScrollRef, isMobileLabels, {
    baseStickyW: 136,
    visibleCols: 3,
  });
  const [roleHires, setRoleHires] = useState([]);
  const [recurringAdjustments, setRecurringAdjustments] = useState([]);
  const [revCashLagMonths, setRevCashLagMonths] = useState(1);
  const [includePipelineInCash, setIncludePipelineInCash] = useState(true);
  const [includeNbInCash, setIncludeNbInCash] = useState(false);
  const [confirmResetOpen, setConfirmResetOpen] = useState(false);

  useModalEscape(Boolean(confirmResetOpen), () => setConfirmResetOpen(false), {
    priority: MODAL_ESCAPE_PRIORITY.CONFIRM,
  });
  const [precompiledStaffDeltaByYm, setPrecompiledStaffDeltaByYm] = useState(null);

  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData;
  const setCachedClientData = appGlobals?.setCachedClientData;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch;
  const scenariosCacheType = isSenior ? "portal_scenarios_senior" : "portal_scenarios";

  const [savedScenarios, setSavedScenarios] = useState(() => {
    const cached =
      clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, scenariosCacheType)?.data
        : null;
    return Array.isArray(cached) ? cached : [];
  });
  const [loadingScenarios, setLoadingScenarios] = useState(false);
  const [scenariosFetched, setScenariosFetched] = useState(() => {
    const cached =
      clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, scenariosCacheType)?.data
        : null;
    return Array.isArray(cached);
  });
  const [activeScenarioId, setActiveScenarioId] = useState("");
  const [scenarioName, setScenarioName] = useState("");
  const [scenarioDesc, setScenarioDesc] = useState("");
  const [isPrivateScenario, setIsPrivateScenario] = useState(false);
  const [isPinnedScenario, setIsPinnedScenario] = useState(false);
  const [savingScenario, setSavingScenario] = useState(false);
  const [scenarioError, setScenarioError] = useState("");

  const effectiveAdjsByYear = useMemo(
    () =>
      compileScenarioEffectiveAdjsByYear({
        years,
        baseAdjsByYear: adjsByYear,
        roleHires,
        recurringAdjustments,
        isSenior: Boolean(isSenior),
        precompiledStaffDeltaByYm,
      }),
    [years, adjsByYear, roleHires, recurringAdjustments, isSenior, precompiledStaffDeltaByYm]
  );

  const manualAdjs = useMemo(
    () => normalizeScenarioYearAdjs(adjsByYear[activeYearIdx]),
    [adjsByYear, activeYearIdx]
  );
  const adjs = useMemo(
    () => effectiveAdjsByYear[activeYearIdx] || createEmptyAdjs(),
    [effectiveAdjsByYear, activeYearIdx]
  );
  const rawAdjInputs = useMemo(
    () => rawAdjInputsByYear[activeYearIdx] || createEmptyRawInputs(),
    [rawAdjInputsByYear, activeYearIdx]
  );

  const loadSavedScenarios = useCallback(async (opts = {}) => {
    if (!clientId) return;
    const seq = ++scenariosSeqRef.current;
    if (scenariosAbortRef.current) {
      scenariosAbortRef.current.abort();
    }
    const controller = new AbortController();
    scenariosAbortRef.current = controller;
    const targetClientId = clientId;
    const bypassCache = Boolean(opts?.bypassCache);
    const silent = Boolean(opts?.silent);
    const cachedEntry =
      !bypassCache && typeof getCachedClientData === "function"
        ? getCachedClientData(targetClientId, scenariosCacheType)
        : null;
    if (Array.isArray(cachedEntry?.data)) {
      setSavedScenarios(cachedEntry.data);
      setScenariosFetched(true);
      setLoadingScenarios(false);
      if (!cachedEntry.isStale && !silent) return;
    }

    const effectiveSilent = Boolean(silent || Array.isArray(cachedEntry?.data));
    if (!effectiveSilent) setLoadingScenarios(true);
    try {
      if (!bypassCache && typeof getInFlightPrefetch === "function") {
        const inFlight = getInFlightPrefetch(`${scenariosCacheType}_${targetClientId}`);
        if (inFlight) {
          try {
            await inFlight;
            if (seq !== scenariosSeqRef.current) return;
            const fresh = getCachedClientData?.(targetClientId, scenariosCacheType)?.data;
            if (Array.isArray(fresh)) {
              setSavedScenarios(fresh);
              setScenariosFetched(true);
              return;
            }
          } catch {}
        }
      }
      const qs = new URLSearchParams({ clientId: targetClientId, clientName: clientName || "" });
      if (bypassCache) qs.set("bypassCache", "true");
      const res = await fetch(`/api/portal/scenarios?${qs.toString()}`, { signal: controller.signal });
      const json = await res.json();
      if (seq !== scenariosSeqRef.current) return;
      if (res.ok && json?.success && Array.isArray(json.scenarios)) {
        if (typeof setCachedClientData === "function") {
          setCachedClientData(targetClientId, scenariosCacheType, json.scenarios);
        }
        setSavedScenarios(json.scenarios);
      } else if (!Array.isArray(cachedEntry?.data)) {
        setScenarioError(sanitizeSpreadsheetTerms(json?.error || "Unable to load saved scenarios."));
      }
    } catch (err) {
      if (err?.name === "AbortError" || seq !== scenariosSeqRef.current) return;
      if (!Array.isArray(cachedEntry?.data)) {
        setScenarioError(sanitizeSpreadsheetTerms(err?.message || "Unable to load saved scenarios."));
      }
    } finally {
      if (seq === scenariosSeqRef.current) {
        if (!effectiveSilent) setLoadingScenarios(false);
        setScenariosFetched(true);
      }
    }
  }, [clientId, clientName, scenariosCacheType, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    loadSavedScenarios();
    return () => {
      if (scenariosAbortRef.current) {
        scenariosAbortRef.current.abort();
      }
    };
  }, [loadSavedScenarios]);

  // Pipeline job toggles:
  // disabledJobs: Set of job IDs excluded from pipeline
  // confirmedJobs: Set of job IDs treated as confirmed
  const [disabledJobIds, setDisabledJobIds] = useState(new Set());
  const [confirmedJobIds, setConfirmedJobIds] = useState(new Set());

  useEffect(() => {
    const nextKey = `${clientId || ""}::${clientName || ""}`;
    if (prevClientKeyRef.current !== nextKey) {
      prevClientKeyRef.current = nextKey;
      scenariosSeqRef.current += 1;
      if (scenariosAbortRef.current) {
        scenariosAbortRef.current.abort();
        scenariosAbortRef.current = null;
      }
      setAdjsByYear({});
      setRawAdjInputsByYear({});
      setRoleHires([]);
      setRecurringAdjustments([]);
      setPrecompiledStaffDeltaByYm(null);
      setActiveScenarioId("");
      setScenarioName("");
      setScenarioDesc("");
      setIsPrivateScenario(false);
      setIsPinnedScenario(false);
      setScenarioError("");
      setSelectedYearIdx(null);
      setDisabledJobIds(new Set());
      setConfirmedJobIds(new Set());
      const cached =
        clientId && typeof getCachedClientData === "function"
          ? getCachedClientData(clientId, scenariosCacheType)?.data
          : null;
      setSavedScenarios(Array.isArray(cached) ? cached : []);
      setScenariosFetched(Array.isArray(cached));
    }
  }, [clientId, clientName, getCachedClientData, scenariosCacheType]);

  // Master checkboxes status (matching WebApp.html updateMasterStates lines 15171-15187)
  const isScenarioDataReady = Boolean(keyData);
  const isJobsLoading = (!keyData && !error) || Boolean(isLoading);
  const getScenarioJobKey = (job) => job?.jobUuid || job?.id;
  const isJobInScenarioSet = (set, job) =>
    Boolean((job?.jobUuid && set.has(job.jobUuid)) || (job?.id && set.has(job.id)));

  const unconfirmedJobs = useMemo(
    () => pipelineJobs.filter((j) => !isJobInScenarioSet(confirmedJobIds, j)),
    [pipelineJobs, confirmedJobIds]
  );
  const includedCount = useMemo(
    () => unconfirmedJobs.filter((j) => !isJobInScenarioSet(disabledJobIds, j)).length,
    [unconfirmedJobs, disabledJobIds]
  );
  const confirmedCount = useMemo(
    () => pipelineJobs.filter((j) => isJobInScenarioSet(confirmedJobIds, j)).length,
    [pipelineJobs, confirmedJobIds]
  );
  const allIncluded = unconfirmedJobs.length > 0 && includedCount === unconfirmedJobs.length;
  const someIncluded = includedCount > 0 && includedCount < unconfirmedJobs.length;
  const allConfirmed = pipelineJobs.length > 0 && confirmedCount === pipelineJobs.length;
  const someConfirmed = confirmedCount > 0 && confirmedCount < pipelineJobs.length;

  const toggleAllIncluded = () => {
    if (isYear0 || !isScenarioDataReady || unconfirmedJobs.length === 0) return;
    if (allIncluded) {
      // Exclude all unconfirmed jobs
      setDisabledJobIds((prev) => {
        const next = new Set(prev);
        unconfirmedJobs.forEach((j) => {
          const k = getScenarioJobKey(j);
          if (k) next.add(k);
        });
        return next;
      });
    } else {
      // Include all unconfirmed jobs
      setDisabledJobIds((prev) => {
        const next = new Set(prev);
        unconfirmedJobs.forEach((j) => {
          if (j.jobUuid) next.delete(j.jobUuid);
          if (j.id) next.delete(j.id);
        });
        return next;
      });
    }
  };

  const toggleAllConfirmed = () => {
    if (isYear0 || !isScenarioDataReady) return;
    if (allConfirmed) {
      setConfirmedJobIds(new Set());
      setDisabledJobIds(new Set());
    } else {
      setConfirmedJobIds(new Set(pipelineJobs.map((j) => getScenarioJobKey(j)).filter(Boolean)));
      setDisabledJobIds(new Set());
    }
  };

  const toggleJobIncluded = (job) => {
    if (isYear0 || !isScenarioDataReady || isJobInScenarioSet(confirmedJobIds, job)) return; // disabled if confirmed, loading, or Year 0
    const primaryKey = getScenarioJobKey(job);
    setDisabledJobIds((prev) => {
      const next = new Set(prev);
      if (isJobInScenarioSet(next, job)) {
        if (job?.jobUuid) next.delete(job.jobUuid);
        if (job?.id) next.delete(job.id);
      } else if (primaryKey) {
        next.add(primaryKey);
      }
      return next;
    });
  };

  const toggleJobConfirmed = (job) => {
    if (isYear0 || !isScenarioDataReady) return;
    const primaryKey = getScenarioJobKey(job);
    setConfirmedJobIds((prev) => {
      const next = new Set(prev);
      if (isJobInScenarioSet(next, job)) {
        if (job?.jobUuid) next.delete(job.jobUuid);
        if (job?.id) next.delete(job.id);
        setDisabledJobIds((dPrev) => {
          const dNext = new Set(dPrev);
          if (job?.jobUuid) dNext.delete(job.jobUuid);
          if (job?.id) dNext.delete(job.id);
          return dNext;
        });
      } else if (primaryKey) {
        next.add(primaryKey);
        setDisabledJobIds((dPrev) => {
          const dNext = new Set(dPrev);
          if (job?.jobUuid) dNext.delete(job.jobUuid);
          if (job?.id) dNext.delete(job.id);
          return dNext;
        });
      }
      return next;
    });
  };

  const handleAdjMonthChange = (category, mIdx, val) => {
    if (isYear0 || !isScenarioDataReady) return;
    setRawAdjInputsByYear((prev) => {
      const current = prev[activeYearIdx] || createEmptyRawInputs();
      const copy = [...(Array.isArray(current[category]) ? current[category] : new Array(12).fill(undefined))];
      copy[mIdx] = val;
      return {
        ...prev,
        [activeYearIdx]: { ...current, [category]: copy },
      };
    });
    const num = parseMoney(val, thousandsSeparator);
    setAdjsByYear((prev) => {
      const current = normalizeScenarioYearAdjs(prev[activeYearIdx]);
      const copy = [...(Array.isArray(current[category]) ? current[category] : new Array(12).fill(0))];
      copy[mIdx] = num;
      return {
        ...prev,
        [activeYearIdx]: { ...current, [category]: copy },
      };
    });
  };

  const handleToggleNBMonth = (mIdx) => {
    if (isYear0 || !isScenarioDataReady) return;
    setAdjsByYear((prev) => {
      const current = normalizeScenarioYearAdjs(prev[activeYearIdx]);
      const copy = [...current.nbChecked];
      copy[mIdx] = !copy[mIdx];
      return {
        ...prev,
        [activeYearIdx]: { ...current, nbChecked: copy },
      };
    });
  };

  const handleToggleMasterNB = () => {
    if (isYear0 || !isScenarioDataReady) return;
    const anyUnchecked = manualAdjs.nbChecked.some((c) => !c);
    setAdjsByYear((prev) => {
      const current = normalizeScenarioYearAdjs(prev[activeYearIdx]);
      return {
        ...prev,
        [activeYearIdx]: {
          ...current,
          nbChecked: new Array(12).fill(anyUnchecked),
        },
      };
    });
  };

  const handleResetScenarios = useCallback(() => {
    setAdjsByYear({});
    setRawAdjInputsByYear({});
    setDisabledJobIds(new Set());
    setConfirmedJobIds(new Set());
    setRoleHires([]);
    setRecurringAdjustments([]);
    setRevCashLagMonths(1);
    setIncludePipelineInCash(true);
    setIncludeNbInCash(false);
    setPrecompiledStaffDeltaByYm(null);
    setActiveScenarioId("");
    setScenarioName("");
    setScenarioDesc("");
    setIsPrivateScenario(false);
    setIsPinnedScenario(false);
    setScenarioError("");
  }, []);

  const handleSelectSavedScenario = useCallback((scId) => {
    setScenarioError("");
    if (!scId) {
      handleResetScenarios();
      return;
    }
    const found = savedScenarios.find((s) => s.id === scId);
    if (!found) return;
    const cfg = found.config || {};
    setActiveScenarioId(found.id);
    setScenarioName(found.name || "");
    setScenarioDesc(found.description || "");
    setIsPrivateScenario(Boolean(found.is_private));
    setIsPinnedScenario(Boolean(found.is_pinned));
    setConfirmedJobIds(new Set(Array.isArray(cfg.confirmedJobIds) ? cfg.confirmedJobIds : []));
    setDisabledJobIds(new Set(Array.isArray(cfg.disabledJobIds) ? cfg.disabledJobIds : []));
    setAdjsByYear(normalizeScenarioAdjsByYear(cfg.adjsByYear));
    setRawAdjInputsByYear({});
    setRoleHires(Array.isArray(cfg.roleHires) ? cfg.roleHires : []);
    setRecurringAdjustments(Array.isArray(cfg.recurringAdjustments) ? cfg.recurringAdjustments : []);
    setRevCashLagMonths(Number.isFinite(Number(cfg.revCashLagMonths)) ? Number(cfg.revCashLagMonths) : 1);
    setIncludePipelineInCash(cfg.includePipelineInCash !== false);
    setIncludeNbInCash(cfg.includeNbInCash === true);
    setPrecompiledStaffDeltaByYm(cfg.precompiledStaffDeltaByYm || null);
  }, [savedScenarios, handleResetScenarios]);

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const [scenarioHydratedKey, setScenarioHydratedKey] = useState("");
  const dataReady = years.length > 0;

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const matchedMode = matchCaseInsensitiveOption(sp.get("mode"), ["pnl", "runway"]);
    if (matchedMode && (matchedMode !== "runway" || showCashMenu)) {
      setViewMode(matchedMode);
    } else if (popstateTick > 0 || !showCashMenu) {
      setViewMode("pnl");
    }

    const rawFy = sp.get("fy");
    if (rawFy) {
      const idx = findFyIndexByParam(
        years.map((y) => y?.fyLabel || y?.displayTitle || ""),
        rawFy
      );
      if (idx >= 0) {
        setSelectedYearIdx(idx);
      }
    } else if (popstateTick > 0) {
      setSelectedYearIdx(null);
    }

    const matchedSort = matchCaseInsensitiveOption(sp.get("sort"), [
      "likelihood-desc",
      "likelihood-asc",
      "startDate-asc",
      "client-asc",
    ]);
    if (matchedSort) {
      setPipelineSort(matchedSort);
    } else if (popstateTick > 0) {
      setPipelineSort("likelihood-desc");
    }

    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, popstateTick, years, showCashMenu]);

  const visibleSavedScenarios = useMemo(
    () => (canManagePrivacy ? savedScenarios : savedScenarios.filter((s) => !s?.is_private && !s?.isPrivate)),
    [savedScenarios, canManagePrivacy]
  );

  useEffect(() => {
    if (!canManagePrivacy) {
      setIsPrivateScenario(false);
      if (activeScenarioId) {
        const activeRow = savedScenarios.find((s) => s.id === activeScenarioId);
        if (activeRow?.is_private || activeRow?.isPrivate) {
          handleResetScenarios();
        }
      }
    }
  }, [canManagePrivacy, activeScenarioId, savedScenarios, handleResetScenarios]);

  useEffect(() => {
    if (!scenariosFetched || scenarioHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    const scId = sp.get("scenario");
    if (scId) {
      if (visibleSavedScenarios.some((s) => s.id === scId)) {
        handleSelectSavedScenario(scId);
      }
    } else if (popstateTick > 0 && activeScenarioId) {
      handleResetScenarios();
    }
    setScenarioHydratedKey(hydrateKey);
  }, [scenariosFetched, scenarioHydratedKey, hydrateKey, visibleSavedScenarios, popstateTick, activeScenarioId, handleSelectSavedScenario, handleResetScenarios]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    const updates = {
      mode: viewMode === "pnl" ? null : viewMode,
      fy: viewMode === "pnl" ? formatFyParam(activeYear?.fyLabel || activeYear?.displayTitle || "") : null,
      sort: pipelineSort === "likelihood-desc" ? null : pipelineSort,
    };
    if (scenariosFetched && scenarioHydratedKey === hydrateKey) {
      updates.scenario = activeScenarioId || null;
    }
    syncPortalViewParams("scenarios", updates);
  }, [dataReady, urlHydratedKey, hydrateKey, viewMode, activeYear, pipelineSort, scenariosFetched, scenarioHydratedKey, activeScenarioId]);

  const activeClientGenRef = useRef(0);
  useEffect(() => {
    activeClientGenRef.current += 1;
  }, [clientId, clientName]);

  const handleSaveScenario = async ({ asNew = false } = {}) => {
    if (isReadOnly || !clientId || savingScenario) return false;
    const cleanName = String(scenarioName || "").trim();
    if (!cleanName) {
      setScenarioError("Please enter a scenario name before saving.");
      return false;
    }
    const reqGen = activeClientGenRef.current;
    setSavingScenario(true);
    setScenarioError("");
    try {
      const payload = {
        ...(!asNew && activeScenarioId ? { id: activeScenarioId } : {}),
        clientId,
        clientName,
        name: cleanName,
        description: scenarioDesc || "",
        isPrivate: Boolean(canManagePrivacy && isPrivateScenario),
        isPinned: Boolean(isPinnedScenario),
        config: {
          confirmedJobIds: Array.from(confirmedJobIds),
          disabledJobIds: Array.from(disabledJobIds),
          adjsByYear,
          roleHires,
          recurringAdjustments,
          revCashLagMonths,
          includePipelineInCash,
          includeNbInCash: Boolean(includeNbInCash),
        },
      };
      const res = await fetch("/api/portal/scenarios", {
        method: !asNew && activeScenarioId ? "PUT" : "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (activeClientGenRef.current !== reqGen) return false;
      if (!res.ok || !json?.success) {
        setScenarioError(sanitizeSpreadsheetTerms(json?.error || "Unable to save scenario."));
        return false;
      }
      if (json.scenario?.id) {
        setActiveScenarioId(json.scenario.id);
      }
      toast.success(`Saved scenario "${json.scenario?.name || cleanName}".`, { id: "portal-scenarios" });
      await loadSavedScenarios({ bypassCache: true });
      return true;
    } catch (err) {
      if (activeClientGenRef.current !== reqGen) return false;
      setScenarioError(sanitizeSpreadsheetTerms(err?.message || "Unable to save scenario."));
      return false;
    } finally {
      if (activeClientGenRef.current === reqGen) setSavingScenario(false);
    }
  };

  const handleDeleteScenario = async (scId) => {
    if (isReadOnly || !clientId || !scId || savingScenario) return;
    const reqGen = activeClientGenRef.current;
    setSavingScenario(true);
    setScenarioError("");
    try {
      const qs = new URLSearchParams({ clientId, clientName: clientName || "", id: scId });
      const res = await fetch(`/api/portal/scenarios?${qs.toString()}`, { method: "DELETE" });
      const json = await res.json();
      if (activeClientGenRef.current !== reqGen) return;
      if (!res.ok || !json?.success) {
        setScenarioError(sanitizeSpreadsheetTerms(json?.error || "Unable to delete scenario."));
        return;
      }
      if (activeScenarioId === scId) {
        handleResetScenarios();
      }
      toast.success("Scenario deleted.", { id: "portal-scenarios" });
      await loadSavedScenarios({ bypassCache: true });
    } catch (err) {
      if (activeClientGenRef.current !== reqGen) return;
      setScenarioError(sanitizeSpreadsheetTerms(err?.message || "Unable to delete scenario."));
    } finally {
      if (activeClientGenRef.current === reqGen) setSavingScenario(false);
    }
  };

  const [activePopover, setActivePopover] = useState(null);

  // Close active popover whenever switching financial years
  useEffect(() => {
    setActivePopover(null);
  }, [activeYearIdx]);

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const isIncomeMode = useMemo(() => {
    return (
      String(performanceData?.mode || keyData?.outgoingsMeta?.mode || "").toLowerCase() === "income" ||
      Boolean(activeYear?.rows?.some((r) => r.label && (
        String(r.label).toLowerCase().includes("confirmed income") ||
        String(r.label).toLowerCase().includes("total income")
      )))
    );
  }, [performanceData?.mode, keyData?.outgoingsMeta?.mode, activeYear?.rows]);

  const directCostsMode = useMemo(() => {
    return (
      performanceData?.directCostsMode ||
      keyData?.outgoingsMeta?.directCostsMode ||
      keyData?.nbtofind?.directCostsMode ||
      "Direct costs"
    );
  }, [performanceData?.directCostsMode, keyData?.outgoingsMeta?.directCostsMode, keyData?.nbtofind?.directCostsMode]);

  const parseNum = (val) => {
    if (typeof val === "number") return val;
    if (!val) return 0;
    const str = String(val).trim();
    if (str.includes("%")) return (parseFloat(str.replace("%", "").trim()) || 0) / 100;
    return parseMoney(val, thousandsSeparator);
  };

  const formatMoney = (val, decimals = 0) => {
    return universalFormatMoney(val, decimals, currencySymbol, thousandsSeparator);
  };

  const formatPct = (val) => `${Math.round((val || 0) * 100)}%`;

  const parseDateSafe = (dateVal) => {
    if (!dateVal) return null;
    if (dateVal instanceof Date && !isNaN(dateVal.getTime())) return dateVal;
    const str = String(dateVal).trim();
    const ukMatch = str.match(/^(\d{1,2})[\/\-](\d{1,2})[\/\-](\d{4})/);
    if (ukMatch) {
      return new Date(parseInt(ukMatch[3], 10), parseInt(ukMatch[2], 10) - 1, parseInt(ukMatch[1], 10));
    }
    const shortUk = str.match(/^(\d{1,2})[\-\/\s]([a-zA-Z]{3})[\-\/\s](\d{2,4})/);
    if (shortUk) {
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const mi = months[shortUk[2].toLowerCase()];
      let yr = parseInt(shortUk[3], 10);
      if (yr < 100) yr += 2000;
      return new Date(yr, mi, parseInt(shortUk[1], 10));
    }
    const isoMatch = str.match(/^(\d{4})[\/\-](\d{1,2})[\/\-](\d{1,2})/);
    if (isoMatch) {
      return new Date(parseInt(isoMatch[1], 10), parseInt(isoMatch[2], 10) - 1, parseInt(isoMatch[3], 10));
    }
    const d = new Date(str);
    return isNaN(d.getTime()) ? null : d;
  };

  const parseHeaderMonthDate = (str) => {
    if (!str) return null;
    const m = String(str).match(/([a-zA-Z]{3})[\s\-']?(\d{2,4})/);
    if (m) {
      const months = { jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5, jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11 };
      const mi = months[m[1].toLowerCase()];
      let yr = parseInt(m[2], 10);
      if (yr < 100) yr += 2000;
      return new Date(yr, mi, 1);
    }
    return null;
  };

  const formatDateDisplay = (dateVal) => {
    if (isNoEndDateSentinel(dateVal)) return "No end date";
    const d = parseDateSafe(dateVal);
    if (!d) return "—";
    if (isNoEndDateSentinel(d)) return "No end date";
    const months = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    return `${d.getDate()} ${months[d.getMonth()]} ${d.getFullYear()}`;
  };

  const headerMonths = useMemo(() => activeYear?.headerMonths || [], [activeYear?.headerMonths]);

  useEffect(() => {
    if (viewMode !== "pnl" || !isMobileLabels) return;
    if (!pnlTableScrollRef.current || headerMonths.length === 0) return;
    const colW = mobileCols.monthColW || 0;
    if (colW <= 0) return;
    const idx = findAutoScrollMonthIndex(headerMonths, activeYear?.statusValues);
    const applyScroll = () => {
      if (pnlTableScrollRef.current) {
        pnlTableScrollRef.current.scrollLeft = idx > 0 ? idx * colW : 0;
      }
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
  }, [viewMode, isMobileLabels, mobileCols.monthColW, activeYearIdx, headerMonths, activeYear?.statusValues]);

  // Sorted pipeline jobs
  const sortedPipelineJobs = useMemo(() => {
    return [...pipelineJobs].sort((a, b) => {
      if (pipelineSort === "startDate-asc") {
        const dA = parseDateSafe(resolveJobDisplayDates(a).displayStartDate);
        const dB = parseDateSafe(resolveJobDisplayDates(b).displayStartDate);
        const tA = dA ? dA.getTime() : Infinity;
        const tB = dB ? dB.getTime() : Infinity;
        if (tA !== tB) return tA - tB;
        return String(a.client || "").localeCompare(String(b.client || ""));
      }
      if (pipelineSort === "likelihood-desc") {
        const lA = a.likelihoodNum !== undefined ? a.likelihoodNum : 0;
        const lB = b.likelihoodNum !== undefined ? b.likelihoodNum : 0;
        if (lB !== lA) return lB - lA;
        return String(a.client || "").localeCompare(String(b.client || ""));
      }
      if (pipelineSort === "likelihood-asc") {
        const lA = a.likelihoodNum !== undefined ? a.likelihoodNum : 0;
        const lB = b.likelihoodNum !== undefined ? b.likelihoodNum : 0;
        if (lA !== lB) return lA - lB;
        return String(a.client || "").localeCompare(String(b.client || ""));
      }
      if (pipelineSort === "client-asc") {
        const cA = String(a.client || "").localeCompare(String(b.client || ""));
        if (cA !== 0) return cA;
        return String(a.jobName || "").localeCompare(String(b.jobName || ""));
      }
      // Default: startDate-desc
      const dA = parseDateSafe(resolveJobDisplayDates(a).displayStartDate);
      const dB = parseDateSafe(resolveJobDisplayDates(b).displayStartDate);
      const tA = dA ? dA.getTime() : -Infinity;
      const tB = dB ? dB.getTime() : -Infinity;
      if (tB !== tA) return tB - tA;
      return String(a.client || "").localeCompare(String(b.client || ""));
    });
  }, [pipelineJobs, pipelineSort]);

  // Calculate Scenario Deltas using the exact algebraic resolution engine from WebApp.html
  const revenueSpreadMethod =
    keyData?.revenueSpreadMethod ||
    keyData?.outgoingsMeta?.revenueSpreadMethod ||
    keyData?.splitMethod ||
    keyData?.formOptions?.splitMethod ||
    performanceData?.splitMethod ||
    "EvenByMonth";

  // Calculate Scenario Deltas across all forecast years first (preserving multi-year CT rate floor)
  const mutatedYearsByIdx = useMemo(() => {
    const out = {};
    let lastPositiveActiveRate = 0;
    years.forEach((yr, yIdx) => {
      if (!yr?.rows) return;
      if (isHistoricalYearObj(yr, yIdx) || !isScenarioDataReady) {
        out[yIdx] = yr;
        return;
      }
      const nextYr = mutateFYDataForScenarios(yr, {
        confirmedJobs: confirmedJobIds,
        disabledJobs: disabledJobIds,
        adjs: effectiveAdjsByYear[yIdx] || createEmptyAdjs(),
        jobs: pipelineJobs,
        outgoingsMeta: keyData?.outgoingsMeta,
        nbtofind: keyData?.nbtofind,
        mode: performanceData?.mode || keyData?.outgoingsMeta?.mode,
        directCostsMode,
        isDualDirectCostsV2: Boolean(keyData?.isDualDirectCostsV2 ?? keyData?.formOptions?.isDualDirectCostsV2 ?? keyData?.customisation?.wave10DirectCostsActive),
        useDirectContractorCosts: keyData?.useDirectContractorCosts ?? keyData?.formOptions?.useDirectContractorCosts ?? keyData?.customisation?.useDirectContractorCosts,
        useDirectPassthroughCosts: keyData?.useDirectPassthroughCosts ?? keyData?.formOptions?.useDirectPassthroughCosts ?? keyData?.customisation?.useDirectPassthroughCosts,
        jobCostingPct: keyData?.jobCostingPct ?? keyData?.formOptions?.jobCostingPct ?? keyData?.customisation?.jobCostingPct,
        profitShareSwitch: keyData?.outgoingsMeta?.profitShareSwitch,
        profitSharePct: keyData?.outgoingsMeta?.profitSharePct,
        splitEnabled: keyData?.splitEnabled,
        revenueSpreadMethod,
        scenarioCommissions: keyData?.scenarioCommissions || null,
        priorFyEffectiveRate: lastPositiveActiveRate,
        yearIndex: yIdx,
        currencySymbol,
        thousandsSeparator,
        isSenior: Boolean(isSenior),
      });
      out[yIdx] = nextYr;
      const effRate = Number(nextYr?.belowOperatingProfit?.effectiveRate) || 0;
      if (effRate > 0) {
        lastPositiveActiveRate = effRate;
      }
    });
    return out;
  }, [years, isScenarioDataReady, confirmedJobIds, disabledJobIds, effectiveAdjsByYear, pipelineJobs, keyData?.outgoingsMeta, keyData?.nbtofind, keyData?.splitEnabled, keyData?.scenarioCommissions, keyData?.isDualDirectCostsV2, keyData?.useDirectContractorCosts, keyData?.useDirectPassthroughCosts, keyData?.jobCostingPct, keyData?.formOptions?.isDualDirectCostsV2, keyData?.formOptions?.useDirectContractorCosts, keyData?.formOptions?.useDirectPassthroughCosts, keyData?.formOptions?.jobCostingPct, keyData?.customisation?.useDirectContractorCosts, keyData?.customisation?.useDirectPassthroughCosts, keyData?.customisation?.wave10DirectCostsActive, keyData?.customisation?.jobCostingPct, revenueSpreadMethod, performanceData?.mode, directCostsMode, currencySymbol, thousandsSeparator, isSenior]);

  const mutatedYearData = useMemo(() => {
    if (!activeYear?.rows) return null;
    if (isYear0 || !isScenarioDataReady) return activeYear;
    return mutatedYearsByIdx[activeYearIdx] || activeYear;
  }, [mutatedYearsByIdx, activeYearIdx, activeYear, isYear0, isScenarioDataReady]);

  const nowDate = new Date();
  const currentCalendarYm = `${nowDate.getFullYear()}-${String(nowDate.getMonth() + 1).padStart(2, "0")}`;

  const cashRunway = useMemo(
    () =>
      computeScenarioCashRunway({
        years,
        mutatedYearsByIdx,
        effectiveAdjsByYear,
        cashData,
        keyData,
        recurringAdjustments,
        revCashLagMonths,
        includePipeline: includePipelineInCash,
        includeNbInCash,
        startYm: currentCalendarYm,
        maxFutureFys: 2,
        thousandsSeparator,
        confirmedJobs: confirmedJobIds,
        disabledJobs: disabledJobIds,
        jobs: pipelineJobs,
        scenarioCommissions: keyData?.scenarioCommissions || null,
      }),
    [years, mutatedYearsByIdx, effectiveAdjsByYear, cashData, keyData, recurringAdjustments, revCashLagMonths, includePipelineInCash, includeNbInCash, currentCalendarYm, thousandsSeparator, confirmedJobIds, disabledJobIds, pipelineJobs]
  );

  const mutatedRows = mutatedYearData?.rows || activeYear?.rows || [];
  const scenarioBop = mutatedYearData?.belowOperatingProfit || activeYear?.belowOperatingProfit || null;
  const showNBToFind = hasNBToFindInPerformance(performanceData) !== false;

  const scenariosConfig = useMemo(() => ({
    confirmedJobs: confirmedJobIds,
    disabledJobs: disabledJobIds,
    adjs,
    jobs: pipelineJobs,
    outgoingsMeta: keyData?.outgoingsMeta,
    nbtofind: keyData?.nbtofind,
    mode: performanceData?.mode || keyData?.outgoingsMeta?.mode,
    directCostsMode,
    isDualDirectCostsV2: Boolean(
      keyData?.isDualDirectCostsV2 ??
        keyData?.formOptions?.isDualDirectCostsV2 ??
        keyData?.customisation?.wave10DirectCostsActive
    ),
    useDirectContractorCosts:
      keyData?.useDirectContractorCosts ??
      keyData?.formOptions?.useDirectContractorCosts ??
      keyData?.customisation?.useDirectContractorCosts,
    useDirectPassthroughCosts:
      keyData?.useDirectPassthroughCosts ??
      keyData?.formOptions?.useDirectPassthroughCosts ??
      keyData?.customisation?.useDirectPassthroughCosts,
    jobCostingPct:
      keyData?.jobCostingPct ??
      keyData?.formOptions?.jobCostingPct ??
      keyData?.customisation?.jobCostingPct,
    profitShareSwitch: keyData?.outgoingsMeta?.profitShareSwitch,
    profitSharePct: keyData?.outgoingsMeta?.profitSharePct,
    splitEnabled: keyData?.splitEnabled,
    revenueSpreadMethod,
    scenarioCommissions: keyData?.scenarioCommissions || null,
    scenarioMeta: mutatedYearData?.scenarioMeta,
  }), [confirmedJobIds, disabledJobIds, adjs, pipelineJobs, keyData?.outgoingsMeta, keyData?.nbtofind, keyData?.splitEnabled, keyData?.scenarioCommissions, keyData?.isDualDirectCostsV2, keyData?.useDirectContractorCosts, keyData?.useDirectPassthroughCosts, keyData?.jobCostingPct, keyData?.formOptions?.isDualDirectCostsV2, keyData?.formOptions?.useDirectContractorCosts, keyData?.formOptions?.useDirectPassthroughCosts, keyData?.formOptions?.jobCostingPct, keyData?.customisation?.useDirectContractorCosts, keyData?.customisation?.useDirectPassthroughCosts, keyData?.customisation?.wave10DirectCostsActive, keyData?.customisation?.jobCostingPct, revenueSpreadMethod, performanceData?.mode, directCostsMode, mutatedYearData?.scenarioMeta]);

  const scenarioSignature = useMemo(() => {
    const base = activeScenarioId || "unsaved";
    const confStr = Array.from(confirmedJobIds).sort().join(",");
    const disStr = Array.from(disabledJobIds).sort().join(",");
    const adjSum = [
      ...(adjs?.rev || []),
      ...(adjs?.delStaff || []),
      ...(adjs?.passthrough || []),
      ...(adjs?.delExp || []),
      ...(adjs?.nonDelStaff || []),
      ...(adjs?.nonDelExp || []),
    ].reduce((s, v) => s + (Number(v) || 0), 0);
    const nbCount = (adjs?.nbChecked || []).filter((x) => x === false).length;
    return `${base}_${Math.round(adjSum)}_${nbCount}_${confStr.length}_${disStr.length}_${roleHires.length}_${recurringAdjustments.length}_${includePipelineInCash ? 1 : 0}_${includeNbInCash ? 1 : 0}_${revCashLagMonths}`;
  }, [activeScenarioId, confirmedJobIds, disabledJobIds, adjs, roleHires.length, recurringAdjustments.length, includePipelineInCash, includeNbInCash, revCashLagMonths]);

  const COMPOSITE_METRIC_KEYS = new Set([
    "total_revenue",
    "total_cos",
    "gross_profit",
    "total_overheads",
    "op_profit",
  ]);

  const buildScenarioCellCompareSnapshot = (row, mIdx, customPeriodLabel = "") => {
    if (!row || !row.label) return null;
    const lbl = String(row.label).trim();
    if (isScenarioRowRedacted(row)) return null;
    if (mIdx >= 0 && row.monthlyValues?.[mIdx] === "—") return null;
    if (mIdx === -1 && row.totalVal === "—") return null;

    const norm = normalizeComparisonMetric(lbl);
    const statuses = activeYear?.statusValues || [];
    let periodStatus = "scenario";
    if (mIdx >= 0 && String(statuses[mIdx] || "").toLowerCase() === "actual") {
      periodStatus = "actual";
    }

    const readValAt = (r) => {
      if (!r) return 0;
      if (mIdx === -1) {
        return r.totalVal && r.totalVal !== "—" ? parseMoney(r.totalVal, thousandsSeparator) : 0;
      }
      return getScenMonthMathVal(r, mIdx);
    };

    const rawVal = readValAt(row);
    const dispVal =
      mIdx === -1
        ? formatCurrencyString(row.totalVal, null, currencySymbol, thousandsSeparator)
        : formatCurrencyString(row.monthlyValues?.[mIdx], null, currencySymbol, thousandsSeparator);
    const periodLabel = customPeriodLabel || (mIdx === -1 ? `${activeYear?.fyLabel || "FY"} Total` : headerMonths[mIdx] || `Month ${mIdx + 1}`);
    const periodKey = `${activeYear?.fyLabel || activeYearIdx}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`;
    const targetDate =
      mIdx === -1
        ? headerMonths[0] ? parseHeaderMonthDate(headerMonths[0]) : new Date(2025, 3, 1)
        : headerMonths[mIdx] ? parseHeaderMonthDate(headerMonths[mIdx]) : null;

    let numeratorVal = null;
    let denominatorVal = null;
    if (norm.valueKind === "percent") {
      const revRow = mutatedRows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "total_revenue");
      denominatorVal = readValAt(revRow);
      if (norm.metricKey === "gp_margin") numeratorVal = readValAt(mutatedRows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "gross_profit"));
      else if (norm.metricKey === "op_margin") numeratorVal = readValAt(mutatedRows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "op_profit"));
      else if (norm.metricKey === "overheads_pct") numeratorVal = readValAt(mutatedRows.find((r) => normalizeComparisonMetric(r?.label).metricKey === "total_overheads"));
    }

    const cleanScenName = String(scenarioName || "").trim();
    return createFigureSnapshot({
      sourceType: "scenario",
      sourceBadge: cleanScenName ? `Scenario: ${cleanScenName}` : "Scenario",
      scenarioKey: scenarioSignature,
      scenarioName: cleanScenName,
      label: lbl,
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey,
      rawValue: rawVal,
      displayValue: dispVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior: Boolean(isSenior),
      isIncomeMode,
      numeratorVal,
      denominatorVal,
      rowsForComposite: mutatedRows,
      readCompositeRowValue: readValAt,
      keyData: isYear0 ? null : keyData,
      targetDate,
      isScenarioView: true,
      scenariosConfig,
      rehydrateSpec: {
        isIncomeMode,
        isScenarioView: true,
        scenariosConfig,
        targetDateMs: targetDate ? targetDate.getTime() : null,
      },
    });
  };

  const buildScenarioSubCompareSnapshot = (parentLabel, node, mIdx, rawVal, periodLabel) => {
    if (!node || !parentLabel) return null;
    const parentNorm = normalizeComparisonMetric(parentLabel);
    const cleanScenName = String(scenarioName || "").trim();
    const statuses = activeYear?.statusValues || [];
    const periodStatus =
      mIdx >= 0 && String(statuses[mIdx] || "").toLowerCase() === "actual" ? "actual" : "scenario";

    return createFigureSnapshot({
      sourceType: "scenario",
      sourceBadge: cleanScenName ? `Scenario: ${cleanScenName}` : "Scenario",
      scenarioKey: scenarioSignature,
      scenarioName: cleanScenName,
      label: node.label,
      isExpandedSub: true,
      parentMetricKey: parentNorm.metricKey,
      subClient: node.clientLabel || "",
      subStaffKind: node.staffKind || "",
      fyLabel: activeYear?.fyLabel || activeYear?.displayTitle || "",
      periodLabel,
      periodKey: `${activeYear?.fyLabel || activeYearIdx}::${mIdx === -1 ? "fy_total" : `m_${mIdx}`}`,
      rawValue: rawVal,
      periodStatus,
      yearIdx: isYear0 ? 0 : activeYearIdx,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior: Boolean(isSenior),
      isIncomeMode,
    });
  };

  const handleCellClick = (e, rowLabel, val, mIdx, periodLabel, rIdx) => {
    const targetRow = rIdx !== undefined ? mutatedRows[rIdx] : mutatedRows.find((r) => r.label === rowLabel);
    if (compareApi?.shouldInterceptCellClick(e) && targetRow) {
      e.stopPropagation();
      const snap = buildScenarioCellCompareSnapshot(targetRow, mIdx, periodLabel);
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (isYear0) return;
    const ddType = getDeepDiveType(rowLabel, { isNoGrossProfitMode });
    const norm = normalizeComparisonMetric(rowLabel);
    const isComposite = COMPOSITE_METRIC_KEYS.has(norm.metricKey);
    if ((!ddType && !isComposite) || !val || val === "—" || val === "" || Math.abs(parseMoney(val, thousandsSeparator)) < 0.001) return;

    const rect = e.currentTarget.getBoundingClientRect();
    const isFY = mIdx === -1;
    const targetDate = isFY
      ? (headerMonths[0] ? parseHeaderMonthDate(headerMonths[0]) : new Date(2025, 3, 1))
      : (headerMonths[mIdx] ? parseHeaderMonthDate(headerMonths[mIdx]) : null);

    const isDataLoading = !keyData || isLoading;
    const compareSnapshot = targetRow ? buildScenarioCellCompareSnapshot(targetRow, mIdx, periodLabel) : null;

    let ddData;
    if (isComposite && compareSnapshot) {
      ddData = buildCompositeRowDeepDiveData({
        metricKey: norm.metricKey,
        rowLabel,
        periodLabel,
        cellVal: val,
        subLines: compareSnapshot.subLines,
        keyData,
        yearIndex: activeYearIdx,
        monthIndex: mIdx,
        targetDate,
        aggregateCount: isFY ? 12 : 1,
        isIncomeMode,
        isSenior: Boolean(isSenior),
        isScenarioView: true,
        scenariosConfig,
      });
    } else {
      ddData = buildDeepDiveData({
        ddType,
        periodLabel,
        monthIndex: mIdx,
        cellValue: val,
        yearIndex: activeYearIdx,
        targetDate,
        keyData,
        isIncomeMode,
        isScenarioView: true,
        isRestricted: isSenior,
        scenariosConfig,
      });
    }

    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items || [],
      sections: ddData.sections || null,
      isLoading: isDataLoading,
      compareSnapshot,
      _clickParams: { ddType, periodLabel, mIdx, val, rIdx, activeYearIdx, targetDate, isIncomeMode, rect, isComposite, metricKey: norm.metricKey, rowLabel, compareSnapshot },
    });
  };

  const handleCorpTaxCellClick = (e, taxKind, mIdx, periodLabel) => {
    if (!scenarioBop) return;
    const ddData = buildCorpTaxDeepDiveData({
      bop: scenarioBop,
      monthIndex: mIdx,
      periodLabel,
      taxKind,
      isRestricted: Boolean(isSenior),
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
      noteTarget: null,
      compareSnapshot: null,
      _clickParams: null,
    });
  };

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && keyData) {
      const p = activePopover._clickParams;
      const liveRow = p.rIdx !== undefined ? mutatedRows[p.rIdx] : null;
      const liveVal = liveRow
        ? (p.mIdx === -1 ? liveRow.totalVal : liveRow.monthlyValues?.[p.mIdx])
        : p.val;
      if (p.isComposite && p.compareSnapshot) {
        const ddData = buildCompositeRowDeepDiveData({
          metricKey: p.metricKey,
          rowLabel: p.rowLabel,
          periodLabel: p.periodLabel,
          cellVal: liveVal || p.val,
          subLines: p.compareSnapshot.subLines,
          keyData,
          yearIndex: p.activeYearIdx,
          monthIndex: p.mIdx,
          targetDate: p.targetDate,
          aggregateCount: p.mIdx === -1 ? 12 : 1,
          isIncomeMode: p.isIncomeMode !== undefined ? p.isIncomeMode : isIncomeMode,
          isSenior: Boolean(isSenior),
          isScenarioView: true,
          scenariosConfig,
        });
        setActivePopover((prev) => prev ? {
          ...prev,
          title: ddData.title,
          period: ddData.period,
          total: ddData.total,
          items: ddData.items || [],
          sections: ddData.sections || null,
          isLoading: false,
        } : null);
        return;
      }
      const ddData = buildDeepDiveData({
        ddType: p.ddType,
        periodLabel: p.periodLabel,
        monthIndex: p.mIdx,
        cellValue: liveVal || p.val,
        yearIndex: p.activeYearIdx,
        targetDate: p.targetDate,
        keyData,
        isIncomeMode: p.isIncomeMode !== undefined ? p.isIncomeMode : isIncomeMode,
        isScenarioView: true,
        isRestricted: isSenior,
        scenariosConfig,
      });
      setActivePopover((prev) => prev ? {
        ...prev,
        title: ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: ddData.sections || null,
        isLoading: false,
      } : null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyData, mutatedYearData, scenariosConfig, isSenior, isIncomeMode, mutatedRows]);

  // Row styling matching PerformanceFYView and WebApp.html
  const getRowStyle = (label) => {
    const l = String(label || "").toLowerCase().trim();
    if (l === "total income" || l === "total revenue") {
      return { bg: "#9900ff", color: "#ffffff", bold: true, isMajor: true };
    }
    if (l === "gross profit") {
      return { bg: "#e69138", color: "#ffffff", bold: true, isMajor: true };
    }
    if (l === "total overheads" || l === "total outgoings") {
      return { bg: "#45818e", color: "#ffffff", bold: true, isMajor: true };
    }
    if (l === "operating profit") {
      return { bg: "#1155cc", color: "#ffffff", bold: true, isMajor: true };
    }
    if (["income", "revenue", "costs of sale", "cost of sales", "overheads", "outgoings"].includes(l)) {
      return { bg: "#ffffff", color: "#0047AB", bold: true, isHeader: true };
    }
    if (l === "total costs of sale" || l === "total cost of sales") {
      return { bg: "#ffffff", color: "#0047AB", bold: true, isMajor: false };
    }
    if (l.includes("gross profit margin") || l.includes("gross profit %")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: "#e69138" };
    }
    if (l.includes("overheads as %") || l.includes("overheads %") || l.includes("outgoings as %") || l.includes("outgoings %")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: "#45818e" };
    }
    if (l.includes("operating profit %") || l.includes("operating profit margin")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: "#1155cc" };
    }
    if (l.includes("staff costs to") || l.includes("staff ratio")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: "#64748b" };
    }
    if (l.includes("margin") || l.includes("ratio") || l.includes("%")) {
      return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false, isMarginRow: true, accentBar: null };
    }
    return { bg: "#ffffff", color: "#0047AB", bold: false, isMajor: false };
  };

  const getMarginBadgeStyle = (label, valStr) => {
    return getMarginThresholdStyle(label, valStr, performanceData?.thresholds || []);
  };

  const isNoGrossProfitMode = Boolean(
    mutatedRows?.some((r) => String(r?.label || "").toLowerCase().trim() === "total outgoings")
  );

  const isScenarioRowRedacted = (row) =>
    Boolean(
      row?.totalVal === "—" ||
      (Array.isArray(row?.monthlyValues) && row.monthlyValues.length > 0 && row.monthlyValues.every((v) => v === "—"))
    );

  const getScenMonthMathVal = (row, mIdx) => {
    if (!row) return 0;
    const mv = row.monthlyValues?.[mIdx];
    if (mv !== undefined && mv !== null && mv !== "" && mv !== "—") {
      return parseMoney(mv, thousandsSeparator);
    }
    const rawM = row.monthlyMath?.[mIdx];
    return typeof rawM === "number" && Number.isFinite(rawM) ? rawM : 0;
  };

  const nbScenRow = mutatedRows.find((r) => isNBToFindLabel(r?.label));
  const nbScenMonthlyNums = headerMonths.map((_, mIdx) => getScenMonthMathVal(nbScenRow, mIdx));

  const getScenarioRowExpNodes = (row, expType, expRowKey) => {
    if (!keyData || isYear0 || !expType) return [];
    const parentMonthly = headerMonths.map((_, mIdx) => getScenMonthMathVal(row, mIdx));
    const parentTotal =
      row?.totalVal && row.totalVal !== "—"
        ? parseMoney(row.totalVal, thousandsSeparator)
        : parentMonthly.reduce((s, v) => s + (Number(v) || 0), 0);
    const buildForGroupBy = (dimId) =>
      buildPerformanceExpansionNodes({
        expType,
        groupBy: dimId,
        headerMonths,
        parentMonthlyValues: parentMonthly,
        parentTotalValue: parentTotal,
        yearIdx: activeYearIdx,
        keyData,
        isIncomeMode,
        directCostsMode,
        isRestricted: Boolean(isSenior),
        isScenarioView: true,
        scenariosConfig,
        nbMonthlyValues: expType === "totalRev" ? nbScenMonthlyNums : null,
      });

    if (isGroupingExpansionType(expType)) {
      const jobsScope = expType === "confRev" ? "confirmed" : expType === "pipeRev" ? "pipeline" : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLikelihoodOption: expType === "pipeRev",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: `scen:${expRowKey}`,
        dimensions: dims,
        openMap: expandedSubNodes,
        buildChildrenForDim: buildForGroupBy,
      });
    }
    return buildForGroupBy(null);
  };

  const handleExpandedCellPopover = (e, node, mIdx, rawVal, periodLabel) => {
    const ddData = buildNodeCellPopoverData({ node, mIdx, periodLabel, cellVal: rawVal, currencySymbol, thousandsSeparator });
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
      _clickParams: null,
    });
  };

  const handleDownloadCSV = () => {
    if (!activeYear) return;
    const dateStr = new Date().toISOString().split("T")[0];
    const fyName = (activeYear?.fyLabel || activeYear?.displayTitle || "Scenario").replace(/[^a-zA-Z0-9_-]/g, "_");
    const exportRows = [];
    exportRows.push([`Scenario planning: ${activeYear?.fyLabel || activeYear?.displayTitle}${scenarioName ? ` (${scenarioName})` : ""}`]);
    exportRows.push([]);
    exportRows.push(["Metric", ...headerMonths, "", activeYear?.totalColHeader || "Total"]);
    mutatedRows.forEach((r, rIdx) => {
      const lbl = String(r.label || "").trim();
      if (!lbl || lbl.toLowerCase() === "hide" || (!showNBToFind && isNBToFindLabel(lbl))) return;
      const rowStyle = getRowStyle(lbl);
      if (rowStyle.isHeader) {
        exportRows.push([lbl]);
      } else {
        exportRows.push([lbl, ...(r.monthlyValues || []), "", r.totalVal || ""]);
        const expType = expansionsEnabled && !isYear0 && !rowStyle.isHeader
          ? getPerformanceRowExpansionType(lbl, {
              isNoGrossProfitMode,
              isRestricted: Boolean(isSenior),
              isRowRedacted: isScenarioRowRedacted(r),
            })
          : null;
        const expRowKey = expType || String(rIdx);
        if (expType && expandedRows[expRowKey]) {
          const nodes = getScenarioRowExpNodes(r, expType, expRowKey);
          const subCsvRows = flattenExpandedNodesForCsv(nodes, expandedSubNodes, (node) => {
            const labelCell = `${"  ".repeat(node.depth || 1)}${node.label}${node.subLabel ? ` (${node.subLabel})` : ""}`;
            if (node.isDimensionGroup || node.isDimensionEmpty) {
              return [labelCell, ...Array(headerMonths.length).fill(""), "", ""];
            }
            return [
              labelCell,
              ...(node.monthlyValues || []).map((v) =>
                universalFormatMoney(v, 0, currencySymbol, thousandsSeparator)
              ),
              "",
              universalFormatMoney(node.totalValue, 0, currencySymbol, thousandsSeparator),
            ];
          });
          exportRows.push(...subCsvRows);
        }
      }
    });
    if (showBelowOpProfit && scenarioBop) {
      const fmtCsvBop = (v) => universalFormatMoney(v, 0, currencySymbol, thousandsSeparator);
      const fmtCsvPct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;
      exportRows.push([]);
      if (scenarioBop.hasNonOpIncome) {
        exportRows.push([
          "Non-operating income",
          ...(scenarioBop.nonOpIncomeMonths || []).map(fmtCsvBop),
          "",
          fmtCsvBop(scenarioBop.nonOpIncomeTotal),
        ]);
      }
      if (scenarioBop.hasNonOpExpense) {
        exportRows.push([
          "Non-operating expenses",
          ...(scenarioBop.nonOpExpenseMonths || []).map(fmtCsvBop),
          "",
          fmtCsvBop(scenarioBop.nonOpExpenseTotal),
        ]);
      }
      exportRows.push([
        "Corporation tax (modelled)",
        ...(scenarioBop.modelledTaxMonths || []).map(fmtCsvBop),
        "",
        fmtCsvBop(scenarioBop.modelledTaxTotal),
      ]);
      if (scenarioBop.hasActualBill) {
        exportRows.push([
          "Corporation tax (actual)",
          ...(scenarioBop.actualTaxMonths || []).map(fmtCsvBop),
          "",
          fmtCsvBop(scenarioBop.actualTaxTotal),
        ]);
      }
      exportRows.push([
        "Post-tax profit",
        ...(scenarioBop.postTaxProfitMonths || []).map(fmtCsvBop),
        "",
        fmtCsvBop(scenarioBop.postTaxProfitTotal),
      ]);
      exportRows.push([
        "Post-tax profit %",
        ...(scenarioBop.postTaxProfitPctMonths || []).map(fmtCsvPct),
        "",
        fmtCsvPct(scenarioBop.postTaxProfitPctTotal),
      ]);
    }
    downloadCsv(`Pulse_Scenarios_${fyName}_${dateStr}.csv`, exportRows);
  };

  if (error && !activeYear) {
    return <PortalErrorCard title="Unable to load scenario data" error={error} onRetry={onRefresh} />;
  }

  if (!activeYear) {
    return <PerformanceSkeleton />;
  }

  const scenDcUi = resolveDirectCostsUiState({
    ...scenariosConfig,
    revenueOrIncomeMode: isIncomeMode ? "Income" : "Revenue",
    hasLegacyNonZeroJobDc: sortedPipelineJobs.some((j) => Math.abs(parseMoney(j?.directCosts ?? j?.dcNum, thousandsSeparator) || 0) > 0.005),
  });
  const scenDualFlags = resolveScenarioDualFlags({ ...scenariosConfig, adjs: manualAdjs, recurringAdjustments }, keyData, !isIncomeMode);
  return (
    <div
      data-show-kpis={showKpis ? undefined : "false"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1.5rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
        "--scen-sticky-w": `${mobileCols.stickyW || 136}px`,
        "--scen-month-w": `${mobileCols.monthColW || 76}px`,
        "--scen-month-count": Math.max(1, headerMonths.length || 12),
      }}
    >
      {/* Deep Dive Popover */}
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
        isLoading={Boolean(!keyData || isLoading || activePopover?.isLoading)}
        compareSnapshot={activePopover?.compareSnapshot || null}
        disableJobLinks={true}
      />

      {/* Action Bar */}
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
          <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Scenario planning
          </h2>

          {/* Controls */}
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
            <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
              <PulseCompareTrigger variant="toolbar" />
            </span>

            {(() => {
              const fyStr = activeYear?.fyLabel || activeYear?.displayTitle || "Current year";
              const noteKey = buildScreenNoteKey("scenario", fyStr);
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
                      entityType: "scenario",
                      entityKey: noteKey,
                      entityLabel: `Scenarios — ${fyStr}`,
                      drawerTitle: "Scenario notes",
                      contextMeta: { fyLabel: fyStr, subView: "scenarios" },
                      scenarioSnapshot: buildScenarioSnapshot({
                        fyLabel: fyStr,
                        months: activeYear?.headerMonths || [],
                        pipelineJobs,
                        disabledJobIds,
                        confirmedJobIds,
                        adjs,
                        currencySymbol,
                        isIncomeMode,
                      }),
                    })
                  }
                />
              );
            })()}

            <button
              type="button"
              className="refresh-btn no-click-spinner"
              onClick={onRefresh}
              disabled={isLoading}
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

            {viewMode === "pnl" && (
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
            )}
            <PortalHeaderMobileOverflow
              showCompare={true}
              onDownloadCsv={viewMode === "pnl" ? handleDownloadCSV : null}
            />
          </div>
        </div>

        {/* Row 2: Financial Year Selector (left) + Saved Scenarios Controls (right) */}
        <div
          className="portal-subbar-row"
          style={{
            display: "flex",
            flexDirection: "column",
            gap: "10px",
            width: "100%",
          }}
        >
          <ScenariosSavedToolbar
            leftContent={
              years.length > 1 ? (
                <div style={{ display: "inline-flex", alignItems: "center", gap: "4px", height: "32px", background: "#f8fafc", border: "1px solid #cbd5e1", borderRadius: "6px", padding: "2px 4px", boxSizing: "border-box" }}>
                  <button
                    type="button"
                    onClick={() => setSelectedYearIdx(Math.max(0, activeYearIdx - 1))}
                    disabled={activeYearIdx <= 0}
                    aria-label="Previous year"
                    title="Previous year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: activeYearIdx > 0 ? "#0047AB" : "#94a3b8", cursor: activeYearIdx > 0 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="15 18 9 12 15 6" /></svg>
                  </button>
                  <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#0047AB", padding: "0 6px", whiteSpace: "nowrap" }}>
                    {activeYear?.fyLabel || activeYear?.displayTitle}
                  </span>
                  <button
                    type="button"
                    onClick={() => setSelectedYearIdx(Math.min(years.length - 1, activeYearIdx + 1))}
                    disabled={activeYearIdx >= years.length - 1}
                    aria-label="Next year"
                    title="Next year"
                    style={{ width: "26px", height: "26px", border: "none", borderRadius: "4px", background: "transparent", color: activeYearIdx < years.length - 1 ? "#0047AB" : "#94a3b8", cursor: activeYearIdx < years.length - 1 ? "pointer" : "default", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round"><polyline points="9 18 15 12 9 6" /></svg>
                  </button>
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                  <span
                    style={{
                      padding: "2px 8px",
                      borderRadius: "10px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      fontWeight: 700,
                      background: "rgba(0, 71, 171, 0.08)",
                      color: "#0047AB",
                    }}
                  >
                    {activeYear?.fyLabel || activeYear?.displayTitle}
                  </span>
                </div>
              )
            }
            savedScenarios={visibleSavedScenarios}
            loadingScenarios={loadingScenarios}
            activeScenarioId={activeScenarioId}
            scenarioName={scenarioName}
            setScenarioName={setScenarioName}
            scenarioDesc={scenarioDesc}
            setScenarioDesc={setScenarioDesc}
            isPrivateScenario={isPrivateScenario}
            setIsPrivateScenario={setIsPrivateScenario}
            isPinnedScenario={isPinnedScenario}
            setIsPinnedScenario={setIsPinnedScenario}
            canManagePrivacy={Boolean(canManagePrivacy)}
            savingScenario={savingScenario}
            scenarioError={scenarioError}
            isScenarioDataReady={isScenarioDataReady}
            onSelectScenario={handleSelectSavedScenario}
            onSaveScenario={handleSaveScenario}
            onResetScenario={() => setConfirmResetOpen(true)}
            onDeleteScenario={handleDeleteScenario}
            isReadOnly={isReadOnly}
          />
        </div>
      </div>

      {/* View Mode Switcher + Active Table / Runway Panel */}
      <div style={{ display: "flex", flexDirection: "column", gap: "0.75rem", width: "100%" }}>
        <div
          className="scenarios-mode-row"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-start",
            width: "100%",
          }}
        >
          <div
            className="scenarios-mode-switcher"
            style={{
              display: "inline-flex",
              alignItems: "stretch",
              height: "32px",
              background: "#f1f5f9",
              padding: "2px",
              borderRadius: "7px",
              border: "1px solid #e2e8f0",
              gap: "2px",
              boxSizing: "border-box",
            }}
          >
            {[
              { id: "pnl", label: "Performance" },
              ...(showCashMenu ? [{ id: "runway", label: "Cashflow" }] : []),
            ].map((tab) => {
              const active = effectiveViewMode === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setViewMode(tab.id)}
                  style={{
                    padding: "0 14px",
                    borderRadius: "5px",
                    border: "none",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? "#0047AB" : "#475569",
                    fontSize: "var(--pma-text-sm, 12px)",
                    fontWeight: active ? 700 : 600,
                    display: "inline-flex",
                    alignItems: "center",
                    justifyContent: "center",
                    whiteSpace: "nowrap",
                    cursor: "pointer",
                    boxShadow: active ? "0 1px 2px rgba(0, 0, 0, 0.08)" : "none",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>
        </div>

        {viewMode === "runway" && (
        showCashMenu ? (
        <ScenariosCashRunwayPanel
          cashRunway={cashRunway}
          loadingCash={loadingCash}
          revCashLagMonths={revCashLagMonths}
          setRevCashLagMonths={setRevCashLagMonths}
          includePipelineInCash={includePipelineInCash}
          setIncludePipelineInCash={setIncludePipelineInCash}
          includeNbInCash={includeNbInCash}
          setIncludeNbInCash={setIncludeNbInCash}
          showNBToFind={showNBToFind}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          scenarioName={scenarioName}
          scenarioSignature={scenarioSignature}
          compareApi={compareApi}
          isSenior={Boolean(isSenior)}
        />
        ) : null
      )}

      {/* 1. TOP SECTION: Full Financial Year Performance Table */}
      {viewMode === "pnl" && (
      <>
      <div className="portal-table-scroll-hint">Scroll sideways to view all months →</div>
      <div style={{ position: "relative", width: "100%", display: "flex", alignItems: "center" }}>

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
          <div ref={pnlTableScrollRef} style={{ overflowX: "auto", WebkitOverflowScrolling: "touch", width: "100%" }}>
            <table
              className="scenarios-main-table"
              style={{
                width: "100%",
                minWidth: "1180px",
                borderCollapse: "separate",
                borderSpacing: 0,
                fontSize: "var(--pma-text-xs, 12px)",
                tableLayout: "fixed",
              }}
            >
              <thead>
                {/* Row 1: Header Titles with NO 'Line Item' in top-left cell */}
                <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                  <th
                    className="scenario-col-first"
                    style={{
                      padding: "6px 8px",
                      textAlign: "left",
                      fontWeight: 700,
                      width: "240px",
                      minWidth: "240px",
                      position: "sticky",
                      left: 0,
                      background: "#0047AB",
                      zIndex: 3,
                    }}
                  >
                    {/* Empty top-left cell */}
                  </th>
                  {headerMonths.map((m, idx) => (
                    <th
                      key={idx}
                      style={{
                        padding: "6px 4px",
                        textAlign: "right",
                        fontWeight: 700,
                        fontSize: "var(--pma-text-xs, 11px)",
                        width: "7.0%",
                        minWidth: "72px",
                      }}
                    >
                      {m}
                    </th>
                  ))}
                  <th
                    style={{
                      padding: "6px 10px",
                      textAlign: "right",
                      fontWeight: 800,
                      width: "8.5%",
                      minWidth: "88px",
                      background: "#0047AB",
                      borderLeft: "1px solid #cbd5e1",
                    }}
                  >
                    {activeYear?.totalColHeader || "FY total"}
                  </th>
                </tr>

                {/* Row 2: Status row (Actual vs Forecast) with NO column header */}
                <tr style={{ background: "#ffffff", borderBottom: "1px solid #cbd5e1", fontSize: "var(--pma-text-2xs, 10.5px)" }}>
                  <td
                    className="scenario-col-first"
                    style={{
                      padding: "3px 8px",
                      position: "sticky",
                      left: 0,
                      background: "#ffffff",
                      zIndex: 3,
                      width: "240px",
                      minWidth: "240px",
                      border: "none",
                    }}
                  >
                    {/* Empty cell, NO Status label */}
                  </td>
                  {activeYear?.statusValues?.map((st, idx) => {
                    const raw = String(st || "").trim();
                    const text = raw.toLowerCase() === "actual" ? "Actual" : raw.toLowerCase() === "forecast" ? "Forecast" : raw;
                    const isAct = raw.toLowerCase() === "actual";
                    return (
                      <td
                        key={idx}
                        style={{
                          padding: "3px 4px",
                          textAlign: "right",
                          color: "#64748b",
                          fontStyle: "italic",
                          background: isAct ? "#f4f7fa" : "#ffffff",
                          width: "7.0%",
                          minWidth: "72px",
                          border: "none",
                        }}
                      >
                        {text}
                      </td>
                    );
                  })}
                  <td
                    style={{
                      padding: "3px 10px",
                      textAlign: "right",
                      background: "rgba(0, 71, 171, 0.04)",
                      width: "8.5%",
                      minWidth: "88px",
                      border: "none",
                      borderLeft: "1px solid #cbd5e1",
                    }}
                  />
                </tr>
              </thead>

              <tbody>
                {mutatedRows.map((row, rIdx) => {
                  const label = row.label;
                  const totalVal = row.totalVal;

                  // Detect if this spacer is the gap between Operating Profit % and Staff costs ratio
                  let prevLbl = "";
                  for (let k = rIdx - 1; k >= 0; k--) {
                    if (mutatedRows[k]?.label && mutatedRows[k].label.toLowerCase() !== "hide") {
                      prevLbl = mutatedRows[k].label.toLowerCase();
                      break;
                    }
                  }
                  let nextLbl = "";
                  for (let k = rIdx + 1; k < mutatedRows.length; k++) {
                    if (mutatedRows[k]?.label && mutatedRows[k].label.toLowerCase() !== "hide") {
                      nextLbl = mutatedRows[k].label.toLowerCase();
                      break;
                    }
                  }
                  const isOpToStaffGap =
                    (prevLbl.includes("operating profit %") || prevLbl.includes("operating profit margin")) &&
                    (nextLbl.includes("staff costs to") || nextLbl.includes("staff ratio"));

                  if ((label && label.toLowerCase() === "hide") || (!showNBToFind && isNBToFindLabel(label))) {
                    return null;
                  }

                  if (!label) {
                    const spacerHeight = isOpToStaffGap ? 18 : 6;
                    return (
                      <tr key={rIdx} style={{ height: `${spacerHeight}px`, lineHeight: 0 }}>
                        <td
                          className="scenario-col-first"
                          style={{
                            padding: 0,
                            background: "#ffffff",
                            position: "sticky",
                            left: 0,
                            zIndex: 2,
                            width: "240px",
                            minWidth: "240px",
                            border: "none",
                          }}
                        />
                        {headerMonths.map((_, mIdx) => {
                          const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                          const isAct = st === "actual";
                          return (
                            <td
                              key={mIdx}
                              style={{
                                padding: 0,
                                background: isAct ? "#f4f7fa" : "#ffffff",
                                border: "none",
                              }}
                            />
                          );
                        })}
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

                  const rowStyle = getRowStyle(label);
                  const isPercentageRow = label.includes("%") || label.toLowerCase().includes("ratio") || label.toLowerCase().includes("margin");
                  const totalBadge = isPercentageRow ? getMarginBadgeStyle(label, totalVal) : null;
                  const isMarginRow = Boolean(rowStyle.isMarginRow);

                  // Row height: narrower for KPI margin rows (21px) vs regular (25px) vs major (32px)
                  const rowHeight = rowStyle.isMajor ? "32px" : isMarginRow ? "21px" : "25px";
                  const fontSize = rowStyle.isMajor ? "13px" : isMarginRow ? "11px" : rowStyle.isHeader ? "11px" : "11.5px";
                  const expType = expansionsEnabled && !isYear0 && !rowStyle.isHeader
                    ? getPerformanceRowExpansionType(label, {
                        isNoGrossProfitMode,
                        isRestricted: Boolean(isSenior),
                        isRowRedacted: isScenarioRowRedacted(row),
                      })
                    : null;
                  const expRowKey = expType || String(rIdx);
                  const isRowExpanded = Boolean(expType && expandedRows[expRowKey]);
                  const toggleScenRow = () => {
                    if (!expType) return;
                    setExpandedRows((prev) => ({ ...prev, [expRowKey]: !prev[expRowKey] }));
                  };
                  const expNodes = isRowExpanded ? getScenarioRowExpNodes(row, expType, expRowKey) : [];

                  return (
                    <React.Fragment key={rIdx}>
                    <tr
                      style={{
                        height: rowHeight,
                        borderBottom: rowStyle.isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                        background: rowStyle.isMajor ? rowStyle.bg : "#ffffff",
                        fontWeight: rowStyle.bold ? 700 : 400,
                      }}
                    >
                      {/* Sticky Line Item */}
                      <td
                        className="scenario-col-first"
                        onClick={expType ? toggleScenRow : undefined}
                        style={{
                          padding: rowStyle.isHeader ? "5px 10px" : isMarginRow ? "2px 10px" : "4.5px 10px",
                          color: rowStyle.isMajor ? "#ffffff" : rowStyle.color,
                          fontSize: fontSize,
                          textTransform: rowStyle.isHeader ? "uppercase" : "none",
                          letterSpacing: rowStyle.isHeader ? "0.6px" : "normal",
                          paddingLeft: isMarginRow
                            ? "20px"
                            : !rowStyle.isHeader && !rowStyle.isMajor
                              ? "16px"
                              : "10px",
                          fontStyle: isPercentageRow ? "italic" : "normal",
                          position: "sticky",
                          left: 0,
                          background: rowStyle.isMajor ? rowStyle.bg : "#ffffff",
                          borderLeft: isMarginRow && rowStyle.accentBar ? `4px solid ${rowStyle.accentBar}` : "none",
                          zIndex: 2,
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                          width: "240px",
                          minWidth: "240px",
                          maxWidth: "240px",
                          cursor: expType ? "pointer" : "default",
                          boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                        }}
                        title={label}
                      >
                        {expType && (
                          <SubtleExpansionArrow
                            isExpanded={isRowExpanded}
                            onToggle={toggleScenRow}
                            isMajor={Boolean(rowStyle.isMajor)}
                            label={label}
                          />
                        )}
                        {isMobileLabels ? formatConciseMobileFinLabel(label) : label}
                      </td>

                      {/* 12 Month Values */}
                      {row.monthlyValues?.map((val, mIdx) => {
                        const mBadge = isPercentageRow ? getMarginBadgeStyle(label, val) : null;
                        const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                        const normMetric = normalizeComparisonMetric(label);
                        const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                        const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && val && val !== "—" && val !== "" && Math.abs(parseMoney(val, thousandsSeparator)) >= 0.001);
                        const monthLabel = headerMonths[mIdx] || `Month ${mIdx + 1}`;
                        const displayVal = val === "—" ? "" : formatCurrencyString(val, null, currencySymbol, thousandsSeparator);
                        const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                        const isAct = st === "actual";
                        const colBg = isAct ? "#f4f7fa" : "#ffffff";
                        const cellSnap = !rowStyle.isHeader && displayVal ? buildScenarioCellCompareSnapshot(row, mIdx, monthLabel) : null;
                        const selOrder = cellSnap ? compareApi?.getSelectionOrder(cellSnap.id) || 0 : 0;
                        const canCompareCell = Boolean(compareApi?.isCompareMode && cellSnap);
                        const cellCompareStyle = getCompareCellOverlayStyle({
                          isSelected: selOrder > 0,
                          isMajor: Boolean(rowStyle.isMajor),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(cellSnap),
                        });

                        // If major row: solid band, transparent cell
                        if (rowStyle.isMajor) {
                          return (
                            <td
                              key={mIdx}
                              onMouseDown={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              }}
                              onClick={(e) => {
                                if (cellSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(cellSnap);
                                  return;
                                }
                                if (isClickable) handleCellClick(e, label, val, mIdx, monthLabel, rIdx);
                              }}
                              style={{
                                padding: "4.5px 4px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: "var(--pma-text-sm, 13px)",
                                fontWeight: 700,
                                background: "transparent",
                                cursor: isClickable || canCompareCell ? "pointer" : "default",
                                textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                textUnderlineOffset: "2px",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                ...cellCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={selOrder} isMajor={true} />
                              {displayVal}
                            </td>
                          );
                        }

                        // If KPI margin row: narrower, with column-colored border buffer
                        if (isMarginRow) {
                          return (
                            <td
                              key={mIdx}
                              onMouseDown={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              }}
                              onClick={(e) => {
                                if (cellSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(cellSnap);
                                }
                              }}
                              style={{
                                padding: "1px 2px",
                                background: colBg,
                                textAlign: "right",
                                height: "21px",
                                cursor: canCompareCell ? "pointer" : "default",
                                ...cellCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={selOrder} isMajor={false} />
                              <div
                                style={{
                                  display: "inline-block",
                                  width: "100%",
                                  padding: "1.5px 3px",
                                  borderRadius: "4px",
                                  background: mBadge ? mBadge.bg : "transparent",
                                  color: mBadge ? mBadge.color : "#0047AB",
                                  border: mBadge ? `1.5px solid ${colBg}` : "none",
                                  fontStyle: "italic",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: mBadge ? 700 : 400,
                                  fontVariantNumeric: "tabular-nums",
                                  boxSizing: "border-box",
                                }}
                              >
                                {displayVal}
                              </div>
                            </td>
                          );
                        }

                        // Regular data row
                        return (
                          <td
                            key={mIdx}
                            onMouseDown={(e) => {
                              if (cellSnap) compareApi?.handleCompareMouseDown?.(e, cellSnap);
                            }}
                            onClick={(e) => {
                              if (cellSnap && compareApi?.shouldInterceptCellClick(e)) {
                                e.stopPropagation();
                                compareApi.toggleFigure(cellSnap);
                                return;
                              }
                              if (isClickable) handleCellClick(e, label, val, mIdx, monthLabel, rIdx);
                            }}
                            style={{
                              padding: "4.5px 4px",
                              textAlign: "right",
                              color: rowStyle.color,
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: rowStyle.bold ? 700 : 400,
                              background: colBg,
                              cursor: isClickable || canCompareCell ? "pointer" : "default",
                              textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                              ...cellCompareStyle,
                            }}
                            onMouseEnter={(e) => {
                              if (cellSnap) compareApi?.handleCompareMouseEnter?.(e, cellSnap);
                              if (isClickable || canCompareCell) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable || canCompareCell) e.currentTarget.style.filter = "none";
                            }}
                          >
                            <CompareSelectionBadge order={selOrder} isMajor={false} />
                            {rowStyle.isHeader ? "" : displayVal}
                          </td>
                        );
                      })}

                      {/* Total Column (Continuous unbroken Total column shading) */}
                      {(() => {
                        const ddType = !isPercentageRow && !rowStyle.isHeader ? getDeepDiveType(label, { isNoGrossProfitMode }) : null;
                        const normMetric = normalizeComparisonMetric(label);
                        const isCompositeRow = COMPOSITE_METRIC_KEYS.has(normMetric.metricKey);
                        const isClickable = !isYear0 && Boolean((ddType || isCompositeRow) && totalVal && totalVal !== "—" && totalVal !== "" && Math.abs(parseMoney(totalVal, thousandsSeparator)) >= 0.001);
                        const displayTotal = totalVal === "—" ? "" : formatCurrencyString(totalVal, null, currencySymbol, thousandsSeparator);
                        const totalColBg = "rgba(0, 71, 171, 0.04)";
                        const totalPeriodLabel = `${activeYear?.fyLabel || "FY"} Total`;
                        const totalSnap = !rowStyle.isHeader && displayTotal ? buildScenarioCellCompareSnapshot(row, -1, totalPeriodLabel) : null;
                        const totalSelOrder = totalSnap ? compareApi?.getSelectionOrder(totalSnap.id) || 0 : 0;
                        const canCompareTotal = Boolean(compareApi?.isCompareMode && totalSnap);
                        const totalCompareStyle = getCompareCellOverlayStyle({
                          isSelected: totalSelOrder > 0,
                          isMajor: Boolean(rowStyle.isMajor),
                          isCompareMode: Boolean(compareApi?.isCompareMode),
                          isSelectable: Boolean(totalSnap),
                        });

                        if (rowStyle.isMajor) {
                          return (
                            <td
                              onMouseDown={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              }}
                              onClick={(e) => {
                                if (totalSnap && compareApi?.shouldInterceptCellClick(e)) {
                                  e.stopPropagation();
                                  compareApi.toggleFigure(totalSnap);
                                  return;
                                }
                                if (isClickable) handleCellClick(e, label, totalVal, -1, totalPeriodLabel, rIdx);
                              }}
                              style={{
                                padding: "4.5px 10px",
                                textAlign: "right",
                                color: "#ffffff",
                                fontSize: "var(--pma-text-sm, 13px)",
                                fontWeight: 800,
                                background: "transparent",
                                borderLeft: "1px solid #cbd5e1",
                                cursor: isClickable || canCompareTotal ? "pointer" : "default",
                                textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed rgba(255,255,255,0.6) 1px" : "none",
                                textUnderlineOffset: "2px",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                                ...totalCompareStyle,
                              }}
                            >
                              <CompareSelectionBadge order={totalSelOrder} isMajor={true} />
                              {displayTotal}
                            </td>
                          );
                        }

                        if (isMarginRow) {
                          return (
                            <td
                              onMouseDown={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                              }}
                              onMouseEnter={(e) => {
                                if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              }}
                              onClick={(e) => {
                                if (totalSnap && compareApi?.shouldInterceptCellClick(e)) {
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
                                  background: totalBadge ? totalBadge.bg : "transparent",
                                  color: totalBadge ? totalBadge.color : "#0047AB",
                                  border: totalBadge ? `1.5px solid ${totalColBg}` : "none",
                                  fontStyle: "italic",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  fontVariantNumeric: "tabular-nums",
                                  boxSizing: "border-box",
                                }}
                              >
                                {displayTotal}
                              </div>
                            </td>
                          );
                        }

                        return (
                          <td
                            onMouseDown={(e) => {
                              if (totalSnap) compareApi?.handleCompareMouseDown?.(e, totalSnap);
                            }}
                            onClick={(e) => {
                              if (totalSnap && compareApi?.shouldInterceptCellClick(e)) {
                                e.stopPropagation();
                                compareApi.toggleFigure(totalSnap);
                                return;
                              }
                              if (isClickable) handleCellClick(e, label, totalVal, -1, totalPeriodLabel, rIdx);
                            }}
                            style={{
                              padding: "4.5px 10px",
                              textAlign: "right",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: rowStyle.bold ? 700 : 600,
                              background: totalColBg,
                              borderLeft: "1px solid #cbd5e1",
                              cursor: isClickable || canCompareTotal ? "pointer" : "default",
                              textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                              textUnderlineOffset: "2px",
                              whiteSpace: "nowrap",
                              fontVariantNumeric: "tabular-nums",
                              transition: "background-color 0.15s ease",
                              ...totalCompareStyle,
                            }}
                            onMouseEnter={(e) => {
                              if (totalSnap) compareApi?.handleCompareMouseEnter?.(e, totalSnap);
                              if (isClickable || canCompareTotal) e.currentTarget.style.filter = "brightness(0.92)";
                            }}
                            onMouseLeave={(e) => {
                              if (isClickable || canCompareTotal) e.currentTarget.style.filter = "none";
                            }}
                          >
                            <CompareSelectionBadge order={totalSelOrder} isMajor={false} />
                            {rowStyle.isHeader ? "" : displayTotal}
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
                        monthStatuses={activeYear?.statusValues || []}
                        colCount={headerMonths.length}
                        hasTotalCol={true}
                        currencySymbol={currencySymbol}
                        thousandsSeparator={thousandsSeparator}
                        isLoading={!keyData && isLoading}
                        compareApi={compareApi}
                        disableJobLinks={true}
                        buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                          const pLbl =
                            mIdx === -1
                              ? `${activeYear?.fyLabel || "FY"} total`
                              : headerMonths[mIdx] || `Month ${mIdx + 1}`;
                          return buildScenarioSubCompareSnapshot(label, node, mIdx, rawVal, pLbl);
                        }}
                        firstColClassName="scenario-col-first"
                        firstColBaseStyle={{ width: "240px", minWidth: "240px", maxWidth: "240px" }}
                        onCellPopoverClick={(e, node, mIdx, rawVal) => {
                          const pLbl =
                            mIdx === -1
                              ? `${activeYear?.fyLabel || "FY"} total`
                              : headerMonths[mIdx] || `Month ${mIdx + 1}`;
                          handleExpandedCellPopover(e, node, mIdx, rawVal, pLbl);
                        }}
                      />
                    )}
                    </React.Fragment>
                  );
                })}

                {showBelowOpProfit && scenarioBop && (() => {
                  const bop = scenarioBop;
                  const fyTotalPeriodLabel = `${activeYear?.fyLabel || "FY"} total`;
                  const fmtBopPct = (v) => `${Math.round((Number(v) || 0) * 100)}%`;

                  const bopRows = [
                    ...(bop.hasNonOpIncome
                      ? [{ key: "bop_non_op_inc", label: "Non-operating income", months: bop.nonOpIncomeMonths, total: bop.nonOpIncomeTotal, kind: "plain" }]
                      : []),
                    ...(bop.hasNonOpExpense
                      ? [{ key: "bop_non_op_exp", label: "Non-operating expenses", months: bop.nonOpExpenseMonths, total: bop.nonOpExpenseTotal, kind: "plain" }]
                      : []),
                    {
                      key: "bop_ct_mod",
                      label: "Corporation tax (modelled)",
                      months: bop.modelledTaxMonths,
                      total: bop.modelledTaxTotal,
                      kind: "tax",
                      taxKind: "modelled",
                      muted: Boolean(bop.hasActualBill),
                    },
                    ...(bop.hasActualBill
                      ? [{
                          key: "bop_ct_act",
                          label: "Corporation tax (actual)",
                          months: bop.actualTaxMonths,
                          total: bop.actualTaxTotal,
                          kind: "tax",
                          taxKind: "actual",
                          bold: true,
                        }]
                      : []),
                    { key: "bop_post_tax", label: "Post-tax profit", months: bop.postTaxProfitMonths, total: bop.postTaxProfitTotal, kind: "major" },
                    { key: "bop_post_tax_pct", label: "Post-tax profit %", months: bop.postTaxProfitPctMonths, total: bop.postTaxProfitPctTotal, kind: "pct" },
                  ];

                  return (
                    <>
                      <tr key="bop_spacer" style={{ height: "14px", lineHeight: 0 }}>
                        <td
                          className="scenario-col-first"
                          style={{
                            padding: 0,
                            background: "#ffffff",
                            position: "sticky",
                            left: 0,
                            zIndex: 2,
                            width: "240px",
                            minWidth: "240px",
                            maxWidth: "240px",
                            border: "none",
                          }}
                        />
                        {headerMonths.map((_, mIdx) => {
                          const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                          const isAct = st === "actual";
                          return <td key={mIdx} style={{ padding: 0, background: isAct ? "#f4f7fa" : "#ffffff", border: "none" }} />;
                        })}
                        <td
                          style={{
                            padding: 0,
                            background: "rgba(0, 71, 171, 0.04)",
                            border: "none",
                            borderLeft: "1px solid #cbd5e1",
                          }}
                        />
                      </tr>
                      {bopRows.map((br) => {
                        const isMajor = br.kind === "major";
                        const isPct = br.kind === "pct";
                        const isClickableTax = !isYear0 && br.kind === "tax";
                        const rowColor = isMajor ? "#ffffff" : br.muted ? "#64748b" : "#0047AB";
                        return (
                          <tr
                            key={br.key}
                            style={{
                              height: isMajor ? "32px" : isPct ? "21px" : "25px",
                              borderBottom: isMajor ? "2px solid #cbd5e1" : "1px solid #f1f5f9",
                              background: isMajor ? POST_TAX_PROFIT_BAR_BG : "#ffffff",
                              fontWeight: isMajor || br.bold ? 700 : 400,
                            }}
                          >
                            <td
                              className="scenario-col-first"
                              style={{
                                padding: isPct ? "2px 10px 2px 20px" : isMajor ? "4.5px 10px" : "4.5px 10px 4.5px 16px",
                                color: rowColor,
                                fontSize: isMajor ? "13px" : isPct ? "11px" : "11.5px",
                                fontStyle: isPct ? "italic" : "normal",
                                position: "sticky",
                                left: 0,
                                background: isMajor ? POST_TAX_PROFIT_BAR_BG : "#ffffff",
                                borderLeft: isPct ? `4px solid ${POST_TAX_PROFIT_ACCENT}` : "none",
                                zIndex: 2,
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                                width: "240px",
                                minWidth: "240px",
                                maxWidth: "240px",
                                boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                              }}
                              title={br.label}
                            >
                              {isMobileLabels ? formatConciseMobileFinLabel(br.label) : br.label}
                            </td>
                            {headerMonths.map((monthLabel, mIdx) => {
                              const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                              const isAct = st === "actual";
                              const rawM = Number(br.months?.[mIdx]) || 0;
                              const dispVal = isPct ? fmtBopPct(rawM) : formatMoney(rawM);
                              return (
                                <td
                                  key={mIdx}
                                  onClick={isClickableTax ? (e) => handleCorpTaxCellClick(e, br.taxKind, mIdx, monthLabel || `Month ${mIdx + 1}`) : undefined}
                                  style={{
                                    padding: isPct ? "1px 4px" : "4.5px 4px",
                                    textAlign: "right",
                                    color: rowColor,
                                    fontSize: isMajor ? "13px" : isPct ? "11px" : "11.5px",
                                    fontWeight: isMajor ? 700 : br.bold ? 700 : 400,
                                    fontStyle: isPct ? "italic" : "normal",
                                    background: isMajor ? "transparent" : isAct ? "#f4f7fa" : "#ffffff",
                                    cursor: isClickableTax ? "pointer" : "default",
                                    textDecoration: isClickableTax ? "underline dashed #94a3b8 1px" : "none",
                                    textUnderlineOffset: "2px",
                                    whiteSpace: "nowrap",
                                    fontVariantNumeric: "tabular-nums",
                                  }}
                                >
                                  {dispVal}
                                </td>
                              );
                            })}
                            <td
                              onClick={isClickableTax ? (e) => handleCorpTaxCellClick(e, br.taxKind, -1, fyTotalPeriodLabel) : undefined}
                              style={{
                                padding: isPct ? "1px 8px" : "4.5px 10px",
                                textAlign: "right",
                                color: rowColor,
                                fontSize: isMajor ? "13px" : isPct ? "11px" : "11.5px",
                                fontWeight: isMajor ? 800 : br.bold ? 700 : 600,
                                fontStyle: isPct ? "italic" : "normal",
                                background: isMajor ? "transparent" : "rgba(0, 71, 171, 0.04)",
                                borderLeft: "1px solid #cbd5e1",
                                cursor: isClickableTax ? "pointer" : "default",
                                textDecoration: isClickableTax ? "underline dashed #0047AB 1px" : "none",
                                textUnderlineOffset: "2px",
                                whiteSpace: "nowrap",
                                fontVariantNumeric: "tabular-nums",
                              }}
                            >
                              {isPct ? fmtBopPct(br.total) : formatMoney(br.total)}
                            </td>
                          </tr>
                        );
                      })}
                    </>
                  );
                })()}

                {scenarioBop && (
                  <tr key="bop_toggle_row" style={{ height: "24px", background: "#ffffff" }}>
                    <td
                      className="scenario-col-first"
                      style={{
                        padding: 0,
                        background: "#ffffff",
                        position: "sticky",
                        left: 0,
                        zIndex: 2,
                        width: "240px",
                        minWidth: "240px",
                        maxWidth: "240px",
                        border: "none",
                      }}
                    />
                    <td
                      colSpan={headerMonths.length}
                      style={{ padding: 0, background: "#ffffff", border: "none" }}
                    />
                    <td
                      style={{
                        padding: "2px 6px",
                        background: "rgba(0, 71, 171, 0.04)",
                        borderLeft: "1px solid #cbd5e1",
                        textAlign: "right",
                      }}
                    >
                      <BelowOperatingProfitToggle
                        expanded={showBelowOpProfit}
                        onToggle={() => setShowBelowOpProfit((prev) => !prev)}
                        hasActualBill={Boolean(scenarioBop?.hasActualBill)}
                        style={{ background: "transparent", borderTop: "none", padding: 0 }}
                      />
                    </td>
                  </tr>
                )}

                {/* Synchronized Financial Adjustments Section Divider Row */}
                <tr style={{ background: "#f8fafc", borderTop: "2px solid #cbd5e1", borderBottom: "1px solid #cbd5e1" }}>
                  <td
                    className="scenario-col-first"
                    style={{
                      padding: "8px 12px",
                      background: "#f8fafc",
                      position: "sticky",
                      left: 0,
                      zIndex: 2,
                      width: "240px",
                      minWidth: "240px",
                      maxWidth: "240px",
                      fontSize: "var(--pma-text-sm, 13px)",
                      fontWeight: 700,
                      color: "#0047AB",
                      whiteSpace: "nowrap",
                    }}
                  >
                    Scenario adjustments
                  </td>
                  <td
                    colSpan={headerMonths.length}
                    style={{
                      padding: "8px 12px",
                      fontSize: "var(--pma-text-xs, 11px)",
                      color: !isScenarioDataReady && error ? "#b91c1c" : "#64748b",
                      background: "#f8fafc",
                    }}
                  >
                    {isYear0 ? (
                      "Historical year — scenario adjustments are available for forecast financial years."
                    ) : !isScenarioDataReady && error ? (
                      <span style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span>Unable to load scenario data.</span>
                        {onRefresh && (
                          <button
                            type="button"
                            onClick={onRefresh}
                            style={{
                              padding: "2px 8px",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 600,
                              color: "#ffffff",
                              background: "#dc2626",
                              border: "none",
                              borderRadius: "4px",
                              cursor: "pointer",
                            }}
                          >
                            Try again
                          </button>
                        )}
                      </span>
                    ) : !isScenarioDataReady ? (
                      <span style={{ display: "inline-flex", alignItems: "center" }}>
                        <Spinner size={12} color="#0047AB" />
                        <span>Loading scenario data...</span>
                      </span>
                    ) : (
                      "Enter adjustments (+/-) to build your scenario"
                    )}
                  </td>
                  <td
                    style={{
                      padding: 0,
                      background: "rgba(0, 71, 171, 0.04)",
                      borderLeft: "1px solid #cbd5e1",
                    }}
                  />
                </tr>

                {!isYear0 && (
                  <>
                    {/* Include NB to Find Checkboxes */}
                    {showNBToFind && (
                      <tr style={{ borderBottom: "1px solid #f1f5f9", background: "#ffffff" }}>
                        <td className="scenario-col-first" style={{ padding: "6px 10px", fontWeight: 600, color: "#0047AB", position: "sticky", left: 0, background: "#ffffff", zIndex: 2, whiteSpace: "nowrap", width: "240px", minWidth: "240px", maxWidth: "240px", boxShadow: "2px 0 3px rgba(0,0,0,0.02)" }}>
                          <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                            <input
                              type="checkbox"
                              checked={adjs.nbChecked.every(Boolean)}
                              disabled={!isScenarioDataReady}
                              ref={(el) => {
                                if (el) {
                                  const checkedCount = adjs.nbChecked.filter(Boolean).length;
                                  el.indeterminate = checkedCount > 0 && checkedCount < 12;
                                }
                              }}
                              onChange={handleToggleMasterNB}
                              style={{
                                cursor: isScenarioDataReady ? "pointer" : "wait",
                                opacity: isScenarioDataReady ? 1 : 0.5,
                                width: "14px",
                                height: "14px",
                                accentColor: "#0047AB",
                              }}
                              title={isScenarioDataReady ? "Toggle all months" : "Loading scenario data"}
                            />
                            <span>{isMobileLabels ? "Include NB to find" : "Include NB to find?"}</span>
                          </div>
                        </td>
                        {headerMonths.map((_, mIdx) => {
                          const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                          const isAct = st === "actual";
                          return (
                            <td key={mIdx} style={{ padding: "4px 4px", textAlign: "center", background: isAct ? "#f4f7fa" : "#ffffff" }}>
                              <input
                                type="checkbox"
                                checked={adjs.nbChecked[mIdx]}
                                disabled={!isScenarioDataReady}
                                onChange={() => handleToggleNBMonth(mIdx)}
                                style={{
                                  cursor: isScenarioDataReady ? "pointer" : "wait",
                                  opacity: isScenarioDataReady ? 1 : 0.5,
                                  width: "14px",
                                  height: "14px",
                                  accentColor: "#0047AB",
                                }}
                              />
                            </td>
                          );
                        })}
                        <td style={{ padding: "6px 10px", textAlign: "right", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", background: "rgba(0, 71, 171, 0.04)", borderLeft: "1px solid #cbd5e1" }}>
                          {adjs.nbChecked.filter(Boolean).length}/12 months
                        </td>
                      </tr>
                    )}

                    {/* Monthly Scenario Adjustment Inputs */}
                    {buildScenarioManualAdjRows({ isIncomeMode, isNoGrossProfitMode, isSenior, showAddlPassthroughRow: scenDualFlags.showAddlPassthroughRow, manualAdjs }).map((adjRow) => (
                      <tr
                        key={adjRow.key}
                        style={{
                          ...(adjRow.hasBottomBorder ? { borderBottom: "1px solid #f1f5f9" } : {}),
                          background: "#ffffff",
                        }}
                      >
                        <td
                          className="scenario-col-first"
                          style={{
                            padding: "6px 10px",
                            color: "#0047AB",
                            position: "sticky",
                            left: 0,
                            background: "#ffffff",
                            zIndex: 2,
                            whiteSpace: "nowrap",
                            width: "240px",
                            minWidth: "240px",
                            maxWidth: "240px",
                            boxShadow: "2px 0 3px rgba(0,0,0,0.02)",
                          }}
                        >
                          {isMobileLabels ? formatConciseMobileFinLabel(adjRow.label) : adjRow.label}
                        </td>
                        {headerMonths.map((_, mIdx) => {
                          const st = String(activeYear?.statusValues?.[mIdx] || "").trim().toLowerCase();
                          const isAct = st === "actual";
                          const rawStr = rawAdjInputs[adjRow.key][mIdx];
                          const inputVal =
                            rawStr !== undefined
                              ? rawStr
                              : manualAdjs[adjRow.key][mIdx]
                                ? thousandsSeparator === "."
                                  ? String(manualAdjs[adjRow.key][mIdx]).replace(".", ",")
                                  : String(manualAdjs[adjRow.key][mIdx])
                                : "";
                          return (
                            <td key={mIdx} style={{ padding: "3px 3px", background: isAct ? "#f4f7fa" : "#ffffff" }}>
                              <input
                                type="text"
                                value={inputVal}
                                disabled={!isScenarioDataReady}
                                onChange={(e) => handleAdjMonthChange(adjRow.key, mIdx, e.target.value)}
                                placeholder="0"
                                title={isScenarioDataReady ? undefined : "Loading scenario data"}
                                style={{
                                  ...gridInputStyle,
                                  background: isScenarioDataReady ? "#ffffff" : "#f1f5f9",
                                  cursor: isScenarioDataReady ? "text" : "wait",
                                  opacity: isScenarioDataReady ? 1 : 0.65,
                                }}
                              />
                            </td>
                          );
                        })}
                        <td
                          style={{
                            padding: "6px 10px",
                            textAlign: "right",
                            fontWeight: 700,
                            color: "#0047AB",
                            background: "rgba(0, 71, 171, 0.04)",
                            borderLeft: "1px solid #cbd5e1",
                          }}
                        >
                          {formatMoney(manualAdjs[adjRow.key].reduce((a, b) => a + b, 0))}
                        </td>
                      </tr>
                    ))}
                  </>
                )}
              </tbody>
            </table>
          </div>
        </div>
      </div>
      </>
      )}
      </div>

      {/* 2. PIPELINE SECTION: Pipeline Table (Exact 10 Columns Matching Original WebApp) */}
      {viewMode === "pnl" && (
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
        <div
          style={{
            padding: "0.75rem 1rem",
            background: "#f8fafc",
            borderBottom: "1px solid #cbd5e1",
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "12px",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "14px", flexWrap: "wrap" }}>
            <h3 style={{ margin: 0, color: "#1e293b", fontSize: "var(--pma-text-lg, 16px)", fontWeight: 700 }}>
              Pipeline
            </h3>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <label htmlFor="scenario-sort-select" style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 500, color: "#64748b" }}>
                Sort by:
              </label>
              <select
                id="scenario-sort-select"
                value={pipelineSort}
                onChange={(e) => setPipelineSort(e.target.value)}
                style={{
                  padding: "4px 8px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#ffffff",
                  color: "#1e293b",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 500,
                  cursor: "pointer",
                }}
              >
                <option value="likelihood-desc">Likelihood (descending)</option>
                <option value="likelihood-asc">Likelihood (ascending)</option>
                <option value="startDate-desc">Job start date (descending)</option>
                <option value="startDate-asc">Job start date (ascending)</option>
                <option value="client-asc">Client name</option>
              </select>
            </div>
          </div>
        </div>

        <div className="scenario-pipeline-desktop-wrap" style={{ overflowX: "auto", width: "100%", WebkitOverflowScrolling: "touch" }}>
          <table
            className="scenario-pipeline-table"
            style={{
              width: "100%",
              borderCollapse: "collapse",
              background: "#ffffff",
              textAlign: "left",
              fontSize: "var(--pma-text-sm, 13px)",
            }}
          >
            <thead style={{ background: "#f1f5f9", color: "#475569" }}>
              <tr>
                {/* Column 1: Include with Master Checkbox */}
                <th style={{ padding: "10px 8px", borderBottom: "1px solid #cbd5e1", textAlign: "center", width: "70px" }}>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "4px" }}>
                    <input
                      type="checkbox"
                      checked={allIncluded}
                      disabled={isYear0 || unconfirmedJobs.length === 0}
                      ref={(el) => {
                        if (el) el.indeterminate = someIncluded;
                      }}
                      onChange={toggleAllIncluded}
                      style={{
                        width: "16px",
                        height: "16px",
                        cursor: (isYear0 || unconfirmedJobs.length === 0) ? "not-allowed" : "pointer",
                        opacity: (isYear0 || unconfirmedJobs.length === 0) ? 0.4 : 1,
                        accentColor: "#0047AB",
                      }}
                      title="Include all in pipeline"
                    />
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600 }}>Include</span>
                  </div>
                </th>

                {/* Column 2: Assume Conf with Master Checkbox */}
                <th style={{ padding: "10px 8px", borderBottom: "1px solid #cbd5e1", textAlign: "center", width: "85px" }}>
                  <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: "4px" }}>
                    <input
                      type="checkbox"
                      checked={allConfirmed}
                      disabled={isYear0 || pipelineJobs.length === 0}
                      ref={(el) => {
                        if (el) el.indeterminate = someConfirmed;
                      }}
                      onChange={toggleAllConfirmed}
                      style={{
                        width: "16px",
                        height: "16px",
                        cursor: (isYear0 || pipelineJobs.length === 0) ? "not-allowed" : "pointer",
                        opacity: (isYear0 || pipelineJobs.length === 0) ? 0.4 : 1,
                        accentColor: "#0047AB",
                      }}
                      title="Assume all confirmed"
                    />
                    <span style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, whiteSpace: "nowrap" }}>Assume conf</span>
                  </div>
                </th>

                {/* Column 3: Client */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  Client
                </th>

                {/* Column 4: Job Name */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  Job name
                </th>

                {/* Column 5: Type */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  Type
                </th>

                {/* Column 6: Start */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  Start
                </th>

                {/* Column 7: End */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  End
                </th>

                {/* Column 8: Likelihood */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", fontWeight: 600 }}>
                  Likelihood
                </th>

                {/* Column 9: Income / Revenue */}
                <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", textAlign: "right", fontWeight: 600 }}>
                  {isIncomeMode ? "Income" : "Revenue"}
                </th>

                {/* Column 10: Direct / Pass-through costs */}
                {scenDcUi.showJobDirectCosts && (
                  <th style={{ padding: "10px 12px", borderBottom: "1px solid #cbd5e1", textAlign: "right", fontWeight: 600 }}>
                    {scenDcUi.jobDirectCostsLabel}
                  </th>
                )}
              </tr>
            </thead>

            <tbody>
              {sortedPipelineJobs.length === 0 ? (
                isJobsLoading ? (
                  [0, 1, 2, 3, 4, 5].map((rIdx) => (
                    <tr key={`pipe-skel-${rIdx}`} style={{ borderBottom: "1px solid #f1f5f9" }}>
                      <td style={{ padding: "10px 8px", textAlign: "center" }}>
                        <div style={{ display: "flex", justifyContent: "center" }}>
                          <Skeleton width="16px" height="16px" borderRadius="4px" />
                        </div>
                      </td>
                      <td style={{ padding: "10px 8px", textAlign: "center" }}>
                        <div style={{ display: "flex", justifyContent: "center" }}>
                          <Skeleton width="16px" height="16px" borderRadius="4px" />
                        </div>
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width={rIdx % 2 === 0 ? "68%" : "55%"} height="13px" borderRadius="3px" />
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width={rIdx % 2 === 0 ? "75%" : "62%"} height="13px" borderRadius="3px" />
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width="58px" height="20px" borderRadius="999px" />
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width="72px" height="13px" borderRadius="3px" />
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width="72px" height="13px" borderRadius="3px" />
                      </td>
                      <td style={{ padding: "10px 12px" }}>
                        <Skeleton width="38px" height="13px" borderRadius="3px" />
                      </td>
                      <td style={{ padding: "10px 12px", textAlign: "right" }}>
                        <div style={{ display: "flex", justifyContent: "flex-end" }}>
                          <Skeleton width="64px" height="13px" borderRadius="3px" />
                        </div>
                      </td>
                      {scenDcUi.showJobDirectCosts && (
                        <td style={{ padding: "10px 12px", textAlign: "right" }}>
                          <div style={{ display: "flex", justifyContent: "flex-end" }}>
                            <Skeleton width="50px" height="13px" borderRadius="3px" />
                          </div>
                        </td>
                      )}
                    </tr>
                  ))
                ) : !keyData && error ? (
                  <tr>
                    <td colSpan={scenDcUi.showJobDirectCosts ? 10 : 9} style={{ padding: "2.5rem", textAlign: "center", color: "#b91c1c" }}>
                      <div style={{ display: "inline-flex", alignItems: "center", gap: "10px" }}>
                        <span>Unable to load pipeline data.</span>
                        {onRefresh && (
                          <button
                            type="button"
                            onClick={onRefresh}
                            style={{
                              padding: "5px 12px",
                              background: "#dc2626",
                              color: "#ffffff",
                              border: "none",
                              borderRadius: "6px",
                              cursor: "pointer",
                              fontSize: "var(--pma-text-sm, 12px)",
                              fontWeight: 600,
                            }}
                          >
                            Try again
                          </button>
                        )}
                      </div>
                    </td>
                  </tr>
                ) : (
                  <tr>
                    <td colSpan={scenDcUi.showJobDirectCosts ? 10 : 9} style={{ padding: "3rem", textAlign: "center", color: "#64748b" }}>
                      No pipeline deals found.
                    </td>
                  </tr>
                )
              ) : (
                sortedPipelineJobs.map((job, idx) => {
                  const isConf = isJobInScenarioSet(confirmedJobIds, job);
                  const isUnchecked = isJobInScenarioSet(disabledJobIds, job);
                  const isIncluded = !isUnchecked && !isConf;

                  const isRetainer = String(job.projectRetainer || job.type || "").toLowerCase().includes("retain");
                  const typeBg = isRetainer ? "#dbeafe" : "#f3e8ff";
                  const typeColor = isRetainer ? "#1e40af" : "#6b21a8";

                  let likelihoodDisp = job.likelihood || "";
                  const parsedLikelihood = parseFloat(String(likelihoodDisp).replace("%", ""));
                  if (!isNaN(parsedLikelihood)) {
                    likelihoodDisp = `${Math.round(parsedLikelihood <= 1 && !String(job.likelihood).includes("%") ? parsedLikelihood * 100 : parsedLikelihood)}%`;
                  } else {
                    likelihoodDisp = "—";
                  }

                  return (
                    <tr
                      key={job.jobUuid || job.id || idx}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        backgroundColor: isConf ? "#f8fafc" : "transparent",
                      }}
                    >
                      {/* Checkbox 1: Include */}
                      <td style={{ padding: "10px 8px", textAlign: "center" }}>
                        <input
                          type="checkbox"
                          checked={isIncluded}
                          disabled={isYear0 || isConf}
                          onChange={() => toggleJobIncluded(job)}
                          style={{
                            width: "16px",
                            height: "16px",
                            cursor: (isYear0 || isConf) ? "not-allowed" : "pointer",
                            opacity: (isYear0 || isConf) ? "0.4" : "1",
                            accentColor: "#0047AB",
                          }}
                        />
                      </td>

                      {/* Checkbox 2: Assume Conf */}
                      <td style={{ padding: "10px 8px", textAlign: "center" }}>
                        <input
                          type="checkbox"
                          checked={isConf}
                          disabled={isYear0}
                          onChange={() => toggleJobConfirmed(job)}
                          style={{
                            width: "16px",
                            height: "16px",
                            cursor: isYear0 ? "not-allowed" : "pointer",
                            opacity: isYear0 ? "0.4" : "1",
                            accentColor: "#0047AB",
                          }}
                        />
                      </td>

                      {/* Client */}
                      <td style={{ padding: "10px 12px", fontWeight: 600, color: isConf ? "#64748b" : "#0f172a" }}>
                        {formatClientNameDisplay(job.client)}
                      </td>

                      {/* Job Name */}
                      <td style={{ padding: "10px 12px", color: "#334155" }}>
                        {job.jobName}
                      </td>

                      {/* Type Badge */}
                      <td style={{ padding: "10px 12px" }}>
                        <span
                          style={{
                            background: typeBg,
                            color: typeColor,
                            padding: "3px 8px",
                            borderRadius: "999px",
                            fontSize: "var(--pma-text-xs, 11px)",
                            fontWeight: 700,
                            whiteSpace: "nowrap",
                          }}
                        >
                          {job.projectRetainer || (isRetainer ? "Retainer" : "Project")}
                        </span>
                      </td>

                      {/* Start Date */}
                      <td style={{ padding: "10px 12px", color: "#475569", whiteSpace: "nowrap" }}>
                        <JobPushedDateText job={job} field="start" formatDate={formatDateDisplay} />
                      </td>

                      {/* End Date */}
                      <td style={{ padding: "10px 12px", color: "#475569", whiteSpace: "nowrap" }}>
                        <JobPushedDateText job={job} field="end" formatDate={formatDateDisplay} />
                      </td>

                      {/* Likelihood */}
                      <td style={{ padding: "10px 12px", color: "#0f172a", fontWeight: 500 }}>
                        {likelihoodDisp}
                      </td>

                      {/* Revenue */}
                      <td style={{ padding: "10px 12px", textAlign: "right", fontWeight: 600, color: "#0f172a" }}>
                        {formatMoney(job.revenue || job.revNum, 2)}
                        {Number(job.commissionSummary?.totalUnweightedCommission) > 0 && (
                          <div style={{ marginTop: "3px" }}>
                            <span
                              title={`Linked commission: ${formatMoney(job.commissionSummary.totalEffectiveCommission ?? 0, 2)} weighted baseline (${formatMoney(job.commissionSummary.totalUnweightedCommission, 2)} at 100% assumed confirmed)`}
                              style={{
                                display: "inline-block",
                                background: "#eef2ff",
                                color: "#3730a3",
                                border: "1px solid #c7d2fe",
                                padding: "1px 6px",
                                borderRadius: "6px",
                                fontSize: "var(--pma-text-2xs, 10.5px)",
                                fontWeight: 600,
                                whiteSpace: "nowrap",
                              }}
                            >
                              Comm: {formatMoney(job.commissionSummary.totalUnweightedCommission, 2)}
                            </span>
                          </div>
                        )}
                      </td>

                      {/* Direct Costs */}
                      {scenDcUi.showJobDirectCosts && (
                        <td title={formatScenarioJobDualTooltip(job, formatMoney, thousandsSeparator, scenDcUi.hasBoth, scenDualFlags)} style={{ padding: "10px 12px", textAlign: "right", fontWeight: 600, color: "#0f172a" }}>
                          {formatMoney(job.directCosts || job.dcNum, 2)}
                        </td>
                      )}
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Mobile Pipeline Deal Cards (<= 768px) */}
        <div className="scenario-pipeline-mobile-list">
          {sortedPipelineJobs.length > 0 && (
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "8px 12px",
                background: "#f1f5f9",
                borderBottom: "1px solid #e2e8f0",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                color: "#334155",
              }}
            >
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: isYear0 || unconfirmedJobs.length === 0 ? "not-allowed" : "pointer" }}>
                <input
                  type="checkbox"
                  checked={allIncluded}
                  disabled={isYear0 || unconfirmedJobs.length === 0}
                  onChange={toggleAllIncluded}
                  style={{ width: "15px", height: "15px", accentColor: "#0047AB", margin: 0 }}
                />
                <span>Include all</span>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: "6px", cursor: isYear0 || pipelineJobs.length === 0 ? "not-allowed" : "pointer" }}>
                <input
                  type="checkbox"
                  checked={allConfirmed}
                  disabled={isYear0 || pipelineJobs.length === 0}
                  onChange={toggleAllConfirmed}
                  style={{ width: "15px", height: "15px", accentColor: "#0047AB", margin: 0 }}
                />
                <span>Assume all conf.</span>
              </label>
            </div>
          )}

          {sortedPipelineJobs.length === 0 ? (
            <div style={{ padding: "1.5rem 1rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13px)" }}>
              {isJobsLoading ? "Loading pipeline deals..." : !keyData && error ? "Unable to load pipeline data." : "No pipeline deals found."}
            </div>
          ) : (
            sortedPipelineJobs.map((job, idx) => {
              const isConf = isJobInScenarioSet(confirmedJobIds, job);
              const isUnchecked = isJobInScenarioSet(disabledJobIds, job);
              const isIncluded = !isUnchecked && !isConf;
              const isRetainer = String(job.projectRetainer || job.type || "").toLowerCase().includes("retain");
              const typeBg = isRetainer ? "#dbeafe" : "#f3e8ff";
              const typeColor = isRetainer ? "#1e40af" : "#6b21a8";
              let likelihoodDisp = job.likelihood || "";
              const parsedLikelihood = parseFloat(String(likelihoodDisp).replace("%", ""));
              if (!isNaN(parsedLikelihood)) {
                likelihoodDisp = `${Math.round(parsedLikelihood <= 1 && !String(job.likelihood).includes("%") ? parsedLikelihood * 100 : parsedLikelihood)}%`;
              } else {
                likelihoodDisp = "—";
              }
              const dcNum = parseMoney(job.directCosts || job.dcNum, thousandsSeparator);
              return (
                <div
                  key={`m_${job.jobUuid || job.id || idx}`}
                  style={{
                    padding: "10px 12px",
                    borderBottom: idx === sortedPipelineJobs.length - 1 ? "none" : "1px solid #e2e8f0",
                    background: isConf ? "#f8fafc" : "#ffffff",
                    display: "flex",
                    flexDirection: "column",
                    gap: "5px",
                  }}
                >
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "10px" }}>
                    <div style={{ minWidth: 0, overflow: "hidden" }}>
                      <div style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13px)", color: isConf ? "#64748b" : "#0f172a", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {formatClientNameDisplay(job.client)}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#475569", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                        {job.jobName}
                      </div>
                    </div>
                    <div style={{ textAlign: "right", flexShrink: 0 }}>
                      <div style={{ fontWeight: 700, fontSize: "var(--pma-text-base, 13.5px)", color: "#0047AB", fontVariantNumeric: "tabular-nums" }}>
                        {formatMoney(job.revenue || job.revNum, 0)}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", fontWeight: 600, color: "#475569" }}>
                        {likelihoodDisp}
                      </div>
                    </div>
                  </div>
                  <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", flexWrap: "wrap", fontSize: "var(--pma-text-xs, 11px)", color: "#64748b" }}>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                      <span style={{ background: typeBg, color: typeColor, padding: "1px 6px", borderRadius: "999px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700 }}>
                        {job.projectRetainer || (isRetainer ? "Retainer" : "Project")}
                      </span>
                      <span>
                        <JobPushedDateRange job={job} formatDate={formatDateDisplay} />
                      </span>
                      {dcNum > 0.005 && (
                        <span title={formatScenarioJobDualTooltip(job, formatMoney, thousandsSeparator, scenDcUi.hasBoth, scenDualFlags)}>· Costs {formatMoney(dcNum, 0)}</span>
                      )}
                    </div>
                    <div style={{ display: "inline-flex", alignItems: "center", gap: "10px" }}>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: isConf ? "#94a3b8" : "#334155", cursor: isYear0 || isConf ? "not-allowed" : "pointer" }}>
                        <input
                          type="checkbox"
                          checked={isIncluded}
                          disabled={isYear0 || isConf}
                          onChange={() => toggleJobIncluded(job)}
                          style={{ width: "15px", height: "15px", accentColor: "#0047AB", margin: 0 }}
                        />
                        <span>Include</span>
                      </label>
                      <label style={{ display: "inline-flex", alignItems: "center", gap: "4px", fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#334155", cursor: isYear0 ? "not-allowed" : "pointer" }}>
                        <input
                          type="checkbox"
                          checked={isConf}
                          disabled={isYear0}
                          onChange={() => toggleJobConfirmed(job)}
                          style={{ width: "15px", height: "15px", accentColor: "#0047AB", margin: 0 }}
                        />
                        <span>Assume conf.</span>
                      </label>
                    </div>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </div>
      )}

      {/* 3. BOTTOM SECTION: Role and Hire Planner & Recurring Adjustments */}
      {viewMode === "pnl" && (
        <ScenariosMultiYearPlanners
          years={years}
          roleHires={roleHires}
          setRoleHires={setRoleHires}
          recurringAdjustments={recurringAdjustments}
          setRecurringAdjustments={setRecurringAdjustments}
          isSenior={Boolean(isSenior)}
          isReadOnly={isReadOnly}
          isYear0={isYear0}
          isScenarioDataReady={isScenarioDataReady}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          showAddlPassthroughRow={scenDualFlags.showAddlPassthroughRow}
          isIncomeMode={isIncomeMode}
        />
      )}

      {confirmResetOpen && (() => {
        const modal = (
          <div
            role="dialog"
            aria-modal="true"
            aria-labelledby="scenarios-reset-confirm-title"
            onClick={() => setConfirmResetOpen(false)}
            style={{
              position: "fixed",
              inset: 0,
              background: "rgba(15, 23, 42, 0.55)",
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              zIndex: 9999,
              padding: "calc(16px + env(safe-area-inset-top, 0px)) calc(16px + env(safe-area-inset-right, 0px)) calc(16px + env(safe-area-inset-bottom, 0px)) calc(16px + env(safe-area-inset-left, 0px))", boxSizing: "border-box",
              fontFamily: "var(--font-pulse-sans)",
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
              <div
                style={{
                  padding: "14px 18px",
                  background: "#f8fafc",
                  borderBottom: "1px solid #e2e8f0",
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                }}
              >
                <h3
                  id="scenarios-reset-confirm-title"
                  style={{ margin: 0, fontSize: "var(--pma-text-lg, 15px)", fontWeight: 700, color: "#0f172a" }}
                >
                  Reset scenario
                </h3>
                <button
                  type="button"
                  aria-label="Close"
                  onClick={() => setConfirmResetOpen(false)}
                  style={{
                    background: "none",
                    border: "none",
                    color: "#64748b",
                    fontSize: "var(--pma-text-xl, 18px)",
                    lineHeight: 1,
                    cursor: "pointer",
                    padding: "2px 4px",
                  }}
                >
                  ×
                </button>
              </div>
              <div style={{ padding: "16px 18px" }}>
                <p style={{ margin: "0 0 8px", fontSize: "var(--pma-text-base, 13px)", fontWeight: 600, color: "#1e293b" }}>
                  Are you sure you want to reset this scenario?
                </p>
                <p style={{ margin: 0, fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b", lineHeight: 1.45 }}>
                  {activeScenarioId
                    ? "All unsaved changes and adjustments will be cleared, returning to the baseline forecast. Your saved scenario will not be deleted."
                    : "All adjustments, pipeline selections, role hires, and recurring adjustments will be cleared, returning to the baseline forecast."}
                </p>
                <div style={{ display: "flex", justifyContent: "flex-end", gap: "10px", marginTop: "18px" }}>
                  <button
                    type="button"
                    onClick={() => setConfirmResetOpen(false)}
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
                    onClick={() => {
                      setConfirmResetOpen(false);
                      handleResetScenarios();
                    }}
                    style={{
                      padding: "7px 16px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#dc2626",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-base, 13px)",
                      fontWeight: 600,
                      cursor: "pointer",
                    }}
                  >
                    Reset scenario
                  </button>
                </div>
              </div>
            </div>
          </div>
        );
        return typeof document !== "undefined" ? createPortal(modal, document.body) : modal;
      })()}

      <style jsx>{`
        .portal-table-scroll-hint,
        .scenario-pipeline-mobile-list {
          display: none;
        }
        @media (max-width: 1024px) {
          .scenario-col-first,
          :global(.scenario-col-first) {
            width: 175px !important;
            min-width: 175px !important;
            max-width: 175px !important;
          }
          .scenarios-main-table {
            min-width: 1115px !important;
          }
        }
        @media (max-width: 768px) {
          .portal-table-scroll-hint {
            display: none !important;
          }
          .scenario-pipeline-desktop-wrap {
            display: none !important;
          }
          .scenario-pipeline-mobile-list {
            display: flex !important;
            flex-direction: column;
          }
        }
        @media (max-width: 640px) {
          .portal-title-row h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .scenarios-main-table {
            width: calc(var(--scen-sticky-w, 136px) + (var(--scen-month-count, 12) + 1) * var(--scen-month-w, 76px)) !important;
            min-width: calc(var(--scen-sticky-w, 136px) + (var(--scen-month-count, 12) + 1) * var(--scen-month-w, 76px)) !important;
            max-width: calc(var(--scen-sticky-w, 136px) + (var(--scen-month-count, 12) + 1) * var(--scen-month-w, 76px)) !important;
          }
          .scenario-col-first,
          :global(.scenario-col-first) {
            width: var(--scen-sticky-w, 136px) !important;
            min-width: var(--scen-sticky-w, 136px) !important;
            max-width: var(--scen-sticky-w, 136px) !important;
            white-space: normal !important;
            line-height: 1.2 !important;
            overflow: visible !important;
            text-overflow: clip !important;
          }
          .scenarios-main-table th:not(.scenario-col-first),
          .scenarios-main-table td:not(.scenario-col-first) {
            min-width: var(--scen-month-w, 76px) !important;
            width: var(--scen-month-w, 76px) !important;
            max-width: var(--scen-month-w, 76px) !important;
          }
          .scenarios-mode-switcher {
            width: 100%;
            display: flex !important;
          }
          .scenarios-mode-switcher button {
            flex: 1 1 0%;
            text-align: center;
          }
        }
        @media (orientation: landscape) and (max-height: 600px) {
          .fy-table-scroll-wrapper {
            margin: 0 !important;
            width: 100% !important;
          }
          .scenario-pipeline-table {
            font-size: 11px !important;
            min-width: 100% !important;
          }
          .scenario-pipeline-table th,
          .scenario-pipeline-table td {
            padding: 6px 4px !important;
          }
        }
        @media (max-width: 768px) and (orientation: portrait) {
          .fy-table-scroll-wrapper {
            margin: 0 !important;
            width: 100% !important;
          }
          .scenario-pipeline-table {
            font-size: 11px !important;
            min-width: 100% !important;
          }
          .scenario-pipeline-table th,
          .scenario-pipeline-table td {
            padding: 6px 4px !important;
          }
        }
      `}</style>
    </div>
  );
}

const gridInputStyle = {
  width: "100%",
  boxSizing: "border-box",
  padding: "3px 4px",
  borderRadius: "4px",
  border: "1px solid #cbd5e1",
  fontSize: "var(--pma-text-xs, 11px)",
  textAlign: "right",
  background: "#f8fafc",
  color: "#0047AB",
};
