import React, { useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { createPortal } from "react-dom";
import { compileSearchQuery, matchesCompiledSearchQuery } from "../../utils/searchHelpers";
import DateInput from "../DateInput";
import DeferredSearchInput from "../DeferredSearchInput";
import { PortalTableSkeleton } from "../Skeleton";
import PulseNoteTrigger from "./PulseNoteTrigger";
import PortalDirectCostDetailModal from "./PortalDirectCostDetailModal";
import ApPaymentRunSchedulePill from "./directCosts/ApPaymentRunSchedulePill";
import UnassignedItemsModal, { UnassignedAssignButton } from "../inbox/UnassignedItemsModal";
import OptionAJobAssignModal from "../inbox/OptionAJobAssignModal";
import { usePulseNotes } from "../../contexts/PulseNotesContext";
import { PushedDateText } from "../PushedDateIndicator";
import { formatClientNameDisplay } from "../../utils/noClientNameHelpers";
import { formatMoney as formatDeepMoney } from "../../services/deepDiveHelper";
import { downloadCsv, getExpenseSourceTypeInfo, getStatusPill, sanitizeSpreadsheetTerms } from "../../utils/helpers";
import {
  ALLOWED_DIRECT_COST_FILTERS,
  ALLOWED_DIRECT_COST_SORTS,
  computePortalDirectCostsKpis,
  filterAndSortPortalDirectCosts,
  findAllTimeDirectCostMonthStartAnchorIndex,
  formatInvoiceDateDdMmmYy,
  formatJobDateRangeLabel,
  isAllDatesDirectCostFilter,
  normalizeDirectCostAppIdKey,
  resolveDateWindowBounds,
} from "../../utils/portalDirectCostsHelpers";
import { formatExpensePaymentDateSourceShortLabel } from "../../utils/expensePaymentDateEngine";
import {
  buildJobExpenseNoteKey,
  buildJobExpenseNoteLabel,
  buildJobNoteKey,
  normalizeAmountFingerprint,
  normalizeDateFingerprint,
} from "../../utils/pulseNotesKeys";
import {
  readPortalSearchParams,
  syncPortalViewParams,
  parseBoolParam,
  matchCaseInsensitiveOption,
} from "../../utils/portalUrlState";
import { usePortalPopstateTick } from "../../hooks/usePortalPopstateTick";
import { usePortalTableViewportMaxHeight } from "../../hooks/usePortalTableViewportMaxHeight";
import { filterIgnoredItemsForInboxDomain } from "../../utils/ignoredAccountingItemsHelpers";
import { PortalMobileDrawer, PortalHeaderMobileOverflow } from "./PortalMobileDrawer";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;

const ALLOWED_PERIODS = [
  "thisMonth",
  "lastMonth",
  "last3Months",
  "fy",
  "all",
  "custom",
];

const PERIOD_OPTIONS = [
  { id: "thisMonth", label: "This month" },
  { id: "lastMonth", label: "Last month" },
  { id: "last3Months", label: "Last 3 months" },
  { id: "fy", label: "Current financial year" },
  { id: "all", label: "All time" },
  { id: "custom", label: "Custom range" },
];

function getCurrencySymbolFromCode(code, fallbackSym = "£") {
  const c = String(code || "").trim().toUpperCase();
  if (c === "GBP") return "£";
  if (c === "USD") return "$";
  if (c === "EUR") return "€";
  if (c === "AUD") return "A$";
  if (c === "CAD") return "C$";
  return fallbackSym || "£";
}

function fmtMoney(amount, symbol = "£", thousandsSep = ",", decimals = 2) {
  const n = Number(amount);
  if (!Number.isFinite(n)) return "—";
  return formatDeepMoney(n, decimals, symbol, thousandsSep);
}

export default function PortalDirectCostsView({
  mode = "passthrough", // "passthrough" | "contractors"
  isStackedBelowMonthly = false,
  hideHeaderActions = false,
  hideTitleBar = false,
  preserveContractorsModeParam = false,
  switcherSlot = null,
  rightActionsSlot = null,
  csvExportRef = null,
  clientName,
  clientId,
  data,
  currencySymbol: propCurrencySymbol = undefined,
  thousandsSeparator: propThousandsSeparator = undefined,
  isLoading,
  error,
  onRefresh,
  onRefreshKeyData,
  onNavigateToJob,
  isReadOnly = false,
  isAdmin = false,
  canSelfManageAccounting = false,
  syncUrl = true,
  useViewportTop = false,
  viewInJobsLabel = "View in jobs →",
  showKpis = true,
  user = null,
  embedded = false,
  isModalOverlay = false,
  hideEmbeddedInboxTray = false,
  initialFilter = "",
  initialFilterSeq = 0,
  onFilterChange = null,
  pmaHeaderActionsEl = null,
  onMobileAddAction = null,
  externalIgnoredAction = null,
  externalUnassignedAction = null,
  hasModeSwitcher = false,
  hasCash = true,
}) {
  const isContractorsSection = mode === "contractors";
  const viewSlug = isContractorsSection ? "contractors" : "passthrough";
  const sectionTitle = isContractorsSection ? "Job-based contractors" : "Pass-through costs";
  const isSysAdmin = Boolean(!isReadOnly && (isAdmin || user?.isAdmin || user?.role === "Admin"));
  const isSeniorUser = Boolean(
    user?.isSenior ||
      user?.role === "Senior (Restricted)" ||
      String(user?.role || "").toLowerCase().includes("senior")
  );
  const canAssignDirectCosts = Boolean(
    !isReadOnly && !isSeniorUser && (isSysAdmin || user?.role === "ClientManager" || canSelfManageAccounting)
  );

  const popstateTick = usePortalPopstateTick();
  const hydrateKey = String(popstateTick);
  const [urlHydratedKey, setUrlHydratedKey] = useState("");
  const { openNotes, openAllNotes, getEntitySummary } = usePulseNotes();

  const [filterType, setFilterTypeState] = useState(() =>
    initialFilter && initialFilter !== "unassigned" && ALLOWED_DIRECT_COST_FILTERS.includes(initialFilter)
      ? initialFilter
      : "all"
  );
  const setFilterType = (nextOrUpdater) => {
    setFilterTypeState((prev) => {
      const next = typeof nextOrUpdater === "function" ? nextOrUpdater(prev) : nextOrUpdater;
      onFilterChange?.(next);
      return next;
    });
  };
  const [periodPreset, setPeriodPreset] = useState("thisMonth");
  const [customFrom, setCustomFrom] = useState("");
  const [customTo, setCustomTo] = useState("");
  const [searchTerm, setSearchTerm] = useState("");
  const [sortBy, setSortBy] = useState("recDateAsc");
  const [showPrePulse, setShowPrePulse] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [mobileFiltersOpen, setMobileFiltersOpen] = useState(false);

  const [selectedModalRef, setSelectedModalRef] = useState(null); // { id, appIdKey }
  const [unassignedModalOpen, setUnassignedModalOpen] = useState(() => Boolean(initialFilter === "unassigned" && canAssignDirectCosts));
  const [unassignedModalTab, setUnassignedModalTab] = useState("unassigned");
  const [assignModalState, setAssignModalState] = useState(null);
  const tableScrollRef = useRef(null);
  const pendingAllTimeScrollRef = useRef(false);
  const prevClientIdRef = useRef(clientId);

  useEffect(() => {
    if (prevClientIdRef.current !== clientId) {
      prevClientIdRef.current = clientId;
      setUnassignedModalOpen(false);
      setAssignModalState(null);
      if (periodPreset === "all") {
        pendingAllTimeScrollRef.current = true;
      }
    }
  }, [clientId, periodPreset]);

  useEffect(() => {
    if (initialFilter && ALLOWED_DIRECT_COST_FILTERS.includes(initialFilter)) {
      if (initialFilter === "unassigned") {
        if (canAssignDirectCosts) setUnassignedModalOpen(true);
        setFilterTypeState("all");
        setCurrentPage(1);
        return;
      }
      setFilterTypeState(initialFilter);
      setCurrentPage(1);
    }
  }, [initialFilter, initialFilterSeq, canAssignDirectCosts]);

  // Hydrate filter/period/search/sort state from URL parameters on mount & Back/Forward
  useEffect(() => {
    if (!syncUrl) return;
    if (urlHydratedKey === hydrateKey) return;
    const p = readPortalSearchParams();
    const nextPeriod = matchCaseInsensitiveOption(p.get("period"), ALLOWED_PERIODS) || "thisMonth";
    const parsedFilter = matchCaseInsensitiveOption(p.get("filter"), ALLOWED_DIRECT_COST_FILTERS) || "all";
    setFilterTypeState(parsedFilter === "unassigned" && !canAssignDirectCosts ? "all" : parsedFilter);
    if (nextPeriod === "all") {
      pendingAllTimeScrollRef.current = true;
    }
    setPeriodPreset(nextPeriod);
    setCustomFrom(p.get("from") || "");
    setCustomTo(p.get("to") || "");
    setSearchTerm(p.get("q") || "");
    setSortBy(matchCaseInsensitiveOption(p.get("sort"), ALLOWED_DIRECT_COST_SORTS) || "recDateAsc");
    setShowPrePulse(parseBoolParam(p.get("prePulse")));
    const n = parseInt(p.get("page") || "1", 10);
    setCurrentPage(Number.isFinite(n) && n >= 1 ? n : 1);
    setUrlHydratedKey(hydrateKey);
  }, [syncUrl, urlHydratedKey, hydrateKey, canAssignDirectCosts]);

  // Sync URL query params cleanly (preserving fy and contractors mode when inside Contractors view)
  useEffect(() => {
    if (!syncUrl || urlHydratedKey !== hydrateKey) return;
    const existingFy = isContractorsSection ? readPortalSearchParams().get("fy") || "" : "";
    syncPortalViewParams(viewSlug, {
      ...(isContractorsSection && preserveContractorsModeParam ? { mode: "jobs" } : {}),
      ...(isContractorsSection && existingFy ? { fy: existingFy } : {}),
      filter: filterType === "all" ? "" : filterType,
      period: periodPreset === "thisMonth" ? "" : periodPreset,
      from: periodPreset === "custom" ? customFrom : "",
      to: periodPreset === "custom" ? customTo : "",
      q: searchTerm,
      sort: sortBy === "recDateAsc" ? "" : sortBy,
      prePulse: showPrePulse ? "1" : "",
      page: currentPage > 1 ? String(currentPage) : "",
    });
  }, [
    syncUrl,
    urlHydratedKey,
    hydrateKey,
    isContractorsSection,
    preserveContractorsModeParam,
    viewSlug,
    filterType,
    periodPreset,
    customFrom,
    customTo,
    searchTerm,
    sortBy,
    showPrePulse,
    currentPage,
  ]);

  const currencySymbol = data?.currencySymbol || propCurrencySymbol || "£";
  const thousandsSeparator = data?.thousandsSeparator || propThousandsSeparator || ",";
  const hasAccountingIntegration = Boolean(data?.hasAccountingIntegration);
  const pulseStartYmd = data?.pulseStartYmd || "";
  const fyStartYmd = data?.fyStartYmd || "";
  const fyEndYmd = data?.fyEndYmd || "";
  const todayYmd = data?.todayYmd || "";
  const effectiveMode = data?.directCostsMode || (isContractorsSection ? "Contractors" : "Pass-through");

  const rawItems = useMemo(() => {
    const base = Array.isArray(data?.items) ? data.items : [];
    const isDualBoth = Boolean(data?.isDualDirectCostsV2 && data?.useDirectContractorCosts && data?.useDirectPassthroughCosts);
    if (!isDualBoth) return base;
    return base.filter((it) => {
      const cat = String(it?.costCategory || "contractor").toLowerCase();
      if (isContractorsSection) return cat !== "passthrough";
      return cat === "passthrough" || cat === "both";
    });
  }, [data?.items, data?.isDualDirectCostsV2, data?.useDirectContractorCosts, data?.useDirectPassthroughCosts, isContractorsSection]);
  const allItems = useMemo(
    () => (canAssignDirectCosts ? rawItems : rawItems.filter((it) => !it?.isUnassigned)),
    [rawItems, canAssignDirectCosts]
  );
  const assignedTableItems = useMemo(
    () => allItems.filter((it) => !it?.isUnassigned),
    [allItems]
  );
  const unassignedTrayItems = useMemo(() => {
    if (!canAssignDirectCosts || hideEmbeddedInboxTray) return [];
    return allItems.filter(
      (it) => it?.isUnassigned && (!it?.isPrePulse || (!isContractorsSection && Boolean(it?.isWithinPassThroughLookback)))
    );
  }, [canAssignDirectCosts, hideEmbeddedInboxTray, allItems, isContractorsSection]);
  const unassignedTrayNetTotal = useMemo(
    () => unassignedTrayItems.reduce((sum, it) => sum + (Number(it.netAmount ?? it.amount) || 0), 0),
    [unassignedTrayItems]
  );
  const domainIgnoredItems = useMemo(
    () =>
      canAssignDirectCosts
        ? filterIgnoredItemsForInboxDomain(
            Array.isArray(data?.ignoredItems) ? data.ignoredItems : [],
            isContractorsSection ? "contractors" : "passthrough"
          )
        : [],
    [canAssignDirectCosts, data?.ignoredItems, isContractorsSection]
  );
  const hasPrePulseItems = useMemo(
    () => Boolean(data?.hasPrePulseItems || allItems.some((it) => Boolean(it?.isPrePulse))),
    [data?.hasPrePulseItems, allItems]
  );
  const jobsById = useMemo(() => data?.jobsById || {}, [data?.jobsById]);
  const monthlyContractors = useMemo(
    () => (Array.isArray(data?.monthlyContractors) ? data.monthlyContractors : []),
    [data?.monthlyContractors]
  );
  const availableContractorMonths = useMemo(
    () => (Array.isArray(data?.availableContractorMonths) ? data.availableContractorMonths : []),
    [data?.availableContractorMonths]
  );

  const allItemsById = useMemo(() => {
    const map = new Map();
    for (const it of allItems) {
      if (it?.id) map.set(it.id, it);
    }
    return map;
  }, [allItems]);

  const selectedItem = useMemo(() => {
    if (!selectedModalRef) return null;
    if (selectedModalRef.id && allItemsById.has(selectedModalRef.id)) {
      return allItemsById.get(selectedModalRef.id);
    }
    if (selectedModalRef.appIdKey) {
      return allItems.find((it) => normalizeDirectCostAppIdKey(it.appId) === selectedModalRef.appIdKey) || null;
    }
    return null;
  }, [selectedModalRef, allItemsById, allItems]);

  const toggleSort = (colBase, defaultDir = "asc") => {
    const ascKey = `${colBase}Asc`;
    const descKey = `${colBase}Desc`;
    setSortBy((prev) =>
      prev === ascKey ? descKey : prev === descKey ? ascKey : defaultDir === "desc" ? descKey : ascKey
    );
    setCurrentPage(1);
  };

  const kpis = useMemo(
    () =>
      computePortalDirectCostsKpis(allItems, {
        period: periodPreset,
        from: customFrom,
        to: customTo,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
        includePrePulse: showPrePulse,
      }),
    [allItems, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd, showPrePulse]
  );

  const filterCounts = useMemo(() => {
    const parsedSearch = compileSearchQuery(searchTerm);
    const searchFiltered = assignedTableItems.filter((it) => {
      if (!showPrePulse && it?.isPrePulse) return false;
      if (!parsedSearch.isEmpty && !matchesCompiledSearchQuery([it._searchText || "", it.status === "None" ? "not received" : ""], parsedSearch)) return false;
      return true;
    });

    const inPeriod = filterAndSortPortalDirectCosts(searchFiltered, {
      filter: "all",
      period: periodPreset,
      from: customFrom,
      to: customTo,
      q: "",
      sort: "recDateAsc",
      fyStartYmd,
      fyEndYmd,
      todayYmd,
      includePrePulse: showPrePulse,
    });

    const counts = {
      all: inPeriod.length,
      none: 0,
      received: 0,
      partPaid: 0,
      paid: 0,
      overdue: 0,
      overdueToReceive: 0,
      unassigned: 0,
    };

    for (const it of inPeriod) {
      if (it.status === "None") counts.none++;
      else if (it.status === "Received") counts.received++;
      else if (it.status === "Part-paid") counts.partPaid++;
      else if (it.status === "Paid") counts.paid++;
    }

    for (const it of searchFiltered) {
      if (it.isOverdue) counts.overdue++;
      if (it.isOverdueToReceive) counts.overdueToReceive++;
      if (it.isUnassigned && !it.isPrePulse) counts.unassigned++;
    }

    return counts;
  }, [assignedTableItems, searchTerm, periodPreset, customFrom, customTo, fyStartYmd, fyEndYmd, todayYmd, showPrePulse]);

  const filteredItems = useMemo(
    () =>
      filterAndSortPortalDirectCosts(assignedTableItems, {
        filter: filterType,
        period: periodPreset,
        from: customFrom,
        to: customTo,
        q: searchTerm,
        sort: sortBy,
        fyStartYmd,
        fyEndYmd,
        todayYmd,
        includePrePulse: showPrePulse,
      }),
    [assignedTableItems, filterType, periodPreset, customFrom, customTo, searchTerm, sortBy, fyStartYmd, fyEndYmd, todayYmd, showPrePulse]
  );

  const filteredSummary = useMemo(() => {
    let totalNet = 0;
    let totalGross = 0;
    let paidDaysSum = 0;
    let paidDaysCount = 0;
    for (const it of filteredItems) {
      totalNet += Number(it.netAmount) || 0;
      totalGross += Number(it.grossAmount) || 0;
      if (it.status === "Paid" && it.recDate && Number.isFinite(Number(it.daysToPay))) {
        paidDaysSum += Number(it.daysToPay);
        paidDaysCount++;
      }
    }
    return {
      count: filteredItems.length,
      totalNet: Math.round(totalNet * 100) / 100,
      totalGross: Math.round(totalGross * 100) / 100,
      avgDaysToPay: paidDaysCount > 0 ? Math.round(paidDaysSum / paidDaysCount) : null,
    };
  }, [filteredItems]);

  const isContinuousAllTime = !isAllDatesDirectCostFilter(filterType) && periodPreset === "all";
  const pageSize = 100;
  const totalPages = Math.max(1, Math.ceil(filteredItems.length / pageSize));
  const safePage = Math.min(currentPage, totalPages);
  const paginatedItems = useMemo(() => {
    if (isContinuousAllTime || totalPages === 1) return filteredItems;
    const start = (safePage - 1) * pageSize;
    return filteredItems.slice(start, start + pageSize);
  }, [filteredItems, isContinuousAllTime, totalPages, safePage]);

  const monthStartAnchorIdx = useMemo(() => {
    if (!isContinuousAllTime || paginatedItems.length === 0) return -1;
    return findAllTimeDirectCostMonthStartAnchorIndex(paginatedItems, { sort: sortBy, todayYmd });
  }, [isContinuousAllTime, paginatedItems, sortBy, todayYmd]);

  const { maxHeightStyle: dynamicViewportHeight, measureAndApplyMaxHeight, outsideScrollbarWidth } =
    usePortalTableViewportMaxHeight();

  const tableMaxHeightStyle = isStackedBelowMonthly ? "min(680px, 75vh)" : dynamicViewportHeight;

  useIsomorphicLayoutEffect(() => {
    if (!isStackedBelowMonthly) {
      measureAndApplyMaxHeight();
    }
    const containerEl = tableScrollRef.current;
    if (!containerEl) return;
    if (!isContinuousAllTime) {
      pendingAllTimeScrollRef.current = false;
      containerEl.scrollTop = 0;
      return;
    }
    if (!pendingAllTimeScrollRef.current || paginatedItems.length === 0) {
      return;
    }
    const rowEl =
      Array.from(containerEl.querySelectorAll('[data-month-start-anchor="true"]')).find(
        (el) => el.offsetParent !== null
      ) || containerEl.querySelector('[data-month-start-anchor="true"]');
    pendingAllTimeScrollRef.current = false;
    if (!rowEl) {
      containerEl.scrollTop = 0;
      return;
    }
    const theadEl = containerEl.querySelector("thead");
    const theadHeight =
      theadEl && theadEl.offsetParent !== null ? theadEl.getBoundingClientRect().height : 0;
    const containerRect = containerEl.getBoundingClientRect();
    const rowRect = rowEl.getBoundingClientRect();
    const targetScrollTop = Math.max(
      0,
      containerEl.scrollTop + (rowRect.top - containerRect.top) - theadHeight
    );
    containerEl.scrollTop = targetScrollTop;
  }, [
    isStackedBelowMonthly,
    measureAndApplyMaxHeight,
    isContinuousAllTime,
    paginatedItems,
    monthStartAnchorIdx,
    filterType,
    periodPreset,
  ]);

  const handleDownloadCsv = () => {
    if (filteredItems.length === 0) return;
    const dateStr = new Date().toISOString().split("T")[0];
    const header = [
      "Supplier",
      "Description / reference",
      "Job name",
      "Amount (excl. VAT)",
      "VAT",
      "Total (incl. VAT)",
      "Balance due (excl. VAT)",
      "Status",
      "Overdue status",
      "Received date",
      "Days to pay",
      "Payment date",
      "Payment date type",
    ];
    const rows = filteredItems.map((it) => {
      const jobCol = it.isUnassigned
        ? (it.isPrePulse ? "Pre-Pulse" : "Unassigned")
        : it.attachedJobs
          .map((aj) => {
            const range = aj.dateRangeLabel || formatJobDateRangeLabel({ startDate: aj.startDate, endDate: aj.endDate, noEndDate: aj.noEndDate });
            return range ? `${aj.displayJobName} (${range})` : aj.displayJobName;
          })
          .join("; ");
      const overdueLabel = it.isOverdue
        ? `${it.overdueDays}d overdue`
        : it.isOverdueToReceive
          ? `${it.overdueToReceiveDays}d overdue to receive`
          : "";
      return [
        it.isPlaceholder ? "Placeholder" : (it.supplier || ""),
        it.displayDescription || it.reference || "",
        jobCol,
        it.netAmount.toFixed(2),
        it.vatAmount.toFixed(2),
        it.grossAmount.toFixed(2),
        it.balanceNetAmount.toFixed(2),
        it.status,
        overdueLabel,
        it.recDate ? formatInvoiceDateDdMmmYy(it.recDate) : "",
        it.recDate ? String(it.daysToPay) : "",
        it.paymentDate ? formatInvoiceDateDdMmmYy(it.paymentDate) : "",
        it.paymentDateKind === "actual" ? "Paid date" : it.paymentDateKind === "due" ? "Expected payment date" : "",
      ];
    });
    const prefix = isContractorsSection ? "Pulse_Job_Contractors" : "Pulse_PassThrough_Costs";
    downloadCsv(`${prefix}_${dateStr}.csv`, [header, ...rows]);
  };

  if (csvExportRef && typeof csvExportRef === "object") {
    csvExportRef.current = {
      download: handleDownloadCsv,
      count: filteredItems.length,
    };
  }

  if (error && !data) {
    return (
      <div
        style={{
          background: "#fef2f2",
          border: "1px solid #fecaca",
          borderRadius: "8px",
          padding: "1.5rem",
          color: "#991b1b",
          margin: "1rem 0",
        }}
      >
        <h4 style={{ margin: "0 0 6px 0", fontWeight: 700 }}>
          Unable to load {isContractorsSection ? "job-based contractors" : "pass-through costs"}
        </h4>
        <p style={{ margin: "0 0 12px 0", fontSize: "var(--pma-text-md, 14px)" }}>{sanitizeSpreadsheetTerms(error)}</p>
        {onRefresh && (
          <button
            type="button"
            onClick={onRefresh}
            style={{
              padding: "6px 14px",
              background: "#dc2626",
              color: "#ffffff",
              border: "none",
              borderRadius: "6px",
              cursor: "pointer",
              fontWeight: 600,
            }}
          >
            Try again
          </button>
        )}
      </div>
    );
  }

  if (!data) {
    return <PortalTableSkeleton title={sectionTitle} columns={8} embedded={embedded} />;
  }

  const allDatesActive = isAllDatesDirectCostFilter(filterType);
  const windowBounds = resolveDateWindowBounds({
    period: periodPreset,
    from: customFrom,
    to: customTo,
    fyStartYmd,
    fyEndYmd,
    todayYmd,
  });

  const showUnassignedPill =
    canAssignDirectCosts && (hasAccountingIntegration || filterCounts.unassigned > 0 || filterType === "unassigned");
  const showPrePulseToggle =
    hasPrePulseItems &&
    (periodPreset === "all" ||
      allDatesActive ||
      Boolean(pulseStartYmd && windowBounds.fromYmd && windowBounds.fromYmd < pulseStartYmd));

  const notesDrawerTitle = isContractorsSection ? "Job-based contractor notes" : "Pass-through cost notes";

  const toolbarActionsJsx = (
    <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
      {!hideHeaderActions && onRefresh && (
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
      )}

      <span className={!isModalOverlay ? "portal-desktop-header-utility" : undefined} style={{ display: "inline-flex" }}>
        <button
          type="button"
          onClick={handleDownloadCsv}
          disabled={filteredItems.length === 0}
          title="Download CSV"
          style={{
            background: "transparent",
            border: "none",
            cursor: filteredItems.length === 0 ? "not-allowed" : "pointer",
            padding: "6px",
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            color: filteredItems.length === 0 ? "#94a3b8" : "#0047AB",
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
      {!isModalOverlay && (
        <PortalHeaderMobileOverflow onDownloadCsv={handleDownloadCsv} csvDisabled={filteredItems.length === 0} />
      )}

      <PulseNoteTrigger
        variant="toolbar"
        title={notesDrawerTitle}
        onClick={() => openAllNotes({ entityType: "job_expense" })}
      />
    </div>
  );

  const activeMobileFilterCount =
    (!allDatesActive && periodPreset !== "all" ? 1 : 0) +
    (showPrePulse ? 1 : 0) +
    (sortBy !== "recDateAsc" ? 1 : 0);

  const mobileUnassignedCount =
    !hideEmbeddedInboxTray && canAssignDirectCosts
      ? unassignedTrayItems.length
      : Number(externalUnassignedAction?.count || 0);
  const handleOpenMobileUnassigned = () => {
    if (!hideEmbeddedInboxTray && canAssignDirectCosts) {
      setUnassignedModalTab("unassigned");
      setUnassignedModalOpen(true);
    } else if (typeof externalUnassignedAction?.onOpen === "function") {
      externalUnassignedAction.onOpen();
    }
  };
  const mobileIgnoredCount =
    !hideEmbeddedInboxTray && canAssignDirectCosts
      ? domainIgnoredItems.length
      : Number(externalIgnoredAction?.count || 0);
  const handleOpenMobileIgnored = () => {
    setMobileFiltersOpen(false);
    if (!hideEmbeddedInboxTray && canAssignDirectCosts) {
      setUnassignedModalTab("ignored");
      setUnassignedModalOpen(true);
    } else if (typeof externalIgnoredAction?.onOpen === "function") {
      externalIgnoredAction.onOpen();
    }
  };

  const enableMobileLayout = !isModalOverlay;

  return (
    <div
      className={enableMobileLayout ? "is-portal-dc" : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: "1rem",
        width: "100%",
        fontFamily: "var(--font-pulse-sans)",
      }}
    >
      {!isModalOverlay && pmaHeaderActionsEl ? createPortal(toolbarActionsJsx, pmaHeaderActionsEl) : null}
      {/* Header / Action Bar */}
      {!hideTitleBar && !isModalOverlay && !pmaHeaderActionsEl && (
        <div
          className="portal-action-bar"
          style={{
            display: "flex",
            justifyContent: "space-between",
            alignItems: "center",
            flexWrap: "wrap",
            gap: "1rem",
            padding: "0.25rem 0",
          }}
        >
          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
            <h2
              style={{
                margin: 0,
                fontSize: isContractorsSection ? "1.2rem" : "1.45rem",
                fontWeight: 700,
                color: isContractorsSection ? "#1e293b" : "#0047AB",
              }}
            >
              {sectionTitle}
            </h2>
            {isContractorsSection && (
              <span style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
                Contractor costs allocated to specific jobs
              </span>
            )}
          </div>

          {toolbarActionsJsx}
        </div>
      )}

      {/* Unassigned Direct Costs Modal (Admins & Client Managers only) */}
      {canAssignDirectCosts && !hideEmbeddedInboxTray && (
        <UnassignedItemsModal
          isOpen={unassignedModalOpen}
          domain={isContractorsSection ? "contractors" : "passthrough"}
          items={unassignedTrayItems}
          ignoredItems={data?.ignoredItems || []}
          initialTab={unassignedModalTab}
          jobsById={jobsById}
          allItemsById={allItemsById}
          monthlyContractors={monthlyContractors}
          availableContractorMonths={availableContractorMonths}
          crmTool={data?.crmTool || "None"}
          crmDrives={data?.crmDrives || "NA"}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isLoading={isLoading}
          isSysAdmin={isSysAdmin}
          isReadOnly={isReadOnly}
          learnedMatchingBundle={data?.learnedMatchingBundle || null}
          smartMatchingEnabled={data?.smartMatchingEnabled !== false}
          onClose={() => setUnassignedModalOpen(false)}
          onOpenItemDetails={(it) =>
            setSelectedModalRef({ id: it.id, appIdKey: normalizeDirectCostAppIdKey(it.appId) })
          }
          onMutated={async () => {
            await Promise.all([onRefresh?.(), onRefreshKeyData?.()]);
          }}
        />
      )}

      {/* 4 Actionable Summary KPI Cards */}
      {showKpis && (
      <div
        className="portal-kpi-grid"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
          gap: "12px",
        }}
      >
        {/* Card 1: Costs this month / period */}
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
              {kpis.periodSpend.title}
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              {kpis.periodSpend.subtitle}
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0047AB", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {fmtMoney(kpis.periodSpend.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div
            title={`${kpis.periodSpend.totalCount} ${kpis.periodSpend.totalCount === 1 ? "entry" : "entries"} · ${fmtMoney(kpis.periodSpend.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT`}
            style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}
          >
            {kpis.periodSpend.totalCount} {kpis.periodSpend.totalCount === 1 ? "entry" : "entries"} ·{" "}
            {fmtMoney(kpis.periodSpend.billedNet, currencySymbol, thousandsSeparator, 0)} billed ·{" "}
            {fmtMoney(kpis.periodSpend.placeholderNet, currencySymbol, thousandsSeparator, 0)} placeholder
          </div>
        </div>

        {/* Card 2: Awaiting payment */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setFilterType((prev) => (prev === "awaiting" ? "all" : "awaiting"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "awaiting" ? "#f0f7ff" : "#ffffff",
            border: filterType === "awaiting" ? "1px solid #0047AB" : "1px solid #e2e8f0",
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
              Awaiting payment
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#0369a1", fontWeight: 600, whiteSpace: "nowrap" }}>
              All time
            </span>
          </div>
          <div className="portal-kpi-value" style={{ fontSize: "1.3rem", fontWeight: 800, color: "#0f172a", lineHeight: 1.15, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {fmtMoney(kpis.awaitingPayment.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {kpis.awaitingPayment.count} unpaid {kpis.awaitingPayment.count === 1 ? "bill" : "bills"} ·{" "}
            {fmtMoney(kpis.awaitingPayment.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT
          </div>
        </button>

        {/* Card 3: Overdue */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setFilterType((prev) => (prev === "overdue" ? "all" : "overdue"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "overdue" ? "#fef2f2" : "#ffffff",
            border: filterType === "overdue"
              ? "1px solid #dc2626"
              : kpis.overdue.count > 0
                ? "1px solid #fecaca"
                : "1px solid #e2e8f0",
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
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: kpis.overdue.count > 0 ? "#991b1b" : "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Overdue
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: kpis.overdue.count > 0 ? "#b91c1c" : "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              All time
            </span>
          </div>
          <div
            className="portal-kpi-value"
            style={{
              fontSize: "1.3rem",
              fontWeight: 800,
              color: kpis.overdue.count > 0 ? "#b91c1c" : "#15803d",
              lineHeight: 1.15,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {fmtMoney(kpis.overdue.netAmount, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {kpis.overdue.count === 0
              ? "No overdue bills"
              : `${kpis.overdue.count} overdue · ${fmtMoney(kpis.overdue.grossAmount, currencySymbol, thousandsSeparator, 0)} incl. VAT`}
          </div>
        </button>

        {/* Card 4: Needs attention */}
        <button
          type="button"
          className="portal-kpi-card"
          onClick={() => {
            setFilterType((prev) => (prev === "overdueToReceive" ? "all" : "overdueToReceive"));
            setCurrentPage(1);
          }}
          style={{
            textAlign: "left",
            background: filterType === "overdueToReceive" ? "#fef3c7" : "#ffffff",
            border: filterType === "overdueToReceive"
              ? "1px solid #d97706"
              : kpis.needsAttention.overdueToReceiveCount > 0
                ? "1px solid #fde68a"
                : "1px solid #e2e8f0",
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
            <span style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: kpis.needsAttention.overdueToReceiveCount > 0 ? "#92400e" : "#475569", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
              Needs attention
            </span>
            <span style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", fontWeight: 600, whiteSpace: "nowrap" }}>
              All time
            </span>
          </div>
          <div
            className="portal-kpi-value"
            style={{
              fontSize: "1.3rem",
              fontWeight: 800,
              color: kpis.needsAttention.overdueToReceiveCount > 0 ? "#92400e" : "#0f172a",
              lineHeight: 1.15,
              whiteSpace: "nowrap",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            {fmtMoney(kpis.needsAttention.overdueToReceiveNet, currencySymbol, thousandsSeparator, 0)}
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", fontWeight: 600, color: "#64748b", marginLeft: "6px" }}>
              excl. VAT
            </span>
          </div>
          <div style={{ fontSize: "var(--pma-text-sm, 12px)", color: "#64748b", lineHeight: "16px", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
            {kpis.needsAttention.overdueToReceiveCount > 0
              ? `${kpis.needsAttention.overdueToReceiveCount} overdue to receive`
              : "No overdue placeholders"}
          </div>
        </button>
      </div>
      )}

      {/* Contractors Mode Switcher (own row above Time Period bar) */}
      {switcherSlot && (
        <div
          className="portal-contractors-switcher-row"
          data-inbox-only={!hasModeSwitcher ? "true" : undefined}
          style={{ display: "flex", alignItems: "center", width: "100%" }}
        >
          {switcherSlot}
        </div>
      )}

      {/* Time Period Selector Bar */}
      <div className="portal-dc-top-controls-bar" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", flexWrap: "wrap", gap: "10px" }}>
        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: "10px" }}>
          <div
            className="portal-dc-period-bar"
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: "10px",
              flexWrap: "wrap",
              background: "#ffffff",
              border: "1.5px solid #cbd5e1",
              borderLeft: "4px solid #0047AB",
              borderRadius: "8px",
              padding: "8px 14px",
              boxShadow: "0 1px 3px rgba(15, 23, 42, 0.06)",
            }}
          >
            <svg
              width="17"
              height="17"
              viewBox="0 0 24 24"
              fill="none"
              stroke="#0047AB"
              strokeWidth="2.1"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <rect x="3" y="4" width="18" height="18" rx="2" ry="2" />
              <line x1="16" y1="2" x2="16" y2="6" />
              <line x1="8" y1="2" x2="8" y2="6" />
              <line x1="3" y1="10" x2="21" y2="10" />
            </svg>
            <label
              htmlFor={`portal-dc-period-${viewSlug}`}
              style={{ fontSize: "14.5px", fontWeight: 700, color: "#0f172a" }}
            >
              Time period:
            </label>
            <select
              id={`portal-dc-period-${viewSlug}`}
              value={periodPreset}
              disabled={allDatesActive}
              onChange={(e) => {
                const nextVal = e.target.value;
                if (nextVal === "all") {
                  pendingAllTimeScrollRef.current = true;
                }
                setPeriodPreset(nextVal);
                setCurrentPage(1);
              }}
              style={{
                padding: "6px 12px",
                borderRadius: "6px",
                border: allDatesActive ? "1px solid #cbd5e1" : "1px solid #93c5fd",
                fontSize: "13px",
                fontWeight: 700,
                background: allDatesActive ? "#f1f5f9" : "#f8fbff",
                color: allDatesActive ? "#64748b" : "#0047AB",
                cursor: allDatesActive ? "not-allowed" : "pointer",
              }}
            >
              {PERIOD_OPTIONS.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>

            {!allDatesActive && periodPreset === "custom" && (
              <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                <DateInput
                  value={customFrom}
                  outputFormat="iso"
                  onChange={(e) => {
                    setCustomFrom(e.target.value);
                    setCurrentPage(1);
                  }}
                  aria-label="From date"
                  style={{ padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13.5px)" }}
                />
                <span style={{ fontSize: "var(--pma-text-base, 13.5px)", color: "#64748b", fontWeight: 600 }}>to</span>
                <DateInput
                  value={customTo}
                  outputFormat="iso"
                  onChange={(e) => {
                    setCustomTo(e.target.value);
                    setCurrentPage(1);
                  }}
                  aria-label="To date"
                  style={{ padding: "5px 8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13.5px)" }}
                />
              </div>
            )}

            {allDatesActive && (
              <span
                style={{
                  padding: "4px 9px",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12.5px)",
                  fontWeight: 600,
                  background: "#eff6ff",
                  color: "#1d4ed8",
                  border: "1px solid #bfdbfe",
                }}
              >
                Showing all time
              </span>
            )}
          </div>

          {showPrePulseToggle && (
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 500,
                color: showPrePulse ? "#0047AB" : "#475569",
                cursor: "pointer",
                userSelect: "none",
                padding: "5px 10px",
                borderRadius: "6px",
                background: showPrePulse ? "#eff6ff" : "#ffffff",
                border: `1px solid ${showPrePulse ? "#93c5fd" : "#cbd5e1"}`,
              }}
              title={
                pulseStartYmd
                  ? `Include historical bills dated before ${formatInvoiceDateDdMmmYy(pulseStartYmd)}`
                  : "Include historical bills dated prior to Pulse"
              }
            >
              <input
                type="checkbox"
                checked={showPrePulse}
                onChange={(e) => {
                  setShowPrePulse(e.target.checked);
                  setCurrentPage(1);
                }}
                style={{
                  cursor: "pointer",
                  accentColor: "#0047AB",
                  width: "13px",
                  height: "13px",
                  margin: 0,
                }}
              />
              <span>Show pre-Pulse costs</span>
            </label>
          )}
        </div>
        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px", flexWrap: "wrap", marginLeft: "auto" }}>
          {canAssignDirectCosts && !hideEmbeddedInboxTray && unassignedTrayItems.length > 0 && (
            <UnassignedAssignButton
              domain={isContractorsSection ? "contractors" : "passthrough"}
              count={unassignedTrayItems.length}
              netTotal={unassignedTrayNetTotal}
              currencySymbol={currencySymbol}
              thousandsSeparator={thousandsSeparator}
              onClick={() => {
                setUnassignedModalTab("unassigned");
                setUnassignedModalOpen(true);
              }}
            />
          )}
          {canAssignDirectCosts && !hideEmbeddedInboxTray && unassignedTrayItems.length === 0 && domainIgnoredItems.length > 0 && (
            <button
              type="button"
              onClick={() => {
                setUnassignedModalTab("ignored");
                setUnassignedModalOpen(true);
              }}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: "6px",
                padding: "5px 11px",
                borderRadius: "999px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#475569",
                fontSize: "var(--pma-text-sm, 12px)",
                fontWeight: 600,
                cursor: "pointer",
                whiteSpace: "nowrap",
              }}
            >
              {`Ignored (${domainIgnoredItems.length})`}
            </button>
          )}
          {rightActionsSlot ? (
            rightActionsSlot
          ) : embedded && hideTitleBar && !pmaHeaderActionsEl ? (
            <>
              <button
                type="button"
                onClick={handleDownloadCsv}
                disabled={filteredItems.length === 0}
                title="Download CSV"
                style={{
                  background: "#ffffff",
                  border: "1px solid #cbd5e1",
                  cursor: filteredItems.length === 0 ? "not-allowed" : "pointer",
                  padding: "5px 10px",
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "5px",
                  color: filteredItems.length === 0 ? "#94a3b8" : "#0047AB",
                  borderRadius: "6px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                }}
              >
                <span>Export CSV</span>
              </button>
              <PulseNoteTrigger
                variant="toolbar"
                title={notesDrawerTitle}
                onClick={() => openAllNotes({ entityType: "job_expense" })}
              />
            </>
          ) : null}
        </div>
      </div>

      {/* Filter Bar */}
      <div
        className="portal-filter-container"
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: "10px",
          background: "#ffffff",
          padding: "0.75rem 1rem",
          borderRadius: "8px",
          border: "1px solid #e2e8f0",
        }}
      >
        <div className="portal-filter-pills" style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
          {[
            { id: "all", label: `All (${filterCounts.all})` },
            ...(filterCounts.none > 0 || filterType === "none"
              ? [{ id: "none", label: `Not received (${filterCounts.none})` }]
              : []),
            { id: "received", label: `Received (${filterCounts.received})` },
            { id: "partPaid", label: `Part-paid (${filterCounts.partPaid})` },
            { id: "paid", label: `Paid (${filterCounts.paid})` },
          ].map((tab) => {
            const active = filterType === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => {
                  setFilterType(tab.id);
                  setCurrentPage(1);
                }}
                style={{
                  padding: "3px 10px",
                  borderRadius: "14px",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: "pointer",
                  border: active ? "1px solid #0047AB" : "1px solid #e2e8f0",
                  background: active ? "#0047AB" : "#f8fafc",
                  color: active ? "#ffffff" : "#475569",
                }}
              >
                {tab.label}
              </button>
            );
          })}

          <span className="portal-filter-group-divider" style={{ width: "1px", height: "18px", background: "#e2e8f0", margin: "0 2px" }} />

          <button
            type="button"
            onClick={() => {
              setFilterType((prev) => (prev === "overdue" ? "all" : "overdue"));
              setCurrentPage(1);
            }}
            style={{
              padding: "3px 10px",
              borderRadius: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: "pointer",
              border: filterType === "overdue" ? "1px solid #b91c1c" : "1px solid #fecaca",
              background: filterType === "overdue" ? "#dc2626" : "#fef2f2",
              color: filterType === "overdue" ? "#ffffff" : "#991b1b",
            }}
          >
            Overdue ({filterCounts.overdue})
          </button>

          <button
            type="button"
            onClick={() => {
              setFilterType((prev) => (prev === "overdueToReceive" ? "all" : "overdueToReceive"));
              setCurrentPage(1);
            }}
            style={{
              padding: "3px 10px",
              borderRadius: "14px",
              fontSize: "var(--pma-text-sm, 12px)",
              fontWeight: 700,
              cursor: "pointer",
              border: filterType === "overdueToReceive" ? "1px solid #d97706" : "1px solid #fde68a",
              background: filterType === "overdueToReceive" ? "#d97706" : "#fffbeb",
              color: filterType === "overdueToReceive" ? "#ffffff" : "#92400e",
            }}
          >
            Overdue to receive ({filterCounts.overdueToReceive})
          </button>
        </div>
      </div>

      {/* Main Direct Costs Table Card */}
      <div
        style={{
          background: "#ffffff",
          borderRadius: "8px",
          boxShadow: "0 1px 3px rgba(0, 0, 0, 0.05)",
          border: "1px solid #e2e8f0",
          overflow: "visible",
          width: "100%",
        }}
      >
        {/* Search Bar + Inline Summary */}
        <div
          className="portal-list-search-bar"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            gap: "10px",
            padding: "0.65rem 1rem",
            background: "#ffffff",
            borderBottom: "1px solid #e2e8f0",
            borderRadius: "7px 7px 0 0",
          }}
        >
          <div className="portal-dc-search-input-wrap" style={{ display: "flex", alignItems: "center", gap: "8px", flex: "1 1 280px", minWidth: 0 }}>
            <DeferredSearchInput
              type="text"
              placeholder="Search supplier, description, reference or job..."
              value={searchTerm}
              onChange={(e) => {
                setSearchTerm(e.target.value);
                setCurrentPage(1);
              }}
              showClearButton
              spinnerColor="#0047AB"
              style={{
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                fontSize: "var(--pma-text-input, 13px)",
                width: "100%",
                maxWidth: "360px",
              }}
            />
            {enableMobileLayout && (
              <div className="portal-dc-mobile-bar-btns">
                <button
                  type="button"
                  onClick={() => setMobileFiltersOpen(true)}
                  aria-label="Open filters and sort"
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: "5px",
                    height: "34px",
                    padding: "0 10px",
                    borderRadius: "6px",
                    border: activeMobileFilterCount > 0 ? "1px solid #0047AB" : "1px solid #cbd5e1",
                    background: activeMobileFilterCount > 0 ? "#eff6ff" : "#ffffff",
                    color: activeMobileFilterCount > 0 ? "#0047AB" : "#334155",
                    fontSize: "var(--pma-text-sm, 12.5px)",
                    fontWeight: 600,
                    whiteSpace: "nowrap",
                    cursor: "pointer",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <line x1="4" y1="6" x2="20" y2="6" />
                    <line x1="7" y1="12" x2="17" y2="12" />
                    <line x1="10" y1="18" x2="14" y2="18" />
                  </svg>
                  <span>Filters</span>
                  {activeMobileFilterCount > 0 && (
                    <span
                      style={{
                        minWidth: "17px",
                        height: "17px",
                        padding: "0 5px",
                        borderRadius: "999px",
                        background: "#0047AB",
                        color: "#ffffff",
                        fontSize: "var(--pma-text-2xs, 10.5px)",
                        fontWeight: 700,
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                      }}
                    >
                      {activeMobileFilterCount}
                    </span>
                  )}
                </button>
                {mobileUnassignedCount > 0 && (
                  <button
                    type="button"
                    onClick={handleOpenMobileUnassigned}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "999px",
                      border: "1px solid #fdba74",
                      background: "#fff7ed",
                      color: "#c2410c",
                      fontSize: "var(--pma-text-sm, 12px)",
                      fontWeight: 700,
                      whiteSpace: "nowrap",
                      cursor: "pointer",
                    }}
                  >
                    {`Unassigned (${mobileUnassignedCount})`}
                  </button>
                )}
                {onMobileAddAction && typeof onMobileAddAction.onClick === "function" && (
                  <button
                    type="button"
                    onClick={onMobileAddAction.onClick}
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: "4px",
                      height: "34px",
                      padding: "0 10px",
                      borderRadius: "6px",
                      border: "none",
                      background: "#0047AB",
                      color: "#ffffff",
                      fontSize: "var(--pma-text-sm, 12.5px)",
                      fontWeight: 700,
                      whiteSpace: "nowrap",
                      cursor: "pointer",
                    }}
                  >
                    {onMobileAddAction.label || "+ Add"}
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="portal-mobile-sort-row">
            <label
              htmlFor={`portal-dc-mobile-sort-${viewSlug}`}
              style={{ fontSize: "var(--pma-text-sm, 12px)", fontWeight: 700, color: "#475569", whiteSpace: "nowrap" }}
            >
              Sort by
            </label>
            <select
              id={`portal-dc-mobile-sort-${viewSlug}`}
              value={sortBy}
              onChange={(e) => {
                setSortBy(e.target.value);
                setCurrentPage(1);
              }}
              style={{
                flex: 1,
                minWidth: 0,
                padding: "6px 10px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#f8fafc",
                color: "#0f172a",
                fontSize: "var(--pma-text-sm, 12.5px)",
                fontWeight: 600,
                fontFamily: "inherit",
              }}
            >
              <option value="recDateAsc">Received date (oldest first)</option>
              <option value="recDateDesc">Received date (newest first)</option>
              <option value="amountDesc">Amount (highest first)</option>
              <option value="amountAsc">Amount (lowest first)</option>
              <option value="vendorAsc">Supplier (A–Z)</option>
              <option value="vendorDesc">Supplier (Z–A)</option>
              <option value="jobNameAsc">Job name (A–Z)</option>
              <option value="statusAsc">Status</option>
              <option value="daysToPayDesc">Days to pay (highest first)</option>
              <option value="paymentDateAsc">Payment date (oldest first)</option>
              <option value="paymentDateDesc">Payment date (newest first)</option>
            </select>
          </div>

          <div className="portal-dc-inline-summary" style={{ display: "flex", alignItems: "center", gap: "10px", flexWrap: "wrap", fontSize: "var(--pma-text-sm, 12.5px)", color: "#475569" }}>
            <span>
              <strong>{filteredSummary.count}</strong> {filteredSummary.count === 1 ? "cost" : "costs"}
              {" · "}
              <strong style={{ color: "#0047AB" }}>
                {fmtMoney(filteredSummary.totalNet, currencySymbol, thousandsSeparator)}
              </strong>{" "}
              excl. VAT
              {" "}
              <span style={{ color: "#64748b" }}>
                ({fmtMoney(filteredSummary.totalGross, currencySymbol, thousandsSeparator)} incl. VAT)
              </span>
            </span>
            {filteredSummary.avgDaysToPay !== null && (
              <span
                style={{
                  padding: "2px 8px",
                  borderRadius: "10px",
                  fontSize: "var(--pma-text-xs, 11.5px)",
                  fontWeight: 600,
                  background: "#f0fdf4",
                  color: "#166534",
                  border: "1px solid #bbf7d0",
                }}
              >
                Avg {filteredSummary.avgDaysToPay} days to pay
              </span>
            )}
            {hasCash && (
              <ApPaymentRunSchedulePill
                clientId={clientId || ""}
                clientName={clientName || ""}
                apPaymentRunConfig={data?.apPaymentRunConfig}
                canEdit={canAssignDirectCosts}
                onMutated={onRefresh}
              />
            )}
          </div>
        </div>

        {/* Table */}
        <div
          ref={tableScrollRef}
          className="portal-direct-costs-table-scroll pulse-outside-table-scroll is-scroll-enabled"
          style={{
            overflowX: "auto",
            overflowY: "auto",
            maxHeight: tableMaxHeightStyle,
            width: outsideScrollbarWidth > 0 ? `calc(100% + ${outsideScrollbarWidth}px)` : "100%",
            marginRight: outsideScrollbarWidth > 0 ? `-${outsideScrollbarWidth}px` : undefined,
            background: "transparent",
            borderBottomLeftRadius: totalPages > 1 ? 0 : "7px",
            borderBottomRightRadius: 0,
            WebkitOverflowScrolling: "touch",
          }}
        >
          <table
            className="portal-data-table portal-desktop-table"
            style={{
              width: "100%",
              minWidth: "1060px",
              borderCollapse: "separate",
              borderSpacing: 0,
              background: "#ffffff",
              fontSize: "var(--pma-text-base, 13.5px)",
              tableLayout: "fixed",
            }}
          >
            <thead style={{ background: "#0047AB" }}>
              <tr style={{ background: "#0047AB", color: "#ffffff" }}>
                {[
                  { base: "vendor", label: "Supplier", width: "16%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "description", label: "Description / reference", width: "19%", align: "left", defaultDir: "asc", pad: "10px 10px", wrapHeader: true },
                  { base: "jobName", label: "Job name", width: "22%", align: "left", defaultDir: "asc", pad: "10px 10px" },
                  { base: "amount", label: "Amount", width: "12%", align: "right", defaultDir: "desc", pad: "10px 10px" },
                  { base: "status", label: "Status", width: "10%", align: "left", defaultDir: "asc", pad: "10px 8px" },
                  { base: "recDate", label: "Received date", width: "7.5%", align: "center", defaultDir: "asc", pad: "10px 6px", wrapHeader: true },
                  { base: "daysToPay", label: "Days to pay", width: "6%", align: "center", defaultDir: "asc", pad: "10px 6px", wrapHeader: true },
                  { base: "paymentDate", label: "Payment date", width: "7.5%", align: "center", defaultDir: "asc", pad: "10px 6px", wrapHeader: true },
                ].map((col) => {
                  const isAsc = sortBy === `${col.base}Asc`;
                  const isDesc = sortBy === `${col.base}Desc`;
                  const isActive = isAsc || isDesc;
                  const indicator = isAsc ? "▲" : isDesc ? "▼" : "⇅";
                  return (
                    <th
                      key={col.base}
                      onClick={() => toggleSort(col.base, col.defaultDir)}
                      aria-sort={isAsc ? "ascending" : isDesc ? "descending" : "none"}
                      title={`Sort by ${col.label.toLowerCase()}`}
                      style={{
                        padding: col.pad,
                        textAlign: col.align,
                        fontWeight: 700,
                        width: col.width,
                        fontSize: "var(--pma-text-sm, 12.8px)",
                        background: "#0047AB",
                        position: "sticky",
                        top: 0,
                        zIndex: 4,
                        whiteSpace: col.wrapHeader ? "normal" : "nowrap",
                        lineHeight: col.wrapHeader ? "1.15" : undefined,
                        cursor: "pointer",
                        userSelect: "none",
                      }}
                    >
                      <span
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: col.align === "right" ? "flex-end" : col.align === "center" ? "center" : "flex-start",
                          gap: "4px",
                        }}
                      >
                        <span>{col.label}</span>
                        <span style={{ fontSize: "var(--pma-text-2xs, 10px)", opacity: isActive ? 1 : 0.45 }}>{indicator}</span>
                      </span>
                    </th>
                  );
                })}
              </tr>
            </thead>

            <tbody>
              {paginatedItems.length === 0 ? (
                <tr>
                  <td colSpan={8} style={{ padding: "3rem", textAlign: "center", color: "#64748b", fontSize: "14px" }}>
                    <div>
                      No {isContractorsSection ? "job-based contractor costs" : "pass-through costs"} match your search or filter criteria.
                    </div>
                    {!allDatesActive && periodPreset !== "all" && (
                      <div style={{ marginTop: "8px" }}>
                        <button
                          type="button"
                          onClick={() => {
                            pendingAllTimeScrollRef.current = true;
                            setPeriodPreset("all");
                            setFilterType("all");
                            setSearchTerm("");
                            setCurrentPage(1);
                          }}
                          style={{
                            padding: "5px 12px",
                            borderRadius: "6px",
                            border: "1px solid #cbd5e1",
                            background: "#f8fafc",
                            color: "#0047AB",
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: 600,
                            cursor: "pointer",
                          }}
                        >
                          Show all time ({windowBounds.label} active)
                        </button>
                      </div>
                    )}
                  </td>
                </tr>
              ) : (
                paginatedItems.map((it, idx) => {
                  const statusPill = getStatusPill(it.status === "None" ? "" : it.status);
                  const nativeSym = getCurrencySymbolFromCode(it.currencyCode, currencySymbol);
                  const primaryAttJob = it.attachedJobs?.[0] || null;
                  const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
                  const primarySlotIndex = primaryAttJob?.slots?.[0]?.slotIndex ?? 0;
                  const noteKey = primaryRawJob
                    ? buildJobExpenseNoteKey(
                      primaryRawJob,
                      { appId: it.appId || primaryAttJob?.slots?.[0]?.appId || "" },
                      primarySlotIndex + 1
                    )
                    : `job_expense:id:${normalizeDirectCostAppIdKey(it.appId || it.id)}`;
                  const noteSum = getEntitySummary(noteKey);
                  const hasActiveRowNotes = Boolean(
                    (noteSum?.count || 0) > 0 ||
                    (noteSum?.openNotifyCount || 0) > 0 ||
                    (noteSum?.unreadReplyCount || 0) > 0
                  );

                  return (
                    <tr
                      key={it.id}
                      data-month-start-anchor={isContinuousAllTime && idx === monthStartAnchorIdx ? "true" : undefined}
                      className="pulse-note-row"
                      onClick={() => setSelectedModalRef({ id: it.id, appIdKey: it.appIdKey })}
                      style={{
                        borderBottom: "1px solid #f1f5f9",
                        cursor: "pointer",
                        background: idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.backgroundColor = "rgba(0, 71, 171, 0.04)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.backgroundColor = idx % 2 === 0 ? "#ffffff" : "#fbfcfe";
                      }}
                    >
                      {/* 1. Supplier */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word" }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "4px" }}>
                          {it.isPlaceholder ? (
                            <span
                              style={{
                                display: "inline-flex",
                                alignItems: "center",
                                padding: "2px 8px",
                                borderRadius: "12px",
                                fontSize: "var(--pma-text-xs, 11px)",
                                fontWeight: 600,
                                background: "#f5f3ff",
                                color: "#6b21a8",
                                border: "1px solid #ddd6fe",
                                lineHeight: 1.3,
                                whiteSpace: "nowrap",
                              }}
                            >
                              Placeholder
                            </span>
                          ) : (
                            <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13px)", lineHeight: 1.35 }}>
                              {it.supplier || "—"}
                            </span>
                          )}
                          {it.isCreditNote && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 700,
                                background: "#f3e8ff",
                                color: "#7e22ce",
                                border: "1px solid #e9d5ff",
                              }}
                            >
                              Credit note
                            </span>
                          )}
                          {(() => {
                            const nonBillInfo = !it.isPlaceholder && !it.isCreditNote
                              ? getExpenseSourceTypeInfo(it.sourceType, data?.accountingTool)
                              : null;
                            if (!nonBillInfo?.isNonBill) return null;
                            return (
                              <span
                                title={nonBillInfo.whereToFindHint}
                                style={{
                                  padding: "1px 6px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-2xs, 10px)",
                                  fontWeight: 700,
                                  background: "#fef3c7",
                                  color: "#92400e",
                                  border: "1px solid #fcd34d",
                                  whiteSpace: "nowrap",
                                }}
                              >
                                {nonBillInfo.badgeLabel}
                              </span>
                            );
                          })()}
                          {it.isMultiJobSplit && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "10px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 700,
                                background: "#eff6ff",
                                color: "#1d4ed8",
                                border: "1px solid #bfdbfe",
                              }}
                            >
                              Split ({it.attachedJobs.length} jobs)
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 2. Description / reference */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", wordBreak: "normal", overflowWrap: "break-word" }}>
                        {it.displayDescription ? (
                          <div style={{ display: "flex", flexDirection: "column", gap: "2px" }}>
                            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#334155", fontWeight: 500, lineHeight: 1.35 }}>
                              {it.displayDescription}
                            </div>
                            {it.secondaryDescription && (
                              <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", lineHeight: 1.3 }}>
                                {it.secondaryDescription}
                              </div>
                            )}
                          </div>
                        ) : (
                          <span style={{ color: "#94a3b8", fontSize: "var(--pma-text-sm, 12.5px)" }}>—</span>
                        )}
                      </td>

                      {/* 3. Job name */}
                      <td style={{ padding: "10px 10px", verticalAlign: "middle", position: "relative", wordBreak: "normal", overflowWrap: "break-word" }}>
                        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: "6px", width: "100%" }}>
                          {it.isUnassigned ? (
                            <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap" }}>
                              <span
                                style={{
                                  padding: "2px 8px",
                                  borderRadius: "10px",
                                  fontSize: "var(--pma-text-xs, 11px)",
                                  fontWeight: 700,
                                  background: it.isPrePulse ? "#f1f5f9" : "#fff7ed",
                                  color: it.isPrePulse ? "#475569" : "#c2410c",
                                  border: it.isPrePulse ? "1px solid #cbd5e1" : "1px solid #fed7aa",
                                }}
                                title={
                                  it.isPrePulse
                                    ? "Dated before Pulse started (historical accounting record)"
                                    : undefined
                                }
                              >
                                {it.isPrePulse ? "Pre-Pulse" : "Unassigned"}
                              </span>
                              {canAssignDirectCosts && !it.isPrePulse && (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setAssignModalState({ items: [it], initialTargetJob: null });
                                  }}
                                  style={{
                                    padding: "2px 8px",
                                    borderRadius: "6px",
                                    border: "1px solid #93c5fd",
                                    background: "#eff6ff",
                                    color: "#0047AB",
                                    fontSize: "var(--pma-text-xs, 11px)",
                                    fontWeight: 700,
                                    cursor: "pointer",
                                  }}
                                >
                                  Assign to job
                                </button>
                              )}
                            </div>
                          ) : (
                            <div style={{ display: "flex", flexDirection: "column", gap: "6px", flex: "1 1 auto", minWidth: 0, width: "100%" }}>
                              {it.attachedJobs.map((aj) => {
                                const jobDateLabel =
                                  aj.dateRangeLabel ||
                                  formatJobDateRangeLabel({
                                    startDate: aj.startDate,
                                    endDate: aj.endDate,
                                    noEndDate: aj.noEndDate,
                                  });
                                return (
                                  <div
                                    key={aj.jobId}
                                    style={{
                                      display: "flex",
                                      flexDirection: "column",
                                      alignItems: "flex-start",
                                      gap: "3px",
                                      width: "100%",
                                    }}
                                  >
                                    <div
                                      style={{
                                        width: "100%",
                                        fontSize: "var(--pma-text-base, 13px)",
                                        fontWeight: 600,
                                        color: "#1e293b",
                                        lineHeight: 1.35,
                                        wordBreak: "normal",
                                        overflowWrap: "break-word",
                                        whiteSpace: "normal",
                                      }}
                                    >
                                      {formatClientNameDisplay(aj.client)} · {aj.displayJobName || aj.jobName}
                                    </div>
                                    {(jobDateLabel || aj.type === "Pipeline") && (
                                      <div style={{ display: "flex", alignItems: "center", gap: "5px", flexWrap: "wrap" }}>
                                        {jobDateLabel && (
                                          <span
                                            style={{
                                              padding: "1px 7px",
                                              borderRadius: "8px",
                                              fontSize: "var(--pma-text-2xs, 10.5px)",
                                              fontWeight: 600,
                                              background: "#f1f5f9",
                                              color: "#475569",
                                              border: "1px solid #e2e8f0",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            <PushedDateText
                                              isPushed={Boolean(aj.isDatePushed)}
                                              iconSize={10}
                                              tooltip={
                                                aj.rawDateRangeLabel
                                                  ? `Pushed forward from ${aj.rawDateRangeLabel} based on pipeline past-date settings`
                                                  : "Pushed forward based on pipeline past-date settings"
                                              }
                                            >
                                              {jobDateLabel}
                                            </PushedDateText>
                                          </span>
                                        )}
                                        {aj.type === "Pipeline" && (
                                          <span
                                            style={{
                                              padding: "1px 6px",
                                              borderRadius: "8px",
                                              fontSize: "var(--pma-text-2xs, 10px)",
                                              fontWeight: 700,
                                              background: "#e0f2fe",
                                              color: "#0369a1",
                                              whiteSpace: "nowrap",
                                            }}
                                          >
                                            Pipeline
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </div>
                                );
                              })}
                            </div>
                          )}

                          <PulseNoteTrigger
                            variant="row"
                            count={noteSum?.count || 0}
                            openNotifyCount={noteSum?.openNotifyCount || 0}
                            unreadReplyCount={noteSum?.unreadReplyCount || 0}
                            latestSnippet={noteSum?.latestSnippet || ""}
                            style={
                              hasActiveRowNotes
                                ? {}
                                : {
                                  position: "absolute",
                                  right: "8px",
                                  top: "50%",
                                  transform: "translateY(-50%)",
                                  zIndex: 2,
                                }
                            }
                            onClick={() =>
                              openNotes({
                                scopeType: "entity",
                                entityType: "job_expense",
                                entityKey: noteKey,
                                ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                                entityLabel: primaryRawJob
                                  ? buildJobExpenseNoteLabel(
                                    primaryRawJob,
                                    { desc: it.displayDescription || it.supplier, amount: it.netAmount, recDate: it.recDate },
                                    primarySlotIndex + 1,
                                    currencySymbol
                                  )
                                  : `${it.supplier || clientName} — ${it.displayDescription || "Direct cost"}`,
                                drawerTitle: isContractorsSection ? "Contractor cost notes" : "Pass-through cost notes",
                                contextMeta: {
                                  subView: viewSlug,
                                  appId: it.appId || "",
                                  amount: normalizeAmountFingerprint(it.netAmount),
                                  recDate: normalizeDateFingerprint(it.recDate),
                                },
                              })
                            }
                          />
                        </div>
                      </td>

                      {/* 4. Amount */}
                      <td style={{ padding: "10px 10px", textAlign: "right", verticalAlign: "middle" }}>
                        <div style={{ fontWeight: 700, color: it.isCreditNote ? "#7e22ce" : "#0047AB", fontSize: "var(--pma-text-base, 13.5px)" }}>
                          {fmtMoney(it.netAmount, currencySymbol, thousandsSeparator)}
                        </div>
                        <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: "#64748b", marginTop: "2px" }}>
                          {fmtMoney(it.grossAmount, currencySymbol, thousandsSeparator)} incl. VAT
                        </div>
                        {it.status === "Part-paid" && it.balanceNetAmount > 0.01 && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 600, color: "#b45309", marginTop: "1px" }}>
                            {fmtMoney(it.balanceNetAmount, currencySymbol, thousandsSeparator)} due
                          </div>
                        )}
                        {it.isForeignCurrency && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10.5px)", color: "#4338ca", marginTop: "1px" }}>
                            {fmtMoney(it.nativeNetAmount, nativeSym, thousandsSeparator)} {it.currencyCode}
                          </div>
                        )}
                      </td>

                      {/* 5. Status */}
                      <td style={{ padding: "10px 8px", verticalAlign: "middle" }}>
                        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: "3px" }}>
                          <span
                            style={{
                              ...statusPill,
                              padding: "2px 8px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-xs, 11.5px)",
                              fontWeight: 700,
                              whiteSpace: "nowrap",
                            }}
                          >
                            {it.status === "None" ? "Not received" : it.status}
                          </span>
                          {it.isOverdue && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 700,
                                background: "#fee2e2",
                                color: "#991b1b",
                                border: "1px solid #fecaca",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {it.overdueDays}d overdue
                            </span>
                          )}
                          {it.isOverdueToReceive && (
                            <span
                              style={{
                                padding: "1px 6px",
                                borderRadius: "8px",
                                fontSize: "var(--pma-text-2xs, 10px)",
                                fontWeight: 700,
                                background: "#fffbeb",
                                color: "#92400e",
                                border: "1px solid #fde68a",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {it.overdueToReceiveDays}d to receive
                            </span>
                          )}
                        </div>
                      </td>

                      {/* 6. Received date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", whiteSpace: "nowrap" }}>
                        <div>{formatInvoiceDateDdMmmYy(it.recDate)}</div>
                        {it.recDate && it.status === "None" && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: "#94a3b8" }}>Expected</div>
                        )}
                      </td>

                      {/* 7. Days to pay */}
                      <td style={{ padding: "10px 6px", textAlign: "center", color: "#475569", fontSize: "var(--pma-text-sm, 12.5px)", whiteSpace: "nowrap" }}>
                        {it.recDate ? `${it.daysToPay}d` : "—"}
                      </td>

                      {/* 8. Payment date */}
                      <td style={{ padding: "10px 6px", textAlign: "center", whiteSpace: "nowrap" }}>
                        <div
                          style={{
                            fontSize: "var(--pma-text-sm, 12.5px)",
                            fontWeight: it.paymentDateKind === "actual" || it.isOverdue ? 700 : 500,
                            color: it.paymentDateKind === "actual" ? "#15803d" : it.isOverdue ? "#b91c1c" : "#475569",
                          }}
                        >
                          {formatInvoiceDateDdMmmYy(it.paymentDate)}
                        </div>
                        {it.paymentDate && it.paymentDateKind === "due" && (
                          <div style={{ fontSize: "var(--pma-text-2xs, 10px)", color: it.hasLapsedOverride || it.isOverdue ? "#b91c1c" : it.hasActiveOverride ? "#1d4ed8" : "#94a3b8" }}>
                            {formatExpensePaymentDateSourceShortLabel(it.paymentDateSource) || "Expected"}
                          </div>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>

          {/* Dedicated Mobile Card View (<= 768px) */}
          <div className="portal-mobile-card-list">
            {paginatedItems.length === 0 ? (
              <div style={{ padding: "2.25rem 1rem", textAlign: "center", color: "#64748b", fontSize: "var(--pma-text-base, 13.5px)" }}>
                <div>
                  No {isContractorsSection ? "job-based contractor costs" : "pass-through costs"} match your search or filter criteria.
                </div>
                {!allDatesActive && periodPreset !== "all" && (
                  <div style={{ marginTop: "8px" }}>
                    <button
                      type="button"
                      onClick={() => {
                        pendingAllTimeScrollRef.current = true;
                        setPeriodPreset("all");
                        setFilterType("all");
                        setSearchTerm("");
                        setCurrentPage(1);
                      }}
                      style={{
                        padding: "6px 12px",
                        borderRadius: "6px",
                        border: "1px solid #cbd5e1",
                        background: "#f8fafc",
                        color: "#0047AB",
                        fontSize: "var(--pma-text-sm, 12.5px)",
                        fontWeight: 600,
                        cursor: "pointer",
                      }}
                    >
                      Show all time ({windowBounds.label} active)
                    </button>
                  </div>
                )}
              </div>
            ) : (
              paginatedItems.map((it, idx) => {
                const statusPill = getStatusPill(it.status === "None" ? "" : it.status);
                const nativeSym = getCurrencySymbolFromCode(it.currencyCode, currencySymbol);
                const primaryAttJob = it.attachedJobs?.[0] || null;
                const primaryRawJob = primaryAttJob ? jobsById?.[primaryAttJob.jobId] : null;
                const primarySlotIndex = primaryAttJob?.slots?.[0]?.slotIndex ?? 0;
                const noteKey = primaryRawJob
                  ? buildJobExpenseNoteKey(
                      primaryRawJob,
                      { appId: it.appId || primaryAttJob?.slots?.[0]?.appId || "" },
                      primarySlotIndex + 1
                    )
                  : `job_expense:id:${normalizeDirectCostAppIdKey(it.appId || it.id)}`;
                const noteSum = getEntitySummary(noteKey);
                const nonBillInfo = !it.isPlaceholder && !it.isCreditNote
                  ? getExpenseSourceTypeInfo(it.sourceType, data?.accountingTool)
                  : null;
                const hasActiveMobileNotes = Boolean(
                  (noteSum?.count || 0) > 0 ||
                  (noteSum?.openNotifyCount || 0) > 0 ||
                  (noteSum?.unreadReplyCount || 0) > 0
                );

                return (
                  <div
                    key={`m-${it.id}`}
                    data-month-start-anchor={isContinuousAllTime && idx === monthStartAnchorIdx ? "true" : undefined}
                    onClick={() => setSelectedModalRef({ id: it.id, appIdKey: it.appIdKey })}
                    style={{
                      padding: "10px 12px",
                      borderBottom: idx === paginatedItems.length - 1 ? "none" : "1px solid #e2e8f0",
                      background: idx % 2 === 0 ? "#ffffff" : "#fbfcfe",
                      display: "flex",
                      flexDirection: "column",
                      gap: "4px",
                      cursor: "pointer",
                    }}
                  >
                    {/* Row 1: Supplier | Net amount */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "10px" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "5px", minWidth: 0, overflow: "hidden" }}>
                        {it.isPlaceholder ? (
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              padding: "1px 6px",
                              borderRadius: "10px",
                              fontSize: "var(--pma-text-2xs, 10.5px)",
                              fontWeight: 600,
                              background: "#f5f3ff",
                              color: "#6b21a8",
                              border: "1px solid #ddd6fe",
                              flexShrink: 0,
                            }}
                          >
                            Placeholder
                          </span>
                        ) : (
                          <span style={{ fontWeight: 700, color: "#0f172a", fontSize: "var(--pma-text-base, 13.5px)", lineHeight: 1.25, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                            {it.supplier || "—"}
                          </span>
                        )}
                        {it.isCreditNote && (
                          <span style={{ padding: "0 5px", borderRadius: "8px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: "#f3e8ff", color: "#7e22ce", flexShrink: 0 }}>
                            Credit note
                          </span>
                        )}
                        {nonBillInfo?.isNonBill && (
                          <span style={{ padding: "0 5px", borderRadius: "8px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: "#fef3c7", color: "#92400e", flexShrink: 0 }}>
                            {nonBillInfo.badgeLabel}
                          </span>
                        )}
                        {it.isMultiJobSplit && (
                          <span style={{ padding: "0 5px", borderRadius: "8px", fontSize: "var(--pma-text-2xs, 10px)", fontWeight: 700, background: "#eff6ff", color: "#1d4ed8", flexShrink: 0 }}>
                            Split ({it.attachedJobs.length})
                          </span>
                        )}
                      </div>
                      <div style={{ fontWeight: 700, color: it.isCreditNote ? "#7e22ce" : "#0047AB", fontSize: "var(--pma-text-md, 14px)", fontVariantNumeric: "tabular-nums", flexShrink: 0 }}>
                        {fmtMoney(it.netAmount, currencySymbol, thousandsSeparator)}
                      </div>
                    </div>

                    {/* Row 2: Description / Job | Incl. VAT or balance */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "baseline", gap: "8px", fontSize: "var(--pma-text-sm, 12px)" }}>
                      <div style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "#475569" }}>
                        {!it.isUnassigned && primaryAttJob ? (
                          <span>
                            {formatClientNameDisplay(primaryAttJob.client)} · 
                            {primaryAttJob.displayJobName || primaryAttJob.jobName}
                          </span>
                        ) : (
                          <span>{it.displayDescription || "—"}</span>
                        )}
                        {!it.isUnassigned && primaryAttJob && it.displayDescription && (
                          <span style={{ color: "#64748b" }}> · {it.displayDescription}</span>
                        )}
                      </div>
                      <div style={{ fontSize: "var(--pma-text-xs, 11px)", color: it.status === "Part-paid" && it.balanceNetAmount > 0.01 ? "#b45309" : "#64748b", fontWeight: it.status === "Part-paid" && it.balanceNetAmount > 0.01 ? 600 : 400, whiteSpace: "nowrap", flexShrink: 0 }}>
                        {it.status === "Part-paid" && it.balanceNetAmount > 0.01
                          ? `${fmtMoney(it.balanceNetAmount, currencySymbol, thousandsSeparator)} due`
                          : it.isForeignCurrency
                            ? `${fmtMoney(it.nativeNetAmount, nativeSym, thousandsSeparator)} ${it.currencyCode}`
                            : `${fmtMoney(it.grossAmount, currencySymbol, thousandsSeparator)} incl. VAT`}
                      </div>
                    </div>

                    {it.isUnassigned && (
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", paddingTop: "1px" }}>
                        <span
                          style={{
                            display: "inline-block",
                            padding: "1px 7px",
                            borderRadius: "10px",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 700,
                            background: it.isPrePulse ? "#f1f5f9" : "#fff7ed",
                            color: it.isPrePulse ? "#475569" : "#c2410c",
                            border: it.isPrePulse ? "1px solid #cbd5e1" : "1px solid #fed7aa",
                          }}
                        >
                          {it.isPrePulse ? "Pre-Pulse" : "Unassigned"}
                        </span>
                        {canAssignDirectCosts && !it.isPrePulse && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              setAssignModalState({ items: [it], initialTargetJob: null });
                            }}
                            style={{
                              padding: "1px 8px",
                              borderRadius: "6px",
                              border: "1px solid #93c5fd",
                              background: "#eff6ff",
                              color: "#0047AB",
                              fontSize: "var(--pma-text-xs, 11px)",
                              fontWeight: 700,
                              cursor: "pointer",
                            }}
                          >
                            Assign to job
                          </button>
                        )}
                      </div>
                    )}

                    {/* Row 3: Status + dates + active note trigger */}
                    <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: "8px", paddingTop: "3px", fontSize: "var(--pma-text-xs, 11.5px)", color: "#64748b" }}>
                      <div style={{ display: "flex", alignItems: "center", gap: "6px", flexWrap: "wrap", minWidth: 0 }}>
                        <span
                          style={{
                            ...statusPill,
                            padding: "1px 7px",
                            borderRadius: "10px",
                            fontSize: "var(--pma-text-2xs, 10.5px)",
                            fontWeight: 700,
                            whiteSpace: "nowrap",
                          }}
                        >
                          {it.status === "None" ? "Not received" : it.status}
                        </span>
                        {it.isOverdue && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#b91c1c", whiteSpace: "nowrap" }}>
                            {it.overdueDays}d overdue
                          </span>
                        )}
                        {it.isOverdueToReceive && (
                          <span style={{ fontSize: "var(--pma-text-2xs, 10.5px)", fontWeight: 700, color: "#b45309", whiteSpace: "nowrap" }}>
                            {it.overdueToReceiveDays}d to receive
                          </span>
                        )}
                        <span>Rec {formatInvoiceDateDdMmmYy(it.recDate)}</span>
                        <span>·</span>
                        <span
                          style={{
                            fontWeight: it.paymentDateKind === "actual" || it.isOverdue ? 600 : 400,
                            color: it.paymentDateKind === "actual" ? "#15803d" : it.isOverdue ? "#b91c1c" : "#64748b",
                          }}
                        >
                          Pay {formatInvoiceDateDdMmmYy(it.paymentDate)}
                        </span>
                      </div>

                      <span className={hasActiveMobileNotes ? undefined : "dc-mobile-note-empty"}>
                        <PulseNoteTrigger
                          variant="inline"
                          label=""
                          count={noteSum?.count || 0}
                          openNotifyCount={noteSum?.openNotifyCount || 0}
                          unreadReplyCount={noteSum?.unreadReplyCount || 0}
                          latestSnippet={noteSum?.latestSnippet || ""}
                          onClick={() =>
                            openNotes({
                              scopeType: "entity",
                              entityType: "job_expense",
                              entityKey: noteKey,
                              ...(primaryRawJob ? { parentEntityKey: buildJobNoteKey(primaryRawJob) } : {}),
                              entityLabel: primaryRawJob
                                ? buildJobExpenseNoteLabel(
                                    primaryRawJob,
                                    { desc: it.displayDescription || it.supplier, amount: it.netAmount, recDate: it.recDate },
                                    primarySlotIndex + 1,
                                    currencySymbol
                                  )
                                : `${it.supplier || clientName} — ${it.displayDescription || "Direct cost"}`,
                              drawerTitle: isContractorsSection ? "Contractor cost notes" : "Pass-through cost notes",
                              contextMeta: {
                                subView: viewSlug,
                                appId: it.appId || "",
                                amount: normalizeAmountFingerprint(it.netAmount),
                                recDate: normalizeDateFingerprint(it.recDate),
                              },
                            })
                          }
                        />
                      </span>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* Pagination */}
        {totalPages > 1 && (
          <div
            style={{
              display: "flex",
              justifyContent: "space-between",
              alignItems: "center",
              padding: "0.75rem 1rem",
              borderTop: "1px solid #e2e8f0",
              background: "#f8fafc",
              borderRadius: "0 0 7px 7px",
              flexWrap: "wrap",
              gap: "8px",
            }}
          >
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", color: "#64748b" }}>
              Page <strong>{safePage}</strong> of <strong>{totalPages}</strong> ({filteredItems.length} total)
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: "6px" }}>
              <button
                type="button"
                disabled={safePage <= 1}
                onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: safePage <= 1 ? "#f1f5f9" : "#ffffff",
                  color: safePage <= 1 ? "#94a3b8" : "#0f172a",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: safePage <= 1 ? "not-allowed" : "pointer",
                }}
              >
                Previous
              </button>
              <button
                type="button"
                disabled={safePage >= totalPages}
                onClick={() => setCurrentPage((p) => Math.min(totalPages, p + 1))}
                style={{
                  padding: "4px 10px",
                  borderRadius: "6px",
                  border: "1px solid #cbd5e1",
                  background: safePage >= totalPages ? "#f1f5f9" : "#ffffff",
                  color: safePage >= totalPages ? "#94a3b8" : "#0f172a",
                  fontSize: "var(--pma-text-sm, 12px)",
                  fontWeight: 600,
                  cursor: safePage >= totalPages ? "not-allowed" : "pointer",
                }}
              >
                Next
              </button>
            </div>
          </div>
        )}
      </div>

      {/* Click-through Detail Modal */}
      {selectedItem && (
        <PortalDirectCostDetailModal
          isOpen={Boolean(selectedItem)}
          item={selectedItem}
          allItemsById={allItemsById}
          jobsById={jobsById}
          monthlyContractors={monthlyContractors}
          availableContractorMonths={availableContractorMonths}
          directCostsMode={effectiveMode}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          hasAccountingIntegration={hasAccountingIntegration}
          isReadOnly={isReadOnly}
          isAdmin={isAdmin}
          canAssign={canAssignDirectCosts}
          isSysAdmin={isSysAdmin}
          hasCash={hasCash}
          onClose={() => setSelectedModalRef(null)}
          onSelectItem={(sib) => setSelectedModalRef({ id: sib.id, appIdKey: sib.appIdKey })}
          viewInJobsLabel={viewInJobsLabel}
          onViewInJobs={
            onNavigateToJob
              ? (attJob) => {
                setSelectedModalRef(null);
                onNavigateToJob(attJob.displayJobName || attJob.jobName || attJob.client || "", attJob);
              }
              : undefined
          }
          onMutated={async (opts) => {
            await onRefresh?.();
            if (opts?.alsoRefreshKeyData) {
              await onRefreshKeyData?.();
            }
          }}
        />
      )}

      {canAssignDirectCosts && !hideEmbeddedInboxTray && assignModalState?.items?.length > 0 && (
        <OptionAJobAssignModal
          isOpen={true}
          itemType="directCost"
          items={assignModalState.items}
          jobsById={jobsById}
          allItemsById={allItemsById}
          preselectedJob={assignModalState.initialTargetJob || null}
          crmTool={data?.crmTool || "None"}
          crmDrives={data?.crmDrives || "NA"}
          clientId={clientId}
          clientName={clientName}
          currencySymbol={currencySymbol}
          thousandsSeparator={thousandsSeparator}
          isSysAdmin={isSysAdmin}
          isReadOnly={isReadOnly}
          learnedMatchingBundle={data?.learnedMatchingBundle || null}
          smartMatchingEnabled={data?.smartMatchingEnabled !== false}
          onClose={() => setAssignModalState(null)}
          onAssigned={async () => {
            setAssignModalState(null);
            await Promise.all([onRefresh?.(), onRefreshKeyData?.()]);
          }}
          onMutated={async () => {
            await Promise.all([onRefresh?.(), onRefreshKeyData?.()]);
          }}
        />
      )}

      <PortalMobileDrawer
        isOpen={enableMobileLayout && mobileFiltersOpen}
        onClose={() => setMobileFiltersOpen(false)}
        title="Filters & sort"
        footer={
          <>
            <button
              type="button"
              onClick={() => {
                setPeriodPreset("thisMonth");
                setCustomFrom("");
                setCustomTo("");
                setSortBy("recDateAsc");
                setShowPrePulse(false);
                setCurrentPage(1);
              }}
              style={{
                padding: "8px 14px",
                borderRadius: "6px",
                border: "1px solid #cbd5e1",
                background: "#ffffff",
                color: "#334155",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 600,
                cursor: "pointer",
              }}
            >
              Reset
            </button>
            <button
              type="button"
              onClick={() => setMobileFiltersOpen(false)}
              style={{
                padding: "8px 20px",
                borderRadius: "6px",
                border: "none",
                background: "#0047AB",
                color: "#ffffff",
                fontSize: "var(--pma-text-base, 13px)",
                fontWeight: 700,
                cursor: "pointer",
              }}
            >
              Done
            </button>
          </>
        }
      >
        <div
          style={{
            padding: "8px 12px",
            borderRadius: "8px",
            background: "#f8fafc",
            border: "1px solid #e2e8f0",
            fontSize: "var(--pma-text-sm, 12.5px)",
            color: "#475569",
          }}
        >
          <strong>{filteredSummary.count}</strong> {filteredSummary.count === 1 ? "cost" : "costs"}
          {" · "}
          <strong style={{ color: "#0047AB" }}>
            {fmtMoney(filteredSummary.totalNet, currencySymbol, thousandsSeparator)}
          </strong>{" "}
          excl. VAT
          {" "}
          <span>({fmtMoney(filteredSummary.totalGross, currencySymbol, thousandsSeparator)} incl. VAT)</span>
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <label htmlFor={`portal-dc-drawer-period-${viewSlug}`} style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
            Time period
          </label>
          <select
            id={`portal-dc-drawer-period-${viewSlug}`}
            value={periodPreset}
            disabled={allDatesActive}
            onChange={(e) => {
              const nextVal = e.target.value;
              if (nextVal === "all") pendingAllTimeScrollRef.current = true;
              setPeriodPreset(nextVal);
              setCurrentPage(1);
            }}
            style={{
              width: "100%",
              padding: "9px 10px",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              background: allDatesActive ? "#f1f5f9" : "#ffffff",
              color: allDatesActive ? "#64748b" : "#0f172a",
              fontSize: "var(--pma-text-input, 13.5px)",
              fontWeight: 600,
            }}
          >
            {PERIOD_OPTIONS.map((opt) => (
              <option key={opt.id} value={opt.id}>
                {opt.label}
              </option>
            ))}
          </select>
          {allDatesActive && (
            <span style={{ fontSize: "var(--pma-text-xs, 11.5px)", color: "#1d4ed8", fontWeight: 600 }}>
              Showing all time for this filter
            </span>
          )}
          {!allDatesActive && periodPreset === "custom" && (
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: "8px", marginTop: "4px" }}>
              <DateInput
                value={customFrom}
                outputFormat="iso"
                onChange={(e) => {
                  setCustomFrom(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label="From date"
                style={{ width: "100%", padding: "8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
              />
              <DateInput
                value={customTo}
                outputFormat="iso"
                onChange={(e) => {
                  setCustomTo(e.target.value);
                  setCurrentPage(1);
                }}
                aria-label="To date"
                style={{ width: "100%", padding: "8px", borderRadius: "6px", border: "1px solid #cbd5e1", fontSize: "var(--pma-text-input, 13px)" }}
              />
            </div>
          )}
        </div>

        <div style={{ display: "flex", flexDirection: "column", gap: "6px" }}>
          <label htmlFor={`portal-dc-drawer-sort-${viewSlug}`} style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>
            Sort by
          </label>
          <select
            id={`portal-dc-drawer-sort-${viewSlug}`}
            value={sortBy}
            onChange={(e) => {
              setSortBy(e.target.value);
              setCurrentPage(1);
            }}
            style={{
              width: "100%",
              padding: "9px 10px",
              borderRadius: "8px",
              border: "1px solid #cbd5e1",
              background: "#ffffff",
              color: "#0f172a",
              fontSize: "var(--pma-text-input, 13.5px)",
              fontWeight: 600,
            }}
          >
            <option value="recDateAsc">Received date (oldest first)</option>
            <option value="recDateDesc">Received date (newest first)</option>
            <option value="amountDesc">Amount (highest first)</option>
            <option value="amountAsc">Amount (lowest first)</option>
            <option value="vendorAsc">Supplier (A–Z)</option>
            <option value="vendorDesc">Supplier (Z–A)</option>
            <option value="jobNameAsc">Job name (A–Z)</option>
            <option value="statusAsc">Status</option>
            <option value="daysToPayDesc">Days to pay (highest first)</option>
            <option value="paymentDateAsc">Payment date (oldest first)</option>
            <option value="paymentDateDesc">Payment date (newest first)</option>
          </select>
        </div>

        {showPrePulseToggle && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Display options</div>
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: "10px",
                padding: "10px 12px",
                borderRadius: "8px",
                border: `1px solid ${showPrePulse ? "#93c5fd" : "#e2e8f0"}`,
                background: showPrePulse ? "#eff6ff" : "#f8fafc",
                fontSize: "var(--pma-text-base, 13.5px)",
                fontWeight: 600,
                color: showPrePulse ? "#0047AB" : "#334155",
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={showPrePulse}
                onChange={(e) => {
                  setShowPrePulse(e.target.checked);
                  setCurrentPage(1);
                }}
                style={{ width: "16px", height: "16px", accentColor: "#0047AB", margin: 0 }}
              />
              <span>Show pre-Pulse costs</span>
            </label>
          </div>
        )}

        {(mobileUnassignedCount > 0 || mobileIgnoredCount > 0) && (
          <div style={{ display: "flex", flexDirection: "column", gap: "8px" }}>
            <div style={{ fontSize: "var(--pma-text-sm, 12.5px)", fontWeight: 700, color: "#334155" }}>Assignment inbox</div>
            {mobileUnassignedCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setMobileFiltersOpen(false);
                  handleOpenMobileUnassigned();
                }}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #fdba74",
                  background: "#fff7ed",
                  color: "#c2410c",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 700,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                {`Unassigned bills (${mobileUnassignedCount})`}
              </button>
            )}
            {mobileIgnoredCount > 0 && (
              <button
                type="button"
                onClick={handleOpenMobileIgnored}
                style={{
                  width: "100%",
                  padding: "10px 12px",
                  borderRadius: "8px",
                  border: "1px solid #cbd5e1",
                  background: "#f8fafc",
                  color: "#334155",
                  fontSize: "var(--pma-text-base, 13.5px)",
                  fontWeight: 600,
                  textAlign: "left",
                  cursor: "pointer",
                }}
              >
                {`Ignored bills (${mobileIgnoredCount})`}
              </button>
            )}
          </div>
        )}
      </PortalMobileDrawer>

      <style jsx>{`
        .portal-mobile-sort-row,
        .portal-mobile-card-list,
        .portal-dc-mobile-bar-btns {
          display: none;
        }
        @media (max-width: 768px) {
          .portal-desktop-table {
            display: none !important;
          }
          .portal-mobile-card-list {
            display: flex !important;
            flex-direction: column;
          }
          .portal-mobile-sort-row {
            display: flex !important;
            align-items: center;
            gap: 8px;
            width: 100%;
          }
          .portal-filter-group-divider {
            display: none !important;
          }
          .portal-filter-pills {
            overflow-x: auto !important;
            flex-wrap: nowrap !important;
            white-space: nowrap !important;
            width: 100% !important;
            padding-bottom: 4px !important;
            -webkit-overflow-scrolling: touch !important;
          }
          .portal-filter-pills > * {
            flex-shrink: 0 !important;
          }
          .is-portal-dc .portal-dc-top-controls-bar,
          .is-portal-dc .portal-mobile-sort-row,
          .is-portal-dc .portal-contractors-switcher-row[data-inbox-only="true"] {
            display: none !important;
          }
          .is-portal-dc .portal-dc-inline-summary {
            flex-wrap: wrap !important;
            gap: 6px 10px !important;
          }
          .is-portal-dc .portal-filter-container {
            padding: 0 !important;
            border: none !important;
            background: transparent !important;
          }
          .is-portal-dc .portal-dc-mobile-bar-btns {
            display: inline-flex !important;
            align-items: center;
            gap: 6px;
            flex-shrink: 0;
          }
          .is-portal-dc .portal-dc-search-input-wrap {
            flex-wrap: nowrap !important;
            width: 100% !important;
            min-width: 0 !important;
          }
          .is-portal-dc .portal-dc-search-input-wrap > :global(div:has(> input)) {
            flex: 1 1 0% !important;
            min-width: 0 !important;
            max-width: none !important;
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
          .is-portal-dc .dc-mobile-note-empty {
            display: none !important;
          }
          .portal-action-bar h2 {
            font-size: 1.25rem !important;
            line-height: 1.25 !important;
          }
          .portal-dc-period-bar {
            width: 100% !important;
            padding: 8px 10px !important;
            gap: 8px !important;
          }
          .portal-dc-period-bar label,
          .portal-dc-period-bar select {
            font-size: 13px !important;
          }
          .portal-dc-period-bar select {
            flex: 1 1 150px;
            min-width: 0;
          }
          .portal-filter-container {
            padding: 0.6rem 0.75rem !important;
          }
          .portal-list-search-bar {
            padding: 0.6rem 0.75rem !important;
          }
          .portal-list-search-bar :global(input:not([type="checkbox"])) {
            max-width: 100% !important;
            width: 100% !important;
          }
        }
        @media (max-width: 479px) {
          .portal-kpi-grid {
            grid-template-columns: 1fr !important;
          }
        }
      `}</style>
    </div>
  );
}
