import CashflowSurfaceSection from "./cashflow/CashflowSurfaceSection";
import React, { useState, useEffect, useRef } from "react";
import { createPortal } from "react-dom";
import Spinner from "../Spinner";
import { CashflowSkeleton } from "../Skeleton";
import DeepDivePopover from "./DeepDivePopover";
import PortalErrorCard from "./PortalErrorCard";
import { getDeepDiveType, buildDeepDiveData, DeepDiveEngine, formatMoney as universalFormatMoney, parseMoney as universalParseMoney } from "../../services/deepDiveHelper";
import {
  getAvailableGroupDimensions,
  isGroupingExpansionType,
  buildDimensionFolderNodes,
  buildCashflowExpansionNodes,
  flattenExpandedNodesForCsv,
  buildNodeCellPopoverData,
} from "../../services/performanceExpansionHelper";
import {
  SubtleExpansionArrow,
  PerformanceExpandedRows,
} from "./PerformanceExpandedRows";
import { downloadCsv, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PulseCompareTrigger, { CompareSelectionBadge, getCompareCellOverlayStyle } from "./PulseCompareTrigger";
import { usePulseCompareOptional } from "../../contexts/PulseCompareContext";
import {
  createFigureSnapshot,
  buildCompositeRowDeepDiveData,
  normalizeComparisonMetric,
  extractEntitiesFromDeepDive,
} from "../../services/figureComparisonHelper";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { buildScreenNoteKey } from "../../utils/pulseNotesKeys";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";
import { readPortalSearchParams, syncPortalViewParams, parseBoolParam } from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { useOptionalAppGlobals } from "../../hooks/useAppGlobals";
import { computePortalCashflowKpis } from "../../utils/portalKeyDataKpis";
import {
  buildAvailableCashHorizons,
  sliceCashDataForHorizon,
  computeCashBasisSeries,
  doesCashAdjustmentApplyToTableSection,
  doesCashPayloadUseNbToFind,
  getAvailableCashScenarioOptions,
  resolveEffectiveCashReserveAmount,
  formatCashReserveBasisText,
  formatCashAdjustmentDisplayMeta,
  formatPulseDateDmy,
  formatPulseMonthYm,
  resolveEffectiveBasisKey,
  parseBasisKeyToScenarioState,
  CASH_HORIZON_DEFAULT,
  CASH_BASIS_DEFAULT,
  CASH_PIPELINE_BASIS_OPTIONS,
} from "../../utils/cashflowHorizonAndBasisHelper";
import {
  extractSandboxCandidateInvoices,
  buildTermsComparisonShiftsMap,
  applyWhatIfSandboxToMonthly,
  applyWhatIfSandboxToWeekly,
} from "../../utils/cashWhatIfSandboxHelper";
import CashRoleExtensions from "../cash/CashRoleExtensions";
import WeeklyCashflowView, { WeeklyKpiStrip } from "../cash/WeeklyCashflowView";
import CashWhatIfSandboxBar from "../cash/CashWhatIfSandboxBar";

const CASH_ADJ_TARGET_TO_METRIC_KEY = {
  cash_incoming_adjustment: "cash_incoming_adjustment",
  salaries_adjustment: "salaries_adjustment",
  dividends_adjustment: "dividends_adjustment",
  contractors_adjustment: "contractors_adjustment",
  direct_costs_adjustment: "direct_costs_adjustment",
  other_expenses_adjustment: "other_expenses_adjustment",
  corporation_tax_adjustment: "corp_tax_adjustment",
  vat_adjustment: "vat_adjustment",
  non_operating_income_adjustment: "non_op_income_adjustment",
  non_operating_expenses_adjustment: "non_op_expenses_adjustment",
  other_cash_movements: "other_cash_movements",
  other_adjustments: "other_cash_adjustments",
};

/**
 * Shared cash adjustment item resolver used by both CashflowView and
 * CashflowBreakdownView so supersededByRecon items, confirmed tax_bill rows
 * already folded into actual tax lines, and pin_total / recon_pin deltas
 * stay reconciled across both views.
 */
export function resolveCashAdjustmentItems({
  monthBucket,
  catKeys = [],
  sectionKey = "incl",
  sectionRows = [],
  monthTaxMeta = null,
  mIdx = 0,
  thousandsSeparator = ",",
  filterBySection = true,
  useAllValues = false,
}) {
  if (!monthBucket || typeof monthBucket !== "object" || !Array.isArray(catKeys) || catKeys.length === 0) {
    return [];
  }
  const rawList = [];
  for (const ck of catKeys) {
    const listForCat = monthBucket[ck];
    if (!Array.isArray(listForCat)) continue;
    for (const it of listForCat) {
      if (!it) continue;
      if (it.supersededByRecon && it.sourceKind !== "recon_pin") continue;
      if (filterBySection && !doesCashAdjustmentApplyToTableSection(it, sectionKey)) continue;
      if (it.sourceKind === "tax_bill") {
        const isVatBill = it.targetRowKey === "vat_adjustment" || it.categoryKey === "vatCash";
        const slot = isVatBill ? monthTaxMeta?.vat : monthTaxMeta?.corpTax;
        if (slot?.isActual) continue;
      }
      rawList.push(it);
    }
  }
  if (rawList.length === 0) return [];

  const nonPinSumsByTarget = new Map();
  for (const it of rawList) {
    const mode = String(it.effectMode || "delta").toLowerCase();
    if (mode === "pin_total" || mode === "recon_pin") continue;
    const tk = String(it.targetRowKey || "");
    nonPinSumsByTarget.set(tk, (nonPinSumsByTarget.get(tk) || 0) + (Number(it.amount) || 0));
  }

  const readMetricAdjVal = (targetRowKey) => {
    const mKey = CASH_ADJ_TARGET_TO_METRIC_KEY[targetRowKey];
    if (!mKey) return null;
    const rowObj = (sectionRows || []).find((r) => r?.metricKey === mKey);
    if (!rowObj) return null;
    const rawArr = useAllValues && Array.isArray(rowObj.allRawValues) ? rowObj.allRawValues : rowObj.rollingRawValues;
    const valArr = useAllValues && Array.isArray(rowObj.allValues) ? rowObj.allValues : rowObj.rollingValues;
    const rv = rawArr?.[mIdx];
    if (typeof rv === "number" && Number.isFinite(rv)) return rv;
    const parsed = universalParseMoney(valArr?.[mIdx], thousandsSeparator);
    return Number.isFinite(parsed) ? parsed : 0;
  };

  const enriched = [];
  for (const it of rawList) {
    const mode = String(it.effectMode || "delta").toLowerCase();
    const isPin = mode === "pin_total" || mode === "recon_pin";
    const tk = String(it.targetRowKey || "");
    let resolvedDelta = Math.round((Number(it.amount) || 0) * 100) / 100;
    if (isPin) {
      const liveAdj = readMetricAdjVal(tk);
      if (liveAdj !== null) {
        resolvedDelta = Math.round((liveAdj - (nonPinSumsByTarget.get(tk) || 0)) * 100) / 100;
      }
      if (Math.abs(resolvedDelta) < 0.005) continue;
    }
    const meta = formatCashAdjustmentDisplayMeta(it);
    enriched.push({
      ...it,
      resolvedDelta,
      displayTitle: meta.displayTitle,
      fullDescription: meta.fullDescription,
      sourceBadge: meta.sourceBadge,
    });
  }
  return enriched;
}

export default function CashflowView({
  user = null,
  clientId = "",
  clientName,
  data,
  keyData,
  currencySymbol: propCurrencySymbol,
  thousandsSeparator: propThousandsSeparator,
  isLoading,
  error,
  onRefresh,
  isSenior = false,
  showExpansionBreakdowns = true,
  showKpis = true,
  surface = "portal",
  pmaHeaderActionsEl = null,
  extraMobileOverflowItems = [],
}) {
  const canManageCash = Boolean(
    user &&
      !user.isReadOnly &&
      (user.isAdmin || user.role === "Admin" || user.role === "ClientManager")
  );
  const showManagerActionsRow = Boolean(canManageCash && (clientId || clientName));
  const roleExtRef = useRef(null);
  const chartContainerRef = useRef(null);
  const [chartBoxSize, setChartBoxSize] = useState({ width: 0, height: 0 });
  const [managerMeta, setManagerMeta] = useState(null);
  const activeAdjCount = managerMeta?.items
    ? managerMeta.items.filter(
        (i) =>
          i.isActive !== false &&
          (!managerMeta.latestClosedYm || String(i.periodYm || "") > managerMeta.latestClosedYm)
      ).length
    : 0;

  const CASH_DDTYPE_TO_ADJ_CATS = {
    cashConfInflow: ["cashConfInflow"],
    cashSalaries: isSenior ? [] : ["cashSalaries"],
    cashDividends: isSenior ? [] : ["dividends"],
    conCash_excl: ["cashContractors", "dirCosts"],
    cashContractors: ["cashContractors", "dirCosts"],
    dirCash_excl: ["dirCosts"],
    cashDirCosts: ["dirCosts"],
    cashOutgoings: ["cashOutgoings"],
    cashTaxes: ["taxCash", "vatCash"],
    nonOpIncCash: ["nonOpIncCash"],
    nonOpExpCash: ["nonOpExpCash"],
    otherMoveCash: ["otherMoveCash"],
  };

  const resolveAdjustmentItems = (mIdx, ddType, sectionKey) => {
    const sliced =
      horizonKey === CASH_HORIZON_DEFAULT
        ? data
        : sliceCashDataForHorizon(data, horizonKey);
    const srcMonthKeys = sliced?.rollingMonthKeys || [];
    const mk = srcMonthKeys?.[mIdx] || data?.rollingMonthKeys?.[mIdx] || data?.allMonthKeys?.[mIdx] || "";
    const monthBucket = mk ? data?.adjustmentItemsByMonth?.[mk] : null;
    if (!monthBucket || !ddType) return null;

    const resolvedModeStr = String(data?.mode || keyData?.outgoingsMeta?.mode || "").trim().toLowerCase();
    const rawDcStr = String(
      data?.directCostsMode ||
        keyData?.outgoingsMeta?.directCostsMode ||
        keyData?.directCostsMode ||
        keyData?.nbtofind?.directCostsMode ||
        "Contractors"
    ).trim();
    const isPassThroughLocal = resolvedModeStr.includes("income") || rawDcStr.toLowerCase().includes("pass");
    const catKeys =
      (ddType === "conCash_excl" || ddType === "cashContractors") && isPassThroughLocal
        ? ["cashContractors"]
        : CASH_DDTYPE_TO_ADJ_CATS[ddType] || [ddType];

    const isIncl = sectionKey === "incl";
    const sectionRows = (isIncl ? sliced?.includingPipeline : sliced?.excludingPipeline) || [];
    const monthTaxMeta = mk && data?.taxBillMetaByMonth ? data.taxBillMetaByMonth[mk] : null;

    const enriched = resolveCashAdjustmentItems({
      monthBucket,
      catKeys,
      sectionKey,
      sectionRows,
      monthTaxMeta,
      mIdx,
      thousandsSeparator: propThousandsSeparator || keyData?.thousandsSeparator || ",",
      filterBySection: true,
      useAllValues: false,
    });

    return enriched.length > 0 ? enriched : null;
  };
  const expansionsEnabled = Boolean(
    showExpansionBreakdowns &&
      data?.showExpansionBreakdowns !== false &&
      keyData?.showExpansionBreakdowns !== false
  );
  const [exclOpen, setExclOpen] = useState(false);
  const [inclOpen, setInclOpen] = useState(false);
  const [unscheduledOpen, setUnscheduledOpen] = useState(false);
  const [subTab, setSubTab] = useState("monthly");
  const [horizonKey, setHorizonKey] = useState(CASH_HORIZON_DEFAULT);
  const [scenarioKey, setScenarioKey] = useState("excl_pipeline");
  const [pipelineSubKey, setPipelineSubKey] = useState("weighted");
  const usesNbToFind = doesCashPayloadUseNbToFind(data);
  const availableScenarioOptions = getAvailableCashScenarioOptions(usesNbToFind);
  const effectiveScenarioKey =
    !usesNbToFind && scenarioKey === "incl_new_business" ? "incl_pipeline" : scenarioKey;
  const basisKey = resolveEffectiveBasisKey(effectiveScenarioKey, pipelineSubKey);
  useEffect(() => {
    if (data && !usesNbToFind && scenarioKey === "incl_new_business") {
      setScenarioKey("incl_pipeline");
    }
  }, [data, usesNbToFind, scenarioKey]);
  const appGlobals = useOptionalAppGlobals();
  const getCachedClientData = appGlobals?.getCachedClientData;
  const setCachedClientData = appGlobals?.setCachedClientData;
  const getInFlightPrefetch = appGlobals?.getInFlightPrefetch;
  const weeklyCacheType = isSenior ? "portal_cash_weekly_senior" : "portal_cash_weekly";
  const payStatsCacheType = "portal_payment_stats";

  const WEEKLY_SCHEMA_V = 5;
  const [weeklyData, setWeeklyData] = useState(() => {
    const cached =
      clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, weeklyCacheType)?.data
        : null;
    return cached && cached._schemaV === WEEKLY_SCHEMA_V ? cached : null;
  });
  const [weeklyLoading, setWeeklyLoading] = useState(false);
  const [weeklyError, setWeeklyError] = useState("");
  const [weeklyRefreshTick, setWeeklyRefreshTick] = useState(0);
  const [sandboxOpen, setSandboxOpen] = useState(false);
  const [mobileOptionsOpen, setMobileOptionsOpen] = useState(false);
  const [mobileManageOpen, setMobileManageOpen] = useState(false);
  const [invoiceShiftsById, setInvoiceShiftsById] = useState({});
  const [habitOverlayActive, setHabitOverlayActive] = useState(false);
  const [paymentStatsState, setPaymentStatsState] = useState(() => {
    const cached =
      clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, payStatsCacheType)?.data
        : null;
    if (cached && typeof cached === "object" && cached.statsByCustomer) {
      return {
        statsByCustomer: cached.statsByCustomer,
        defaultDaysToPay: Number.isFinite(Number(cached.defaultDaysToPay)) ? Number(cached.defaultDaysToPay) : 30,
        expectedPaymentDateMode: cached.expectedPaymentDateMode === "terms" ? "terms" : "predicted",
        loading: false,
      };
    }
    return {
      statsByCustomer: {},
      defaultDaysToPay: 30,
      expectedPaymentDateMode: "predicted",
      loading: false,
    };
  });
  const [customPeriodKey, setCustomPeriodKey] = useState("");
  const [customAmountInput, setCustomAmountInput] = useState("");
  const [activePopover, setActivePopover] = useState(null);
  const [hoveredPoint, setHoveredPoint] = useState(null);
  const [reserveHoverPos, setReserveHoverPos] = useState(null);
  const [toolbarTip, setToolbarTip] = useState(null);
  const showToolbarTip = (e, heading, body) => {
    if (!heading && !body) return;
    const rect = e.currentTarget?.getBoundingClientRect?.();
    if (!rect || typeof window === "undefined") return;
    const tipW = 260;
    const centerX = rect.left + rect.width / 2;
    const clampedLeft = Math.max(12 + tipW / 2, Math.min(window.innerWidth - 12 - tipW / 2, centerX));
    const showBelow = rect.top < 84;
    setToolbarTip({
      heading: String(heading || ""),
      body: String(body || ""),
      left: clampedLeft,
      top: showBelow ? rect.bottom + 8 : rect.top - 8,
      showBelow,
    });
  };
  const hideToolbarTip = () => setToolbarTip(null);
  const downloadCsvRef = useRef(null);
  const [expandedRows, setExpandedRows] = useState({});
  const [expandedSubNodes, setExpandedSubNodes] = useState({});
  const { openNotes, getEntitySummary } = usePulseNotes();
  const compareApi = usePulseCompareOptional();
  const timelineCacheRef = useRef({
    dataRef: null,
    keyDataRef: null,
    isSeniorVal: null,
    timelines: {},
  });
  const compareSnapshotCacheRef = useRef({ key: null, map: new Map() });
  const compareSnapshotDataRef = useRef({
    data: null,
    keyData: null,
    rollingMonths: null,
    invoiceShiftsById: null,
  });
  const cashSeriesMemoRef = useRef({
    key: null,
    data: null,
    weeklyData: null,
    statsByCustomer: null,
    invoiceShiftsById: null,
    value: null,
  });
  const latestDetailsRef = useRef({ exclDetails: [], inclDetails: [] });

  useEffect(() => {
    setExpandedRows({});
    setExpandedSubNodes({});
    setInvoiceShiftsById({});
    setHabitOverlayActive(false);
    setCustomPeriodKey("");
    setCustomAmountInput("");
  }, [clientName]);

  useEffect(() => {
    if (!clientId && !clientName) {
      setPaymentStatsState({ statsByCustomer: {}, defaultDaysToPay: 30, loading: false });
      return;
    }
    let cancelled = false;
    const isManualRefresh = manualWeeklyBypassRef.current;
    const cachedEntry =
      !isManualRefresh && clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, payStatsCacheType)
        : null;
    const cachedStats = cachedEntry?.data;
    if (cachedStats && typeof cachedStats === "object" && cachedStats.statsByCustomer) {
      setPaymentStatsState({
        statsByCustomer: cachedStats.statsByCustomer,
        defaultDaysToPay: Number.isFinite(Number(cachedStats.defaultDaysToPay)) ? Number(cachedStats.defaultDaysToPay) : 30,
        expectedPaymentDateMode: cachedStats.expectedPaymentDateMode === "terms" ? "terms" : "predicted",
        loading: false,
      });
      if (!cachedEntry.isStale) return undefined;
    } else {
      setPaymentStatsState({
        statsByCustomer: {},
        defaultDaysToPay: 30,
        expectedPaymentDateMode: "predicted",
        loading: true,
      });
    }

    const loadStats = async () => {
      if (!isManualRefresh && clientId && typeof getInFlightPrefetch === "function") {
        const inFlight = getInFlightPrefetch(`${payStatsCacheType}_${clientId}`);
        if (inFlight) {
          try {
            await inFlight;
            if (cancelled) return;
            const fresh = getCachedClientData?.(clientId, payStatsCacheType)?.data;
            if (fresh && typeof fresh === "object" && fresh.statsByCustomer) {
              setPaymentStatsState({
                statsByCustomer: fresh.statsByCustomer,
                defaultDaysToPay: Number.isFinite(Number(fresh.defaultDaysToPay)) ? Number(fresh.defaultDaysToPay) : 30,
                expectedPaymentDateMode: fresh.expectedPaymentDateMode === "terms" ? "terms" : "predicted",
                loading: false,
              });
              return;
            }
          } catch {}
        }
      }
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      if (isManualRefresh) qs.set("bypassCache", "true");
      try {
        const resp = await fetch(`/api/portal/customer-payment-stats?${qs.toString()}`);
        const json = await resp.json().catch(() => ({}));
        if (cancelled) return;
        if (resp.ok && json?.success) {
          if (clientId && typeof setCachedClientData === "function") {
            setCachedClientData(clientId, payStatsCacheType, json);
          }
          setPaymentStatsState({
            statsByCustomer: json?.statsByCustomer && typeof json.statsByCustomer === "object" ? json.statsByCustomer : {},
            defaultDaysToPay: Number.isFinite(Number(json?.defaultDaysToPay)) ? Number(json.defaultDaysToPay) : 30,
            expectedPaymentDateMode: json?.expectedPaymentDateMode === "terms" ? "terms" : "predicted",
            loading: false,
          });
        } else if (!cachedStats) {
          setPaymentStatsState({ statsByCustomer: {}, defaultDaysToPay: 30, expectedPaymentDateMode: "predicted", loading: false });
        }
      } catch {
        if (!cancelled && !cachedStats) {
          setPaymentStatsState({ statsByCustomer: {}, defaultDaysToPay: 30, expectedPaymentDateMode: "predicted", loading: false });
        }
      }
    };
    loadStats();
    return () => {
      cancelled = true;
    };
  }, [clientId, clientName, weeklyRefreshTick, payStatsCacheType, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  useEffect(() => {
    if (!clientId && !clientName) {
      setWeeklyData(null);
      setWeeklyError("");
      return;
    }
    let cancelled = false;
    const isManualRefresh = manualWeeklyBypassRef.current;
    const cachedEntry =
      !isManualRefresh && clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, weeklyCacheType)
        : null;
    const rawCachedWeekly = cachedEntry?.data || null;
    const cachedWeekly = rawCachedWeekly && rawCachedWeekly._schemaV === WEEKLY_SCHEMA_V ? rawCachedWeekly : null;
    if (cachedWeekly) {
      setWeeklyData(cachedWeekly);
      setWeeklyError("");
      setWeeklyLoading(false);
      if (!cachedEntry.isStale) return undefined;
    } else {
      if (!isManualRefresh) setWeeklyData(null);
      setWeeklyLoading(true);
      setWeeklyError("");
    }

    const loadWeekly = async () => {
      if (!isManualRefresh && clientId && typeof getInFlightPrefetch === "function") {
        const inFlight = getInFlightPrefetch(`${weeklyCacheType}_${clientId}`);
        if (inFlight) {
          try {
            await inFlight;
            if (cancelled) return;
            const fresh = getCachedClientData?.(clientId, weeklyCacheType)?.data;
            if (fresh && fresh._schemaV === WEEKLY_SCHEMA_V) {
              setWeeklyData(fresh);
              setWeeklyLoading(false);
              return;
            }
          } catch {}
        }
      }
      const qs = new URLSearchParams();
      if (clientId) qs.set("clientId", clientId);
      if (clientName) qs.set("clientName", clientName);
      if (isManualRefresh) qs.set("bypassCache", "true");
      try {
        const resp = await fetch(`/api/portal/cash-weekly?${qs.toString()}`);
        const json = await resp.json().catch(() => ({}));
        if (!resp.ok || !json.success) {
          throw new Error(json.error || "Unable to load 13-week cashflow.");
        }
        const payload = json.data || null;
        if (cancelled) return;
        if (clientId && payload && typeof setCachedClientData === "function") {
          setCachedClientData(clientId, weeklyCacheType, payload);
        }
        setWeeklyData(payload);
      } catch (err) {
        if (!cancelled && !cachedWeekly) setWeeklyError(sanitizeSpreadsheetTerms(err?.message || "Unable to load 13-week cashflow."));
      } finally {
        if (!cancelled) setWeeklyLoading(false);
      }
    };
    loadWeekly();
    return () => {
      cancelled = true;
    };
  }, [clientId, clientName, weeklyRefreshTick, weeklyCacheType, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

  const manualWeeklyBypassRef = useRef(false);
  const prevCashCachedAtRef = useRef(data?._cachedAt || null);
  useEffect(() => {
    const nextTs = data?._cachedAt || null;
    const prevTs = prevCashCachedAtRef.current;
    prevCashCachedAtRef.current = nextTs;
    if (prevTs && nextTs && nextTs !== prevTs) {
      manualWeeklyBypassRef.current = false;
      setWeeklyRefreshTick((t) => t + 1);
    }
  }, [data?._cachedAt]);

  const hasCashData = Boolean(data);
  useEffect(() => {
    const el = chartContainerRef.current;
    if (!el) return;
    const measure = () => {
      const rect = el.getBoundingClientRect();
      const w = Math.round(rect.width || 0);
      const h = Math.round(rect.height || 0);
      if (w > 0 && h > 0) {
        setChartBoxSize((prev) => (prev.width === w && prev.height === h ? prev : { width: w, height: h }));
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [subTab, horizonKey, hasCashData]);

  const handleRefreshAll = () => {
    manualWeeklyBypassRef.current = true;
    setWeeklyRefreshTick((t) => t + 1);
    onRefresh?.();
  };

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const dataReady = Boolean(data);

  useEffect(() => {
    if (!dataReady || urlHydratedKey === hydrateKey) return;
    const sp = readPortalSearchParams();
    setExclOpen(parseBoolParam(sp.get("excl")));
    setInclOpen(parseBoolParam(sp.get("incl")));
    const rawSubTab = String(sp.get("subtab") || "").trim().toLowerCase();
    if (rawSubTab === "weekly" || rawSubTab === "monthly") setSubTab(rawSubTab);
    const rawHorizon = String(sp.get("horizon") || "").trim().toLowerCase();
    if (rawHorizon === "7m" || rawHorizon === "13m") {
      setHorizonKey(rawHorizon);
    }
    const rawBasis = String(sp.get("basis") || "").trim().toLowerCase();
    if (rawBasis) {
      const parsed = parseBasisKeyToScenarioState(rawBasis);
      setScenarioKey(
        !usesNbToFind && parsed.scenarioKey === "incl_new_business"
          ? "incl_pipeline"
          : parsed.scenarioKey
      );
      setPipelineSubKey(parsed.pipelineSubKey);
    }
    setUrlHydratedKey(hydrateKey);
  }, [dataReady, urlHydratedKey, hydrateKey, usesNbToFind]);

  useEffect(() => {
    if (!dataReady || urlHydratedKey !== hydrateKey) return;
    syncPortalViewParams("cash", {
      excl: exclOpen ? "1" : null,
      incl: inclOpen ? "1" : null,
      subtab: subTab === "weekly" ? "weekly" : null,
      horizon: horizonKey !== CASH_HORIZON_DEFAULT ? horizonKey : null,
      basis: basisKey !== CASH_BASIS_DEFAULT ? basisKey : null,
    });
  }, [dataReady, urlHydratedKey, hydrateKey, exclOpen, inclOpen, subTab, horizonKey, basisKey]);

  useEffect(() => {
    if (activePopover?.isOpen && activePopover._clickParams && keyData) {
      const p = activePopover._clickParams;
      const detailsList =
        p.sectionKey === "incl"
          ? latestDetailsRef.current.inclDetails
          : latestDetailsRef.current.exclDetails;
      const matchedDetail =
        detailsList.find((d) => d.ddType === p.ddType && (!p.rowLabel || d.label === p.rowLabel)) ||
        detailsList.find((d) => d.ddType === p.ddType) ||
        null;
      const rawFresh = matchedDetail?.rawValues?.[p.mIdx];
      const freshVal =
        typeof rawFresh === "number" && Number.isFinite(rawFresh) ? rawFresh : p.val;
      const freshNote = matchedDetail?.getNote
        ? matchedDetail.getNote(p.mIdx)
        : (p.cellNote || "");
      const freshFlatBreakdown = matchedDetail?.getBreakdown
        ? matchedDetail.getBreakdown(p.mIdx)
        : (p.flatBreakdown || null);
      const ddData = buildDeepDiveData({
        ddType: p.ddType,
        periodLabel: p.monthLabel,
        monthIndex: p.mIdx,
        cellValue: freshVal,
        yearIndex: 1,
        targetDate: p.parsedTargetDate,
        keyData,
        isRestricted: isSenior,
        cellNote: freshNote,
        flatBreakdown: freshFlatBreakdown,
        adjustmentItems: resolveAdjustmentItems(p.mIdx, p.ddType, p.sectionKey),
      });
      setActivePopover((prev) => prev ? {
        ...prev,
        title: p.ddType === "cashTaxes" ? taxRowLabelTop : ddData.title,
        period: ddData.period,
        total: ddData.total,
        items: ddData.items || [],
        sections: ddData.sections || null,
        isLoading: false,
        _clickParams: {
          ...p,
          val: freshVal,
          cellNote: freshNote,
          flatBreakdown: freshFlatBreakdown,
        },
      } : null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, keyData]);



  const isTransfersTaxModeTop = Boolean(
    data?.isTransfersMode ||
      String(keyData?.outgoingsMeta?.taxPaymentMethod || keyData?.taxPaymentMethod || "")
        .trim()
        .toLowerCase()
        .includes("transfer")
  );
  const taxRowLabelTop = isTransfersTaxModeTop ? "Tax transfers" : "Tax payments";

  const renderUtilityIcons = (canExportCsv = true) => (
    <div style={{ display: "flex", alignItems: "center", gap: "6px", flexShrink: 0 }}>
      <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
        <PulseCompareTrigger variant="toolbar" />
      </span>
      {(() => {
        const noteKey = buildScreenNoteKey("cash");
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
                entityType: "cash",
                entityKey: noteKey,
                entityLabel: "Cashflow forecast",
                drawerTitle: "Cashflow notes",
                contextMeta: { subView: "cash" },
              })
            }
          />
        );
      })()}
      <button
        type="button"
        className="refresh-btn no-click-spinner"
        onClick={handleRefreshAll}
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
      <span className="portal-desktop-header-utility" style={{ display: "inline-flex" }}>
        <button
          type="button"
          onClick={() => downloadCsvRef.current?.()}
          disabled={!canExportCsv}
          title="Download CSV"
          style={{
            background: "transparent",
            border: "none",
            cursor: canExportCsv ? "pointer" : "default",
            opacity: canExportCsv ? 1 : 0.45,
            padding: "6px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: "#0047AB",
            borderRadius: "50%",
          }}
        >
          <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
        </button>
      </span>
      <PortalHeaderMobileOverflow
        showCompare={true}
        onDownloadCsv={() => downloadCsvRef.current?.()}
        csvDisabled={!canExportCsv}
        extraItems={extraMobileOverflowItems}
      />
    </div>
  );

  const pmaToolbarPortal =
    surface === "pma" && pmaHeaderActionsEl && typeof document !== "undefined"
      ? createPortal(renderUtilityIcons(Boolean(data)), pmaHeaderActionsEl)
      : null;

  if (error && !data) {
    return (
      <>
        {pmaToolbarPortal}
        <PortalErrorCard title="Unable to load cashflow data" error={error} onRetry={handleRefreshAll} />
      </>
    );
  }

  if (!data) {
    return (
      <>
        {pmaToolbarPortal}
        <CashflowSkeleton showKpis={showKpis} embedded={surface === "pma"} hideActionBar={surface === "pma"} />
      </>
    );
  }

  const activeData =
    horizonKey === CASH_HORIZON_DEFAULT ? data : sliceCashDataForHorizon(data, horizonKey);
  const rollingMonthKeys = activeData.rollingMonthKeys || [];
  const rollingMonths = (activeData.rollingMonths || []).map((m, i) =>
    formatPulseMonthYm(rollingMonthKeys[i] || m)
  );
  const exclRows = activeData.excludingPipeline || [];
  const inclRows = activeData.includingPipeline || [];
  const availableHorizons = buildAvailableCashHorizons(data);
  const bankPotSummary = data?.treasuryMeta?.bankPotSummary || null;
  const activeReserveConfig =
    managerMeta?.cashReserveConfig ||
    data?.treasuryMeta?.cashReserveConfig ||
    { mode: "none", value: 0 };

  const currencySymbol = propCurrencySymbol || keyData?.currencySymbol || "£";
  const thousandsSeparator = propThousandsSeparator || keyData?.thousandsSeparator || ",";

  const parseMoney = (val) => {
    return universalParseMoney(val, thousandsSeparator);
  };

  const formatMoney = (val) => {
    return universalFormatMoney(val, 0, currencySymbol, thousandsSeparator);
  };

  // Helper to find matching rows by semantic metricKey or label pattern
  const findMatchingRows = (rows, labelPatterns, metricKeys = []) => {
    let matching = [];
    if (metricKeys && metricKeys.length > 0) {
      matching = rows.filter((r) => r?.metricKey && metricKeys.includes(r.metricKey));
    }
    if (matching.length === 0) {
      matching = rows.filter((r) => {
        const l = (r.label || "").toLowerCase().trim();
        return labelPatterns.some((p) => {
          const pat = p.toLowerCase().trim();
          if (l === pat) return true;
          // Crucial: avoid matching "actual closing balance" when searching for "closing balance"
          if (pat === "closing balance" && l.includes("actual")) return false;
          return l.includes(pat);
        });
      });
    }
    return matching;
  };

  // Helper to extract or sum values across matching rows (formatted for table, or raw 2dp for popovers)
  const getValues = (rows, labelPatterns, metricKeys = []) => {
    const matching = findMatchingRows(rows, labelPatterns, metricKeys);
    if (matching.length === 0) return Array(rollingMonths.length).fill(`${currencySymbol}0`);

    return rollingMonths.map((_, mIdx) => {
      let sum = 0;
      matching.forEach((r) => {
        const raw = r.rollingRawValues?.[mIdx];
        sum += typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r.rollingValues?.[mIdx]);
      });
      return formatMoney(sum);
    });
  };

  const getRawValues = (rows, labelPatterns, metricKeys = []) => {
    const matching = findMatchingRows(rows, labelPatterns, metricKeys);
    if (matching.length === 0) return Array(rollingMonths.length).fill(0);

    return rollingMonths.map((_, mIdx) => {
      let sum = 0;
      matching.forEach((r) => {
        const raw = r.rollingRawValues?.[mIdx];
        sum += typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r.rollingValues?.[mIdx]);
      });
      return Math.round(sum * 100) / 100;
    });
  };

  // Helper to clean and deduplicate legacy/template cell notes
  const cleanCashCellNoteText = (rawNote) => {
    const str = typeof rawNote === "string" ? rawNote.trim() : "";
    if (!str) return "";
    const out = [];
    const seenNorm = new Set();
    const norm = (t) =>
      String(t || "")
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, " ")
        .trim();
    for (const rawLine of str.split(/\r?\n/)) {
      let line = rawLine.trim();
      if (!line) continue;
      if (/^(?:insert amount for previous month|if transfers,\s*insert amount related to previous month)\.?$/i.test(line)) {
        continue;
      }
      const noteWrap = /^\[note:\s*([\s\S]+?)\]$/i.exec(line);
      if (noteWrap) {
        line = noteWrap[1].trim();
        if (!line) continue;
      }
      const k = norm(line);
      if (k && !seenNorm.has(k)) {
        seenNorm.add(k);
        out.push(line);
      }
    }
    return out.join("\n");
  };

  // Helper to extract adjustment note(s) for a category (skips orphan notes on zero/empty adjustment cells)
  const getAdjustmentNote = (rows, mIdx, metricKeys = [], labelPatterns = []) => {
    const notes = [];
    const seen = new Set();
    const pushNote = (rowObj, mKeyStr = "") => {
      if (!rowObj) return;
      const isAdj = Boolean(rowObj.isAdjustment || String(mKeyStr || rowObj.metricKey || "").endsWith("_adjustment"));
      if (isAdj) {
        const rv = rowObj.rollingRawValues?.[mIdx];
        const numVal = typeof rv === "number" && Number.isFinite(rv) ? rv : parseMoney(rowObj.rollingValues?.[mIdx]);
        if (Math.abs(numVal || 0) < 0.005) return;
      }
      const cleaned = cleanCashCellNoteText(rowObj.rollingNotes?.[mIdx]);
      if (cleaned && !seen.has(cleaned)) {
        seen.add(cleaned);
        notes.push(cleaned);
      }
    };
    const hasSemantic = metricKeys.length > 0 && rows.some((row) => row?.metricKey && metricKeys.includes(row.metricKey));
    if (hasSemantic) {
      for (const mKey of [...metricKeys].reverse()) {
        const r = rows.find((row) => row?.metricKey === mKey);
        const beforeLen = notes.length;
        pushNote(r, mKey);
        if (notes.length === beforeLen && rows === inclRows) {
          const exclR = exclRows.find((row) => row?.metricKey === mKey);
          pushNote(exclR, mKey);
        }
      }
    } else {
      for (const r of findMatchingRows(rows, labelPatterns, []).slice().reverse()) {
        pushNote(r);
      }
      if (notes.length === 0 && rows === inclRows) {
        for (const r of findMatchingRows(exclRows, labelPatterns, []).slice().reverse()) {
          pushNote(r);
        }
      }
    }
    return notes.join("\n");
  };

  // Helper to extract base forecast line(s) + manual adjustment amount for flat cash rows
  const getFlatRowBreakdown = (rows, mIdx, baseDefs = [], adjMetricKeys = []) => {
    const readRaw = (r) => {
      const raw = r?.rollingRawValues?.[mIdx];
      return typeof raw === "number" && Number.isFinite(raw) ? raw : parseMoney(r?.rollingValues?.[mIdx]);
    };
    const ym = Array.isArray(activeData?.rollingMonthKeys)
      ? activeData.rollingMonthKeys[mIdx]
      : (Array.isArray(data?.rollingMonthKeys) ? data.rollingMonthKeys[mIdx] : "");
    const monthTaxMeta = ym && data?.taxBillMetaByMonth ? data.taxBillMetaByMonth[ym] : null;
    const taxHandledAdjKeys = new Set();

    const baseItems = [];
    baseDefs.forEach(({ metricKey, label }) => {
      const r = rows.find((row) => row?.metricKey === metricKey) ||
        findMatchingRows(rows, [label], [])[0];
      const baseVal = readRaw(r);
      const taxMetaSlot =
        metricKey === "corp_tax"
          ? monthTaxMeta?.corpTax
          : metricKey === "vat"
            ? monthTaxMeta?.vat
            : null;
      if (taxMetaSlot?.isActual) {
        const adjKey = metricKey === "corp_tax" ? "corp_tax_adjustment" : "vat_adjustment";
        const adjRow = rows.find((row) => row?.metricKey === adjKey);
        const combinedVal = baseVal + readRaw(adjRow);
        taxHandledAdjKeys.add(adjKey);
        if (Math.abs(combinedVal) > 0.01) {
          const itemTitle = taxMetaSlot.isSplit
            ? `${label} (confirmed instalment — ${taxMetaSlot.periodLabel})`
            : `${label} (confirmed bill — ${taxMetaSlot.periodLabel})`;
          baseItems.push({ title: itemTitle, amount: Math.round(combinedVal * 100) / 100 });
        }
        return;
      }
      if (Math.abs(baseVal) > 0.01) {
        baseItems.push({ title: label, amount: Math.round(baseVal * 100) / 100 });
      }
    });
    let adjTotal = 0;
    adjMetricKeys.forEach((mKey) => {
      if (taxHandledAdjKeys.has(mKey)) return;
      const r = rows.find((row) => row?.metricKey === mKey);
      adjTotal += readRaw(r);
    });
    return { baseItems, adjTotal: Math.round(adjTotal * 100) / 100 };
  };

  const KEY_DATA_CASH_TYPES = [
    "cashConfInflow",
    "cashPipeInflow",
    "dirCash_excl",
    "cashDirCosts",
    "cashSalaries",
    "conCash_excl",
    "cashContractors",
    "cashOutgoings",
  ];

  const getCashRowExpNodes = (detail, sectionKey, detailKey) => {
    if (!detail?.ddType) return [];
    const parentValues = Array.from({ length: rollingMonths.length }, (_, m) => {
      const rv = detail.rawValues?.[m];
      return typeof rv === "number" && Number.isFinite(rv) ? rv : parseMoney(detail.values?.[m]);
    });
    const buildForGroupBy = (dimId) =>
      buildCashflowExpansionNodes({
        ddType: detail.ddType,
        groupBy: dimId,
        rollingMonths,
        parentValues,
        getBreakdown: detail.getBreakdown,
        getNote: detail.getNote,
        getAdjustmentItems: (mIdx) => resolveAdjustmentItems(mIdx, detail.ddType, sectionKey),
        parentCategoryLabel: detail.label,
        keyData,
        isRestricted: isSenior,
        sectionKey,
      });

    if (isGroupingExpansionType(detail.ddType)) {
      const jobsScope =
        detail.ddType === "cashConfInflow" || detail.ddType === "dirCash_excl"
          ? "confirmed"
          : detail.ddType === "cashPipeInflow"
            ? "pipeline"
            : "all";
      const dims = getAvailableGroupDimensions(keyData, {
        includeLineOption: false,
        includeLikelihoodOption: detail.ddType === "cashPipeInflow",
        jobsScope,
      });
      return buildDimensionFolderNodes({
        prefix: `cf:${detailKey}`,
        dimensions: dims,
        openMap: expandedSubNodes,
        buildChildrenForDim: buildForGroupBy,
      });
    }
    return buildForGroupBy(null);
  };

  const canExpandCashDetail = (detail, sectionKey, detailKey) => {
    if (!expansionsEnabled || !detail?.ddType) return false;
    if (detail.ddType === "cashSalaries" && isSenior) return false;
    if (KEY_DATA_CASH_TYPES.includes(detail.ddType)) return true;
    return getCashRowExpNodes(detail, sectionKey, detailKey).length > 0;
  };

  const handleExpandedCashCellClick = (e, node, mIdx, rawVal) => {
    const periodLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const ddData = buildNodeCellPopoverData({
      node,
      mIdx,
      periodLabel,
      cellVal: rawVal,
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
      _expandedAdjItem: ddData._expandedAdjItem || null,
    });
  };

  // CSV export function
  const handleDownloadCsv = () => {
    const exportRows = [["Category / Line Item", ...rollingMonths]];

    const addCsvRow = (label, vals) => {
      exportRows.push([label, ...vals.map((v) => (v === undefined || v === null ? "" : String(v)))]);
    };

    const appendExpandedCashCsv = (detail, sectionKey, detailKey) => {
      if (!canExpandCashDetail(detail, sectionKey, detailKey) || !expandedRows[detailKey]) return;
      const expNodes = getCashRowExpNodes(detail, sectionKey, detailKey);
      flattenExpandedNodesForCsv(expNodes, expandedSubNodes, (node) => {
        const indent = `  ${"  ".repeat(node.depth || 1)}`;
        const lbl = node.subLabel ? `${indent}${node.label} (${node.subLabel})` : `${indent}${node.label}`;
        if (node.isDimensionGroup || node.isDimensionEmpty) {
          return [lbl, ...Array(rollingMonths.length).fill("")];
        }
        return [lbl, ...(node.monthlyValues || []).map((v) => formatMoney(v))];
      }).forEach((csvRow) => exportRows.push(csvRow));
    };

    // Excluding pipeline
    exportRows.push(["Excluding pipeline"]);
    addCsvRow("Opening balance", exclOpening);
    addCsvRow("Net cash movement", exclNet);
    exclDetails.forEach((d, dIdx) => {
      if (!isRowEmpty(d.values)) {
        addCsvRow(`  ${d.label}`, d.values);
        if (exclOpen) appendExpandedCashCsv(d, "excl", `excl:${dIdx}:${d.ddType || d.label}`);
      }
    });
    addCsvRow("Closing balance", exclClosing);

    // Spacer
    exportRows.push([""]);

    // Including pipeline
    exportRows.push(["Including pipeline"]);
    addCsvRow("Opening balance", inclOpening);
    addCsvRow("Net cash movement", inclNet);
    inclDetails.forEach((d, dIdx) => {
      if (!isRowEmpty(d.values)) {
        addCsvRow(`  ${d.label}`, d.values);
        if (inclOpen) appendExpandedCashCsv(d, "incl", `incl:${dIdx}:${d.ddType || d.label}`);
      }
    });
    addCsvRow("Closing balance", inclClosing);

    const dateStr = new Date().toISOString().split("T")[0];
    downloadCsv(`Pulse_Cashflow_Forecast_${dateStr}.csv`, exportRows);
  };

  // Row data definitions matching canonical semantic cash metrics
  const exclOpening = getValues(exclRows, ["opening balance"], ["opening_balance"]);
  const exclRawOpening = getRawValues(exclRows, ["opening balance"], ["opening_balance"]);
  const exclNet = getValues(exclRows, ["net cash movement"], ["net_cash_movement"]);
  const exclRawNet = getRawValues(exclRows, ["net cash movement"], ["net_cash_movement"]);
  const rawExclClosing = getValues(exclRows, ["closing balance"], ["closing_balance"]);
  const rawExclClosingNums = getRawValues(exclRows, ["closing balance"], ["closing_balance"]);

  const inclOpening = getValues(inclRows, ["opening balance"], ["opening_balance"]);
  const inclRawOpening = getRawValues(inclRows, ["opening balance"], ["opening_balance"]);
  const inclNet = getValues(inclRows, ["net cash movement"], ["net_cash_movement"]);
  const inclRawNet = getRawValues(inclRows, ["net cash movement"], ["net_cash_movement"]);
  const rawInclClosing = getValues(inclRows, ["closing balance"], ["closing_balance"]);
  const rawInclClosingNums = getRawValues(inclRows, ["closing balance"], ["closing_balance"]);

  // Actual closing balance check for the first month (previous calendar month)
  // Per business rule: if actual closing balance exists for month 0, it overrides the calculated closing balance for month 0
  const actualClosingRow = exclRows.find(
    (r) => r?.metricKey === "actual_closing_balance" || (r.label || "").toLowerCase().includes("actual closing")
  );
  const actual0Raw = actualClosingRow?.rollingValues?.[0];
  const actual0RawNum = actualClosingRow?.rollingRawValues?.[0];
  const hasActualClosingForLatest = Boolean(
    actual0Raw && actual0Raw !== "—" && Math.abs(parseMoney(actual0Raw)) > 0.01
  );
  const parsedActual0 = hasActualClosingForLatest
    ? actual0RawNum !== undefined && actual0RawNum !== null && actual0RawNum !== "" && Number.isFinite(Number(actual0RawNum))
      ? Number(actual0RawNum)
      : parseMoney(actual0Raw)
    : 0;

  const applyActualClosing = (closingVals) => {
    if (!hasActualClosingForLatest || closingVals.length === 0) return closingVals;
    const updated = [...closingVals];
    updated[0] = formatMoney(parsedActual0);
    return updated;
  };

  const exclClosing = applyActualClosing(rawExclClosing);
  const inclClosing = applyActualClosing(rawInclClosing);
  const exclRawClosing = hasActualClosingForLatest && rawExclClosingNums.length > 0
    ? [parsedActual0, ...rawExclClosingNums.slice(1)]
    : rawExclClosingNums;
  const inclRawClosing = hasActualClosingForLatest && rawInclClosingNums.length > 0
    ? [parsedActual0, ...rawInclClosingNums.slice(1)]
    : rawInclClosingNums;

  const resolvedMode = String(data?.mode || keyData?.outgoingsMeta?.mode || "").trim().toLowerCase();
  const rawDcMode = String(
    data?.directCostsMode ||
    keyData?.outgoingsMeta?.directCostsMode ||
    keyData?.directCostsMode ||
    keyData?.nbtofind?.directCostsMode ||
    "Contractors"
  ).trim();
  const isPassThrough = resolvedMode.includes("income") || rawDcMode.toLowerCase().includes("pass");

  const makeDetail = (rows, label, labelPatterns, metricKeys, ddType, flatSpec = null) => ({
    label,
    values: getValues(rows, labelPatterns, metricKeys),
    rawValues: getRawValues(rows, labelPatterns, metricKeys),
    getNote: (mIdx) => getAdjustmentNote(rows, mIdx, metricKeys, labelPatterns),
    ...(flatSpec
      ? { getBreakdown: (mIdx) => getFlatRowBreakdown(rows, mIdx, flatSpec.baseDefs, flatSpec.adjMetricKeys) }
      : {}),
    ddType,
  });

  const exclDetails = [
    makeDetail(exclRows, "Confirmed cash incoming", ["confirmed cash incoming", "cash incoming adjustment", "incoming cash adjustment"], ["confirmed_cash_incoming", "cash_incoming_adjustment"], "cashConfInflow"),
    makeDetail(
      exclRows,
      "Salaries",
      isSenior
        ? ["salaries outgoing", "salaries adjustment", "dividends as salary outgoing", "dividends as salary adjustment"]
        : ["salaries outgoing", "salaries adjustment"],
      isSenior
        ? ["salaries_outgoing", "salaries_adjustment", "dividends_outgoing", "dividends_adjustment"]
        : ["salaries_outgoing", "salaries_adjustment"],
      "cashSalaries"
    ),
    ...(!isSenior
      ? [
          makeDetail(
            exclRows,
            "Dividends as salary",
            ["dividends as salary outgoing", "dividends as salary adjustment"],
            ["dividends_outgoing", "dividends_adjustment"],
            "cashDividends",
            { baseDefs: [{ metricKey: "dividends_outgoing", label: "Dividends as salary" }], adjMetricKeys: ["dividends_adjustment"] }
          ),
        ]
      : []),
    ...(isPassThrough
      ? [
          makeDetail(exclRows, "Contractors", ["contractors outgoing", "contractors adjustment"], ["contractors_outgoing", "contractors_adjustment"], "conCash_excl"),
          makeDetail(exclRows, "Pass-through costs", ["direct costs outgoing", "direct costs adjustment", "pass-through costs outgoing", "pass-through costs adjustment"], ["direct_costs_outgoing", "direct_costs_adjustment"], "dirCash_excl"),
        ]
      : [
          makeDetail(
            exclRows,
            "Contractors",
            ["contractors outgoing", "contractors adjustment", "direct costs outgoing", "direct costs adjustment"],
            ["contractors_outgoing", "contractors_adjustment", "direct_costs_outgoing", "direct_costs_adjustment"],
            "conCash_excl"
          ),
        ]),
    makeDetail(exclRows, "Other expenses", ["other expenses outgoing", "other expenses adjustment"], ["other_expenses_outgoing", "other_expenses_adjustment"], "cashOutgoings"),
    makeDetail(
      exclRows,
      taxRowLabelTop,
      ["corporation tax", "vat"],
      ["corp_tax", "corp_tax_adjustment", "vat", "vat_adjustment"],
      "cashTaxes",
      {
        baseDefs: [{ metricKey: "corp_tax", label: "Corporation tax" }, { metricKey: "vat", label: "VAT" }],
        adjMetricKeys: ["corp_tax_adjustment", "vat_adjustment"],
      }
    ),
    makeDetail(
      exclRows,
      "Non-operating income",
      ["non-operating income"],
      ["non_op_income", "non_op_income_adjustment"],
      "nonOpIncCash",
      { baseDefs: [{ metricKey: "non_op_income", label: "Non-operating income" }], adjMetricKeys: ["non_op_income_adjustment"] }
    ),
    makeDetail(
      exclRows,
      "Non-operating expenses",
      ["non-operating expenses"],
      ["non_op_expenses", "non_op_expenses_adjustment"],
      "nonOpExpCash",
      { baseDefs: [{ metricKey: "non_op_expenses", label: "Non-operating expenses" }], adjMetricKeys: ["non_op_expenses_adjustment"] }
    ),
    makeDetail(
      exclRows,
      "Other cash movements",
      ["other cash movements", "other adjustments"],
      ["other_cash_movements", "other_cash_adjustments"],
      "otherMoveCash",
      { baseDefs: [{ metricKey: "other_cash_movements", label: "Other cash movements" }], adjMetricKeys: ["other_cash_adjustments"] }
    ),
  ];

  const inclDetails = [
    makeDetail(inclRows, "Confirmed cash incoming", ["confirmed cash incoming", "cash incoming adjustment", "incoming cash adjustment"], ["confirmed_cash_incoming", "cash_incoming_adjustment"], "cashConfInflow"),
    makeDetail(inclRows, "Pipeline cash incoming", ["pipeline cash incoming"], ["pipeline_cash_incoming"], "cashPipeInflow"),
    makeDetail(
      inclRows,
      "Salaries",
      isSenior
        ? ["salaries outgoing", "salaries adjustment", "dividends as salary outgoing", "dividends as salary adjustment"]
        : ["salaries outgoing", "salaries adjustment"],
      isSenior
        ? ["salaries_outgoing", "salaries_adjustment", "dividends_outgoing", "dividends_adjustment"]
        : ["salaries_outgoing", "salaries_adjustment"],
      "cashSalaries"
    ),
    ...(!isSenior
      ? [
          makeDetail(
            inclRows,
            "Dividends as salary",
            ["dividends as salary outgoing", "dividends as salary adjustment"],
            ["dividends_outgoing", "dividends_adjustment"],
            "cashDividends",
            { baseDefs: [{ metricKey: "dividends_outgoing", label: "Dividends as salary" }], adjMetricKeys: ["dividends_adjustment"] }
          ),
        ]
      : []),
    ...(isPassThrough
      ? [
          makeDetail(inclRows, "Contractors", ["contractors outgoing", "contractors adjustment"], ["contractors_outgoing", "contractors_adjustment"], "cashContractors"),
          makeDetail(inclRows, "Pass-through costs", ["direct costs outgoing", "direct costs adjustment", "pass-through costs outgoing", "pass-through costs adjustment"], ["direct_costs_outgoing", "direct_costs_adjustment"], "cashDirCosts"),
        ]
      : [
          makeDetail(
            inclRows,
            "Contractors",
            ["contractors outgoing", "contractors adjustment", "direct costs outgoing", "direct costs adjustment"],
            ["contractors_outgoing", "contractors_adjustment", "direct_costs_outgoing", "direct_costs_adjustment"],
            "cashContractors"
          ),
        ]),
    makeDetail(inclRows, "Other expenses", ["other expenses outgoing", "other expenses adjustment"], ["other_expenses_outgoing", "other_expenses_adjustment"], "cashOutgoings"),
    makeDetail(
      inclRows,
      taxRowLabelTop,
      ["corporation tax", "vat"],
      ["corp_tax", "corp_tax_adjustment", "vat", "vat_adjustment"],
      "cashTaxes",
      {
        baseDefs: [{ metricKey: "corp_tax", label: "Corporation tax" }, { metricKey: "vat", label: "VAT" }],
        adjMetricKeys: ["corp_tax_adjustment", "vat_adjustment"],
      }
    ),
    makeDetail(
      inclRows,
      "Non-operating income",
      ["non-operating income"],
      ["non_op_income", "non_op_income_adjustment"],
      "nonOpIncCash",
      { baseDefs: [{ metricKey: "non_op_income", label: "Non-operating income" }], adjMetricKeys: ["non_op_income_adjustment"] }
    ),
    makeDetail(
      inclRows,
      "Non-operating expenses",
      ["non-operating expenses"],
      ["non_op_expenses", "non_op_expenses_adjustment"],
      "nonOpExpCash",
      { baseDefs: [{ metricKey: "non_op_expenses", label: "Non-operating expenses" }], adjMetricKeys: ["non_op_expenses_adjustment"] }
    ),
    makeDetail(
      inclRows,
      "Other cash movements",
      ["other cash movements", "other adjustments"],
      ["other_cash_movements", "other_cash_adjustments"],
      "otherMoveCash",
      { baseDefs: [{ metricKey: "other_cash_movements", label: "Other cash movements" }], adjMetricKeys: ["other_cash_adjustments"] }
    ),
  ];

  latestDetailsRef.current = { exclDetails, inclDetails };

  if (
    timelineCacheRef.current.dataRef !== data ||
    timelineCacheRef.current.keyDataRef !== keyData ||
    timelineCacheRef.current.isSeniorVal !== isSenior
  ) {
    timelineCacheRef.current = {
      dataRef: data,
      keyDataRef: keyData,
      isSeniorVal: isSenior,
      timelines: {},
    };
  }

  const getCashTimeline = (sectionKey) => {
    const cache = timelineCacheRef.current.timelines;
    if (cache[sectionKey]) return cache[sectionKey];
    const detailsList = sectionKey === "incl" ? inclDetails : exclDetails;
    const openArr = sectionKey === "incl" ? inclRawOpening : exclRawOpening;
    const netArr = sectionKey === "incl" ? inclRawNet : exclRawNet;
    const closeArr = sectionKey === "incl" ? inclRawClosing : exclRawClosing;

    const tl = {
      sectionKey,
      months: rollingMonths.map((mLbl, tIdx) => {
        const parsedDate = DeepDiveEngine.parseHeaderDate(mLbl) || new Date();
        const lines = detailsList
          .map((d) => {
            const rv = d.rawValues?.[tIdx];
            const valNum = typeof rv === "number" && Number.isFinite(rv) ? rv : parseMoney(d.values?.[tIdx]);
            if (Math.abs(valNum) < 0.005) return null;
            const flatBreakdown = d.getBreakdown ? d.getBreakdown(tIdx) : null;
            const cellNote = d.getNote ? d.getNote(tIdx) : "";
            let lineEntities = [];
            if (d.ddType && (keyData || flatBreakdown)) {
              const dd = buildDeepDiveData({
                ddType: d.ddType,
                periodLabel: mLbl,
                monthIndex: tIdx,
                cellValue: valNum,
                yearIndex: 1,
                targetDate: parsedDate,
                keyData: keyData || { jobs: {}, outgoings: {} },
                isRestricted: isSenior,
                cellNote,
                flatBreakdown,
              });
              lineEntities = extractEntitiesFromDeepDive(dd, d.label);
            }
            return {
              key: d.ddType || d.label,
              label: d.label,
              amount: Math.round(valNum * 100) / 100,
              ddType: d.ddType,
              flatBreakdown,
              cellNote,
              entities: lineEntities,
            };
          })
          .filter(Boolean);
        return {
          monthIdx: tIdx,
          periodLabel: mLbl,
          targetDateMs: parsedDate.getTime(),
          opening: openArr[tIdx] || 0,
          net: netArr[tIdx] || 0,
          closing: closeArr[tIdx] || 0,
          lines,
        };
      }),
    };
    cache[sectionKey] = tl;
    return tl;
  };

  const compareCacheDepsKey = [
    data?.clientName || "",
    activeData?.months?.length || 0,
    hasActualClosingForLatest ? 1 : 0,
    isSenior ? 1 : 0,
    currencySymbol,
    thousandsSeparator,
    horizonKey,
    effectiveScenarioKey,
    pipelineSubKey,
    basisKey,
    subTab,
    habitOverlayActive ? 1 : 0,
    sandboxOpen ? 1 : 0,
    customPeriodKey,
    customAmountInput,
  ].join("|");
  if (
    compareSnapshotCacheRef.current.key !== compareCacheDepsKey ||
    compareSnapshotDataRef.current.data !== data ||
    compareSnapshotDataRef.current.keyData !== keyData ||
    compareSnapshotDataRef.current.rollingMonths !== rollingMonths ||
    compareSnapshotDataRef.current.invoiceShiftsById !== invoiceShiftsById
  ) {
    compareSnapshotCacheRef.current = { key: compareCacheDepsKey, map: new Map() };
    compareSnapshotDataRef.current = { data, keyData, rollingMonths, invoiceShiftsById };
  }

  // Deep dive cell click & comparison snapshot builder
  const buildCashCompareSnapshot = ({
    sectionKey, // "excl" | "incl"
    rowLabel,
    mIdx,
    rawVal,
    displayVal = "",
    ddType = "",
    detail = null,
  }) => {
    const snapCacheKey = `${sectionKey}::${rowLabel}::${mIdx}::${rawVal}::${displayVal}::${ddType}`;
    const cachedSnap = compareSnapshotCacheRef.current.map.get(snapCacheKey);
    if (cachedSnap) return cachedSnap;

    const sourceType = sectionKey === "incl" ? "cash_incl" : "cash_excl";
    const sourceBadge = sectionKey === "incl" ? "Cashflow (incl. pipeline)" : "Cashflow (excl. pipeline)";
    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const parsedTargetDate = DeepDiveEngine.parseHeaderDate(monthLabel) || new Date();
    const norm = normalizeComparisonMetric(rowLabel, { ddType, isCash: true });

    let subLines = [];
    let entities = [];
    let cashBridgeTimeline = null;
    if (norm.metricKey === "cash_net") {
      const timeline = getCashTimeline(sectionKey);
      subLines = timeline.months[mIdx]?.lines || [];
      entities = subLines.flatMap((l) => l.entities || []);
    } else if (norm.metricKey === "cash_closing" || norm.metricKey === "cash_opening") {
      cashBridgeTimeline = getCashTimeline(sectionKey);
    }

    let ddData = null;
    if (ddType) {
      const flatBreakdown = detail?.getBreakdown ? detail.getBreakdown(mIdx) : null;
      const cellNote = detail?.getNote ? detail.getNote(mIdx) : "";
      ddData = buildDeepDiveData({
        ddType,
        periodLabel: monthLabel,
        monthIndex: mIdx,
        cellValue: rawVal,
        yearIndex: 1,
        targetDate: parsedTargetDate,
        keyData,
        isRestricted: isSenior,
        cellNote,
        flatBreakdown,
        adjustmentItems: resolveAdjustmentItems(mIdx, ddType, sectionKey),
      });
    }

    const builtSnap = createFigureSnapshot({
      sourceType,
      sourceBadge,
      label: rowLabel,
      ddType,
      isCash: true,
      fyLabel: "",
      periodLabel: monthLabel,
      periodKey: `${sourceType}::m_${mIdx}`,
      rawValue: rawVal,
      displayValue: displayVal || formatMoney(rawVal),
      periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
      yearIdx: 1,
      monthIdx: mIdx,
      currencySymbol,
      thousandsSeparator,
      isSenior,
      subLines,
      entities,
      deepDiveData: ddData,
      cashBridgeTimeline,
      keyData,
      targetDate: parsedTargetDate,
      rehydrateSpec: { targetDateMs: parsedTargetDate.getTime(), isCashTimeline: Boolean(cashBridgeTimeline) },
    });
    compareSnapshotCacheRef.current.map.set(snapCacheKey, builtSnap);
    return builtSnap;
  };

  const handleCashSummaryCellClick = (e, sectionKey, rowLabel, mIdx, rawVal, displayVal) => {
    e.stopPropagation();
    const snap = buildCashCompareSnapshot({ sectionKey, rowLabel, mIdx, rawVal, displayVal });
    if (compareApi?.shouldInterceptCellClick(e)) {
      if (snap) compareApi.toggleFigure(snap);
      return;
    }
    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const timeline = getCashTimeline(sectionKey);
    const monthEntry = timeline.months[mIdx];
    const openVal = monthEntry?.opening || 0;
    const popoverSubLines =
      rowLabel === "Closing balance"
        ? [
            {
              key: "opening_balance",
              label:
                mIdx > 0 && rollingMonths[mIdx - 1]
                  ? `Opening balance (from ${rollingMonths[mIdx - 1]})`
                  : "Opening balance",
              amount: openVal,
            },
            ...(monthEntry?.lines || []),
          ]
        : monthEntry?.lines || snap?.subLines || [];
    const ddData = buildCompositeRowDeepDiveData({
      metricKey: snap?.metricKey || "cash_net",
      rowLabel,
      periodLabel: monthLabel,
      cellVal: rawVal,
      subLines: popoverSubLines,
      keyData,
      yearIndex: 1,
      monthIndex: mIdx,
      isSenior,
    });
    setActivePopover({
      isOpen: true,
      targetRect: e.currentTarget.getBoundingClientRect(),
      title: ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: [],
      sections: ddData.sections,
      isLoading: false,
      compareSnapshot: snap,
      _clickParams: null,
    });
  };

  const handleCellClick = (e, rowLabel, val, mIdx, ddType, cellNote = "", flatBreakdown = null, rawVal = undefined, sectionKey = "excl", detail = null) => {
    const effectiveCellVal = typeof rawVal === "number" && Number.isFinite(rawVal) ? rawVal : val;
    if (compareApi?.shouldInterceptCellClick(e)) {
      e.stopPropagation();
      const snap = buildCashCompareSnapshot({
        sectionKey,
        rowLabel,
        mIdx,
        rawVal: effectiveCellVal,
        displayVal: val,
        ddType,
        detail,
      });
      if (snap) compareApi.toggleFigure(snap);
      return;
    }

    if (!ddType || !val || val === "—" || Math.abs(parseMoney(val)) < 0.001) return;

    const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
    const rect = e.currentTarget.getBoundingClientRect();
    const parsedTargetDate = DeepDiveEngine.parseHeaderDate(rollingMonths[mIdx]) || new Date();

    const isDataLoading = !keyData || isLoading;

    const ddData = buildDeepDiveData({
      ddType,
      periodLabel: monthLabel,
      monthIndex: mIdx,
      cellValue: effectiveCellVal,
      yearIndex: 1,
      targetDate: parsedTargetDate,
      keyData,
      isRestricted: isSenior,
      cellNote,
      flatBreakdown,
      adjustmentItems: resolveAdjustmentItems(mIdx, ddType, sectionKey),
    });

    const compareSnapshot = buildCashCompareSnapshot({
      sectionKey,
      rowLabel,
      mIdx,
      rawVal: effectiveCellVal,
      displayVal: val,
      ddType,
      detail,
    });

    setActivePopover({
      isOpen: true,
      targetRect: rect,
      title: ddType === "cashTaxes" ? taxRowLabelTop : ddData.title,
      period: ddData.period,
      total: ddData.total,
      items: ddData.items,
      sections: ddData.sections,
      isLoading: isDataLoading,
      compareSnapshot,
      _clickParams: { ddType, rowLabel, sectionKey, monthLabel, mIdx, val: effectiveCellVal, parsedTargetDate, rect, cellNote, flatBreakdown },
    });
  };

  const isRowEmpty = (vals) => vals.every((v) => Math.abs(parseMoney(v)) < 0.01);

  // Line chart numbers + Phase 4 basis, reserve threshold & what-if sandbox
  const baseExclClosingNums = exclRawClosing.map(parseMoney);
  const baseInclClosingNums = inclRawClosing.map(parseMoney);

  const overheadMonthlyOutflows = rollingMonths.map((_, mIdx) => {
    let sum = 0;
    for (const d of exclDetails) {
      if (
        d.ddType === "cashSalaries" ||
        d.ddType === "cashDividends" ||
        d.ddType === "conCash_excl" ||
        d.ddType === "dirCash_excl" ||
        d.ddType === "cashOutgoings"
      ) {
        const v = Number(d.rawValues?.[mIdx]) || 0;
        if (v < 0) sum += Math.abs(v);
      }
    }
    return sum;
  });
  const reserveThreshold = resolveEffectiveCashReserveAmount({
    reserveConfig: activeReserveConfig,
    overheadMonthlyOutflows,
  });
  const reserveBasisText = formatCashReserveBasisText(activeReserveConfig, {
    reserveThreshold,
    currencySymbol,
    thousandsSeparator,
  });

  const useHighProbPipeline =
    (effectiveScenarioKey === "incl_pipeline" || effectiveScenarioKey === "incl_new_business") &&
    pipelineSubKey === "high_prob";
  const isHighProbSelected = effectiveScenarioKey === "incl_pipeline" && pipelineSubKey === "high_prob";
  const isNbSelected = effectiveScenarioKey === "incl_new_business";
  const isNbHighProbSelected = isNbSelected && pipelineSubKey === "high_prob";

  const weeklyBasisKey =
    effectiveScenarioKey === "excl_pipeline"
      ? "confirmed"
      : effectiveScenarioKey === "incl_pipeline"
        ? pipelineSubKey === "high_prob"
          ? "high_prob"
          : "weighted"
        : pipelineSubKey === "high_prob"
          ? "full_plan_high_prob"
          : "full_plan_weighted";
  const weeklyModels = weeklyData?.modelsByBasis || null;
  const activeWeeklyModel = weeklyModels?.[weeklyBasisKey] || weeklyData;

  const firstOpenMonthYm =
    hasActualClosingForLatest && rollingMonthKeys.length > 1
      ? rollingMonthKeys[1]
      : rollingMonthKeys[0] || "";
  const savedPaymentMode =
    paymentStatsState.expectedPaymentDateMode === "terms" ? "terms" : "predicted";
  const alternatePaymentMode = savedPaymentMode === "predicted" ? "terms" : "predicted";
  const isOverlayActive = Boolean(sandboxOpen || habitOverlayActive);
  const customAmtNum = Number(customAmountInput);
  const hasCustomSandboxAmt =
    sandboxOpen && Number.isFinite(customAmtNum) && Math.abs(customAmtNum) >= 0.01 && Boolean(customPeriodKey);

  const cashSeriesMemoKey = [
    horizonKey,
    effectiveScenarioKey,
    pipelineSubKey,
    basisKey,
    weeklyBasisKey,
    hasActualClosingForLatest ? 1 : 0,
    currencySymbol,
    thousandsSeparator,
    firstOpenMonthYm,
    paymentStatsState.defaultDaysToPay,
    savedPaymentMode,
    isOverlayActive ? 1 : 0,
    habitOverlayActive ? 1 : 0,
    sandboxOpen ? 1 : 0,
    customPeriodKey,
    customAmountInput,
    subTab,
  ].join("|");

  if (
    cashSeriesMemoRef.current.key !== cashSeriesMemoKey ||
    cashSeriesMemoRef.current.data !== data ||
    cashSeriesMemoRef.current.weeklyData !== weeklyData ||
    cashSeriesMemoRef.current.statsByCustomer !== paymentStatsState.statsByCustomer ||
    cashSeriesMemoRef.current.invoiceShiftsById !== invoiceShiftsById ||
    !cashSeriesMemoRef.current.value
  ) {
    const _basisModel = computeCashBasisSeries({
      slicedData: activeData,
      basisKey,
      pipelineBasisKey: pipelineSubKey,
      exclOpeningNums: exclRawOpening,
      exclNetNums: exclRawNet,
      exclClosingNums: baseExclClosingNums,
      inclOpeningNums: inclRawOpening,
      inclNetNums: inclRawNet,
      inclClosingNums: baseInclClosingNums,
      hasActualClosingForLatest,
      currencySymbol,
      thousandsSeparator,
    });

    const _highProbBasis = computeCashBasisSeries({
      slicedData: activeData,
      basisKey: "high_prob",
      exclOpeningNums: exclRawOpening,
      exclNetNums: exclRawNet,
      exclClosingNums: baseExclClosingNums,
      inclOpeningNums: inclRawOpening,
      inclNetNums: inclRawNet,
      inclClosingNums: baseInclClosingNums,
      hasActualClosingForLatest,
      currencySymbol,
      thousandsSeparator,
    });

    const _fullPlanWeightedBasis = computeCashBasisSeries({
      slicedData: activeData,
      basisKey: "full_plan",
      pipelineBasisKey: "weighted",
      exclOpeningNums: exclRawOpening,
      exclNetNums: exclRawNet,
      exclClosingNums: baseExclClosingNums,
      inclOpeningNums: inclRawOpening,
      inclNetNums: inclRawNet,
      inclClosingNums: baseInclClosingNums,
      hasActualClosingForLatest,
      currencySymbol,
      thousandsSeparator,
    });

    const _fullPlanHighProbBasis = computeCashBasisSeries({
      slicedData: activeData,
      basisKey: "full_plan_high_prob",
      pipelineBasisKey: "high_prob",
      exclOpeningNums: exclRawOpening,
      exclNetNums: exclRawNet,
      exclClosingNums: baseExclClosingNums,
      inclOpeningNums: inclRawOpening,
      inclNetNums: inclRawNet,
      inclClosingNums: baseInclClosingNums,
      hasActualClosingForLatest,
      currencySymbol,
      thousandsSeparator,
    });

    const _fullPlanBasis = useHighProbPipeline ? _fullPlanHighProbBasis : _fullPlanWeightedBasis;

    const _sandboxCandidateInvoices = extractSandboxCandidateInvoices({
      weeklyData: activeWeeklyModel,
      rawWeeklyRoot: weeklyData,
      basisKey: weeklyBasisKey,
      statsByCustomer: paymentStatsState.statsByCustomer,
      defaultDaysToPay: paymentStatsState.defaultDaysToPay,
      todayYmd: weeklyData?.todayYmd || "",
      firstOpenMonthYm,
    });
    const _habitSummary = buildTermsComparisonShiftsMap(_sandboxCandidateInvoices, alternatePaymentMode, {
      todayYmd: weeklyData?.todayYmd || "",
      openFloorYmd: firstOpenMonthYm ? `${firstOpenMonthYm}-01` : "",
    });
    const effectiveInvoiceShiftsById = habitOverlayActive
      ? _habitSummary.shiftsById
      : sandboxOpen
        ? invoiceShiftsById
        : {};
    const _customDeltaByYm =
      hasCustomSandboxAmt && subTab === "monthly" ? { [customPeriodKey]: customAmtNum } : {};
    const _customDeltaByWeekIdx =
      hasCustomSandboxAmt && subTab === "weekly" ? { [customPeriodKey]: customAmtNum } : {};

    const _sandboxExcl = isOverlayActive
      ? applyWhatIfSandboxToMonthly({
          baseOpeningNums: exclRawOpening,
          baseNetNums: exclRawNet,
          baseClosingNums: baseExclClosingNums,
          windowMonthKeys: rollingMonthKeys,
          hasActualClosingForLatest,
          invoiceShiftsById: effectiveInvoiceShiftsById,
          customDeltaByYm: _customDeltaByYm,
          candidateInvoices: _sandboxCandidateInvoices,
          seriesMode: "confirmed",
        })
      : {
          hasActiveMutations: false,
          sandboxNetNums: exclRawNet,
          sandboxClosingNums: baseExclClosingNums,
          monthlyDeltas: [],
        };

    const _sandboxIncl = isOverlayActive
      ? applyWhatIfSandboxToMonthly({
          baseOpeningNums: _basisModel.isSynthetic && _basisModel.showIncl ? _basisModel.openingNums : inclRawOpening,
          baseNetNums: _basisModel.isSynthetic && _basisModel.showIncl ? _basisModel.netNums : inclRawNet,
          baseClosingNums: _basisModel.isSynthetic && _basisModel.showIncl ? _basisModel.closingNums : baseInclClosingNums,
          windowMonthKeys: rollingMonthKeys,
          hasActualClosingForLatest,
          invoiceShiftsById: effectiveInvoiceShiftsById,
          customDeltaByYm: _customDeltaByYm,
          candidateInvoices: _sandboxCandidateInvoices,
          seriesMode: "weighted",
        })
      : {
          hasActiveMutations: false,
          sandboxNetNums: _basisModel.isSynthetic && _basisModel.showIncl ? _basisModel.netNums : inclRawNet,
          sandboxClosingNums: _basisModel.isSynthetic && _basisModel.showIncl ? _basisModel.closingNums : baseInclClosingNums,
          monthlyDeltas: [],
        };

    const _sandboxHighProb = isOverlayActive
      ? applyWhatIfSandboxToMonthly({
          baseOpeningNums: _highProbBasis.openingNums,
          baseNetNums: _highProbBasis.netNums,
          baseClosingNums: _highProbBasis.closingNums,
          windowMonthKeys: rollingMonthKeys,
          hasActualClosingForLatest,
          invoiceShiftsById: effectiveInvoiceShiftsById,
          customDeltaByYm: _customDeltaByYm,
          candidateInvoices: _sandboxCandidateInvoices,
          seriesMode: "high_prob",
        })
      : {
          hasActiveMutations: false,
          sandboxNetNums: _highProbBasis.netNums,
          sandboxClosingNums: _highProbBasis.closingNums,
          monthlyDeltas: [],
        };

    const _sandboxNb = isOverlayActive
      ? applyWhatIfSandboxToMonthly({
          baseOpeningNums: _fullPlanBasis.openingNums,
          baseNetNums: _fullPlanBasis.netNums,
          baseClosingNums: _fullPlanBasis.closingNums,
          windowMonthKeys: rollingMonthKeys,
          hasActualClosingForLatest,
          invoiceShiftsById: effectiveInvoiceShiftsById,
          customDeltaByYm: _customDeltaByYm,
          candidateInvoices: _sandboxCandidateInvoices,
          seriesMode: useHighProbPipeline ? "high_prob" : "weighted",
        })
      : {
          hasActiveMutations: false,
          sandboxNetNums: _fullPlanBasis.netNums,
          sandboxClosingNums: _fullPlanBasis.closingNums,
          monthlyDeltas: [],
        };

    const _sandboxWeekly = isOverlayActive
      ? applyWhatIfSandboxToWeekly({
          weeklyData: activeWeeklyModel,
          invoiceShiftsById: effectiveInvoiceShiftsById,
          customDeltaByWeekIdx: _customDeltaByWeekIdx,
          candidateInvoices: _sandboxCandidateInvoices,
        })
      : activeWeeklyModel;

    cashSeriesMemoRef.current = {
      key: cashSeriesMemoKey,
      data,
      weeklyData,
      statsByCustomer: paymentStatsState.statsByCustomer,
      invoiceShiftsById,
      value: {
        basisModel: _basisModel,
        highProbBasis: _highProbBasis,
        fullPlanWeightedBasis: _fullPlanWeightedBasis,
        fullPlanHighProbBasis: _fullPlanHighProbBasis,
        fullPlanBasis: _fullPlanBasis,
        sandboxCandidateInvoices: _sandboxCandidateInvoices,
        habitSummary: _habitSummary,
        effectiveInvoiceShiftsById,
        customDeltaByYm: _customDeltaByYm,
        customDeltaByWeekIdx: _customDeltaByWeekIdx,
        sandboxExcl: _sandboxExcl,
        sandboxIncl: _sandboxIncl,
        sandboxHighProb: _sandboxHighProb,
        sandboxNb: _sandboxNb,
        sandboxWeekly: _sandboxWeekly,
      },
    };
  }

  const {
    basisModel,
    highProbBasis,
    fullPlanWeightedBasis,
    fullPlanHighProbBasis,
    fullPlanBasis,
    sandboxCandidateInvoices,
    habitSummary,
    effectiveInvoiceShiftsById,
    customDeltaByYm,
    customDeltaByWeekIdx,
    sandboxExcl,
    sandboxIncl,
    sandboxHighProb,
    sandboxNb,
    sandboxWeekly,
  } = cashSeriesMemoRef.current.value;

  const applyDaysToPayMode = (useHistorical) => {
    if (useHistorical) {
      if (paymentStatsState.loading || habitSummary.matchedCount === 0) return;
      setInvoiceShiftsById(habitSummary.shiftsById);
      setHabitOverlayActive(true);
    } else {
      setHabitOverlayActive(false);
      setInvoiceShiftsById({});
    }
  };

  const hasMonthlySandbox = Boolean(
    isOverlayActive &&
      (sandboxExcl.hasActiveMutations ||
        sandboxIncl.hasActiveMutations ||
        sandboxHighProb.hasActiveMutations ||
        sandboxNb.hasActiveMutations)
  );

  // Table series for the active scenario
  const useSyntheticExclSeries = isHighProbSelected || isNbHighProbSelected;
  const baselineExclSeries = isNbHighProbSelected
    ? fullPlanHighProbBasis.closingNums
    : isHighProbSelected
      ? highProbBasis.closingNums
      : baseExclClosingNums;
  const baselineInclSeries = isNbSelected ? fullPlanBasis.closingNums : baseInclClosingNums;

  const exclClosingNums = isNbHighProbSelected
    ? hasMonthlySandbox
      ? sandboxNb.sandboxClosingNums
      : fullPlanHighProbBasis.closingNums
    : isHighProbSelected
      ? hasMonthlySandbox
        ? sandboxHighProb.sandboxClosingNums
        : highProbBasis.closingNums
      : hasMonthlySandbox
        ? sandboxExcl.sandboxClosingNums
        : baseExclClosingNums;
  const inclClosingNums = hasMonthlySandbox ? sandboxIncl.sandboxClosingNums : baselineInclSeries;

  const displayExclNetNums = isNbHighProbSelected
    ? hasMonthlySandbox
      ? sandboxNb.sandboxNetNums
      : fullPlanHighProbBasis.netNums
    : isHighProbSelected
      ? hasMonthlySandbox
        ? sandboxHighProb.sandboxNetNums
        : highProbBasis.netNums
      : hasMonthlySandbox
        ? sandboxExcl.sandboxNetNums
        : exclRawNet;
  const displayInclNetNums = hasMonthlySandbox
    ? sandboxIncl.sandboxNetNums
    : basisModel.isSynthetic && basisModel.showIncl
      ? basisModel.netNums
      : inclRawNet;

  const displayExclOpeningNums = isNbHighProbSelected
    ? fullPlanHighProbBasis.openingNums
    : isHighProbSelected
      ? highProbBasis.openingNums
      : exclRawOpening;
  const displayInclOpeningNums = basisModel.isSynthetic && basisModel.showIncl ? basisModel.openingNums : inclRawOpening;

  const displayExclClosing =
    useSyntheticExclSeries || hasMonthlySandbox
      ? exclClosingNums.map((v) => formatMoney(v))
      : exclClosing;
  const displayInclClosing =
    isNbSelected || hasMonthlySandbox
      ? inclClosingNums.map((v) => formatMoney(v))
      : inclClosing;
  const displayExclNet =
    useSyntheticExclSeries || hasMonthlySandbox
      ? displayExclNetNums.map((v) => formatMoney(v))
      : exclNet;
  const displayInclNet =
    isNbSelected || hasMonthlySandbox
      ? displayInclNetNums.map((v) => formatMoney(v))
      : inclNet;
  const displayExclOpening =
    useSyntheticExclSeries || hasMonthlySandbox
      ? displayExclOpeningNums.map((v, i) => (i === 0 ? formatMoney(v) : formatMoney(exclClosingNums[i - 1])))
      : exclOpening;
  const displayInclOpening =
    isNbSelected || hasMonthlySandbox
      ? displayInclOpeningNums.map((v, i) => (i === 0 ? formatMoney(v) : formatMoney(inclClosingNums[i - 1])))
      : inclOpening;

  const activeExclSandbox = isNbHighProbSelected
    ? sandboxNb
    : isHighProbSelected
      ? sandboxHighProb
      : sandboxExcl;
  const applySandboxDeltasToDetails = (details, sbRes, { mergePipeIntoConf = false } = {}) => {
    if (!hasMonthlySandbox || !sbRes?.hasActiveMutations) return details;
    const confDeltas = sbRes.confirmedInflowDeltas || [];
    const pipeDeltas = sbRes.pipelineInflowDeltas || [];
    const custDeltas = sbRes.customDeltas || [];
    return details.map((d) => {
      if (!d || !Array.isArray(d.rawValues)) return d;
      let deltaArr = null;
      if (d.ddType === "cashConfInflow") {
        deltaArr = d.rawValues.map((_, i) =>
          (Number(confDeltas[i]) || 0) + (mergePipeIntoConf ? Number(pipeDeltas[i]) || 0 : 0)
        );
      } else if (d.ddType === "cashPipeInflow" && !mergePipeIntoConf) {
        deltaArr = d.rawValues.map((_, i) => Number(pipeDeltas[i]) || 0);
      } else if (d.ddType === "otherMoveCash") {
        deltaArr = d.rawValues.map((_, i) => Number(custDeltas[i]) || 0);
      }
      if (!deltaArr || !deltaArr.some((v) => Math.abs(v) >= 0.005)) return d;
      const nextRaw = d.rawValues.map((rv, i) => Math.round(((Number(rv) || 0) + deltaArr[i]) * 100) / 100);
      return {
        ...d,
        rawValues: nextRaw,
        values: nextRaw.map((v) => formatMoney(v)),
      };
    });
  };
  const displayExclDetails = applySandboxDeltasToDetails(exclDetails, activeExclSandbox, {
    mergePipeIntoConf: useSyntheticExclSeries,
  });
  const displayInclDetails = applySandboxDeltasToDetails(inclDetails, sandboxIncl);
  latestDetailsRef.current = { exclDetails: displayExclDetails, inclDetails: displayInclDetails };

  // Always show all 3 scenario curves on the Monthly chart
  const chartExclNums = hasMonthlySandbox ? sandboxExcl.sandboxClosingNums : baseExclClosingNums;
  const chartInclNums = useHighProbPipeline
    ? hasMonthlySandbox
      ? sandboxHighProb.sandboxClosingNums
      : highProbBasis.closingNums
    : hasMonthlySandbox
      ? sandboxIncl.sandboxClosingNums
      : baseInclClosingNums;
  const chartNbNums = hasMonthlySandbox ? sandboxNb.sandboxClosingNums : fullPlanBasis.closingNums;
  const chartInclLabel = useHighProbPipeline ? "Including pipeline (all 75%+)" : "Including pipeline";
  const hasNewBusinessSeriesDiff = chartNbNums.some(
    (v, idx) => Math.abs((v ?? 0) - (chartInclNums[idx] ?? 0)) >= 0.01
  );

  const isStackedHorizon = horizonKey !== CASH_HORIZON_DEFAULT;

  const allNums = [
    ...chartExclNums,
    ...chartInclNums,
    ...(usesNbToFind ? chartNbNums : []),
    ...(hasMonthlySandbox ? baseExclClosingNums : []),
    ...(hasMonthlySandbox ? (useHighProbPipeline ? highProbBasis.closingNums : baseInclClosingNums) : []),
    ...(usesNbToFind && hasMonthlySandbox ? fullPlanBasis.closingNums : []),
    ...(reserveThreshold && reserveThreshold > 0 ? [reserveThreshold] : []),
  ];
  const rawMax = Math.max(...allNums, 10000);
  const rawMin = Math.min(...allNums, 0);

  const span = Math.max(rawMax - (rawMin < 0 ? rawMin : 0), 10000);
  const targetTicks = isStackedHorizon ? 6 : 5;
  const roughStep = span / targetTicks;
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / magnitude;
  let niceFactor = 1;
  if (residual > 5) niceFactor = 10;
  else if (residual > 2.5) niceFactor = 5;
  else if (residual > 2) niceFactor = magnitude >= 10000 ? 2.5 : 5;
  else if (residual > 1.5) niceFactor = 2;
  else if (residual > 1) niceFactor = magnitude >= 10000 ? 1.5 : 2;
  const niceStep = niceFactor * magnitude;
  const minVal = Math.floor(rawMin / niceStep) * niceStep;
  const maxVal = Math.ceil(rawMax / niceStep) * niceStep;
  const range = maxVal - minVal || 1;

  const yTicks = [];
  for (let t = minVal; t <= maxVal + niceStep * 0.5; t += niceStep) {
    yTicks.push(t);
  }

  // Chart coordinates — match live container box 1:1 to prevent vertical letterboxing
  const svgWidth = Math.max(320, Math.round(chartBoxSize.width || (isStackedHorizon ? 980 : 620)));
  const svgHeight = Math.max(180, Math.round(chartBoxSize.height || (isStackedHorizon ? 336 : 254)));
  const padLeft = 44;
  const padRight = 22;
  const padTop = 10;
  const padBottom = 22;
  const axisFontSize = isStackedHorizon ? "12" : "11.5";

  const getX = (idx) => padLeft + (idx / Math.max(1, rollingMonths.length - 1)) * (svgWidth - padLeft - padRight);
  const getY = (val) => padTop + (1 - (val - minVal) / range) * (svgHeight - padTop - padBottom);

  const makeSmoothPath = (nums) => {
    const points = nums.map((val, idx) => ({ x: getX(idx), y: getY(val) }));
    if (!points || points.length === 0) return "";
    if (points.length === 1) return `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;

    let path = `M ${points[0].x.toFixed(1)} ${points[0].y.toFixed(1)}`;
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = i > 0 ? points[i - 1] : points[i];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = i < points.length - 2 ? points[i + 2] : p2;

      // Tension 0.4 (Catmull-Rom to Cubic Bezier)
      const cp1x = p1.x + (p2.x - p0.x) / 6;
      const cp1y = p1.y + (p2.y - p0.y) / 6;
      const cp2x = p2.x - (p3.x - p1.x) / 6;
      const cp2y = p2.y - (p3.y - p1.y) / 6;

      path += ` C ${cp1x.toFixed(1)} ${cp1y.toFixed(1)}, ${cp2x.toFixed(1)} ${cp2y.toFixed(1)}, ${p2.x.toFixed(1)} ${p2.y.toFixed(1)}`;
    }
    return path;
  };

  const exclPath = makeSmoothPath(chartExclNums);
  const inclPath = makeSmoothPath(chartInclNums);
  const nbPath = makeSmoothPath(chartNbNums);
  const baselineExclPath = hasMonthlySandbox ? makeSmoothPath(baseExclClosingNums) : "";
  const baselineInclPath = hasMonthlySandbox
    ? makeSmoothPath(useHighProbPipeline ? highProbBasis.closingNums : baseInclClosingNums)
    : "";
  const baselineNbPath = hasMonthlySandbox ? makeSmoothPath(fullPlanBasis.closingNums) : "";

  const sandboxLowestDelta = (() => {
    if (!isOverlayActive) return null;
    if (subTab === "weekly" && sandboxWeekly?.hasSandboxOverlay) {
      return Math.round(((sandboxWeekly.summary?.lowestDailyBalance || 0) - (activeWeeklyModel?.summary?.lowestDailyBalance || 0)) * 100) / 100;
    }
    if (subTab === "monthly" && hasMonthlySandbox) {
      const baseSeries = basisModel.showExcl ? baselineExclSeries : baselineInclSeries;
      const nextSeries = basisModel.showExcl ? exclClosingNums : inclClosingNums;
      if (baseSeries.length === 0 || nextSeries.length === 0) return null;
      return Math.round((Math.min(...nextSeries) - Math.min(...baseSeries)) * 100) / 100;
    }
    return null;
  })();

  const customPeriodOptions =
    subTab === "weekly"
      ? (activeWeeklyModel?.weeks || []).map((w, i) => ({
          value: String(i),
          label: `${formatPulseDateDmy(w.startYmd)} – ${formatPulseDateDmy(w.endYmd)}`,
        }))
      : rollingMonths.map((mLbl, i) => ({ value: rollingMonthKeys[i] || "", label: mLbl })).filter((o) => Boolean(o.value));

  const formatTroughBadge = (ym, closingVal) => {
    const t = ym && activeWeeklyModel?.intraMonthTroughsByYm ? activeWeeklyModel.intraMonthTroughsByYm[ym] : null;
    if (!t || !Number.isFinite(t.minDailyBalance)) return null;
    const dipsZero = t.minDailyBalance < -0.01 && closingVal >= -0.01;
    if (!dipsZero) return null;
    return {
      minDailyBalance: t.minDailyBalance,
      minDateYmd: t.minDateYmd || "",
      dipsZero: true,
    };
  };

  const buildAreaPath = (linePath, count) => {
    if (!linePath || count < 2) return "";
    const xFirst = getX(0);
    const xLast = getX(count - 1);
    const yBottom = svgHeight - padBottom;
    return `${linePath} L ${xLast.toFixed(1)} ${yBottom.toFixed(1)} L ${xFirst.toFixed(1)} ${yBottom.toFixed(1)} Z`;
  };

  const exclArea = buildAreaPath(exclPath, rollingMonths.length);
  const inclArea = buildAreaPath(inclPath, rollingMonths.length);
  const nbArea = buildAreaPath(nbPath, rollingMonths.length);

  downloadCsvRef.current = handleDownloadCsv;

  const formatShortMoney = (n) => {
    if (n === 0) return `${currencySymbol}0`;
    const abs = Math.abs(n);
    if (abs >= 1000000) return `${n < 0 ? "-" : ""}${currencySymbol}${(abs / 1000000).toFixed(1)}m`;
    if (abs >= 1000) return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs / 1000)}k`;
    return `${n < 0 ? "-" : ""}${currencySymbol}${Math.round(abs)}`;
  };

  return (
    <CashflowSurfaceSection
      CASH_DDTYPE_TO_ADJ_CATS={CASH_DDTYPE_TO_ADJ_CATS}
      KEY_DATA_CASH_TYPES={KEY_DATA_CASH_TYPES}
      activeAdjCount={activeAdjCount}
      activeData={activeData}
      activePopover={activePopover}
      activeWeeklyModel={activeWeeklyModel}
      applyDaysToPayMode={applyDaysToPayMode}
      availableHorizons={availableHorizons}
      availableScenarioOptions={availableScenarioOptions}
      axisFontSize={axisFontSize}
      bankPotSummary={bankPotSummary}
      baselineExclPath={baselineExclPath}
      baselineInclPath={baselineInclPath}
      baselineNbPath={baselineNbPath}
      basisModel={basisModel}
      buildCashCompareSnapshot={buildCashCompareSnapshot}
      canExpandCashDetail={canExpandCashDetail}
      canManageCash={canManageCash}
      chartContainerRef={chartContainerRef}
      chartExclNums={chartExclNums}
      chartInclLabel={chartInclLabel}
      chartInclNums={chartInclNums}
      chartNbNums={chartNbNums}
      clientId={clientId}
      clientName={clientName}
      compareApi={compareApi}
      currencySymbol={currencySymbol}
      customAmountInput={customAmountInput}
      customPeriodKey={customPeriodKey}
      customPeriodOptions={customPeriodOptions}
      data={data}
      dataCellStyle={dataCellStyle}
      displayExclClosing={displayExclClosing}
      displayExclNet={displayExclNet}
      displayExclNetNums={displayExclNetNums}
      displayExclOpening={displayExclOpening}
      displayExclOpeningNums={displayExclOpeningNums}
      displayInclClosing={displayInclClosing}
      displayInclNet={displayInclNet}
      displayInclNetNums={displayInclNetNums}
      displayInclOpening={displayInclOpening}
      displayInclOpeningNums={displayInclOpeningNums}
      effectiveInvoiceShiftsById={effectiveInvoiceShiftsById}
      effectiveScenarioKey={effectiveScenarioKey}
      exclArea={exclArea}
      exclClosingNums={exclClosingNums}
      exclDetails={displayExclDetails}
      exclOpen={exclOpen}
      exclPath={exclPath}
      expandedRows={expandedRows}
      expandedSubNodes={expandedSubNodes}
      formatMoney={formatMoney}
      formatShortMoney={formatShortMoney}
      formatTroughBadge={formatTroughBadge}
      getCashRowExpNodes={getCashRowExpNodes}
      getX={getX}
      getY={getY}
      habitOverlayActive={habitOverlayActive}
      habitSummary={habitSummary}
      handleCashSummaryCellClick={handleCashSummaryCellClick}
      handleCellClick={handleCellClick}
      handleExpandedCashCellClick={handleExpandedCashCellClick}
      handleRefreshAll={handleRefreshAll}
      hasActualClosingForLatest={hasActualClosingForLatest}
      hasMonthlySandbox={hasMonthlySandbox}
      hasNewBusinessSeriesDiff={hasNewBusinessSeriesDiff}
      hideToolbarTip={hideToolbarTip}
      horizonKey={horizonKey}
      hoveredPoint={hoveredPoint}
      inclArea={inclArea}
      inclClosingNums={inclClosingNums}
      inclDetails={displayInclDetails}
      inclOpen={inclOpen}
      inclPath={inclPath}
      isHighProbSelected={isHighProbSelected}
      isLoading={isLoading}
      isNbHighProbSelected={isNbHighProbSelected}
      isNbSelected={isNbSelected}
      isRowEmpty={isRowEmpty}
      isSenior={isSenior}
      isStackedHorizon={isStackedHorizon}
      keyData={keyData}
      managerMeta={managerMeta}
      maxVal={maxVal}
      minVal={minVal}
      mobileManageOpen={mobileManageOpen}
      mobileOptionsOpen={mobileOptionsOpen}
      nbArea={nbArea}
      nbPath={nbPath}
      padBottom={padBottom}
      padLeft={padLeft}
      padRight={padRight}
      padTop={padTop}
      parseMoney={parseMoney}
      paymentStatsState={paymentStatsState}
      pipelineSubKey={pipelineSubKey}
      pmaHeaderActionsEl={pmaHeaderActionsEl}
      pmaToolbarPortal={pmaToolbarPortal}
      propCurrencySymbol={propCurrencySymbol}
      propThousandsSeparator={propThousandsSeparator}
      renderUtilityIcons={renderUtilityIcons}
      reserveBasisText={reserveBasisText}
      reserveHoverPos={reserveHoverPos}
      reserveThreshold={reserveThreshold}
      roleExtRef={roleExtRef}
      rollingMonthKeys={rollingMonthKeys}
      rollingMonths={rollingMonths}
      sandboxCandidateInvoices={sandboxCandidateInvoices}
      sandboxLowestDelta={sandboxLowestDelta}
      sandboxOpen={sandboxOpen}
      sandboxWeekly={sandboxWeekly}
      setActivePopover={setActivePopover}
      setCustomAmountInput={setCustomAmountInput}
      setCustomPeriodKey={setCustomPeriodKey}
      setExclOpen={setExclOpen}
      setExpandedRows={setExpandedRows}
      setExpandedSubNodes={setExpandedSubNodes}
      setHabitOverlayActive={setHabitOverlayActive}
      setHorizonKey={setHorizonKey}
      setHoveredPoint={setHoveredPoint}
      setInclOpen={setInclOpen}
      setInvoiceShiftsById={setInvoiceShiftsById}
      setManagerMeta={setManagerMeta}
      setMobileManageOpen={setMobileManageOpen}
      setMobileOptionsOpen={setMobileOptionsOpen}
      setPipelineSubKey={setPipelineSubKey}
      setReserveHoverPos={setReserveHoverPos}
      setSandboxOpen={setSandboxOpen}
      setScenarioKey={setScenarioKey}
      setSubTab={setSubTab}
      setUnscheduledOpen={setUnscheduledOpen}
      setWeeklyRefreshTick={setWeeklyRefreshTick}
      showKpis={showKpis}
      showManagerActionsRow={showManagerActionsRow}
      showToolbarTip={showToolbarTip}
      stickyColStyle={stickyColStyle}
      subTab={subTab}
      surface={surface}
      svgHeight={svgHeight}
      svgWidth={svgWidth}
      thousandsSeparator={thousandsSeparator}
      toolbarTip={toolbarTip}
      unscheduledOpen={unscheduledOpen}
      useHighProbPipeline={useHighProbPipeline}
      user={user}
      usesNbToFind={usesNbToFind}
      weeklyError={weeklyError}
      weeklyLoading={weeklyLoading}
      yTicks={yTicks}
    />
  );
}

const stickyColStyle = {
  padding: "16px 12px",
  lineHeight: "20px",
  textAlign: "left",
  position: "sticky",
  left: 0,
  background: "#ffffff",
  zIndex: 5,
  fontWeight: 500,
  color: "#0f172a",
  borderRight: "2px solid #cbd5e1",
  whiteSpace: "nowrap",
  overflow: "hidden",
  textOverflow: "ellipsis",
  width: "var(--cf-first-col-w, 204px)",
  minWidth: "var(--cf-first-col-w, 204px)",
  maxWidth: "var(--cf-first-col-w, 204px)",
  boxSizing: "border-box",
};

const dataCellStyle = {
  padding: "16px 10px",
  lineHeight: "20px",
  textAlign: "right",
  color: "#0047AB",
  whiteSpace: "nowrap",
  fontVariantNumeric: "tabular-nums",
  width: "var(--cf-month-col-w, 88px)",
  minWidth: "var(--cf-month-col-w, 88px)",
  maxWidth: "var(--cf-month-col-w, 88px)",
  boxSizing: "border-box",
};
