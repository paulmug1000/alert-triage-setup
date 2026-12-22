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
import { downloadCsv } from "../../utils/helpers";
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
  buildHabitShiftsMap,
  applyWhatIfSandboxToMonthly,
  applyWhatIfSandboxToWeekly,
} from "../../utils/cashWhatIfSandboxHelper";
import CashRoleExtensions from "../cash/CashRoleExtensions";
import WeeklyCashflowView, { WeeklyKpiStrip } from "../cash/WeeklyCashflowView";
import CashWhatIfSandboxBar from "../cash/CashWhatIfSandboxBar";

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

  const TARGET_KEY_TO_METRIC_KEY = {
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

    const rawList = [];
    for (const ck of catKeys) {
      const listForCat = monthBucket[ck];
      if (!Array.isArray(listForCat)) continue;
      for (const it of listForCat) {
        if (!it || it.supersededByRecon) continue;
        const scope = String(it.pipelineScope || "both").trim().toLowerCase();
        const isCompareBasis = basisKey === "compare";
        const scopeMatch =
          scope === "nb_only"
            ? effectiveScenarioKey === "incl_new_business"
            : scope === "excl_only"
              ? isCompareBasis
                ? !isIncl
                : effectiveScenarioKey === "excl_pipeline"
              : scope === "incl_only"
                ? isCompareBasis
                  ? isIncl
                  : effectiveScenarioKey !== "excl_pipeline"
                : true;
        if (!scopeMatch) continue;
        if (it.sourceKind === "tax_bill") {
          const isVatBill = it.targetRowKey === "vat_adjustment" || it.categoryKey === "vatCash";
          const slot = isVatBill ? monthTaxMeta?.vat : monthTaxMeta?.corpTax;
          if (slot?.isActual) continue;
        }
        rawList.push(it);
      }
    }
    if (rawList.length === 0) return null;

    // Sum non-pin deltas grouped by targetRowKey so each pin_total resolves its own exact delta
    const nonPinSumsByTarget = new Map();
    for (const it of rawList) {
      const mode = String(it.effectMode || "delta").toLowerCase();
      if (mode === "pin_total" || mode === "recon_pin") continue;
      const tk = String(it.targetRowKey || "");
      nonPinSumsByTarget.set(tk, (nonPinSumsByTarget.get(tk) || 0) + (Number(it.amount) || 0));
    }

    const readMetricAdjVal = (targetRowKey) => {
      const mKey = TARGET_KEY_TO_METRIC_KEY[targetRowKey];
      if (!mKey) return null;
      const rowObj = sectionRows.find((r) => r?.metricKey === mKey);
      if (!rowObj) return null;
      const rv = rowObj.rollingRawValues?.[mIdx];
      if (typeof rv === "number" && Number.isFinite(rv)) return rv;
      const parsed = universalParseMoney(rowObj.rollingValues?.[mIdx], propThousandsSeparator || keyData?.thousandsSeparator || ",");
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

  const [weeklyData, setWeeklyData] = useState(() => {
    const cached =
      clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, weeklyCacheType)?.data
        : null;
    return cached || null;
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
        loading: false,
      };
    }
    return {
      statsByCustomer: {},
      defaultDaysToPay: 30,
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
    const isManualRefresh = weeklyRefreshTick > 0;
    const cachedEntry =
      !isManualRefresh && clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, payStatsCacheType)
        : null;
    const cachedStats = cachedEntry?.data;
    if (cachedStats && typeof cachedStats === "object" && cachedStats.statsByCustomer) {
      setPaymentStatsState({
        statsByCustomer: cachedStats.statsByCustomer,
        defaultDaysToPay: Number.isFinite(Number(cachedStats.defaultDaysToPay)) ? Number(cachedStats.defaultDaysToPay) : 30,
        loading: false,
      });
      if (!cachedEntry.isStale) return undefined;
    } else {
      setPaymentStatsState((prev) => ({ ...prev, loading: true }));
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
            loading: false,
          });
        } else if (!cachedStats) {
          setPaymentStatsState({ statsByCustomer: {}, defaultDaysToPay: 30, loading: false });
        }
      } catch {
        if (!cancelled && !cachedStats) {
          setPaymentStatsState({ statsByCustomer: {}, defaultDaysToPay: 30, loading: false });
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
    const isManualRefresh = weeklyRefreshTick > 0;
    const cachedEntry =
      !isManualRefresh && clientId && typeof getCachedClientData === "function"
        ? getCachedClientData(clientId, weeklyCacheType)
        : null;
    const cachedWeekly = cachedEntry?.data || null;
    if (cachedWeekly) {
      setWeeklyData(cachedWeekly);
      setWeeklyError("");
      setWeeklyLoading(false);
      if (!cachedEntry.isStale) return undefined;
    } else {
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
            if (fresh) {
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
        if (!cancelled && !cachedWeekly) setWeeklyError(err?.message || "Unable to load 13-week cashflow.");
      } finally {
        if (!cancelled) setWeeklyLoading(false);
      }
    };
    loadWeekly();
    return () => {
      cancelled = true;
    };
  }, [clientId, clientName, weeklyRefreshTick, data?._cachedAt, weeklyCacheType, getCachedClientData, setCachedClientData, getInFlightPrefetch]);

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
    const ym = Array.isArray(data?.rollingMonthKeys) ? data.rollingMonthKeys[mIdx] : "";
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
  const hasActualClosingForLatest = Boolean(
    actual0Raw && actual0Raw !== "—" && Math.abs(parseMoney(actual0Raw)) > 0.01
  );

  const applyActualClosing = (closingVals) => {
    if (!hasActualClosingForLatest || closingVals.length === 0) return closingVals;
    const updated = [...closingVals];
    updated[0] = formatMoney(parseMoney(actual0Raw));
    return updated;
  };

  const exclClosing = applyActualClosing(rawExclClosing);
  const inclClosing = applyActualClosing(rawInclClosing);
  const exclRawClosing = hasActualClosingForLatest && rawExclClosingNums.length > 0
    ? [parseMoney(actual0Raw), ...rawExclClosingNums.slice(1)]
    : rawExclClosingNums;
  const inclRawClosing = hasActualClosingForLatest && rawInclClosingNums.length > 0
    ? [parseMoney(actual0Raw), ...rawInclClosingNums.slice(1)]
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

    return createFigureSnapshot({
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
  const baseExclClosingNums = exclClosing.map(parseMoney);
  const baseInclClosingNums = inclClosing.map(parseMoney);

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

  const basisModel = computeCashBasisSeries({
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

  const highProbBasis = computeCashBasisSeries({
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

  const fullPlanWeightedBasis = computeCashBasisSeries({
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

  const fullPlanHighProbBasis = computeCashBasisSeries({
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

  const fullPlanBasis = useHighProbPipeline ? fullPlanHighProbBasis : fullPlanWeightedBasis;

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
  const sandboxCandidateInvoices = extractSandboxCandidateInvoices({
    weeklyData: activeWeeklyModel,
    rawWeeklyRoot: weeklyData,
    basisKey: weeklyBasisKey,
    statsByCustomer: paymentStatsState.statsByCustomer,
    defaultDaysToPay: paymentStatsState.defaultDaysToPay,
    todayYmd: weeklyData?.todayYmd || "",
    firstOpenMonthYm,
  });
  const habitSummary = buildHabitShiftsMap(sandboxCandidateInvoices);
  const isOverlayActive = Boolean(sandboxOpen || habitOverlayActive);
  const effectiveInvoiceShiftsById = habitOverlayActive
    ? habitSummary.shiftsById
    : sandboxOpen
      ? invoiceShiftsById
      : {};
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

  const customAmtNum = Number(customAmountInput);
  const hasCustomSandboxAmt =
    sandboxOpen && Number.isFinite(customAmtNum) && Math.abs(customAmtNum) >= 0.01 && Boolean(customPeriodKey);
  const customDeltaByYm =
    hasCustomSandboxAmt && subTab === "monthly" ? { [customPeriodKey]: customAmtNum } : {};
  const customDeltaByWeekIdx =
    hasCustomSandboxAmt && subTab === "weekly" ? { [customPeriodKey]: customAmtNum } : {};

  const sandboxExcl = isOverlayActive
    ? applyWhatIfSandboxToMonthly({
        baseOpeningNums: exclRawOpening,
        baseNetNums: exclRawNet,
        baseClosingNums: baseExclClosingNums,
        windowMonthKeys: rollingMonthKeys,
        hasActualClosingForLatest,
        invoiceShiftsById: effectiveInvoiceShiftsById,
        customDeltaByYm,
        candidateInvoices: sandboxCandidateInvoices,
        seriesMode: "confirmed",
      })
    : {
        hasActiveMutations: false,
        sandboxNetNums: exclRawNet,
        sandboxClosingNums: baseExclClosingNums,
        monthlyDeltas: [],
      };

  const sandboxIncl = isOverlayActive
    ? applyWhatIfSandboxToMonthly({
        baseOpeningNums: basisModel.isSynthetic && basisModel.showIncl ? basisModel.openingNums : inclRawOpening,
        baseNetNums: basisModel.isSynthetic && basisModel.showIncl ? basisModel.netNums : inclRawNet,
        baseClosingNums: basisModel.isSynthetic && basisModel.showIncl ? basisModel.closingNums : baseInclClosingNums,
        windowMonthKeys: rollingMonthKeys,
        hasActualClosingForLatest,
        invoiceShiftsById: effectiveInvoiceShiftsById,
        customDeltaByYm,
        candidateInvoices: sandboxCandidateInvoices,
        seriesMode: "weighted",
      })
    : {
        hasActiveMutations: false,
        sandboxNetNums: basisModel.isSynthetic && basisModel.showIncl ? basisModel.netNums : inclRawNet,
        sandboxClosingNums: basisModel.isSynthetic && basisModel.showIncl ? basisModel.closingNums : baseInclClosingNums,
        monthlyDeltas: [],
      };

  const sandboxHighProb = isOverlayActive
    ? applyWhatIfSandboxToMonthly({
        baseOpeningNums: highProbBasis.openingNums,
        baseNetNums: highProbBasis.netNums,
        baseClosingNums: highProbBasis.closingNums,
        windowMonthKeys: rollingMonthKeys,
        hasActualClosingForLatest,
        invoiceShiftsById: effectiveInvoiceShiftsById,
        customDeltaByYm,
        candidateInvoices: sandboxCandidateInvoices,
        seriesMode: "high_prob",
      })
    : {
        hasActiveMutations: false,
        sandboxNetNums: highProbBasis.netNums,
        sandboxClosingNums: highProbBasis.closingNums,
        monthlyDeltas: [],
      };

  const sandboxNb = isOverlayActive
    ? applyWhatIfSandboxToMonthly({
        baseOpeningNums: fullPlanBasis.openingNums,
        baseNetNums: fullPlanBasis.netNums,
        baseClosingNums: fullPlanBasis.closingNums,
        windowMonthKeys: rollingMonthKeys,
        hasActualClosingForLatest,
        invoiceShiftsById: effectiveInvoiceShiftsById,
        customDeltaByYm,
        candidateInvoices: sandboxCandidateInvoices,
        seriesMode: useHighProbPipeline ? "high_prob" : "weighted",
      })
    : {
        hasActiveMutations: false,
        sandboxNetNums: fullPlanBasis.netNums,
        sandboxClosingNums: fullPlanBasis.closingNums,
        monthlyDeltas: [],
      };

  const sandboxWeekly = isOverlayActive
    ? applyWhatIfSandboxToWeekly({
        weeklyData: activeWeeklyModel,
        invoiceShiftsById: effectiveInvoiceShiftsById,
        customDeltaByWeekIdx,
        candidateInvoices: sandboxCandidateInvoices,
      })
    : activeWeeklyModel;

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
    <div
      data-surface={surface}
      className="is-portal-cashflow"
      style={{ display: "flex", flexDirection: "column", gap: "1.5rem", width: "100%", fontFamily: "var(--font-pulse-sans)" }}
    >
      {pmaToolbarPortal}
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
        footerContent={
          canManageCash && activePopover?._clickParams?.ddType && roleExtRef.current ? (
            (() => {
              const p = activePopover._clickParams;
              const mk = rollingMonthKeys[p.mIdx] || data?.allMonthKeys?.[p.mIdx] || "";
              const mgrItems = (managerMeta?.items || []).filter(
                (it) => it.periodYm === mk && it.categoryKey === p.ddType && it.internalNote
              );
              const isTaxCat = p.ddType === "vatCash" || p.ddType === "taxCash";
              return (
                <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
                  {mgrItems.length > 0 && (
                    <div style={{ display: "flex", flexDirection: "column", gap: "4px" }}>
                      {mgrItems.map((it) => (
                        <div
                          key={it.id}
                          style={{
                            fontSize: "11px",
                            color: "#92400e",
                            background: "#fffbeb",
                            border: "1px solid #fde68a",
                            borderRadius: "5px",
                            padding: "4px 8px",
                          }}
                        >
                          Internal note ({it.title}): {it.internalNote}
                        </div>
                      ))}
                    </div>
                  )}
                  <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openAddAdjustment({
                          categoryKey: p.ddType,
                          monthKey: mk,
                          mode: "one_off",
                        });
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "none",
                        background: "#0047AB",
                        color: "#fff",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Add adjustment
                    </button>
                    {isTaxCat && (
                      <button
                        type="button"
                        onClick={() => {
                          setActivePopover(null);
                          roleExtRef.current?.openTaxBillForMonth(p.ddType, mk);
                        }}
                        style={{
                          padding: "5px 10px",
                          borderRadius: "6px",
                          border: "1px solid #bfdbfe",
                          background: "#eff6ff",
                          color: "#1d4ed8",
                          fontSize: "11.5px",
                          fontWeight: 600,
                          cursor: "pointer",
                        }}
                      >
                        Manage tax bill
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setActivePopover(null);
                        roleExtRef.current?.openDrawer();
                      }}
                      style={{
                        padding: "5px 10px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#fff",
                        color: "#334155",
                        fontSize: "11.5px",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      View all
                    </button>
                  </div>
                </div>
              );
            })()
          ) : canManageCash && activePopover?._expandedAdjItem && roleExtRef.current ? (
            <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap" }}>
              {activePopover._expandedAdjItem.id && !String(activePopover._expandedAdjItem.id).startsWith("legacy_") && (
                <button
                  type="button"
                  onClick={() => {
                    const adjIt = activePopover._expandedAdjItem;
                    setActivePopover(null);
                    roleExtRef.current?.openEditItem(adjIt);
                  }}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "none",
                    background: "#0047AB",
                    color: "#fff",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    cursor: "pointer",
                  }}
                >
                  Edit adjustment
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  setActivePopover(null);
                  roleExtRef.current?.openDrawer();
                }}
                style={{
                  padding: "5px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: "#fff",
                  color: "#334155",
                  fontSize: "11.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                }}
              >
                View all
              </button>
            </div>
          ) : null
        }
      />

      {canManageCash && (clientId || clientName) && (
        <CashRoleExtensions
          ref={roleExtRef}
          user={user}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          usesNbToFind={usesNbToFind}
          onRefresh={handleRefreshAll}
          onMetaLoaded={setManagerMeta}
        />
      )}

      {data?.unscheduledJobsWarning?.totalCount > 0 && (() => {
        const uw = data.unscheduledJobsWarning;
        const jobWord = uw.totalCount === 1 ? "job" : "jobs";
        const fmtAmt = universalFormatMoney(uw.totalUnscheduledRevenue || 0, 0, propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",");
        return (
          <div
            style={{
              width: "100%",
              boxSizing: "border-box",
              borderRadius: "8px",
              border: "1px solid #fde68a",
              background: "#fffbeb",
              color: "#92400e",
              fontSize: "12.5px",
              marginBottom: "0.65rem",
              overflow: "hidden",
            }}
          >
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "space-between",
                gap: "10px",
                padding: "8px 12px",
                flexWrap: "wrap",
              }}
            >
              <span>
                <strong>{uw.totalCount} active {jobWord}</strong> ({fmtAmt}) excluded from cashflow timing due to missing start or end dates.
              </span>
              {Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
                <button
                  type="button"
                  onClick={() => setUnscheduledOpen((p) => !p)}
                  style={{
                    background: "none",
                    border: "1px solid #f59e0b",
                    borderRadius: "6px",
                    color: "#92400e",
                    fontSize: "11.5px",
                    fontWeight: 600,
                    padding: "2px 8px",
                    cursor: "pointer",
                  }}
                >
                  {unscheduledOpen ? "Hide details" : "Show details"}
                </button>
              )}
            </div>
            {unscheduledOpen && Array.isArray(uw.sampleJobs) && uw.sampleJobs.length > 0 && (
              <div
                style={{
                  borderTop: "1px solid #fde68a",
                  background: "#ffffff",
                  padding: "8px 12px",
                  display: "flex",
                  flexDirection: "column",
                  gap: "4px",
                }}
              >
                {uw.sampleJobs.map((sj) => (
                  <div
                    key={sj.jobId || `${sj.section}-${sj.customerName}-${sj.jobName}`}
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: "10px",
                      fontSize: "12px",
                      color: "#334155",
                      flexWrap: "wrap",
                    }}
                  >
                    <span>
                      <strong>{sj.customerName || "Unknown customer"}</strong>
                      {sj.jobName ? ` — ${sj.jobName}` : ""}
                      <span style={{ color: "#64748b" }}>
                        {" "}({sj.section === "pipeline" ? "Pipeline" : "Confirmed"} · missing {sj.missingField})
                      </span>
                    </span>
                    <span style={{ fontWeight: 600, color: "#92400e" }}>
                      {universalFormatMoney(sj.unscheduledAmount || 0, 0, propCurrencySymbol || data?.currencySymbol || "£", propThousandsSeparator || data?.thousandsSeparator || ",")}
                    </span>
                  </div>
                ))}
                {uw.totalCount > uw.sampleJobs.length && (
                  <div style={{ fontSize: "11px", color: "#64748b", marginTop: "2px" }}>
                    Showing first {uw.sampleJobs.length} of {uw.totalCount} affected {jobWord}.
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })()}

      {/* 1. Page Title Row (Portal only — PMA renders its own page header) */}
      {surface !== "pma" && (
        <div
          className="cashflow-action-bar"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            width: "100%",
            padding: "0.25rem 0",
          }}
        >
          <h2 style={{ margin: 0, fontSize: "1.45rem", fontWeight: 700, color: "#0047AB" }}>
            Cashflow forecast
          </h2>
          {renderUtilityIcons()}
        </div>
      )}
      {surface === "pma" && !pmaHeaderActionsEl && (
        <div style={{ display: "flex", justifyContent: "flex-end", width: "100%", marginBottom: "-8px" }}>
          {renderUtilityIcons(Boolean(data))}
        </div>
      )}

      {/* 2. KPI Cards Strip (first item visible under the page title) */}
      {showKpis && subTab === "weekly" && Array.isArray(sandboxWeekly?.weeks) && sandboxWeekly.weeks.length > 0 && (
        <WeeklyKpiStrip
          weeklyData={sandboxWeekly}
          reserveThreshold={reserveThreshold}
          reserveBasisText={reserveBasisText}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
        />
      )}
      {showKpis && subTab === "monthly" && (() => {
        const useInclForKpi = !basisModel.showExcl && basisModel.showIncl;
        const activeClosingForKpi = useInclForKpi ? inclClosingNums : exclClosingNums;
        const activeNetForKpi = useInclForKpi ? displayInclNetNums : displayExclNetNums;
        const activeDetailsForKpi = useInclForKpi
          ? inclDetails.map((d) => d.rawValues || [])
          : exclDetails.map((d) => d.rawValues || []);
        const cashKpis = computePortalCashflowKpis({
          rollingMonths,
          rollingMonthKeys,
          currentMonth: formatPulseMonthYm(activeData.currentMonth || ""),
          currentMonthIdx: activeData.currentMonthIdx,
          exclClosingNums,
          inclClosingNums,
          exclRawNet: displayExclNetNums,
          inclRawNet: displayInclNetNums,
          exclDetailRawSeries: exclDetails.map((d) => d.rawValues || []),
          inclDetailRawSeries: inclDetails.map((d) => d.rawValues || []),
          reserveThreshold,
          activeClosingNums: activeClosingForKpi,
          activeRawNet: activeNetForKpi,
          activeDetailRawSeries: activeDetailsForKpi,
          activeBasisLabel: basisModel.label,
        });
        if (!cashKpis) return null;

        const formatSignedMoney = (val) => {
          const rounded = Math.round(Number(val) || 0);
          if (rounded === 0) return formatMoney(0);
          return rounded > 0 ? `+${formatMoney(rounded)}` : `-${formatMoney(Math.abs(rounded))}`;
        };

        const currVal = cashKpis.latestClosing.amount;
        const netRounded = Math.round(Number(cashKpis.thisMonthNet.amount) || 0);
        const netColor = netRounded < 0 ? "#dc2626" : netRounded > 0 ? "#15803d" : "#0f172a";
        const minBalance = cashKpis.lowestProjected.amount;
        const maxBalance = cashKpis.peakProjected.amount;
        const reserveInfo = cashKpis.reserve || null;

        return (
          <div className="cashflow-kpi-strip" style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(210px, 1fr))", gap: "12px" }}>
            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {hasActualClosingForLatest ? "Latest closing" : "Latest closing (forecast)"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: currVal < 0 ? "#dc2626" : "#0047AB", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(currVal)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.latestClosing.monthLabel}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {"This month's net movement"}
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: netColor, lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatSignedMoney(cashKpis.thisMonthNet.amount)}
              </div>
              <div
                title={
                  cashKpis.thisMonthNet.hasInflowOutflow
                    ? `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel}) · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                    : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`
                }
                style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
              >
                {cashKpis.thisMonthNet.hasInflowOutflow
                  ? `${cashKpis.thisMonthNet.monthLabel} · ${formatMoney(cashKpis.thisMonthNet.inflows)} in · ${formatMoney(cashKpis.thisMonthNet.outflows)} out`
                  : `${cashKpis.thisMonthNet.monthLabel} (${cashKpis.basisLabel})`}
              </div>
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: minBalance < 0 ? "1px solid #fecaca" : reserveInfo?.isBreached ? "1px solid #fcd34d" : "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Lowest projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: minBalance < 0 ? "#dc2626" : reserveInfo?.isBreached ? "#b45309" : "#0f172a", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(minBalance)}
              </div>
              <div style={{ fontSize: "12px", color: minBalance < 0 ? "#b91c1c" : "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.lowestProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
              {reserveInfo && (
                <div style={{ fontSize: "11px", fontWeight: 600, color: reserveInfo.isBreached ? "#b45309" : "#15803d", lineHeight: "15px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {reserveInfo.isBreached
                    ? `Below ${formatShortMoney(reserveInfo.threshold)} reserve${reserveInfo.firstBreachMonthLabel ? ` (${reserveInfo.firstBreachMonthLabel})` : ""}`
                    : `${formatSignedMoney(reserveInfo.headroom)} above ${formatShortMoney(reserveInfo.threshold)} reserve`}
                </div>
              )}
            </div>

            <div className="portal-kpi-card" style={{ background: "#ffffff", border: "1px solid #e2e8f0", borderRadius: "10px", padding: "10px 14px", display: "flex", flexDirection: "column", gap: "2px", minWidth: 0 }}>
              <div style={{ fontSize: "12px", fontWeight: 700, color: "#475569", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                Peak projected balance
              </div>
              <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: maxBalance < 0 ? "#dc2626" : "#15803d", lineHeight: 1.15, fontVariantNumeric: "tabular-nums", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {formatMoney(maxBalance)}
              </div>
              <div style={{ fontSize: "12px", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                {cashKpis.peakProjected.monthLabel} ({cashKpis.basisLabel})
              </div>
            </div>
          </div>
        );
      })()}

      {/* 3. Control Row 1: Five action buttons on right (Admins & ClientManagers only) */}
      {showManagerActionsRow && (
        <div
          className="cf-desktop-inline-only"
          style={{
            display: "flex",
            justifyContent: "flex-end",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "10px",
            width: "100%",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openDrawer();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Cashflow adjustments",
                  "View, pause, edit, or delete forecast adjustments, timing shifts, and recurring items."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Cashflow adjustments",
                  "View, pause, edit, or delete forecast adjustments, timing shifts, and recurring items."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#0f172a",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Adjustments{activeAdjCount > 0 ? ` (${activeAdjCount})` : ""}
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openBankBreakdown();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Actual bank balances",
                  "View or update verified month-end closing bank balances by account."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Actual bank balances",
                  "View or update verified month-end closing bank balances by account."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Bank balances
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openReserveSettings();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Minimum reserve target",
                  "Configure a fixed or overhead-multiple cash reserve line shown on the chart."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Minimum reserve target",
                  "Configure a fixed or overhead-multiple cash reserve line shown on the chart."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: "1px solid #cbd5e1",
                background: "#fff",
                color: "#334155",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Reserve target
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                setSandboxOpen((prev) => !prev);
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "What-if timing planner",
                  "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "What-if timing planner",
                  "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 11px",
                borderRadius: "7px",
                border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                background: sandboxOpen ? "#eff6ff" : "#fff",
                color: sandboxOpen ? "#0047AB" : "#334155",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              What-if planner
            </button>
            <button
              type="button"
              onClick={() => {
                hideToolbarTip();
                roleExtRef.current?.openAddAdjustment();
              }}
              onMouseEnter={(e) =>
                showToolbarTip(
                  e,
                  "Add cashflow adjustment",
                  "Create a dated one-off adjustment, timing shift, or recurring forecast schedule."
                )
              }
              onMouseLeave={hideToolbarTip}
              onFocus={(e) =>
                showToolbarTip(
                  e,
                  "Add cashflow adjustment",
                  "Create a dated one-off adjustment, timing shift, or recurring forecast schedule."
                )
              }
              onBlur={hideToolbarTip}
              style={{
                padding: "6px 12px",
                borderRadius: "7px",
                border: "none",
                background: "#0047AB",
                color: "#fff",
                fontSize: "12.5px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              Add adjustment
            </button>
          </div>
        </div>
      )}

      {/* 4. Control Row 2: View mode + Scenario selectors on left + Time period selector on right */}
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
          width: "100%",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap" }}>
          <div
            role="group"
            aria-label="Forecast view"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
            }}
          >
            {[
              {
                key: "monthly",
                label: "Monthly",
                tipTitle: "Monthly forecast",
                tipBody: "Month-by-month cashflow table and closing balance trajectory.",
              },
              {
                key: "weekly",
                label: "Weekly",
                tipTitle: "13-week weekly forecast",
                tipBody: "91-day daily-simulated balance curve highlighting intra-week cash lows.",
              },
            ].map((tab) => {
              const active = subTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => {
                    hideToolbarTip();
                    setSubTab(tab.key);
                    setCustomPeriodKey("");
                  }}
                  onMouseEnter={(e) => showToolbarTip(e, tab.tipTitle, tab.tipBody)}
                  onMouseLeave={hideToolbarTip}
                  onFocus={(e) => showToolbarTip(e, tab.tipTitle, tab.tipBody)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 12px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? "#0047AB" : "#475569",
                    fontSize: "12.5px",
                    fontWeight: active ? 700 : 600,
                    cursor: "pointer",
                    boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {tab.label}
                </button>
              );
            })}
          </div>

          <div
            role="group"
            aria-label="Forecast scenario"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
              flexWrap: "wrap",
            }}
          >
            {availableScenarioOptions.map((opt) => {
              const active = effectiveScenarioKey === opt.key;
              const activeColor =
                opt.key === "excl_pipeline"
                  ? "#7e22ce"
                  : opt.key === "incl_pipeline"
                    ? "#b45309"
                    : "#0f766e";
              return (
                <button
                  key={opt.key}
                  type="button"
                  onClick={() => {
                    hideToolbarTip();
                    setScenarioKey(opt.key);
                  }}
                  onMouseEnter={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                  onMouseLeave={hideToolbarTip}
                  onFocus={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 11px",
                    borderRadius: "6px",
                    border: "none",
                    background: active ? "#ffffff" : "transparent",
                    color: active ? activeColor : "#475569",
                    fontSize: "12px",
                    fontWeight: active ? 700 : 600,
                    cursor: "pointer",
                    boxShadow: active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {opt.label}
                </button>
              );
            })}
          </div>

          {(effectiveScenarioKey === "incl_pipeline" || effectiveScenarioKey === "incl_new_business") && (
            <div
              role="group"
              aria-label="Pipeline confidence"
              style={{
                display: "inline-flex",
                background: "#fffbeb",
                padding: "3px",
                borderRadius: "8px",
                border: "1px solid #fde68a",
                gap: "2px",
                flexWrap: "wrap",
              }}
            >
              {CASH_PIPELINE_BASIS_OPTIONS.map((opt) => {
                const active = pipelineSubKey === opt.key;
                return (
                  <button
                    key={opt.key}
                    type="button"
                    onClick={() => {
                      hideToolbarTip();
                      setPipelineSubKey(opt.key);
                    }}
                    onMouseEnter={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                    onMouseLeave={hideToolbarTip}
                    onFocus={(e) => showToolbarTip(e, opt.title || opt.label, opt.description)}
                    onBlur={hideToolbarTip}
                    style={{
                      padding: "5px 10px",
                      borderRadius: "6px",
                      border: "none",
                      background: active ? "#d97706" : "transparent",
                      color: active ? "#ffffff" : "#92400e",
                      fontSize: "12px",
                      fontWeight: active ? 700 : 600,
                      cursor: "pointer",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {opt.label}
                  </button>
                );
              })}
            </div>
          )}

          <div
            role="group"
            aria-label="Payment terms mode"
            className="cf-desktop-inline-only"
            style={{
              display: "inline-flex",
              background: "#f1f5f9",
              padding: "3px",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              gap: "2px",
              flexWrap: "wrap",
            }}
          >
            {[
              {
                key: "default",
                label: "Default terms",
                active: !habitOverlayActive,
                disabled: false,
                tipTitle: "Default payment terms",
                tipBody: "Projects invoice receipts using each invoice's standard expected days to pay.",
              },
              {
                key: "historical",
                label: "Historical terms",
                active: habitOverlayActive,
                disabled: paymentStatsState.loading || habitSummary.matchedCount === 0,
                tipTitle: "Historical payment terms",
                tipBody: paymentStatsState.loading
                  ? "Loading customer payment history..."
                  : habitSummary.matchedCount > 0
                    ? `Shifts upcoming invoices to each customer's median paid days over the last 18 months (${habitSummary.matchedCount} matched: ${habitSummary.acceleratedCount} earlier, ${habitSummary.delayedCount} later).`
                    : "No matching paid invoice history found for upcoming customer invoices.",
              },
            ].map((opt) => (
              <span
                key={opt.key}
                style={{ display: "inline-flex" }}
                onMouseEnter={(e) => showToolbarTip(e, opt.tipTitle, opt.tipBody)}
                onMouseLeave={hideToolbarTip}
              >
                <button
                  type="button"
                  disabled={opt.disabled}
                  onClick={() => {
                    hideToolbarTip();
                    applyDaysToPayMode(opt.key === "historical");
                  }}
                  onFocus={(e) => showToolbarTip(e, opt.tipTitle, opt.tipBody)}
                  onBlur={hideToolbarTip}
                  style={{
                    padding: "5px 10px",
                    borderRadius: "6px",
                    border: "none",
                    background: opt.active ? "#ffffff" : "transparent",
                    color: opt.disabled ? "#94a3b8" : opt.active ? "#0047AB" : "#475569",
                    fontSize: "12px",
                    fontWeight: opt.active ? 700 : 600,
                    cursor: opt.disabled ? "not-allowed" : "pointer",
                    boxShadow: opt.active ? "0 1px 2px rgba(15, 23, 42, 0.08)" : "none",
                    whiteSpace: "nowrap",
                  }}
                >
                  {opt.label}
                </button>
              </span>
            ))}
          </div>
        </div>

        <div className="cf-mobile-btns">
            <button
              type="button"
              onClick={() => setMobileOptionsOpen(true)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "5px",
                padding: "5px 10px",
                borderRadius: "7px",
                border: `1px solid ${habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#0047AB" : "#cbd5e1"}`,
                background: habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#eff6ff" : "#ffffff",
                color: habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen ? "#0047AB" : "#334155",
                fontSize: "12px",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
                fontFamily: "inherit",
              }}
            >
              <span>Options</span>
              {(habitOverlayActive || horizonKey !== CASH_HORIZON_DEFAULT || sandboxOpen) && (
                <span aria-hidden="true" style={{ width: "6px", height: "6px", borderRadius: "999px", background: "#0047AB" }} />
              )}
            </button>
            {showManagerActionsRow && (
              <button
                type="button"
                onClick={() => setMobileManageOpen(true)}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "4px",
                  padding: "5px 10px",
                  borderRadius: "7px",
                  border: "1px solid #0047AB",
                  background: "#0047AB",
                  color: "#ffffff",
                  fontSize: "12px",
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

        {(!showManagerActionsRow || subTab === "monthly") && (
          <div className="cf-desktop-inline-only" style={{ display: "flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
            {!showManagerActionsRow && (
              <button
                type="button"
                onClick={() => {
                  hideToolbarTip();
                  setSandboxOpen((prev) => !prev);
                }}
                onMouseEnter={(e) =>
                  showToolbarTip(
                    e,
                    "What-if timing planner",
                    "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                  )
                }
                onMouseLeave={hideToolbarTip}
                onFocus={(e) =>
                  showToolbarTip(
                    e,
                    "What-if timing planner",
                    "Test delaying upcoming invoices or provisional one-off cash changes without saving."
                  )
                }
                onBlur={hideToolbarTip}
                style={{
                  padding: "5px 11px",
                  borderRadius: "7px",
                  border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: sandboxOpen ? "#eff6ff" : "#fff",
                  color: sandboxOpen ? "#0047AB" : "#334155",
                  fontSize: "12px",
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                What-if planner
              </button>
            )}
            {subTab === "monthly" && (
              <div
                role="group"
                aria-label="Time period"
                style={{
                  display: "inline-flex",
                  background: "#f8fafc",
                  padding: "2px",
                  borderRadius: "7px",
                  border: "1px solid #e2e8f0",
                  gap: "2px",
                  flexWrap: "wrap",
                }}
              >
                {availableHorizons.map((h) => {
                  const active = horizonKey === h.key;
                  return (
                    <button
                      key={h.key}
                      type="button"
                      onClick={() => {
                        hideToolbarTip();
                        setHorizonKey(h.key);
                      }}
                      onMouseEnter={(e) => showToolbarTip(e, h.title || h.label, h.description)}
                      onMouseLeave={hideToolbarTip}
                      onFocus={(e) => showToolbarTip(e, h.title || h.label, h.description)}
                      onBlur={hideToolbarTip}
                      style={{
                        padding: "4px 9px",
                        borderRadius: "5px",
                        border: "none",
                        background: active ? "#0047AB" : "transparent",
                        color: active ? "#ffffff" : "#475569",
                        fontSize: "12px",
                        fontWeight: 600,
                        cursor: "pointer",
                        whiteSpace: "nowrap",
                      }}
                    >
                      {h.label}
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>

      {sandboxOpen && (
        <CashWhatIfSandboxBar
          candidateInvoices={sandboxCandidateInvoices}
          invoiceShiftsById={effectiveInvoiceShiftsById}
          onShiftInvoice={(id, days) => {
            if (habitOverlayActive) {
              setHabitOverlayActive(false);
              setInvoiceShiftsById({ ...habitSummary.shiftsById, [id]: Number(days) || 0 });
            } else {
              setInvoiceShiftsById((prev) => ({ ...prev, [id]: Number(days) || 0 }));
            }
          }}
          habitOverlayActive={habitOverlayActive}
          habitMatchCount={habitSummary.matchedCount}
          habitDelayedCount={habitSummary.delayedCount}
          habitAcceleratedCount={habitSummary.acceleratedCount}
          habitStatsLoading={paymentStatsState.loading}
          onTogglePaymentHabits={() => applyDaysToPayMode(!habitOverlayActive)}
          customPeriodOptions={customPeriodOptions}
          customPeriodKey={customPeriodKey}
          customAmountInput={customAmountInput}
          onChangeCustomPeriod={setCustomPeriodKey}
          onChangeCustomAmount={setCustomAmountInput}
          onReset={() => {
            setHabitOverlayActive(false);
            setInvoiceShiftsById({});
            setCustomPeriodKey("");
            setCustomAmountInput("");
          }}
          onExit={() => setSandboxOpen(false)}
          canManageCash={canManageCash}
          onApplyAsAdjustment={() => {
            const firstPeriod =
              subTab === "monthly" && customPeriodKey
                ? customPeriodKey
                : rollingMonthKeys[1] || rollingMonthKeys[0] || "";
            roleExtRef.current?.openAddAdjustment({
              monthKey: firstPeriod,
              mode: "one_off",
            });
          }}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          lowestBalanceDelta={sandboxLowestDelta}
        />
      )}

      {subTab === "weekly" ? (
        <WeeklyCashflowView
          weeklyData={sandboxWeekly}
          baselineWeeklyData={sandboxWeekly?.hasSandboxOverlay ? activeWeeklyModel : null}
          activeScenarioKey={effectiveScenarioKey}
          activeScenarioLabel={basisModel.label}
          isLoading={weeklyLoading}
          error={weeklyError}
          reserveThreshold={reserveThreshold}
          reserveBasisText={reserveBasisText}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          showKpis={false}
          onRetry={() => setWeeklyRefreshTick((t) => t + 1)}
        />
      ) : (
        <>
      {/* Mobile horizontal scroll hint */}
      <div className="cashflow-scroll-hint">Scroll sideways to view all months →</div>

      {/* 2-Column Responsive Cashflow Workspace Grid (stacked for horizons != Rolling 7m) */}
      <div className={`cashflow-workspace-grid${isStackedHorizon ? " cashflow-workspace-stacked" : ""}`}>
        {/* Left Column: Cashflow Table */}
        <div className="cashflow-col-left">
          <div
            className="cashflow-table-card"
            style={{
              background: "#ffffff",
              borderRadius: "8px",
              border: "1px solid #e2e8f0",
              overflow: "hidden",
              boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
              width: "fit-content",
              maxWidth: "100%",
            }}
          >
            <div style={{ overflowX: "auto", width: "100%", WebkitOverflowScrolling: "touch" }}>
              <table
                className="cashflow-main-table"
                style={{
                  width: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  minWidth: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  maxWidth: `calc(var(--cf-first-col-w, 204px) + ${rollingMonths.length} * var(--cf-month-col-w, 88px))`,
                  tableLayout: "fixed",
                  borderCollapse: "separate",
                  borderSpacing: 0,
                  fontSize: "13px",
                  fontFamily: "var(--font-pulse-sans)",
                }}
              >
                <colgroup>
                  <col
                    className="cashflow-col-first"
                    style={{
                      width: "var(--cf-first-col-w, 204px)",
                      minWidth: "var(--cf-first-col-w, 204px)",
                      maxWidth: "var(--cf-first-col-w, 204px)",
                    }}
                  />
                  {rollingMonths.map((_, idx) => (
                    <col
                      key={idx}
                      className="cashflow-col-month"
                      style={{
                        width: "var(--cf-month-col-w, 88px)",
                        minWidth: "var(--cf-month-col-w, 88px)",
                        maxWidth: "var(--cf-month-col-w, 88px)",
                      }}
                    />
                  ))}
                </colgroup>
                <thead>
                  <tr style={{ background: "#0047AB", color: "#ffffff", height: "56px" }}>
                    <th
                      className="cashflow-col-first"
                      style={{
                        background: "#0047AB",
                        color: "#ffffff",
                        padding: "16px 12px",
                        lineHeight: "18px",
                        textAlign: "left",
                        position: "sticky",
                        left: 0,
                        zIndex: 20,
                        fontWeight: 700,
                        width: "var(--cf-first-col-w, 204px)",
                        minWidth: "var(--cf-first-col-w, 204px)",
                        maxWidth: "var(--cf-first-col-w, 204px)",
                        boxSizing: "border-box",
                        borderBottom: "1px solid #0047AB",
                        borderRight: "2px solid rgba(255, 255, 255, 0.2)",
                      }}
                    />
                    {rollingMonths.map((m, idx) => (
                      <th
                        key={idx}
                        className="cashflow-col-month"
                        style={{
                          background: "#0047AB",
                          color: "#ffffff",
                          padding: "16px 10px",
                          lineHeight: "18px",
                          textAlign: "right",
                          fontWeight: 700,
                          fontSize: "12px",
                          whiteSpace: "nowrap",
                          borderBottom: "1px solid #0047AB",
                          width: "var(--cf-month-col-w, 88px)",
                          minWidth: "var(--cf-month-col-w, 88px)",
                          maxWidth: "var(--cf-month-col-w, 88px)",
                          boxSizing: "border-box",
                        }}
                      >
                        {m}
                      </th>
                    ))}
                  </tr>
                </thead>

                <tbody>
                  {/* 1. EXCLUDING PIPELINE SECTION */}
                  {basisModel.showExcl && (
                    <>
                  <tr style={{ background: "#f0f5fc", borderTop: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "52px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "15px 16px",
                        lineHeight: "16px",
                        boxSizing: "border-box",
                        borderTop: "1px solid #cbd5e1",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "11px",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span
                          style={{
                            width: "8px",
                            height: "8px",
                            borderRadius: "50%",
                            background: isNbHighProbSelected
                              ? "#0d9488"
                              : isHighProbSelected
                                ? "#e69138"
                                : "#9900ff",
                          }}
                        />
                        {isNbHighProbSelected
                          ? "Including new business — all 75%+"
                          : isHighProbSelected
                            ? "Including pipeline — all 75%+"
                            : "Excluding pipeline"}
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "60px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {displayExclOpening.map((val, idx) => {
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: idx === 0 ? displayExclOpeningNums[0] ?? parseMoney(val) : exclClosingNums[idx - 1] ?? parseMoney(val),
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setExclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "62px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: exclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {displayExclNet.map((val, idx) => {
                      const rawV = displayExclNetNums[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {exclOpen &&
                    exclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `excl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "excl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "excl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "44px" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                paddingTop: "12px",
                                paddingBottom: "12px",
                                lineHeight: "18px",
                                color: "#475569",
                                fontSize: "12px",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "excl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "excl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    paddingTop: "12px",
                                    paddingBottom: "12px",
                                    lineHeight: "18px",
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "12px",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_excl",
                                  sourceBadge: "Cashflow (excl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_excl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "var(--cf-first-col-w, 204px)",
                                minWidth: "var(--cf-first-col-w, 204px)",
                                maxWidth: "var(--cf-first-col-w, 204px)",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {exclOpen &&
                    basisModel.isSynthetic &&
                    basisModel.showExcl &&
                    basisModel.extraRows.map((er) => (
                      <tr key={er.label} style={{ background: "#faf5ff", borderBottom: "1px solid #f1f5f9", height: "44px" }}>
                        <td
                          className="cashflow-col-first"
                          style={{
                            ...stickyColStyle,
                            background: "#faf5ff",
                            paddingLeft: "34px",
                            paddingTop: "12px",
                            paddingBottom: "12px",
                            lineHeight: "18px",
                            color: "#6b21a8",
                            fontSize: "12px",
                            fontWeight: 500,
                          }}
                        >
                          {er.label}
                        </td>
                        {er.values.map((ev, eIdx) => (
                          <td
                            key={rollingMonthKeys[eIdx] || eIdx}
                            style={{
                              ...dataCellStyle,
                              paddingTop: "12px",
                              paddingBottom: "12px",
                              lineHeight: "18px",
                              background: "#faf5ff",
                              color: "#6b21a8",
                              fontSize: "12px",
                              fontWeight: 500,
                            }}
                          >
                            {ev}
                          </td>
                        ))}
                      </tr>
                    ))}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "68px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "13.5px",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "16px 14px",
                        lineHeight: "18px",
                      }}
                    >
                      Closing balance
                    </td>
                    {displayExclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = exclClosingNums[idx] ?? parseMoney(val);
                      const trough = formatTroughBadge(rollingMonthKeys[idx], rawV);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "excl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "excl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "13.5px",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: trough ? "9px 10px" : "16px 10px",
                            lineHeight: "18px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          <div>{val}</div>
                          {trough && (
                            <button
                              type="button"
                              title={`Intra-month low ${formatMoney(trough.minDailyBalance)}${trough.minDateYmd ? ` on ${formatPulseDateDmy(trough.minDateYmd)}` : ""} — click to open 13-week view`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSubTab("weekly");
                              }}
                              style={{
                                marginTop: "2px",
                                padding: "1px 5px",
                                borderRadius: "4px",
                                border: trough.dipsZero ? "1px solid #fca5a5" : "1px solid #fcd34d",
                                background: trough.dipsZero ? "#fef2f2" : "#fffbeb",
                                color: trough.dipsZero ? "#b91c1c" : "#92400e",
                                fontSize: "9.5px",
                                fontWeight: 700,
                                cursor: "pointer",
                                lineHeight: 1.25,
                              }}
                            >
                              Low {formatShortMoney(trough.minDailyBalance)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                    </>
                  )}

                  {/* Generous 3x spacer row between scenarios */}
                  {basisModel.showExcl && basisModel.showIncl && (
                  <tr style={{ height: "54px", background: "#ffffff" }}>
                    <td colSpan={rollingMonths.length + 1} style={{ height: "54px", border: "none", background: "#ffffff" }} />
                  </tr>
                  )}

                  {/* 2. INCLUDING PIPELINE SECTION */}
                  {basisModel.showIncl && (
                    <>
                  <tr style={{ background: "#f0f5fc", borderTop: "1px solid #cbd5e1", borderBottom: "1px solid #cbd5e1", height: "52px" }}>
                    <td
                      colSpan={rollingMonths.length + 1}
                      style={{
                        background: "#f0f5fc",
                        fontWeight: 700,
                        color: "#0047AB",
                        padding: "15px 16px",
                        lineHeight: "16px",
                        boxSizing: "border-box",
                        borderTop: "1px solid #cbd5e1",
                        borderBottom: "1px solid #cbd5e1",
                        fontSize: "11px",
                        letterSpacing: "0.8px",
                        textTransform: "uppercase",
                        fontFamily: "var(--font-pulse-sans)",
                      }}
                    >
                      <span style={{ position: "sticky", left: "14px", display: "inline-flex", alignItems: "center", gap: "8px" }}>
                        <span style={{ width: "8px", height: "8px", borderRadius: "50%", background: isNbSelected ? "#0d9488" : "#e69138" }} />
                        {isNbSelected
                          ? "Including new business"
                          : "Including pipeline"}
                      </span>
                    </td>
                  </tr>

                  {/* Opening balance */}
                  <tr style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "60px" }}>
                    <td className="cashflow-col-first" style={{ ...stickyColStyle, background: "#ffffff", color: "#334155" }}>Opening balance</td>
                    {displayInclOpening.map((val, idx) => {
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Opening balance",
                        mIdx: idx,
                        rawVal: idx === 0 ? displayInclOpeningNums[0] ?? parseMoney(val) : inclClosingNums[idx - 1] ?? parseMoney(val),
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => {
                            if (snap && compareApi?.shouldInterceptCellClick(e)) {
                              e.stopPropagation();
                              compareApi.toggleFigure(snap);
                            }
                          }}
                          style={{
                            ...dataCellStyle,
                            color: "#334155",
                            background: "#ffffff",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Net cash movement accordion */}
                  <tr
                    onClick={() => setInclOpen((prev) => !prev)}
                    style={{
                      cursor: "pointer",
                      background: "#f8fafc",
                      borderTop: "1px solid #e2e8f0",
                      borderBottom: "1px solid #e2e8f0",
                      height: "62px",
                    }}
                    onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#f1f5f9")}
                    onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#f8fafc")}
                  >
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "inherit",
                        fontWeight: 700,
                        color: "#0047AB",
                      }}
                    >
                      <svg
                        width="9"
                        height="9"
                        viewBox="0 0 10 10"
                        style={{
                          display: "inline-block",
                          marginRight: "8px",
                          verticalAlign: "middle",
                          transition: "transform 0.2s ease",
                          transform: inclOpen ? "rotate(90deg)" : "rotate(0deg)",
                          transformOrigin: "center center",
                        }}
                      >
                        <polygon points="1.5,1 8.5,5 1.5,9" fill="#0047AB" />
                      </svg>
                      Net cash movement
                    </td>
                    {displayInclNet.map((val, idx) => {
                      const rawV = displayInclNetNums[idx] ?? parseMoney(val);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Net cash movement",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Net cash movement", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 600,
                            background: "inherit",
                            cursor: "pointer",
                            textDecoration: !compareApi?.isCompareMode ? "underline dashed #94a3b8 1px" : "none",
                            textUnderlineOffset: "2px",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          {val}
                        </td>
                      );
                    })}
                  </tr>

                  {/* Sub-rows when open */}
                  {inclOpen &&
                    inclDetails.map((detail, dIdx) => {
                      if (isRowEmpty(detail.values)) return null;
                      const detailKey = `incl:${dIdx}:${detail.ddType || detail.label}`;
                      const canExpand = canExpandCashDetail(detail, "incl", detailKey);
                      const isDetailExpanded = Boolean(canExpand && expandedRows[detailKey]);
                      const toggleDetail = () =>
                        setExpandedRows((prev) => ({ ...prev, [detailKey]: !prev[detailKey] }));
                      const expNodes = isDetailExpanded ? getCashRowExpNodes(detail, "incl", detailKey) : [];

                      return (
                        <React.Fragment key={dIdx}>
                          <tr
                            style={{ background: "#ffffff", borderBottom: "1px solid #f1f5f9", height: "44px" }}
                            onMouseEnter={(e) => (e.currentTarget.style.backgroundColor = "#fafcff")}
                            onMouseLeave={(e) => (e.currentTarget.style.backgroundColor = "#ffffff")}
                          >
                            <td
                              className="cashflow-col-first"
                              onClick={canExpand ? toggleDetail : undefined}
                              style={{
                                ...stickyColStyle,
                                background: "inherit",
                                paddingLeft: "34px",
                                paddingTop: "12px",
                                paddingBottom: "12px",
                                lineHeight: "18px",
                                color: "#334155",
                                fontSize: "12px",
                                fontWeight: 400,
                                cursor: canExpand ? "pointer" : "default",
                              }}
                            >
                              {canExpand && (
                                <SubtleExpansionArrow
                                  isExpanded={isDetailExpanded}
                                  onToggle={toggleDetail}
                                  leftPx="19px"
                                  label={detail.label}
                                />
                              )}
                              {detail.label}
                            </td>
                            {detail.values.map((val, mIdx) => {
                              const isClickable = Boolean(detail.ddType && val && val !== "—" && Math.abs(parseMoney(val)) >= 0.001);
                              const rawV = detail.rawValues?.[mIdx] ?? parseMoney(val);
                              const snap = val && val !== "—" ? buildCashCompareSnapshot({
                                sectionKey: "incl",
                                rowLabel: detail.label,
                                mIdx,
                                rawVal: rawV,
                                displayVal: val,
                                ddType: detail.ddType,
                                detail,
                              }) : null;
                              const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                              const canCompare = Boolean(compareApi?.isCompareMode && snap);
                              const compareStyle = getCompareCellOverlayStyle({
                                isSelected: selOrder > 0,
                                isMajor: false,
                                isCompareMode: Boolean(compareApi?.isCompareMode),
                                isSelectable: Boolean(snap),
                              });

                              return (
                                <td
                                  key={mIdx}
                                  onMouseDown={(e) => {
                                    if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                                  }}
                                  onMouseEnter={(e) => {
                                    if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                                  }}
                                  onClick={(e) => {
                                    if (snap && compareApi?.shouldInterceptCellClick(e)) {
                                      e.stopPropagation();
                                      compareApi.toggleFigure(snap);
                                      return;
                                    }
                                    if (isClickable) {
                                      handleCellClick(e, detail.label, val, mIdx, detail.ddType, detail.getNote ? detail.getNote(mIdx) : "", detail.getBreakdown ? detail.getBreakdown(mIdx) : null, detail.rawValues?.[mIdx], "incl", detail);
                                    }
                                  }}
                                  style={{
                                    ...dataCellStyle,
                                    paddingTop: "12px",
                                    paddingBottom: "12px",
                                    lineHeight: "18px",
                                    background: "inherit",
                                    color: isClickable ? "#0047AB" : "#475569",
                                    fontSize: "12px",
                                    cursor: isClickable || canCompare ? "pointer" : "default",
                                    textDecoration: isClickable && !compareApi?.isCompareMode ? "underline dashed #0047AB 1px" : "none",
                                    textUnderlineOffset: isClickable ? "2px" : "initial",
                                    ...compareStyle,
                                  }}
                                >
                                  <CompareSelectionBadge order={selOrder} isMajor={false} />
                                  {val}
                                </td>
                              );
                            })}
                          </tr>
                          {isDetailExpanded && (
                            <PerformanceExpandedRows
                              nodes={expNodes}
                              openMap={expandedSubNodes}
                              onToggleNode={(nKey) => setExpandedSubNodes((prev) => ({ ...prev, [nKey]: !prev[nKey] }))}
                              colCount={rollingMonths.length}
                              hasTotalCol={false}
                              isAllActual={false}
                              currencySymbol={currencySymbol}
                              thousandsSeparator={thousandsSeparator}
                              isLoading={KEY_DATA_CASH_TYPES.includes(detail.ddType) && !keyData}
                              compareApi={compareApi}
                              buildSubCompareSnapshot={(node, mIdx, rawVal) => {
                                const parentNorm = normalizeComparisonMetric(detail.label, { ddType: detail.ddType, isCash: true });
                                const monthLabel = rollingMonths[mIdx] || `Month ${mIdx + 1}`;
                                return createFigureSnapshot({
                                  sourceType: "cash_incl",
                                  sourceBadge: "Cashflow (incl. pipeline)",
                                  label: node.label,
                                  isExpandedSub: true,
                                  parentMetricKey: parentNorm.metricKey,
                                  subClient: node.clientLabel || "",
                                  subStaffKind: node.staffKind || "",
                                  periodLabel: monthLabel,
                                  periodKey: `cash_incl::m_${mIdx}`,
                                  rawValue: rawVal,
                                  periodStatus: mIdx === 0 && hasActualClosingForLatest ? "actual" : "forecast",
                                  monthIdx: mIdx,
                                  currencySymbol,
                                  thousandsSeparator,
                                  isSenior,
                                });
                              }}
                              onCellPopoverClick={handleExpandedCashCellClick}
                              underlineColor="#0047AB"
                              firstColClassName="cashflow-col-first"
                              firstColBaseStyle={{
                                width: "var(--cf-first-col-w, 204px)",
                                minWidth: "var(--cf-first-col-w, 204px)",
                                maxWidth: "var(--cf-first-col-w, 204px)",
                                boxSizing: "border-box",
                                borderRight: "2px solid #cbd5e1",
                              }}
                              baseIndentPx={46}
                              cellPadding="5px 6px"
                            />
                          )}
                        </React.Fragment>
                      );
                    })}

                  {inclOpen &&
                    basisModel.isSynthetic &&
                    basisModel.showIncl &&
                    basisModel.extraRows.map((er) => (
                      <tr key={er.label} style={{ background: "#fffbeb", borderBottom: "1px solid #f1f5f9", height: "44px" }}>
                        <td
                          className="cashflow-col-first"
                          style={{
                            ...stickyColStyle,
                            background: "#fffbeb",
                            paddingLeft: "34px",
                            paddingTop: "12px",
                            paddingBottom: "12px",
                            lineHeight: "18px",
                            color: "#92400e",
                            fontSize: "12px",
                            fontWeight: 500,
                          }}
                        >
                          {er.label}
                        </td>
                        {er.values.map((ev, eIdx) => (
                          <td
                            key={rollingMonthKeys[eIdx] || eIdx}
                            style={{
                              ...dataCellStyle,
                              paddingTop: "12px",
                              paddingBottom: "12px",
                              lineHeight: "18px",
                              background: "#fffbeb",
                              color: "#92400e",
                              fontSize: "12px",
                              fontWeight: 500,
                            }}
                          >
                            {ev}
                          </td>
                        ))}
                      </tr>
                    ))}

                  {/* Closing balance (Milestone row) */}
                  <tr style={{ background: "rgba(0, 71, 171, 0.04)", borderTop: "2px solid #cbd5e1", borderBottom: "2px solid #cbd5e1", height: "68px" }}>
                    <td
                      className="cashflow-col-first"
                      style={{
                        ...stickyColStyle,
                        background: "#f5f8fc",
                        fontWeight: 800,
                        color: "#0047AB",
                        fontSize: "13.5px",
                        borderTop: "2px solid #cbd5e1",
                        borderBottom: "2px solid #cbd5e1",
                        padding: "16px 14px",
                        lineHeight: "18px",
                      }}
                    >
                      Closing balance
                    </td>
                    {displayInclClosing.map((val, idx) => {
                      const isNeg = parseMoney(val) < -0.001;
                      const rawV = inclClosingNums[idx] ?? parseMoney(val);
                      const trough = formatTroughBadge(rollingMonthKeys[idx], rawV);
                      const snap = buildCashCompareSnapshot({
                        sectionKey: "incl",
                        rowLabel: "Closing balance",
                        mIdx: idx,
                        rawVal: rawV,
                        displayVal: val,
                      });
                      const selOrder = snap ? compareApi?.getSelectionOrder(snap.id) || 0 : 0;
                      const compareStyle = getCompareCellOverlayStyle({
                        isSelected: selOrder > 0,
                        isMajor: false,
                        isCompareMode: Boolean(compareApi?.isCompareMode),
                        isSelectable: Boolean(snap),
                      });
                      return (
                        <td
                          key={idx}
                          onMouseDown={(e) => {
                            if (snap) compareApi?.handleCompareMouseDown?.(e, snap);
                          }}
                          onMouseEnter={(e) => {
                            if (snap) compareApi?.handleCompareMouseEnter?.(e, snap);
                          }}
                          onClick={(e) => handleCashSummaryCellClick(e, "incl", "Closing balance", idx, rawV, val)}
                          style={{
                            ...dataCellStyle,
                            fontWeight: 800,
                            color: isNeg ? "#dc2626" : "#0047AB",
                            fontSize: "13.5px",
                            background: isNeg ? "rgba(220, 38, 38, 0.05)" : "rgba(0, 71, 171, 0.04)",
                            borderTop: "2px solid #cbd5e1",
                            borderBottom: "2px solid #cbd5e1",
                            padding: trough ? "9px 10px" : "16px 10px",
                            lineHeight: "18px",
                            cursor: "pointer",
                            ...compareStyle,
                          }}
                        >
                          <CompareSelectionBadge order={selOrder} isMajor={false} />
                          <div>{val}</div>
                          {trough && (
                            <button
                              type="button"
                              title={`Intra-month low ${formatMoney(trough.minDailyBalance)}${trough.minDateYmd ? ` on ${formatPulseDateDmy(trough.minDateYmd)}` : ""} — click to open 13-week view`}
                              onClick={(e) => {
                                e.stopPropagation();
                                setSubTab("weekly");
                              }}
                              style={{
                                marginTop: "2px",
                                padding: "1px 5px",
                                borderRadius: "4px",
                                border: trough.dipsZero ? "1px solid #fca5a5" : "1px solid #fcd34d",
                                background: trough.dipsZero ? "#fef2f2" : "#fffbeb",
                                color: trough.dipsZero ? "#b91c1c" : "#92400e",
                                fontSize: "9.5px",
                                fontWeight: 700,
                                cursor: "pointer",
                                lineHeight: 1.25,
                              }}
                            >
                              Low {formatShortMoney(trough.minDailyBalance)}
                            </button>
                          )}
                        </td>
                      );
                    })}
                  </tr>
                    </>
                  )}
                </tbody>
              </table>
            </div>
          </div>
        </div>

        {/* Right Column: Chart */}
        {data?.showChart !== false && (
          <div className="cashflow-col-right">
            <div
              className="cashflow-chart-card"
              style={{
                background: "#ffffff",
                borderRadius: "8px",
                border: "1px solid #e2e8f0",
                padding: "12px 18px 10px 18px",
                boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
                display: "flex",
                flexDirection: "column",
                boxSizing: "border-box",
                justifyContent: "space-between",
              }}
            >
              {/* Chart Header & Legend */}
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  alignItems: "center",
                  flexWrap: "wrap",
                  gap: "12px",
                  marginBottom: "4px",
                }}
              >
                <div
                  style={{
                    fontSize: "12px",
                    fontWeight: 700,
                    letterSpacing: "0.8px",
                    textTransform: "uppercase",
                    color: "#64748b",
                    fontFamily: "var(--font-pulse-sans)",
                  }}
                >
                  CASHFLOW TRAJECTORY
                </div>

                {/* Legend — all 3 scenarios always shown */}
                <div style={{ display: "flex", alignItems: "center", gap: "14px", fontSize: "11px", flexWrap: "wrap", fontFamily: "var(--font-pulse-sans)" }}>
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#9900ff",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Excluding pipeline
                    </span>
                  </div>

                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#e69138",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      {chartInclLabel}
                    </span>
                  </div>

                  {usesNbToFind && (
                  <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                    <span
                      style={{
                        display: "inline-block",
                        width: "16px",
                        height: "3px",
                        background: "#0d9488",
                        borderRadius: "2px",
                      }}
                    />
                    <span style={{ fontWeight: 600, color: "#334155" }}>
                      Including new business
                    </span>
                  </div>
                  )}

                  {reserveThreshold && reserveThreshold > 0 && (
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: "6px",
                        position: "relative",
                        cursor: reserveBasisText ? "help" : "default",
                      }}
                      onMouseEnter={() => reserveBasisText && setReserveHoverPos({ source: "legend" })}
                      onMouseLeave={() => setReserveHoverPos((p) => (p?.source === "legend" ? null : p))}
                    >
                      <span
                        style={{
                          display: "inline-block",
                          width: "16px",
                          height: "0",
                          borderTop: "2px dashed #d97706",
                        }}
                      />
                      <span style={{ fontWeight: 600, color: "#92400e" }}>
                        Reserve ({formatShortMoney(reserveThreshold)})
                      </span>
                      {reserveHoverPos?.source === "legend" && reserveBasisText && (
                        <div
                          role="tooltip"
                          style={{
                            position: "absolute",
                            top: "100%",
                            right: 0,
                            marginTop: "6px",
                            background: "#0f172a",
                            color: "#ffffff",
                            padding: "6px 10px",
                            borderRadius: "6px",
                            fontSize: "11px",
                            boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                            border: "1px solid rgba(255, 255, 255, 0.12)",
                            whiteSpace: "nowrap",
                            zIndex: 25,
                            pointerEvents: "none",
                            lineHeight: 1.4,
                          }}
                        >
                          <div style={{ fontWeight: 700, color: "#fcd34d" }}>
                            Reserve target: {formatMoney(reserveThreshold)}
                          </div>
                          <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
                        </div>
                      )}
                    </div>
                  )}

                  {hasMonthlySandbox && (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
                      <span
                        style={{
                          display: "inline-block",
                          width: "16px",
                          height: "0",
                          borderTop: "2px dashed #64748b",
                        }}
                      />
                      <span style={{ fontWeight: 600, color: "#64748b" }}>
                        Baseline
                      </span>
                    </div>
                  )}
                </div>
              </div>

              {/* SVG Line Chart */}
              <div ref={chartContainerRef} style={{ width: "100%", flex: 1, minHeight: 0, position: "relative" }}>
                <svg
                  viewBox={`0 0 ${svgWidth} ${svgHeight}`}
                  style={{ width: "100%", height: "100%", display: "block" }}
                >
                  <defs>
                    <linearGradient id="cfExclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#9900ff" stopOpacity="0.18" />
                      <stop offset="100%" stopColor="#9900ff" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id="cfInclGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#e69138" stopOpacity="0.15" />
                      <stop offset="100%" stopColor="#e69138" stopOpacity="0.0" />
                    </linearGradient>
                    <linearGradient id="cfNbGrad" x1="0" y1="0" x2="0" y2="1">
                      <stop offset="0%" stopColor="#0d9488" stopOpacity="0.12" />
                      <stop offset="100%" stopColor="#0d9488" stopOpacity="0.0" />
                    </linearGradient>
                  </defs>

                  {/* Horizontal Gridlines & Y-axis labels (Aligned left with heading, 16px font) */}
                  {yTicks.map((yVal, idx) => {
                    const yPos = getY(yVal);
                    return (
                      <g key={idx}>
                        <line
                          x1={padLeft}
                          y1={yPos}
                          x2={svgWidth - padRight}
                          y2={yPos}
                          stroke="#f1f5f9"
                          strokeWidth="1"
                        />
                        <text
                          x={0}
                          y={yPos + 4}
                          textAnchor="start"
                          fontSize={axisFontSize}
                          fontWeight="600"
                          fill="#64748b"
                          style={{ fontFamily: "var(--font-pulse-sans)" }}
                        >
                          {formatShortMoney(yVal)}
                        </text>
                      </g>
                    );
                  })}

                  {/* Zero baseline + sub-zero shading when forecast crosses zero */}
                  {minVal < 0 && (
                    <rect
                      x={padLeft}
                      y={getY(Math.min(0, maxVal))}
                      width={Math.max(0, svgWidth - padLeft - padRight)}
                      height={Math.max(0, (svgHeight - padBottom) - getY(Math.min(0, maxVal)))}
                      fill="rgba(220, 38, 38, 0.08)"
                    />
                  )}
                  {minVal <= 0 && maxVal >= 0 && (
                    <line
                      x1={padLeft}
                      y1={getY(0)}
                      x2={svgWidth - padRight}
                      y2={getY(0)}
                      stroke="#dc2626"
                      strokeOpacity="0.45"
                      strokeWidth="1.5"
                      strokeDasharray="4 4"
                    />
                  )}

                  {/* Minimum cash reserve threshold line */}
                  {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= minVal && reserveThreshold <= maxVal && (
                    <g>
                      <line
                        x1={padLeft}
                        y1={getY(reserveThreshold)}
                        x2={svgWidth - padRight}
                        y2={getY(reserveThreshold)}
                        stroke="#d97706"
                        strokeOpacity="0.8"
                        strokeWidth="1.75"
                        strokeDasharray="6 4"
                      />
                      <text
                        x={svgWidth - padRight - 4}
                        y={getY(reserveThreshold) - 6}
                        textAnchor="end"
                        fontSize="12"
                        fontWeight="700"
                        fill="#b45309"
                        style={{ fontFamily: "var(--font-pulse-sans)" }}
                      >
                        Reserve {formatShortMoney(reserveThreshold)}
                      </text>
                    </g>
                  )}

                  {/* Area Gradient Glows under curves (green NB before orange incl. pipeline so orange sits above) */}
                  {exclArea && <path d={exclArea} fill="url(#cfExclGrad)" />}
                  {usesNbToFind && hasNewBusinessSeriesDiff && nbArea && <path d={nbArea} fill="url(#cfNbGrad)" />}
                  {inclArea && <path d={inclArea} fill="url(#cfInclGrad)" />}

                  {/* Hover guide line */}
                  {hoveredPoint && (
                    <line
                      x1={hoveredPoint.cx}
                      y1={padTop}
                      x2={hoveredPoint.cx}
                      y2={svgHeight - padBottom}
                      stroke="#94a3b8"
                      strokeWidth="1"
                      strokeDasharray="3 3"
                    />
                  )}

                  {/* X-axis Month Labels (padded right to prevent cutoff) */}
                  {rollingMonths.map((m, idx) => (
                    <text
                      key={idx}
                      x={getX(idx)}
                      y={svgHeight - 5}
                      textAnchor="middle"
                      fontSize={axisFontSize}
                      fontWeight="600"
                      fill="#64748b"
                      style={{ fontFamily: "var(--font-pulse-sans)" }}
                    >
                      {m}
                    </text>
                  ))}

                  {/* Trajectory Lines — all 3 scenarios always displayed (orange rendered above green) */}
                  {baselineExclPath && (
                    <path
                      d={baselineExclPath}
                      fill="none"
                      stroke="#94a3b8"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {usesNbToFind && baselineNbPath && (
                    <path
                      d={baselineNbPath}
                      fill="none"
                      stroke="#99f6e4"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {baselineInclPath && (
                    <path
                      d={baselineInclPath}
                      fill="none"
                      stroke="#cbd5e1"
                      strokeWidth="1.75"
                      strokeDasharray="5 4"
                      strokeLinecap="round"
                    />
                  )}
                  {/* Excluding Pipeline Line (Purple Solid) */}
                  <path
                    d={exclPath}
                    fill="none"
                    stroke="#9900ff"
                    strokeWidth={effectiveScenarioKey === "excl_pipeline" ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />

                  {/* Including New Business Line (Teal Solid — painted beneath orange Including Pipeline) */}
                  {usesNbToFind && (
                  <path
                    d={nbPath}
                    fill="none"
                    stroke="#0d9488"
                    strokeWidth={hasNewBusinessSeriesDiff && effectiveScenarioKey === "incl_new_business" ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />
                  )}

                  {/* Including Pipeline Line (Amber Solid — painted on top so zero-NB curves stay orange) */}
                  <path
                    d={inclPath}
                    fill="none"
                    stroke="#e69138"
                    strokeWidth={effectiveScenarioKey === "incl_pipeline" || (usesNbToFind && !hasNewBusinessSeriesDiff && effectiveScenarioKey === "incl_new_business") ? "3.2" : "2.4"}
                    strokeOpacity="1"
                    strokeLinecap="round"
                  />

                  {/* Data Points & full-column hit targets for desktop hover + mobile tap */}
                  {rollingMonths.map((_, idx) => {
                    const exVal = chartExclNums[idx];
                    const inVal = chartInclNums[idx];
                    const nbVal = chartNbNums[idx];
                    const cx = getX(idx);
                    const cyEx = getY(exVal);
                    const cyIn = getY(inVal);
                    const cyNb = getY(nbVal);
                    const stepW = (svgWidth - padLeft - padRight) / Math.max(1, rollingMonths.length - 1);
                    const hitX = Math.max(padLeft - 8, cx - stepW / 2);
                    const hitW = Math.min(svgWidth - padRight + 8 - hitX, stepW);
                    const hoverY = usesNbToFind ? Math.min(cyEx, cyIn, cyNb) : Math.min(cyEx, cyIn);

                    return (
                      <g key={idx}>
                        <circle
                          cx={cx}
                          cy={cyEx}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={exVal < 0 ? "#dc2626" : "#9900ff"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        {usesNbToFind && (
                        <circle
                          cx={cx}
                          cy={cyNb}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={nbVal < 0 ? "#dc2626" : "#0d9488"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        )}
                        <circle
                          cx={cx}
                          cy={cyIn}
                          r={hoveredPoint?.idx === idx ? "6" : "4"}
                          fill={inVal < 0 ? "#dc2626" : "#e69138"}
                          stroke="#ffffff"
                          strokeWidth="1.8"
                        />
                        <rect
                          x={hitX}
                          y={padTop}
                          width={Math.max(16, hitW)}
                          height={svgHeight - padTop - padBottom}
                          fill="transparent"
                          style={{ cursor: "pointer" }}
                          onMouseEnter={() => setHoveredPoint({ idx, month: rollingMonths[idx], exVal, inVal, nbVal, cx, cy: hoverY })}
                          onMouseLeave={() => setHoveredPoint(null)}
                          onClick={() => setHoveredPoint((prev) => (prev?.idx === idx ? null : { idx, month: rollingMonths[idx], exVal, inVal, nbVal, cx, cy: hoverY }))}
                        />
                      </g>
                    );
                  })}

                  {/* Reserve label hover hit target rendered above month column hit rects */}
                  {reserveThreshold && reserveThreshold > 0 && reserveThreshold >= minVal && reserveThreshold <= maxVal && reserveBasisText && (
                    <rect
                      x={Math.max(padLeft, svgWidth - padRight - 140)}
                      y={Math.max(0, getY(reserveThreshold) - 22)}
                      width={140}
                      height={24}
                      fill="transparent"
                      style={{ cursor: "help" }}
                      onMouseEnter={() => {
                        setHoveredPoint(null);
                        setReserveHoverPos({ source: "svg", yPct: (getY(reserveThreshold) / svgHeight) * 100 });
                      }}
                      onMouseLeave={() => setReserveHoverPos((p) => (p?.source === "svg" ? null : p))}
                    />
                  )}
                </svg>

                {/* Reserve label SVG hover popup */}
                {reserveHoverPos?.source === "svg" && reserveBasisText && reserveThreshold && reserveThreshold > 0 && (
                  <div
                    role="tooltip"
                    style={{
                      position: "absolute",
                      right: "16px",
                      top: `${Math.max(14, Math.min(82, reserveHoverPos.yPct))}%`,
                      transform: "translateY(-115%)",
                      background: "#0f172a",
                      color: "#ffffff",
                      padding: "6px 10px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      pointerEvents: "none",
                      boxShadow: "0 4px 12px rgba(15, 23, 42, 0.22)",
                      border: "1px solid rgba(255, 255, 255, 0.12)",
                      zIndex: 25,
                      whiteSpace: "nowrap",
                      lineHeight: 1.4,
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#fcd34d" }}>
                      Reserve target: {formatMoney(reserveThreshold)}
                    </div>
                    <div style={{ color: "#e2e8f0" }}>{reserveBasisText}</div>
                  </div>
                )}

                {/* Tooltip on point hover/tap (clamped horizontally inside chart container) */}
                {hoveredPoint && (() => {
                  const pctX = (hoveredPoint.cx / svgWidth) * 100;
                  const pctY = (hoveredPoint.cy / svgHeight) * 100;
                  const clampedLeft = `${Math.max(14, Math.min(86, pctX))}%`;
                  const clampedTop = `${Math.max(18, Math.min(78, pctY))}%`;
                  return (
                  <div
                    style={{
                      position: "absolute",
                      left: clampedLeft,
                      top: clampedTop,
                      transform: pctY < 26 ? "translate(-50%, 16px)" : "translate(-50%, -115%)",
                      background: "#0f172a",
                      color: "#ffffff",
                      padding: "8px 12px",
                      borderRadius: "6px",
                      fontSize: "11px",
                      pointerEvents: "none",
                      boxShadow: "0 4px 12px rgba(0, 0, 0, 0.2)",
                      border: "1px solid rgba(255, 255, 255, 0.1)",
                      zIndex: 10,
                      whiteSpace: "nowrap",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      fontFamily: "var(--font-pulse-sans)",
                    }}
                  >
                    <div style={{ fontWeight: 700, color: "#e2e8f0", borderBottom: "1px solid rgba(255, 255, 255, 0.15)", paddingBottom: "2px" }}>
                      {hoveredPoint.month}
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.exVal < 0 ? "#fca5a5" : "#d8b4fe" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.exVal < 0 ? "#dc2626" : "#9900ff" }} />
                      <span>Excl. pipeline: <strong>{formatMoney(hoveredPoint.exVal)}</strong></span>
                    </div>
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.inVal < 0 ? "#fca5a5" : "#fde68a" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.inVal < 0 ? "#dc2626" : "#e69138" }} />
                      <span>{useHighProbPipeline ? "Incl. pipeline (all 75%+)" : "Incl. pipeline"}: <strong>{formatMoney(hoveredPoint.inVal)}</strong></span>
                    </div>
                    {usesNbToFind && (
                    <div style={{ display: "flex", alignItems: "center", gap: "6px", color: hoveredPoint.nbVal < 0 ? "#fca5a5" : "#5eead4" }}>
                      <span style={{ width: "6px", height: "6px", borderRadius: "50%", background: hoveredPoint.nbVal < 0 ? "#dc2626" : "#0d9488" }} />
                      <span>Incl. new business: <strong>{formatMoney(hoveredPoint.nbVal)}</strong></span>
                    </div>
                    )}
                    {hoveredPoint.idx === 0 && bankPotSummary?.hasRoleSplit && (
                      <div style={{ fontSize: "10px", color: "#cbd5e1", borderTop: "1px solid rgba(255, 255, 255, 0.12)", paddingTop: "3px" }}>
                        Op: {formatMoney(bankPotSummary.operatingCash)} · Tax pot: {formatMoney(bankPotSummary.taxReserveCash)}
                      </div>
                    )}
                  </div>
                  );
                })()}
              </div>
            </div>
          </div>
        )}
      </div>
        </>
      )}

      {toolbarTip && (
        <div
          role="tooltip"
          style={{
            position: "fixed",
            left: `${toolbarTip.left}px`,
            top: `${toolbarTip.top}px`,
            transform: toolbarTip.showBelow ? "translate(-50%, 0)" : "translate(-50%, -100%)",
            maxWidth: "260px",
            background: "#0f172a",
            color: "#ffffff",
            padding: "7px 10px",
            borderRadius: "7px",
            fontSize: "11.5px",
            lineHeight: 1.4,
            boxShadow: "0 6px 16px rgba(15, 23, 42, 0.25)",
            border: "1px solid rgba(255, 255, 255, 0.12)",
            zIndex: 10050,
            pointerEvents: "none",
            boxSizing: "border-box",
          }}
        >
          {toolbarTip.heading && (
            <div style={{ fontWeight: 700, color: "#f8fafc", marginBottom: toolbarTip.body ? "2px" : 0 }}>
              {toolbarTip.heading}
            </div>
          )}
          {toolbarTip.body && <div style={{ color: "#cbd5e1" }}>{toolbarTip.body}</div>}
        </div>
      )}

      {/* Mobile Options & Manage Bottom Drawers */}
      <PortalMobileDrawer
        isOpen={mobileOptionsOpen}
          onClose={() => setMobileOptionsOpen(false)}
          title="Forecast view options"
          footer={
            <button
              type="button"
              onClick={() => setMobileOptionsOpen(false)}
              style={{
                marginLeft: "auto",
                background: "#0047AB",
                border: "none",
                color: "#ffffff",
                borderRadius: "7px",
                padding: "7px 18px",
                fontSize: "13px",
                fontWeight: 700,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              Done
            </button>
          }
        >
          {subTab === "monthly" && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
              <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155" }}>Time period</span>
              <div style={{ display: "flex", gap: "6px", flexWrap: "wrap" }}>
                {availableHorizons.map((h) => {
                  const active = horizonKey === h.key;
                  return (
                    <button
                      key={h.key}
                      type="button"
                      onClick={() => setHorizonKey(h.key)}
                      style={{
                        padding: "7px 12px",
                        borderRadius: "8px",
                        border: active ? "1px solid #0047AB" : "1px solid #cbd5e1",
                        background: active ? "#0047AB" : "#f8fafc",
                        color: active ? "#ffffff" : "#334155",
                        fontSize: "13px",
                        fontWeight: 600,
                        cursor: "pointer",
                        fontFamily: "inherit",
                      }}
                    >
                      {h.label}
                    </button>
                  );
                })}
              </div>
            </div>
          )}

          <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
            <span style={{ fontSize: "12.5px", fontWeight: 700, color: "#334155" }}>Payment terms</span>
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px" }}>
              <button
                type="button"
                onClick={() => applyDaysToPayMode(false)}
                style={{
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: !habitOverlayActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: !habitOverlayActive ? "#eff6ff" : "#f8fafc",
                  color: !habitOverlayActive ? "#0047AB" : "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: "pointer",
                  fontFamily: "inherit",
                }}
              >
                Default terms
              </button>
              <button
                type="button"
                disabled={paymentStatsState.loading || habitSummary.matchedCount === 0}
                onClick={() => applyDaysToPayMode(true)}
                style={{
                  padding: "9px 12px",
                  borderRadius: "8px",
                  border: habitOverlayActive ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: habitOverlayActive ? "#eff6ff" : "#f8fafc",
                  color: paymentStatsState.loading || habitSummary.matchedCount === 0 ? "#94a3b8" : habitOverlayActive ? "#0047AB" : "#334155",
                  fontSize: "13px",
                  fontWeight: 600,
                  cursor: paymentStatsState.loading || habitSummary.matchedCount === 0 ? "not-allowed" : "pointer",
                  fontFamily: "inherit",
                }}
              >
                Historical terms
              </button>
            </div>
          </div>

          {!showManagerActionsRow && (
            <div style={{ display: "flex", flexDirection: "column", gap: "6px", paddingTop: "6px", borderTop: "1px solid #e2e8f0" }}>
              <button
                type="button"
                onClick={() => {
                  setSandboxOpen((prev) => !prev);
                  setMobileOptionsOpen(false);
                }}
                style={{
                  padding: "10px 14px",
                  borderRadius: "8px",
                  border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                  background: sandboxOpen ? "#eff6ff" : "#ffffff",
                  color: sandboxOpen ? "#0047AB" : "#0f172a",
                  fontSize: "13.5px",
                  fontWeight: 600,
                  cursor: "pointer",
                  textAlign: "left",
                  fontFamily: "inherit",
                }}
              >
                {sandboxOpen ? "Close what-if planner" : "Open what-if planner"}
              </button>
            </div>
          )}
        </PortalMobileDrawer>

      {showManagerActionsRow && (
        <PortalMobileDrawer
          isOpen={mobileManageOpen}
          onClose={() => setMobileManageOpen(false)}
          title="Manage cashflow"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openAddAdjustment();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "13.5px",
                fontWeight: 700,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Add adjustment
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openDrawer();
              }}
              style={{
                display: "flex",
                justifyContent: "space-between",
                alignItems: "center",
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "13.5px",
                fontWeight: 600,
                cursor: "pointer",
                fontFamily: "inherit",
              }}
            >
              <span>Adjustments</span>
              {activeAdjCount > 0 && (
                <span style={{ fontSize: "11px", fontWeight: 700, background: "#eff6ff", color: "#0047AB", borderRadius: "999px", padding: "1px 7px" }}>
                  {activeAdjCount}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openBankBreakdown();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "13.5px",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Bank balances
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                roleExtRef.current?.openReserveSettings();
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#0f172a",
                fontSize: "13.5px",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              Reserve target
            </button>
            <button
              type="button"
              onClick={() => {
                setMobileManageOpen(false);
                setSandboxOpen((prev) => !prev);
              }}
              style={{
                padding: "11px 14px",
                borderRadius: "8px",
                border: sandboxOpen ? "1px solid #0047AB" : "1px solid #cbd5e1",
                background: sandboxOpen ? "#eff6ff" : "#ffffff",
                color: sandboxOpen ? "#0047AB" : "#0f172a",
                fontSize: "13.5px",
                fontWeight: 600,
                cursor: "pointer",
                textAlign: "left",
                fontFamily: "inherit",
              }}
            >
              {sandboxOpen ? "Close what-if planner" : "What-if planner"}
            </button>
          </div>
        </PortalMobileDrawer>
      )}

      <style jsx>{`
        .cf-mobile-btns {
          display: none;
        }
        .cashflow-main-table {
          --cf-first-col-w: 204px;
          --cf-month-col-w: 88px;
        }
        .cashflow-workspace-grid {
          display: grid;
          grid-template-columns: auto minmax(0, 1fr);
          column-gap: 28px;
          row-gap: 24px;
          align-items: start;
          width: 100%;
          box-sizing: border-box;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked {
          display: flex;
          flex-direction: column;
          gap: 24px;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-col-left {
          width: 100%;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-col-right {
          width: 100%;
        }
        .cashflow-workspace-grid.cashflow-workspace-stacked .cashflow-chart-card {
          height: 390px;
          min-height: 360px;
          max-height: none;
        }
        .cashflow-col-left {
          display: flex;
          flex-direction: column;
          width: fit-content;
          max-width: 100%;
          min-width: 0;
        }
        .cashflow-col-right {
          display: flex;
          flex-direction: column;
          width: 100%;
          min-width: 0;
          align-self: start;
        }
        .cashflow-chart-card {
          height: 300px;
          min-height: 300px;
          max-height: 300px;
          display: flex;
          flex-direction: column;
          justify-content: space-between;
        }

        .cashflow-scroll-hint {
          display: none;
        }
        @media (max-width: 1150px) {
          .cashflow-main-table {
          --cf-first-col-w: 204px;
          --cf-month-col-w: 88px;
        }
        .cashflow-workspace-grid {
            display: flex;
            flex-direction: column;
            gap: 18px;
          }
          .cashflow-col-left {
            width: 100%;
          }
          .cashflow-col-right {
            height: auto !important;
          }
          .cashflow-chart-card {
            height: 360px !important;
            min-height: 320px !important;
            max-height: none !important;
          }
        }
        @media (max-width: 768px) {
          .is-portal-cashflow .cf-desktop-inline-only {
            display: none !important;
          }
          .is-portal-cashflow .cf-mobile-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
          }
          .cashflow-scroll-hint {
            display: block;
            font-size: 11.5px;
            color: #64748b;
            font-weight: 500;
            margin-bottom: -10px;
          }
          .cashflow-table-card {
            position: relative;
          }
          .cashflow-table-card::after {
            content: "";
            position: absolute;
            top: 0;
            right: 0;
            bottom: 0;
            width: 18px;
            pointer-events: none;
            background: linear-gradient(to left, rgba(255, 255, 255, 0.9), rgba(255, 255, 255, 0));
          }
          .cashflow-chart-card {
            height: 300px !important;
            min-height: 260px !important;
            padding: 12px 14px !important;
          }
        }
        @media (max-width: 640px) {
          .cashflow-scroll-hint {
            height: 0 !important;
            overflow: hidden !important;
            opacity: 0 !important;
            margin: 0 !important;
          }
          .cashflow-action-bar h2 {
            font-size: 1.25rem !important;
          }
          .cashflow-kpi-strip {
            grid-template-columns: repeat(2, minmax(0, 1fr)) !important;
            gap: 8px !important;
          }
          .cashflow-main-table {
            --cf-first-col-w: 132px;
            --cf-month-col-w: 78px;
          }
          .cashflow-col-first,
          :global(.cashflow-col-first) {
            width: 132px !important;
            min-width: 132px !important;
            max-width: 132px !important;
            font-size: 11.5px !important;
            white-space: normal !important;
            line-height: 1.25 !important;
            padding: 11px 8px !important;
          }
        }
      `}</style>
    </div>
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
